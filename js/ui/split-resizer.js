/**
 * @module ui/split-resizer
 * @description 阅读器三栏布局（左：目录/笔记，中：正文，右：AI/字典）的分隔条拖拽控制器。
 *
 * 行为约定：
 *   - 宽度范围与吸附阈值取自 UI_BREAKPOINTS（LEFT_PANE / RIGHT_PANE）；
 *   - 拖拽原始宽度 < SNAP_COLLAPSE 时即时折叠；回到阈值以上时即时展开并夹紧到 [MIN, MAX]；
 *   - 拖拽激活时同时锁定 body/documentElement 的 user-select 与 cursor，防止选区滑脱；
 *   - pointerdown 时对把手调用 setPointerCapture，移动事件经 requestAnimationFrame 合并；
 *   - 拖拽期间屏蔽正文宿主指针事件，松手、取消或捕获丢失时成对恢复；
 *   - 松手后通知 onResize、派发 window 'resize'（促使 PDF.js / Foliate 重算视口）并写入 localStorage；
 *   - 中间正文容器应为 flex:1，本模块不直接操作它。
 */

import { STORAGE_KEYS, UI_BREAKPOINTS } from '../config/constants.js';

/** 持久化键：优先复用常量池，缺省时使用同命名空间的回退键 */
const LAYOUT_KEY = STORAGE_KEYS.PANE_LAYOUT || 'weread:reader:pane-layout';

/** 键盘微调步长（px） */
const KEY_STEP = 16;

/** @param {'left'|'right'} panel @returns {{MIN:number,MAX:number,SNAP_COLLAPSE:number}} */
function limitsOf(panel) {
  return panel === 'left' ? UI_BREAKPOINTS.LEFT_PANE : UI_BREAKPOINTS.RIGHT_PANE;
}

/** 将宽度夹紧到面板允许范围 */
function clampWidth(panel, width) {
  const { MIN, MAX } = limitsOf(panel);
  return Math.min(MAX, Math.max(MIN, width));
}

/**
 * 三栏拖拽自适应控制器。
 */
export class SplitResizer {
  /**
   * @param {Object} options
   * @param {HTMLElement} [options.leftSidebar]
   * @param {HTMLElement} [options.rightSidebar]
   * @param {HTMLElement} [options.leftResizer] 左栏右边缘的拖拽条
   * @param {HTMLElement} [options.rightResizer] 右栏左边缘的拖拽条
   * @param {HTMLElement} [options.contentHost] 拖拽期间临时屏蔽指针事件的正文宿主
   * @param {HTMLElement[]} [options.barrierTargets] 额外的指针事件屏障目标
   * @param {(sizes: {left:number, right:number}) => void} [options.onResize]
   * @param {(panel: 'left'|'right', collapsed: boolean) => void} [options.onCollapse]
   * @param {Document} [options.document] 注入文档（测试用），默认全局 document
   * @param {Storage} [options.storage] 注入存储，默认 localStorage
   */
  constructor(options = {}) {
    this._o = options;
    this._doc = options.document || globalThis.document;
    this._storage = options.storage || SplitResizer._safeStorage();
    this._els = { left: options.leftSidebar, right: options.rightSidebar };
    this._handles = { left: options.leftResizer, right: options.rightResizer };
    this._barrierTargets = [
      ...new Set([
        options.contentHost,
        ...(Array.isArray(options.barrierTargets) ? options.barrierTargets : []),
      ].filter(Boolean)),
    ];

    this._widths = { left: UI_BREAKPOINTS.LEFT_PANE.MIN, right: UI_BREAKPOINTS.RIGHT_PANE.MIN };
    this._collapsed = { left: false, right: false };

    this._drag = null; // { panel, startX, startWidth, raw }
    this._rafId = 0;
    this._cleanups = [];
    this._inited = false;

    this._onMove = this._onMove.bind(this);
    this._onUp = this._onUp.bind(this);
    this._onBlur = this._onBlur.bind(this);
    this._onCancel = this._onCancel.bind(this);
    this._onLostCapture = this._onLostCapture.bind(this);
    this._dragTarget = null;
    this._dragHandle = null;
    this._pointerId = null;
    this._barrierState = [];
    this._styleState = null;
  }

  /** @returns {Storage|null} */
  static _safeStorage() {
    try { return globalThis.localStorage || null; } catch { return null; }
  }

  /**
   * 恢复持久化尺寸、应用到 DOM 并绑定拖拽事件。重复调用无效。
   *
   * @returns {void}
   */
  init() {
    if (this._inited) return;
    this._inited = true;
    this._restore();
    for (const panel of ['left', 'right']) {
      this._apply(panel);
      const handle = this._handles[panel];
      if (!handle) continue;
      this._listen(handle, 'pointerdown', (e) => this._onDown(panel, e));
      this._listen(handle, 'dblclick', () => { this.togglePanel(panel); this._commit(); });
      this._listen(handle, 'keydown', (e) => this._onKey(panel, e));
    }
  }

  /**
   * 设置面板宽度（自动夹紧到 [MIN, MAX]），并展开已折叠的面板。
   *
   * @param {'left'|'right'} panel
   * @param {number} width 目标宽度（px）
   * @returns {void}
   */
  setPanelWidth(panel, width) {
    if (!(panel in this._els) || !Number.isFinite(width)) return;
    this._widths[panel] = clampWidth(panel, width);
    this._collapsed[panel] = false;
    this._apply(panel);
  }

  /**
   * 折叠 / 展开面板；展开时恢复折叠前的宽度。
   *
   * @param {'left'|'right'} panel
   * @param {boolean} [forceState] true=折叠，false=展开；省略则取反
   * @returns {void}
   */
  togglePanel(panel, forceState) {
    if (!(panel in this._els)) return;
    const next = typeof forceState === 'boolean' ? forceState : !this._collapsed[panel];
    if (next === this._collapsed[panel]) return;
    this._collapsed[panel] = next;
    this._apply(panel);
    if (typeof this._o.onCollapse === 'function') this._o.onCollapse(panel, next);
    this._notify();
  }

  /**
   * @returns {{left:number, right:number, isLeftCollapsed:boolean, isRightCollapsed:boolean}}
   *   left/right 为当前实际占用宽度（折叠时为 0）
   */
  getSizes() {
    return {
      left: this._collapsed.left ? 0 : this._widths.left,
      right: this._collapsed.right ? 0 : this._widths.right,
      isLeftCollapsed: this._collapsed.left,
      isRightCollapsed: this._collapsed.right,
    };
  }

  /**
   * 解绑所有监听、终止进行中的拖拽并恢复全局样式。
   *
   * @returns {void}
   */
  destroy() {
    this._finishDrag({ commit: true });
    this._endDragStyles();
    this._cleanups.forEach((fn) => fn());
    this._cleanups = [];
    this._inited = false;
  }

  // ───────────────────────── 内部实现 ─────────────────────────

  _listen(target, type, fn) {
    target.addEventListener(type, fn);
    this._cleanups.push(() => target.removeEventListener(type, fn));
  }

  /** 开始拖拽：捕获指针、锁定全局样式并建立正文事件屏障 */
  _onDown(panel, e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (!Number.isFinite(e.clientX)) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    const target = this._doc?.defaultView || this._doc;
    const handle = this._handles[panel];
    if (!target || typeof target.addEventListener !== 'function' || !handle) return;

    // 极端情况下（例如连续按下两个分隔条）先清理上一轮全局监听与样式。
    this._finishDrag({ commit: true });
    const pointerId = Number.isInteger(e.pointerId) ? e.pointerId : 0;
    this._drag = {
      panel,
      startX: e.clientX,
      startWidth: this._collapsed[panel] ? 0 : this._widths[panel],
      raw: this._widths[panel],
      pointerId,
    };
    this._dragTarget = target;
    this._dragHandle = handle;
    this._pointerId = pointerId;
    try {
      handle.setPointerCapture?.(pointerId);
    } catch { /* 非活动指针或测试桩：window 兜底监听仍可用 */ }

    this._beginDragStyles();

    target.addEventListener('pointermove', this._onMove);
    target.addEventListener('pointerup', this._onUp);
    target.addEventListener('pointercancel', this._onCancel);
    target.addEventListener('blur', this._onBlur);
    handle.addEventListener('pointercancel', this._onCancel);
    handle.addEventListener('lostpointercapture', this._onLostCapture);
  }

  /** 记录并应用拖拽期全局样式与正文指针事件屏障。 */
  _beginDragStyles() {
    const body = this._doc && this._doc.body;
    const root = this._doc && this._doc.documentElement;
    this._styleState = {
      bodyUserSelect: body?.style.userSelect || '',
      bodyCursor: body?.style.cursor || '',
      rootUserSelect: root?.style.userSelect || '',
    };
    if (body) {
      body.style.userSelect = 'none';
      body.style.cursor = 'col-resize';
    }
    if (root) root.style.userSelect = 'none';
    this._barrierState = this._barrierTargets.map(target => ({
      target,
      pointerEvents: target.style?.pointerEvents || '',
    }));
    for (const state of this._barrierState) {
      if (state.target?.style) state.target.style.pointerEvents = 'none';
    }
  }

  /** 释放当前指针捕获；释放本身可能触发 lostpointercapture，调用方需先清空 drag。 */
  _releaseCapture(drag) {
    const handle = drag?.handle || this._dragHandle;
    const pointerId = drag?.pointerId ?? this._pointerId;
    if (!handle || !Number.isFinite(pointerId)) return;
    try {
      if (typeof handle.hasPointerCapture === 'function'
        && !handle.hasPointerCapture(pointerId)) return;
      handle.releasePointerCapture?.(pointerId);
    } catch { /* 捕获已失效时保持清理流程可继续 */ }
  }

  /** 根据最新指针位置刷新原始宽度 */
  _updateRaw(clientX) {
    const d = this._drag;
    if (!d || !Number.isFinite(clientX)) return;
    const dx = clientX - d.startX;
    d.raw = d.startWidth + (d.panel === 'left' ? dx : -dx);
  }

  /** 拖拽移动：记录原始宽度，rAF 合并写入 */
  _onMove(e) {
    if (!this._drag) return;
    this._updateRaw(e.clientX);
    if (this._rafId) return;
    this._rafId = this._raf(() => {
      this._rafId = 0;
      this._flushDrag();
    });
  }

  /** 阈值内即时折叠；阈值外即时展开并夹紧，消除 200–300px 假死断层 */
  _flushDrag() {
    const d = this._drag;
    if (!d) return;
    const { SNAP_COLLAPSE } = limitsOf(d.panel);

    if (d.raw < SNAP_COLLAPSE) {
      if (!this._collapsed[d.panel]) {
        this._collapsed[d.panel] = true;
        this._apply(d.panel);
        if (typeof this._o.onCollapse === 'function') this._o.onCollapse(d.panel, true);
        this._notify();
      }
      return;
    }

    const wasCollapsed = this._collapsed[d.panel];
    this._widths[d.panel] = clampWidth(d.panel, d.raw);
    this._collapsed[d.panel] = false;
    this._apply(d.panel);
    if (wasCollapsed) {
      if (typeof this._o.onCollapse === 'function') this._o.onCollapse(d.panel, false);
      this._notify();
    }
  }

  /** 松手：用 pointerup 最新坐标结算，恢复样式、通知重排并持久化。 */
  _onUp(e) {
    this._finishDrag({ clientX: e?.clientX });
  }

  /** pointercancel 兜底：系统切屏、触摸取消时立即清理。 */
  _onCancel() {
    this._finishDrag();
  }

  /** lostpointercapture 兜底：捕获意外丢失时立即清理，避免全局锁悬挂。 */
  _onLostCapture() {
    this._finishDrag();
  }

  /** window 失焦兜底：按当前宽度结束拖拽并清理全局状态。 */
  _onBlur() {
    this._finishDrag();
  }

  /**
   * 统一收拢拖拽退出：结算最后坐标、释放捕获、恢复屏障并持久化。
   *
   * @param {{clientX?: number, commit?: boolean}} [options]
   * @returns {void}
   */
  _finishDrag({ clientX, commit = true } = {}) {
    const d = this._drag;
    if (!d) return;
    try {
      if (Number.isFinite(clientX)) this._updateRaw(clientX);
      this._cancelRaf();
      this._flushDrag();
    } finally {
      this._drag = null;
      this._releaseCapture(d);
      this._endDragStyles();
      if (commit) this._commit();
    }
  }

  /** 键盘微调：方向键 ±16px，Enter 切换折叠 */
  _onKey(panel, e) {
    const sign = panel === 'left' ? 1 : -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const delta = (e.key === 'ArrowRight' ? 1 : -1) * sign * KEY_STEP;
      this.setPanelWidth(panel, this._widths[panel] + delta);
      this._commit();
    } else if (e.key === 'Enter') {
      this.togglePanel(panel);
      this._commit();
    }
  }

  /** 恢复拖拽期间修改的全局样式、正文屏障并成对解绑监听。 */
  _endDragStyles() {
    this._cancelRaf();
    const body = this._doc && this._doc.body;
    const root = this._doc && this._doc.documentElement;
    if (body) {
      body.style.userSelect = this._styleState?.bodyUserSelect || '';
      body.style.cursor = this._styleState?.bodyCursor || '';
    }
    if (root) root.style.userSelect = this._styleState?.rootUserSelect || '';
    for (const state of this._barrierState) {
      if (state.target?.style) state.target.style.pointerEvents = state.pointerEvents;
    }
    this._barrierState = [];
    this._styleState = null;
    const target = this._dragTarget;
    if (target) {
      target.removeEventListener('pointermove', this._onMove);
      target.removeEventListener('pointerup', this._onUp);
      target.removeEventListener('pointercancel', this._onCancel);
      target.removeEventListener('blur', this._onBlur);
    }
    const handle = this._dragHandle;
    if (handle) {
      handle.removeEventListener('pointercancel', this._onCancel);
      handle.removeEventListener('lostpointercapture', this._onLostCapture);
    }
    this._dragTarget = null;
    this._dragHandle = null;
    this._pointerId = null;
  }

  /** 把状态写入 DOM：inline 宽度 + CSS 变量 + 折叠 class */
  _apply(panel) {
    const el = this._els[panel];
    if (!el) return;
    const w = this._collapsed[panel] ? 0 : this._widths[panel];
    el.style.width = w + 'px';
    el.style.flexBasis = w + 'px';
    if (typeof el.style.setProperty === 'function') el.style.setProperty(`--wr-${panel}-width`, w + 'px');
    if (el.classList) el.classList.toggle('is-collapsed', this._collapsed[panel]);
  }

  /** 布局重排完成：回调 + 通知底层引擎 + 持久化 */
  _commit() {
    try {
      this._notify();
    } finally {
      this._persist();
    }
  }

  _notify() {
    const { left, right } = this.getSizes();
    if (typeof this._o.onResize === 'function') this._o.onResize({ left, right });
    const view = this._doc && this._doc.defaultView;
    if (view && typeof view.dispatchEvent === 'function' && typeof view.Event === 'function') {
      view.dispatchEvent(new view.Event('resize'));
    }
  }

  _persist() {
    try {
      if (this._storage) {
        this._storage.setItem(LAYOUT_KEY, JSON.stringify({ widths: this._widths, collapsed: this._collapsed }));
      }
    } catch { /* 配额 / 隐私模式：忽略 */ }
  }

  _restore() {
    try {
      const raw = this._storage && this._storage.getItem(LAYOUT_KEY);
      const data = raw ? JSON.parse(raw) : null;
      if (!data) return;
      for (const panel of ['left', 'right']) {
        const w = Number(data.widths && data.widths[panel]);
        if (Number.isFinite(w)) this._widths[panel] = clampWidth(panel, w);
        this._collapsed[panel] = !!(data.collapsed && data.collapsed[panel]);
      }
    } catch { /* 损坏数据：沿用缺省 */ }
  }

  _raf(fn) {
    const view = this._doc && this._doc.defaultView;
    const raf = (view && view.requestAnimationFrame) || globalThis.requestAnimationFrame;
    return raf ? raf.call(view || globalThis, fn) : setTimeout(fn, 16);
  }

  _cancelRaf() {
    if (!this._rafId) return;
    const view = this._doc && this._doc.defaultView;
    const caf = (view && view.cancelAnimationFrame) || globalThis.cancelAnimationFrame;
    if (caf) caf.call(view || globalThis, this._rafId); else clearTimeout(this._rafId);
    this._rafId = 0;
  }
}

// ───────────────────────── 自测试套件（纯内存虚拟 DOM） ─────────────────────────

/** 极简事件目标 */
function makeTarget() {
  const l = {};
  let pointerCapture = null;
  return {
    style: { pointerEvents: '', setProperty(k, v) { this[k] = v; } },
    classList: { _s: new Set(), toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    addEventListener(t, fn) { (l[t] = l[t] || []).push(fn); },
    removeEventListener(t, fn) { l[t] = (l[t] || []).filter((f) => f !== fn); },
    fire(t, ev = {}) { (l[t] || []).slice().forEach((fn) => fn(ev)); },
    count: (t) => (l[t] || []).length,
    setPointerCapture(id) { pointerCapture = id; this.captured = id; },
    hasPointerCapture(id) { return pointerCapture === id; },
    releasePointerCapture(id) {
      if (pointerCapture !== id) return;
      pointerCapture = null;
      this.captured = null;
      this.fire('lostpointercapture', { pointerId: id });
    },
  };
}

/**
 * 自测试：宽度夹紧、拖拽样式锁定与恢复、吸附折叠、展开恢复、持久化、销毁清理。
 *
 * @returns {Promise<boolean>} 全部断言通过返回 true
 */
export async function __testSplitResizerSuite() {
  const results = [];
  const check = (name, ok) => { results.push(ok); if (!ok) console.error('[split-resizer] FAIL:', name); };

  const doc = makeTarget();
  doc.body = { style: {} };
  doc.documentElement = { style: {} };
  const view = makeTarget();
  let resizeEvents = 0;
  view.requestAnimationFrame = (fn) => { fn(); return 1; };
  view.cancelAnimationFrame = () => {};
  view.Event = class { constructor(type) { this.type = type; } };
  view.dispatchEvent = (ev) => { if (ev.type === 'resize') resizeEvents++; };
  doc.defaultView = view;

  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const left = makeTarget(); const right = makeTarget(); const content = makeTarget();
  const lh = makeTarget(); const rh = makeTarget();
  const collapses = [];
  const L = UI_BREAKPOINTS.LEFT_PANE; const R = UI_BREAKPOINTS.RIGHT_PANE;

  const rz = new SplitResizer({
    leftSidebar: left, rightSidebar: right, leftResizer: lh, rightResizer: rh,
    contentHost: content,
    document: doc, storage, onCollapse: (p, c) => collapses.push([p, c]),
  });
  rz.init();

  // 1. 初始值与夹紧
  check('initial left', rz.getSizes().left === L.MIN && left.style.width === L.MIN + 'px');
  rz.setPanelWidth('left', 9999);
  check('clamp max', rz.getSizes().left === L.MAX);
  rz.setPanelWidth('right', 10);
  check('clamp min', rz.getSizes().right === R.MIN);

  // 2. 左栏拖拽：指针捕获、窗口监听、正文屏障、双根节点样式锁定、宽度跟随
  rz.setPanelWidth('left', 300);
  lh.fire('pointerdown', { button: 0, pointerId: 1, clientX: 300, preventDefault() {} });
  check('pointer capture', lh.captured === 1);
  check('window listeners', view.count('pointermove') === 1 && view.count('pointerup') === 1
    && view.count('pointercancel') === 1 && view.count('blur') === 1);
  check('content pointer barrier', content.style.pointerEvents === 'none');
  check('drag locks styles', doc.body.style.userSelect === 'none' && doc.documentElement.style.userSelect === 'none' && doc.body.style.cursor === 'col-resize');
  view.fire('pointermove', { clientX: 360 });
  check('drag follows', left.style.width === '360px');
  view.fire('pointerup', { pointerId: 1 });
  check('styles restored', doc.body.style.userSelect === '' && doc.documentElement.style.userSelect === '' && doc.body.style.cursor === '');
  check('content barrier restored', content.style.pointerEvents === '');
  check('window listeners released', view.count('pointermove') === 0 && view.count('pointerup') === 0
    && view.count('pointercancel') === 0 && view.count('blur') === 0);
  check('resize dispatched', resizeEvents >= 1);
  check('persisted', JSON.parse(store.get(LAYOUT_KEY)).widths.left === 360);

  // 3. 右栏方向相反；200–300px 区间夹紧到 MIN 但不折叠
  rz.setPanelWidth('right', 400);
  rh.fire('pointerdown', { button: 0, pointerId: 2, clientX: 1000, preventDefault() {} });
  view.fire('pointermove', { clientX: 900 });
  view.fire('pointerup', { pointerId: 2 });
  check('right drag direction', rz.getSizes().right === 500);
  rh.fire('pointerdown', { button: 0, pointerId: 3, clientX: 1000, preventDefault() {} });
  view.fire('pointermove', { clientX: 1250 });
  check('dead zone clamps without collapse', !rz.getSizes().isRightCollapsed && rz.getSizes().right === R.MIN);
  view.fire('pointerup', { pointerId: 3 });
  check('right width persisted after dead zone', JSON.parse(store.get(LAYOUT_KEY)).widths.right === R.MIN);

  // 4. 右栏越过阈值时即时折叠，并在展开时恢复最后合法宽度
  rh.fire('pointerdown', { button: 0, pointerId: 4, clientX: 1000, preventDefault() {} });
  view.fire('pointermove', { clientX: 1250 });
  check('right snaps during drag', rz.getSizes().isRightCollapsed && right.style.width === '0px' && right.classList.contains('is-collapsed'));
  check('right collapse callback', collapses.some(([panel, collapsed]) => panel === 'right' && collapsed));
  view.fire('pointerup', { pointerId: 4 });
  rz.togglePanel('right', false);
  check('expand restores legal width', rz.getSizes().right === R.MIN && !rz.getSizes().isRightCollapsed);

  // 5. pointerup 最新坐标参与结算
  rh.fire('pointerdown', { button: 0, pointerId: 5, clientX: 1000, preventDefault() {} });
  view.fire('pointerup', { pointerId: 5, clientX: 1200 });
  check('pointerup latest position settles', rz.getSizes().isRightCollapsed && right.style.width === '0px');

  // 6. window blur 兜底清理，不残留全局监听
  rz.togglePanel('right', false);
  rz.setPanelWidth('right', 400);
  rh.fire('pointerdown', { button: 0, pointerId: 6, clientX: 1000, preventDefault() {} });
  view.fire('blur');
  check('blur releases drag', doc.body.style.userSelect === '' && doc.documentElement.style.userSelect === ''
    && content.style.pointerEvents === '' && view.count('pointermove') === 0);

  // 7. pointercancel / lostpointercapture 兜底
  rh.fire('pointerdown', { button: 0, pointerId: 7, clientX: 1000, preventDefault() {} });
  view.fire('pointercancel', { pointerId: 7 });
  check('pointercancel releases drag', view.count('pointermove') === 0 && content.style.pointerEvents === '');
  rh.fire('pointerdown', { button: 0, pointerId: 8, clientX: 1000, preventDefault() {} });
  rh.fire('lostpointercapture', { pointerId: 8 });
  check('lost capture releases drag', view.count('pointermove') === 0 && content.style.pointerEvents === '');

  // 8. 持久化恢复
  rz.togglePanel('right', true);
  rz._commit();
  const rz2 = new SplitResizer({ leftSidebar: makeTarget(), rightSidebar: makeTarget(), document: doc, storage });
  rz2.init();
  check('restore state', rz2.getSizes().isRightCollapsed && rz2.getSizes().left === 360);
  rz2.destroy();

  // 9. 销毁
  rz.destroy();
  check('destroy unbinds', lh.count('pointerdown') === 0 && view.count('pointermove') === 0 && view.count('blur') === 0);

  return results.every(Boolean);
}
