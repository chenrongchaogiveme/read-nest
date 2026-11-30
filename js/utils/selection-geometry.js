/**
 * @module utils/selection-geometry
 * @description selection-toolbar 的纯文本区间合并与固定定位几何函数簇。
 *
 * 输入为 Range/选区矩形、章节文本节点或笔记区间与配置；输出为坐标、像素留白或合并结果。
 * 本模块无 DOM 挂载、无网络与持久化副作用；读取 computed style 仅在调用方显式提供时发生，
 * 读取失败返回 null。供 `js/ui/selection-toolbar.js` 静态 import 并同值 re-export。
 */
/** 布局常量（px） */
export const GAP = 10; // 工具条与选区的间距（8~12px 取中）
export const FLIP_THRESHOLD = 50; // 距视口顶部不足该值时翻转到选区下方
export const EDGE_PADDING = 12; // 左右边界夹紧
/** C-04：工具条视口夹紧留白 Token（唯一真源，禁止在函数体内写裸数值）。 */
export const TOOLBAR_VIEWPORT_PADDING = 8;
/** C-04：CSS 侧唯一默认留白 Token 名，生产重定位从工具条 root 的 computed style 读取。 */
export const TOOLBAR_VIEWPORT_PADDING_TOKEN = '--reader-toolbar-viewport-padding';
export const WORD_CARD_GAP = 8;
export const WORD_CARD_FLIP_THRESHOLD = 128;
export const WORD_CARD_FALLBACK_WIDTH = 300;

/**
 * 将 Range 换算为章节文本流中的绝对字符区间。
 *
 * @param {Range} range 浏览器原生 Range
 * @param {Node} [rootContainer] 章节正文根节点；省略时回退到文档 body
 * @returns {{
 *   startOffset:number,
 *   endOffset:number,
 *   text:string,
 *   paragraphText:string,
 *   root:Node,
 *   coordinateSpace:'chapter-text-v1'
 * }|null}
 */
export function getSelectionAbsoluteOffsets(range, rootContainer) {
  try {
    if (!range || range.isCollapsed || range.collapsed) return null;

    const startContainer = range.startContainer;
    const endContainer = range.endContainer;
    const doc = startContainer?.ownerDocument;
    if (!doc || !endContainer || endContainer.ownerDocument !== doc) return null;

    const root = rootContainer || doc.body || doc.documentElement;
    if (!root || !root.contains?.(startContainer) || !root.contains?.(endContainer)) return null;
    if (typeof doc.createTreeWalker !== 'function') return null;

    const walker = doc.createTreeWalker(root, 4);
    const positions = new Map();
    let paragraphText = '';
    let node;

    while ((node = walker.nextNode())) {
      positions.set(node, paragraphText.length);
      paragraphText += node.data;
    }

    const offsetOf = (container, offset) => {
      if (container.nodeType === 3 && positions.has(container)) {
        return positions.get(container) + Math.max(0, Math.min(offset, container.data.length));
      }

      // 元素边界的 offset 是子节点索引，需要投影到章节文本流。
      const boundary = doc.createRange();
      boundary.setStart(container, offset);
      boundary.collapse(true);

      for (const [textNode, start] of positions) {
        const point = doc.createRange();
        point.setStart(textNode, 0);
        point.collapse(true);
        if (boundary.compareBoundaryPoints(0, point) <= 0) return start;
      }

      return paragraphText.length;
    };

    const startOffset = offsetOf(startContainer, range.startOffset);
    const endOffset = offsetOf(endContainer, range.endOffset);
    if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset)
      || startOffset < 0 || endOffset <= startOffset || endOffset > paragraphText.length) {
      return null;
    }

    return {
      startOffset,
      endOffset,
      text: paragraphText.slice(startOffset, endOffset),
      paragraphText,
      root,
      coordinateSpace: 'chapter-text-v1',
    };
  } catch {
    return null;
  }
}

/**
 * 判断一对字符区间端点是否有效。
 * @param {*} startOffset 起点
 * @param {*} endOffset 终点
 * @returns {boolean} 端点均为安全整数且终点大于非负起点时为 true
 */
export function hasValidTextRange(startOffset, endOffset) {
  return Number.isSafeInteger(startOffset)
    && Number.isSafeInteger(endOffset)
    && startOffset >= 0
    && endOffset > startOffset;
}

/**
 * 有序索引集合：Fenwick 树支持 O(log n) 插入、删除、最小值与后继查询。
 * 用于按原始数组下标重放施工前的环形扫描吸收顺序。
 *
 * @param {number} size 索引上限（不含）
 * @returns {{
 *   add:(index:number)=>void,
 *   delete:(index:number)=>void,
 *   min:()=>number,
 *   successor:(afterIndex:number)=>number
 * }}
 */
export function createOrderedIndexSet(size) {
  const tree = new Int32Array(size + 1);
  const present = new Uint8Array(size);
  let highestBit = 1;
  while (highestBit * 2 <= size) highestBit *= 2;

  const prefix = (count) => {
    let sum = 0;
    for (let index = count; index > 0; index -= index & -index) sum += tree[index];
    return sum;
  };
  const kth = (order) => {
    let index = 0;
    let remaining = order;
    for (let bit = highestBit; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next <= size && tree[next] < remaining) {
        index = next;
        remaining -= tree[next];
      }
    }
    return index;
  };

  return {
    add(index) {
      if (present[index]) return;
      present[index] = 1;
      for (let slot = index + 1; slot <= size; slot += slot & -slot) tree[slot] += 1;
    },
    delete(index) {
      if (!present[index]) return;
      present[index] = 0;
      for (let slot = index + 1; slot <= size; slot += slot & -slot) tree[slot] -= 1;
    },
    min() {
      return prefix(size) > 0 ? kth(1) : -1;
    },
    successor(afterIndex) {
      const before = prefix(afterIndex + 1);
      const total = prefix(size);
      return before < total ? kth(before + 1) : -1;
    },
  };
}

/** @param {Object} oldNote @param {Object} newNote @returns {boolean} */
export function isSameTextChapter(oldNote, newNote) {
  if (oldNote.chapterIndex !== newNote.chapterIndex) return false;
  if (oldNote.bookId != null && newNote.bookId != null && oldNote.bookId !== newNote.bookId) return false;
  return !oldNote.coordinateSpace || !newNote.coordinateSpace
    || oldNote.coordinateSpace === newNote.coordinateSpace;
}

/**
 * 合并同一章节中相交的字符区间。
 *
 * 先按起点排序候选区间，再单轮扫描扩展连通分量：A 与 B 相交、B 与 C 相交时
 * A/B/C 一次吞并，复杂度 O(n log n)。严格相交语义保持不变，首尾相邻不合并。
 * 被吞并笔记保留为墓碑，comment 去重后回填到合并笔记，避免正文产生多重高亮 DOM。
 *
 * @param {Array<Object>} existingNotes 既有笔记
 * @param {Object} newNote 新划线笔记
 * @returns {{
 *   mergedNotes:Array<Object>,
 *   affectedPIdx:number|string|null,
 *   absorbedNotes:Array<Object>,
 *   mergedNote:Object
 * }}
 */
export function mergeTextHighlightRanges(existingNotes, newNote) {
  const notes = Array.isArray(existingNotes) ? existingNotes : [];
  if (!newNote) {
    return { mergedNotes: notes.slice(), affectedPIdx: null, absorbedNotes: [], mergedNote: null };
  }
  const newStart = newNote.startOffset;
  const newEnd = newNote.endOffset;
  if (!hasValidTextRange(newStart, newEnd)) {
    return {
      mergedNotes: notes.slice(),
      affectedPIdx: newNote.pIdx ?? null,
      absorbedNotes: [],
      mergedNote: { ...newNote },
    };
  }

  // 每个候选只读取一次区间属性；随后排序与扫描均使用缓存值，避免重复属性访问。
  const candidates = [];
  notes.forEach((old, index) => {
    if (!old || old.isDeleted) return;
    const startOffset = old.startOffset;
    const endOffset = old.endOffset;
    if (!hasValidTextRange(startOffset, endOffset) || !isSameTextChapter(old, newNote)) return;
    candidates.push({
      index,
      pos: candidates.length,
      note: old,
      start: startOffset,
      end: endOffset,
    });
  });

  let start = newStart;
  let end = newEnd;
  const byIndex = new Map(candidates.map((entry) => [entry.index, entry]));
  const byStart = candidates.slice().sort((a, b) => a.start - b.start || a.index - b.index);
  const byEnd = candidates.slice().sort((a, b) => b.end - a.end || a.index - b.index);
  const startReady = new Uint8Array(candidates.length);
  const endReady = new Uint8Array(candidates.length);
  const available = createOrderedIndexSet(notes.length);
  const absorbed = new Set();
  const absorbedOrder = [];

  const markStartReady = (entry) => {
    if (startReady[entry.pos]) return;
    startReady[entry.pos] = 1;
    if (endReady[entry.pos] && !absorbed.has(entry.index)) available.add(entry.index);
  };
  const markEndReady = (entry) => {
    if (endReady[entry.pos]) return;
    endReady[entry.pos] = 1;
    if (startReady[entry.pos] && !absorbed.has(entry.index)) available.add(entry.index);
  };

  let startPointer = 0;
  let endPointer = 0;
  while (startPointer < byStart.length && byStart[startPointer].start < end) {
    markStartReady(byStart[startPointer]);
    startPointer += 1;
  }
  while (endPointer < byEnd.length && byEnd[endPointer].end > start) {
    markEndReady(byEnd[endPointer]);
    endPointer += 1;
  }

  // 环形扫描：每次取当前下标之后最近的可用区间；没有则回绕到最小下标。
  // 该顺序与施工前多轮 notes.forEach 的 Set 插入顺序一致，保证相同起点稳定。
  let pointer = -1;
  for (;;) {
    let nextIndex = available.successor(pointer);
    if (nextIndex < 0) nextIndex = available.min();
    if (nextIndex < 0) break;
    available.delete(nextIndex);
    const entry = byIndex.get(nextIndex);
    absorbed.add(nextIndex);
    absorbedOrder.push(entry);
    start = Math.min(start, entry.start);
    end = Math.max(end, entry.end);
    while (startPointer < byStart.length && byStart[startPointer].start < end) {
      markStartReady(byStart[startPointer]);
      startPointer += 1;
    }
    while (endPointer < byEnd.length && byEnd[endPointer].end > start) {
      markEndReady(byEnd[endPointer]);
      endPointer += 1;
    }
    pointer = nextIndex;
  }

  const absorbedEntries = absorbedOrder.slice().sort((a, b) => a.start - b.start);
  const absorbedNotes = absorbedEntries.map((entry) => entry.note);
  const parts = [...absorbedEntries, { note: newNote, start: newStart, end: newEnd }]
    .sort((a, b) => a.start - b.start);

  let quote = '';
  let cursor = start;
  for (const part of parts) {
    const text = String(part.note.quote || '');
    quote += text.slice(Math.max(0, cursor - part.start));
    cursor = Math.max(cursor, part.end);
  }
  if (typeof newNote.paragraphText === 'string') {
    quote = newNote.paragraphText.slice(start, end);
  }

  const comments = [...new Set(
    [newNote.comment, ...absorbedNotes.map((note) => note.comment)]
      .map((value) => String(value || '').replace(/\r\n?/g, '\n').trim())
      .filter(Boolean),
  )];
  const now = Date.now();
  const mergedNote = {
    ...newNote,
    startOffset: start,
    endOffset: end,
    quote,
    comment: comments.join('\n\n'),
    updatedAt: now,
  };
  delete mergedNote.paragraphText;

  const mergedNotes = notes.map((old, index) =>
    absorbed.has(index) ? { ...old, isDeleted: true, updatedAt: now } : old);
  mergedNotes.push(mergedNote);

  return {
    mergedNotes,
    affectedPIdx: newNote.pIdx ?? null,
    absorbedNotes,
    mergedNote,
  };
}

/** @param {unknown} value @param {number} fallback @returns {number} */
export const finiteOr = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;

/** @param {number} value @param {number} min @param {number} max @returns {number} */
export const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * 将显式参数或已解析 Token 归一化为有限非负像素数。
 * 空值、非数字、负数与 Infinity 一律视为非法并返回 null，由调用方回退默认值。
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function toFinitePadding(value) {
  if (value === null || value === undefined || value === '') return null;
  const padding = Number(value);
  return Number.isFinite(padding) && padding >= 0 ? padding : null;
}

/**
 * 解析 computed style 中的像素值（如 `8px` / `12.5px` / `0px`）。
 * 只接受带 px 单位的非负有限数，非法或空值返回 null。
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function parseCssPixelValue(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))px\s*$/i.exec(value);
  if (!match) return null;
  const pixels = Number(match[1]);
  return Number.isFinite(pixels) && pixels >= 0 ? pixels : null;
}

/**
 * 读取阅读器工具条 root 的视口留白 Token。
 *
 * 读取顺序：显式 `getComputedStyleFn` → root 所属 window → 全局 `getComputedStyle`。
 * 无 DOM、缺少样式引擎、空值或非法 CSS 值时返回 null，调用方必须回退
 * `TOOLBAR_VIEWPORT_PADDING`；本函数不写死任何默认像素值。
 *
 * @param {HTMLElement|null} rootEl 工具条根节点。
 * @param {(el: Element) => CSSStyleDeclaration} [getComputedStyleFn] 测试注入的样式读取器。
 * @returns {number|null} 有限非负像素值，读取失败返回 null。
 */
export function readToolbarViewportPadding(rootEl, getComputedStyleFn) {
  try {
    if (!rootEl) return null;
    let styleOf = typeof getComputedStyleFn === 'function' ? getComputedStyleFn : null;
    if (!styleOf) {
      const view = rootEl.ownerDocument?.defaultView || globalThis.window;
      if (view && typeof view.getComputedStyle === 'function') {
        styleOf = el => view.getComputedStyle(el);
      } else if (typeof globalThis.getComputedStyle === 'function') {
        styleOf = globalThis.getComputedStyle.bind(globalThis);
      }
    }
    if (!styleOf) return null;
    const raw = styleOf(rootEl)?.getPropertyValue?.(TOOLBAR_VIEWPORT_PADDING_TOKEN);
    return parseCssPixelValue(raw);
  } catch {
    return null;
  }
}

/**
 * 计算划词气泡的固定定位坐标。
 *
 * 支持两种调用形态：
 *   - 新接口：computeToolbarPosition(rangeOrRect, hostRect, { size, viewport, safeInsets, gap })
 *   - 旧兼容：computeToolbarPosition(rect, size, viewport)
 *
 * hostRect 是 iframe / PDF 宿主在顶层视口中的偏移区域；Range 自身矩形会先换算为
 * 绝对视口坐标，再执行上下翻转、左右夹紧与安全区域限制。
 *
 * @param {Range|{left:number, top:number, width:number, height:number}} range 选区
 * @param {{left?:number, top?:number, x?:number, y?:number}|{width:number,height:number}} [hostRect]
 * @param {Object} [options] 尺寸、视口、间距与留白配置；`viewportPadding` 为显式参数，
 *   `viewportPaddingToken` 为调用方从 CSS computed style 解析出的 Token 值，
 *   二者都缺省或非法时回退只读常量 `TOOLBAR_VIEWPORT_PADDING`。
 * @returns {{left:number, top:number, placement:'top'|'bottom', maxHeight:number|null}}
 */
export function computeToolbarPosition(range, hostRect = {}, options = {}) {
  const legacy = hostRect
    && Number.isFinite(hostRect.width)
    && Number.isFinite(hostRect.height)
    && options
    && Number.isFinite(options.width)
    && Number.isFinite(options.height)
    && !options.size
    && !options.viewport;

  const source = range?.getBoundingClientRect ? range.getBoundingClientRect() : range;
  const rect = source || {};
  const rectLeft = finiteOr(rect.left ?? rect.x, 0);
  const rectTop = finiteOr(rect.top ?? rect.y, 0);
  const rectWidth = Math.max(0, finiteOr(rect.width, 0));
  const rectHeight = Math.max(0, finiteOr(rect.height, 0));

  const sizeSource = legacy ? hostRect : (options.size || {});
  const viewportSource = legacy ? options : (options.viewport || {});
  const view = !legacy && globalThis.window ? globalThis.window : null;
  const viewport = {
    width: Math.max(0, finiteOr(viewportSource.width ?? viewportSource.innerWidth ?? view?.innerWidth, 1024)),
    height: Math.max(0, finiteOr(viewportSource.height ?? viewportSource.innerHeight ?? view?.innerHeight, 768)),
  };

  // C-04：留白优先级 = 显式 viewportPadding > root computed Token > 只读常量。
  const explicitViewportPadding = toFinitePadding(options.viewportPadding);
  const tokenViewportPadding = toFinitePadding(options.viewportPaddingToken);
  const viewportPadding = explicitViewportPadding ?? tokenViewportPadding ?? TOOLBAR_VIEWPORT_PADDING;
  const rawInsets = (!legacy
    && (explicitViewportPadding ?? options.safeInsets ?? options.safeArea)) ?? viewportPadding;
  const insetValue = (side) => Math.max(0, finiteOr(
    typeof rawInsets === 'number' ? rawInsets : rawInsets?.[side],
    viewportPadding,
  ));
  const safeLeft = clamp(insetValue('left'), 0, viewport.width);
  const safeRight = clamp(viewport.width - insetValue('right'), safeLeft, viewport.width);
  const safeTop = clamp(insetValue('top'), 0, viewport.height);
  const safeBottom = clamp(viewport.height - insetValue('bottom'), safeTop, viewport.height);
  const safeWidth = Math.max(0, safeRight - safeLeft);
  const safeHeight = Math.max(0, safeBottom - safeTop);

  const size = {
    width: clamp(finiteOr(sizeSource.width, 240), 0, safeWidth),
    height: clamp(finiteOr(sizeSource.height, 40), 0, safeHeight),
  };
  const gap = Math.max(0, finiteOr(legacy ? GAP : options.gap, GAP));
  const flipThreshold = Math.max(0, finiteOr(options.flipThreshold, FLIP_THRESHOLD));
  const hostLeft = legacy ? 0 : finiteOr(hostRect?.left ?? hostRect?.x, 0);
  const hostTop = legacy ? 0 : finiteOr(hostRect?.top ?? hostRect?.y, 0);
  const anchorLeft = rectLeft + hostLeft;
  const anchorTop = rectTop + hostTop;
  const anchorBottom = anchorTop + rectHeight;

  const availableAbove = Math.max(0, anchorTop - safeTop - gap);
  const availableBelow = Math.max(0, safeBottom - anchorBottom - gap);
  const canFitAbove = availableAbove >= size.height;
  const canFitBelow = availableBelow >= size.height;

  let placement = 'top';
  if (canFitAbove && canFitBelow) {
    placement = anchorTop - safeTop < flipThreshold && availableBelow > availableAbove ? 'bottom' : 'top';
  } else if (!canFitAbove && canFitBelow) {
    placement = 'bottom';
  } else if (!canFitAbove && !canFitBelow) {
    placement = availableAbove >= availableBelow ? 'top' : 'bottom';
  }

  let maxHeight = null;
  let top;
  if (placement === 'top') {
    top = anchorTop - gap - size.height;
    if (!canFitAbove) {
      top = safeTop;
      maxHeight = availableAbove;
    }
  } else {
    top = anchorBottom + gap;
    if (!canFitBelow) {
      top = safeBottom - size.height;
      maxHeight = availableBelow;
    }
  }

  const centered = anchorLeft + rectWidth / 2 - size.width / 2;
  const left = clamp(centered, safeLeft, safeRight - size.width);
  top = clamp(top, safeTop, safeBottom - size.height);

  return { left, top, placement, maxHeight };
}
