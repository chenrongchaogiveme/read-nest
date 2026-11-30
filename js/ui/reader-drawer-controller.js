/**
 * @module ui/reader-drawer-controller
 * @description Pure drawer, note pipeline, and TOC matching helpers for the reader UI.
 *
 * The module owns no Vue root state and no reader engine. Callers remain responsible
 * for writing derived values back to the application state and persistence layer.
 */

import { deepToRaw } from './settings-controller.js';

const MORANDI_COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'purple']);
const LEFT_TABS = new Set(['toc', 'notes', 'bookmarks']);
const RIGHT_TABS = new Set(['ai', 'dict']);
const MAX_POSITION = Number.MAX_SAFE_INTEGER;
const MAX_TOC_DEPTH = 500;
export const MOBILE_READER_BREAKPOINT = 768;

/** 阅读器移动端断点判断；非法宽度按桌面端处理。 */
export function isMobileReaderViewport(width) {
  const value = Number(width);
  return Number.isFinite(value) && value > 0 && value <= MOBILE_READER_BREAKPOINT;
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function compareStableRows(left, right, comparator) {
  const result = comparator(left.note, right.note);
  return result || left.index - right.index;
}

/**
 * Filter and sort notes without mutating the input array or note objects.
 *
 * @param {Array<Object>} notes
 * @param {Object} [criteria]
 * @param {string} [criteria.keyword]
 * @param {string} [criteria.color]
 * @param {boolean} [criteria.hasCommentOnly]
 * @param {'position'|'time'} [criteria.sortMode]
 * @returns {Array<Object>}
 */
export function filterAndSortNotes(notes, criteria = {}) {
  const options = criteria && typeof criteria === 'object' ? criteria : {};
  const keyword = String(options.keyword ?? '').trim().toLowerCase();
  const color = String(options.color ?? '').trim().toLowerCase();
  const filterColor = MORANDI_COLORS.has(color);
  const hasCommentOnly = options.hasCommentOnly === true;

  const rows = (Array.isArray(notes) ? notes : [])
    .map((note, index) => ({ note, index }))
    .filter(({ note }) => {
      if (!note || typeof note !== 'object' || note.isDeleted === true) return false;
      if (hasCommentOnly && !String(note.comment ?? '').trim()) return false;
      if (filterColor && String(note.color ?? '').toLowerCase() !== color) return false;
      if (!keyword) return true;
      return String(note.quote ?? '').toLowerCase().includes(keyword)
        || String(note.comment ?? '').toLowerCase().includes(keyword);
    });

  if (options.sortMode === 'time') {
    rows.sort((left, right) => compareStableRows(left, right, (a, b) =>
      finiteNumber(b.updatedAt ?? b.createdAt, 0)
      - finiteNumber(a.updatedAt ?? a.createdAt, 0)));
  } else {
    rows.sort((left, right) => compareStableRows(left, right, (a, b) => {
      const chapterDiff = finiteNumber(a.chapterIndex, MAX_POSITION)
        - finiteNumber(b.chapterIndex, MAX_POSITION);
      if (chapterDiff) return chapterDiff;
      return finiteNumber(a.startOffset, 0) - finiteNumber(b.startOffset, 0);
    }));
  }

  return rows.map(({ note }) => note);
}

function tocChildrenOf(item) {
  if (Array.isArray(item?.subitems)) return { key: 'subitems', items: item.subitems };
  if (Array.isArray(item?.children)) return { key: 'children', items: item.children };
  return { key: '', items: [] };
}

function warnTocDepthExceeded(warnState) {
  if (warnState?.warned) return;
  if (warnState) warnState.warned = true;
  console.warn('[reader-drawer] 目录层级超过 500，已截断更深分支');
}

function cloneTocNode(item, depth = 0, warnState = { warned: false }) {
  if (depth > MAX_TOC_DEPTH) {
    warnTocDepthExceeded(warnState);
    return null;
  }
  if (!item || typeof item !== 'object') return null;
  const clone = { ...item };
  const { key, items } = tocChildrenOf(item);
  if (key) clone[key] = items.map(child => cloneTocNode(child, depth + 1, warnState)).filter(Boolean);
  return clone;
}

function tocNodeMatches(item, keyword) {
  return String(item?.label ?? '').toLowerCase().includes(keyword)
    || String(item?.title ?? '').toLowerCase().includes(keyword);
}

function filterTocNode(item, keyword, depth = 0, warnState = { warned: false }) {
  if (depth > MAX_TOC_DEPTH) {
    warnTocDepthExceeded(warnState);
    return null;
  }
  if (!item || typeof item !== 'object') return null;
  const { key, items } = tocChildrenOf(item);
  const matched = tocNodeMatches(item, keyword);
  const filteredChildren = items
    .map(child => filterTocNode(child, keyword, depth + 1, warnState))
    .filter(Boolean);
  if (!matched && !filteredChildren.length) return null;

  const clone = { ...item };
  if (matched) clone.searchMatch = true;
  if (key) clone[key] = filteredChildren;
  return clone;
}

/**
 * Recursively filter a TOC while retaining ancestor paths for matched nodes.
 * Matched nodes receive `searchMatch: true`. An empty keyword returns a full clone.
 *
 * @param {Array<Object>} tocList
 * @param {string} keyword
 * @returns {Array<Object>}
 */
export function filterTocTree(tocList, keyword) {
  const rows = Array.isArray(tocList) ? tocList : [];
  const query = String(keyword ?? '').trim().toLowerCase();
  const warnState = { warned: false };
  if (!query) return rows.map(item => cloneTocNode(item, 0, warnState)).filter(Boolean);
  return rows.map(item => filterTocNode(item, query, 0, warnState)).filter(Boolean);
}

/**
 * Flatten nested `subitems` or `children` into the reader's stable list format.
 *
 * @param {Array<Object>} items
 * @param {number} [depth]
 * @param {Array<Object>} [out]
 * @returns {Array<{label:string, depth:number, href:string, pageNumber:number|null}>}
 */
export function flattenTocTree(items, depth = 0, out = [], warnState = { warned: false }) {
  if (depth > MAX_TOC_DEPTH) {
    warnTocDepthExceeded(warnState);
    return out;
  }
  for (const item of Array.isArray(items) ? items : []) {
    out.push({
      label: String(item?.label || '(\u65e0\u6807\u9898)'),
      depth,
      href: item?.href || '',
      pageNumber: Number.isInteger(item?.pageNumber) ? item.pageNumber : null,
    });
    const { items: children } = tocChildrenOf(item);
    flattenTocTree(children, depth + 1, out, warnState);
  }
  return out;
}

/**
 * Resolve the host reduced-motion preference without requiring a real media query.
 * Priority: injected boolean/function > `options.window.matchMedia` > global window.
 *
 * @param {Object} [options]
 * @param {boolean|(() => boolean)} [options.prefersReducedMotion]
 * @param {Window} [options.window]
 * @returns {boolean}
 */
function prefersReducedMotion(options = {}) {
  try {
    const source = options?.prefersReducedMotion;
    if (typeof source === 'function') return Boolean(source());
    if (typeof source === 'boolean') return source;
    const view = options?.window || (typeof globalThis !== 'undefined' ? globalThis.window : null);
    return Boolean(view?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

/**
 * Scroll the active TOC node into view, tolerating detached or missing DOM.
 *
 * D-03: normal hosts keep `smooth`; an explicit `auto` or a host
 * `prefers-reduced-motion: reduce` preference requests `auto`. The host
 * preference wins over an explicit `smooth` request.
 *
 * @param {HTMLElement} containerEl
 * @param {string|number} activeChapterHrefOrIndex
 * @param {Object} [options]
 * @param {'auto'|'smooth'} [options.behavior] Explicit scroll behavior.
 * @param {boolean|(() => boolean)} [options.prefersReducedMotion] Injectable host preference.
 * @param {Window} [options.window] Host window used for the real media query.
 * @returns {boolean} Whether a matching node was found.
 */
export function scrollActiveTocItem(containerEl, activeChapterHrefOrIndex, options = {}) {
  try {
    if (!containerEl || typeof containerEl.querySelector !== 'function') return false;

    const value = activeChapterHrefOrIndex;
    let activeEl = null;
    const numeric = typeof value === 'number'
      || (typeof value === 'string' && value.trim() !== '' && Number.isInteger(Number(value)));

    if (numeric) {
      activeEl = containerEl.querySelector(`[data-toc-idx="${Number(value)}"]`);
    } else if (typeof value === 'string' && value.trim()) {
      const href = value.trim();
      activeEl = Array.from(containerEl.querySelectorAll('[data-toc-href]'))
        .find(item => item?.dataset?.tocHref === href) || null;
    }

    if (!activeEl || typeof activeEl.scrollIntoView !== 'function') return false;
    const behavior = prefersReducedMotion(options) || options?.behavior === 'auto' ? 'auto' : 'smooth';
    activeEl.scrollIntoView({ behavior, block: 'nearest' });
    return true;
  } catch {
    return false;
  }
}

function paneForTab(tab) {
  if (LEFT_TABS.has(tab)) return 'left';
  if (RIGHT_TABS.has(tab)) return 'right';
  return '';
}

function isPane(pane) {
  return pane === 'left' || pane === 'right';
}

/**
 * Create a drawer state machine and note draft/update guard.
 *
 * @param {Object} [options]
 * @param {(side:'left'|'right') => void} [options.onCloseDrawer]
 * @param {() => boolean} [options.isEditingDraft]
 * @param {(side:'left'|'right') => boolean} [options.isPaneCollapsed]
 * @param {(side:'left'|'right', collapsed:boolean) => void} [options.setPaneCollapsed]
 * @param {(side:'left'|'right', tab:string) => void} [options.setTab]
 * @param {(side:'left'|'right') => void} [options.toggleSidebar]
 * @param {() => number} [options.getViewportWidth]
 * @param {() => 'left'|'right'|''} [options.getMobileDrawer]
 * @param {(side:'left'|'right'|'') => void} [options.setMobileDrawer]
 * @param {(mobile:boolean) => void} [options.setMobileViewport]
 * @param {() => void} [options.onCleanup]
 * @returns {Object}
 */
export function createDrawerStateController(options = {}) {
  const settings = options && typeof options === 'object' ? options : {};
  const listeners = [];
  let activePane = 'left';
  let cleaned = false;

  function isMobileViewport() {
    try {
      return isMobileReaderViewport(
        typeof settings.getViewportWidth === 'function'
          ? settings.getViewportWidth()
          : 1024,
      );
    } catch {
      return false;
    }
  }

  function mobileDrawer() {
    try {
      const side = settings.getMobileDrawer?.();
      return side === 'left' || side === 'right' ? side : '';
    } catch {
      return '';
    }
  }

  function setMobileDrawer(side) {
    const value = side === 'left' || side === 'right' ? side : '';
    if (typeof settings.setMobileDrawer === 'function') settings.setMobileDrawer(value);
    return value;
  }

  /** 同步断点状态；回到桌面端时强制解除移动抽屉与遮罩。 */
  function syncViewport() {
    const mobile = isMobileViewport();
    if (typeof settings.setMobileViewport === 'function') {
      settings.setMobileViewport(mobile);
    }
    if (!mobile) setMobileDrawer('');
    return mobile;
  }

  function switchTab(tab) {
    const pane = paneForTab(tab);
    if (!pane) return '';
    activePane = pane;
    if (typeof settings.setTab === 'function') settings.setTab(pane, tab);
    return pane;
  }

  function paneIsCollapsed(pane) {
    try {
      return typeof settings.isPaneCollapsed === 'function'
        && settings.isPaneCollapsed(pane) === true;
    } catch {
      return false;
    }
  }

  function setPaneCollapsed(pane, collapsed) {
    if (typeof settings.setPaneCollapsed === 'function') {
      settings.setPaneCollapsed(pane, collapsed);
    } else if (typeof settings.toggleSidebar === 'function' && paneIsCollapsed(pane) !== collapsed) {
      settings.toggleSidebar(pane);
    }
  }

  function openPane(pane, defaultTab = '') {
    if (!isPane(pane)) return;
    activePane = pane;
    if (defaultTab && paneForTab(defaultTab) === pane) switchTab(defaultTab);
    if (isMobileViewport()) {
      setMobileDrawer(pane);
      return;
    }
    if (paneIsCollapsed(pane)) setPaneCollapsed(pane, false);
  }

  function togglePane(pane, defaultTab = '') {
    if (!isPane(pane)) return;
    activePane = pane;
    if (defaultTab && paneForTab(defaultTab) === pane) switchTab(defaultTab);
    if (isMobileViewport()) {
      setMobileDrawer(mobileDrawer() === pane ? '' : pane);
      return;
    }
    setPaneCollapsed(pane, !paneIsCollapsed(pane));
  }

  /** 关闭当前移动抽屉；桌面端返回 false，不影响内联折叠。 */
  function closeMobileDrawer() {
    if (!isMobileViewport() || !mobileDrawer()) return false;
    setMobileDrawer('');
    return true;
  }

  function isEditingDraft() {
    try {
      return typeof settings.isEditingDraft === 'function'
        && settings.isEditingDraft() === true;
    } catch {
      return true;
    }
  }

  function handleOutsideClick(event, containerEl) {
    const target = event?.target;
    if (!target) return false;

    let inside = false;
    try {
      inside = Boolean(containerEl && (containerEl === target || containerEl.contains?.(target)));
    } catch {
      inside = false;
    }
    if (inside) return false;
    if (isEditingDraft()) return true;

    if (typeof settings.onCloseDrawer === 'function') settings.onCloseDrawer(activePane);
    return false;
  }

  function bindOutsideClick(listenerTarget, containerResolver) {
    if (!listenerTarget || typeof listenerTarget.addEventListener !== 'function') {
      return () => {};
    }
    const handler = event => {
      const containerEl = typeof containerResolver === 'function'
        ? containerResolver()
        : containerResolver;
      handleOutsideClick(event, containerEl);
    };
    listenerTarget.addEventListener('pointerdown', handler, true);
    listeners.push({ target: listenerTarget, type: 'pointerdown', handler, capture: true });
    return () => {
      listenerTarget.removeEventListener?.('pointerdown', handler, true);
      const index = listeners.findIndex(listener => listener.handler === handler);
      if (index >= 0) listeners.splice(index, 1);
    };
  }

  /** 监听视口变化：移动端自动关闭桌面内联布局锁，桌面端清理抽屉状态。 */
  function bindViewport(listenerTarget) {
    if (!listenerTarget || typeof listenerTarget.addEventListener !== 'function') {
      syncViewport();
      return () => {};
    }
    const handler = () => syncViewport();
    listenerTarget.addEventListener('resize', handler);
    listeners.push({ target: listenerTarget, type: 'resize', handler, capture: false });
    syncViewport();
    return () => {
      listenerTarget.removeEventListener?.('resize', handler);
      const index = listeners.findIndex(listener => listener.handler === handler);
      if (index >= 0) listeners.splice(index, 1);
    };
  }

  function resolveNoteUpdate(notes, noteId, newComment) {
    const updatedAt = Date.now();
    const id = String(noteId ?? '');
    if (!id) return deepToRaw(Array.isArray(notes) ? notes : []);
    return deepToRaw(Array.isArray(notes) ? notes : []).map(note =>
      note && String(note.id ?? '') === id
        ? { ...note, comment: String(newComment ?? ''), updatedAt }
        : note);
  }

  function resolveNoteDelete(notes, noteId) {
    const updatedAt = Date.now();
    const id = String(noteId ?? '');
    if (!id) return deepToRaw(Array.isArray(notes) ? notes : []);
    return deepToRaw(Array.isArray(notes) ? notes : []).map(note =>
      note && String(note.id ?? '') === id
        ? { ...note, isDeleted: true, updatedAt }
        : note);
  }

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    for (const { target, type, handler, capture } of listeners.splice(0)) {
      target.removeEventListener?.(type, handler, capture);
    }
    if (typeof settings.onCleanup === 'function') settings.onCleanup();
  }

  return {
    openPane,
    togglePane,
    switchTab,
    closeMobileDrawer,
    syncViewport,
    bindViewport,
    isMobileViewport,
    handleOutsideClick,
    bindOutsideClick,
    resolveNoteUpdate,
    resolveNoteDelete,
    cleanup,
  };
}

/**
 * In-memory test suite. No DOM, network, or persistent storage is required.
 *
 * @returns {Promise<boolean>}
 */
export async function __testReaderDrawerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reader-drawer] ${message}`);
  };

  const notes = [
    {
      id: 'n2', quote: 'Alpha quote', comment: 'Beta thought', color: 'yellow',
      chapterIndex: 1, startOffset: 20, updatedAt: 100,
    },
    {
      id: 'n1', quote: 'Alpha tombstone', comment: 'Alpha deleted', color: 'yellow',
      chapterIndex: 0, startOffset: 1, updatedAt: 400, isDeleted: true,
    },
    {
      id: 'n3', quote: 'Gamma quote', comment: 'Alpha comment', color: 'blue',
      chapterIndex: 1, startOffset: 10, updatedAt: 200,
    },
    {
      id: 'n4', quote: 'Delta quote', comment: '', color: 'yellow',
      chapterIndex: 0, startOffset: 30, updatedAt: 300,
    },
  ];
  const before = JSON.stringify(notes);

  const combined = filterAndSortNotes(notes, {
    keyword: '  alpha ',
    color: 'yellow',
    hasCommentOnly: true,
    sortMode: 'position',
  });
  assert(combined.length === 1 && combined[0].id === 'n2', 'combined note filters failed');

  const commentsOnly = filterAndSortNotes(notes, { keyword: 'alpha', hasCommentOnly: true });
  assert(commentsOnly.map(note => note.id).join(',') === 'n3,n2',
    'keyword should match quote or comment and exclude tombstones');

  const byPosition = filterAndSortNotes(notes, { sortMode: 'position' });
  assert(byPosition.map(note => note.id).join(',') === 'n4,n3,n2',
    'position ordering failed');

  const timeRows = [
    { id: 'same-a', updatedAt: 200 },
    { id: 'newer', updatedAt: 300 },
    { id: 'same-b', updatedAt: 200 },
  ];
  const byTime = filterAndSortNotes(timeRows, { sortMode: 'time' });
  assert(byTime.map(note => note.id).join(',') === 'newer,same-a,same-b',
    'time ordering or stable tie ordering failed');
  assert(JSON.stringify(notes) === before, 'note filtering mutated its input');

  const toc = [
    {
      label: 'Part A',
      subitems: [
        { label: 'Chapter Alpha', subitems: [{ label: 'Nested Alpha' }] },
        { label: 'Chapter Beta' },
      ],
    },
    { label: 'Part B', children: [{ label: 'Chapter Gamma' }] },
  ];
  const tocBefore = JSON.stringify(toc);
  const matchedToc = filterTocTree(toc, 'alpha');
  assert(matchedToc.length === 1 && matchedToc[0].label === 'Part A',
    'TOC ancestor path was not retained');
  assert(matchedToc[0].subitems.length === 1
    && matchedToc[0].subitems[0].searchMatch === true,
    'TOC direct match was not highlighted');
  assert(matchedToc[0].subitems[0].subitems[0].searchMatch === true,
    'nested TOC match was not retained');
  const fullToc = filterTocTree(toc, '  ');
  assert(fullToc.length === 2 && fullToc[0].subitems.length === 2,
    'empty TOC keyword did not restore the full hierarchy');
  assert(JSON.stringify(toc) === tocBefore, 'TOC filtering mutated its input');

  const tocWarnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => tocWarnings.push(args);
  let deepRoot = { label: 'Deep Root', subitems: [] };
  let deepCursor = deepRoot;
  for (let level = 0; level < 510; level += 1) {
    const child = { label: 'Level ' + level, subitems: [] };
    deepCursor.subitems.push(child);
    deepCursor = child;
  }
  const cyclicToc = { label: 'Cycle Root' };
  cyclicToc.subitems = [cyclicToc];
  let deepMiss;
  let deepClone;
  let flatDeep;
  let cycleClone;
  try {
    deepMiss = filterTocTree([deepRoot], 'not-present');
    deepClone = filterTocTree([deepRoot], '');
    flatDeep = flattenTocTree([deepRoot]);
    cycleClone = filterTocTree([cyclicToc], '');
  } finally {
    console.warn = originalWarn;
  }
  assert(deepMiss.length === 0, '超深目录无命中时应安全截断为空集合');
  assert(deepClone.length === 1, '超深目录全量克隆不应抛出栈溢出');
  assert(flatDeep.length <= 501 && flatDeep.at(-1).depth === 500,
    '展平目录必须在 500 层处截断');
  assert(cycleClone.length === 1, '循环目录引用必须由深度门禁安全截断');
  assert(tocWarnings.some(args => String(args[0]).includes('超过 500')),
    '目录深度截断必须输出 warning');

  const scrolled = [];
  const activeEl = { scrollIntoView: options => scrolled.push(options) };
  const tocContainer = {
    querySelector: selector => selector === '[data-toc-idx="2"]' ? activeEl : null,
    querySelectorAll: () => [],
  };
  assert(scrollActiveTocItem(tocContainer, 2, { prefersReducedMotion: false }), 'active TOC item lookup failed');
  assert(scrolled[0]?.behavior === 'smooth' && scrolled[0]?.block === 'nearest',
    'active TOC scroll options failed');
  assert(!scrollActiveTocItem(null, 2), 'missing TOC container should be defensive');

  let editingDraft = true;
  let closeCount = 0;
  let closedSide = '';
  const tabs = [];
  const controller = createDrawerStateController({
    isEditingDraft: () => editingDraft,
    setTab: (side, tab) => tabs.push(`${side}:${tab}`),
    onCloseDrawer: side => {
      closeCount += 1;
      closedSide = side;
    },
  });
  const containerEl = { contains: () => false };
  controller.switchTab('dict');
  assert(tabs[0] === 'right:dict', 'drawer tab routing failed');
  assert(controller.handleOutsideClick({ target: {} }, containerEl) === true,
    'active note draft did not block outside click');
  assert(closeCount === 0, 'outside click closed while a draft was active');
  editingDraft = false;
  assert(controller.handleOutsideClick({ target: {} }, containerEl) === false,
    'outside click should be allowed when no draft exists');
  assert(closeCount === 1 && closedSide === 'right',
    'outside click did not close the active drawer');
  assert(controller.handleOutsideClick({ target: {} }, { contains: () => true }) === false,
    'inside click should not close the drawer');

  const sourceNotes = [
    { id: 'a', comment: 'old', updatedAt: 1 },
    { id: 'b', comment: 'keep', updatedAt: 2 },
  ];
  const updatedNotes = controller.resolveNoteUpdate(sourceNotes, 'a', 'new');
  const deletedNotes = controller.resolveNoteDelete(sourceNotes, 'a');
  assert(updatedNotes !== sourceNotes && updatedNotes[0] !== sourceNotes[0],
    'note update did not return a fresh snapshot');
  assert(sourceNotes[0].comment === 'old', 'note update mutated the source');
  assert(updatedNotes[0].comment === 'new' && Number.isInteger(updatedNotes[0].updatedAt),
    'note update contract failed');
  assert(deletedNotes[0].isDeleted === true && Number.isInteger(deletedNotes[0].updatedAt),
    'note tombstone contract failed');

  const boundHandlers = new Map();
  const listenerTarget = {
    addEventListener(type, handler) { boundHandlers.set(type, handler); },
    removeEventListener(type, handler) {
      if (boundHandlers.get(type) === handler) boundHandlers.delete(type);
    },
  };
  controller.bindOutsideClick(listenerTarget, () => containerEl);
  assert(boundHandlers.has('pointerdown'), 'outside-click listener was not bound');
  controller.cleanup();
  controller.cleanup();
  assert(!boundHandlers.has('pointerdown'), 'controller cleanup did not unbind listeners');

  let collapsed = true;
  const paneController = createDrawerStateController({
    isPaneCollapsed: () => collapsed,
    setPaneCollapsed: (side, next) => {
      assert(side === 'right', 'drawer state routed to the wrong pane');
      collapsed = next;
    },
  });
  paneController.openPane('right', 'ai');
  assert(collapsed === false, 'openPane did not expand the selected drawer');
  paneController.togglePane('right');
  assert(collapsed === true, 'togglePane did not collapse the active drawer');
  paneController.cleanup();

  assert(
    isMobileReaderViewport(768)
      && isMobileReaderViewport(390)
      && !isMobileReaderViewport(769)
      && !isMobileReaderViewport(Number.NaN),
    'mobile breakpoint must include exactly <= 768px',
  );
  let viewportWidth = 767;
  let mobileDrawer = '';
  let mobileViewport = false;
  let desktopSideEffects = 0;
  const mobileTabs = [];
  const mobileController = createDrawerStateController({
    getViewportWidth: () => viewportWidth,
    getMobileDrawer: () => mobileDrawer,
    setMobileDrawer: side => { mobileDrawer = side; },
    setMobileViewport: mobile => { mobileViewport = mobile; },
    isPaneCollapsed: () => false,
    setPaneCollapsed: () => { desktopSideEffects += 1; },
    setTab: (side, tab) => mobileTabs.push(`${side}:${tab}`),
  });
  const viewportHandlers = new Map();
  const viewportTarget = {
    addEventListener(type, handler) { viewportHandlers.set(type, handler); },
    removeEventListener(type, handler) {
      if (viewportHandlers.get(type) === handler) viewportHandlers.delete(type);
    },
    fire(type) { viewportHandlers.get(type)?.(); },
  };
  mobileController.bindViewport(viewportTarget);
  assert(mobileViewport === true && mobileDrawer === '',
    'initial mobile viewport must keep both drawers closed');
  mobileController.openPane('left', 'toc');
  assert(mobileDrawer === 'left' && mobileTabs.at(-1) === 'left:toc'
    && desktopSideEffects === 0, 'mobile openPane must not touch desktop pane widths');
  mobileController.togglePane('left');
  assert(mobileDrawer === '', 'mobile togglePane on the active side must close it');
  mobileController.openPane('right', 'dict');
  assert(mobileDrawer === 'right' && mobileTabs.at(-1) === 'right:dict',
    'mobile openPane must route the right drawer');
  assert(mobileController.closeMobileDrawer() === true && mobileDrawer === '',
    'mobile close action must clear the active drawer');
  viewportWidth = 1024;
  viewportTarget.fire('resize');
  assert(mobileViewport === false && mobileDrawer === '',
    'desktop resize must clear mobile drawer and lock state');
  viewportWidth = 768;
  viewportTarget.fire('resize');
  assert(mobileViewport === true && mobileDrawer === '',
    'entering mobile must keep drawers closed until explicitly opened');
  mobileController.cleanup();
  assert(!viewportHandlers.has('resize'), 'mobile viewport listener was not cleaned up');

  return true;
}
