/**
 * @module ui/toc-follow
 * @description 目录跟随纯逻辑：把双引擎 relocate 载荷解析为展平目录（state.toc）的条目索引。
 *
 * 病灶背景：handleRelocate 此前对 Foliate 直接使用 section 索引、对 PDF 直接使用
 * 页码-1，两者与展平目录条目索引（data-toc-idx）不属于同一索引空间，导致目录树
 * 无法稳定高亮与跟随。本模块只做索引空间换算，不触碰 DOM 与存储。
 *
 * 数据契约：
 *   - toc：reader-drawer-controller.flattenTocTree 展平产物
 *     [{label, depth, href, pageNumber}]；Foliate 侧 href 为原始书籍 href，
 *     PDF 侧 pageNumber 为 1 起始物理页码（无法解析的 dest 为 null）。
 *   - Foliate location：{index, title, tocHref, percent, cfi}，其中 tocHref
 *     来自适配器 relocate detail.tocItem.href，与 state.toc 的 href 同源。
 */

/**
 * Foliate relocate 载荷 → 展平目录条目索引。
 *
 * 匹配优先级：href+label 双精确 > href 精确（沿用 Foliate 自身取首个匹配目录项的
 * 语义）> label 精确 > null（目录缺失或全部失配时保持现状，禁止错误高亮）。
 *
 * @param {Array<{label?: string, href?: string}>|null} toc 展平目录。
 * @param {{tocHref?: string, title?: string, index?: number}} [location] relocate 载荷。
 * @returns {number|null} 展平目录索引；无法可靠匹配时为 null。
 */
export function resolveFoliateTocIndex(toc, location = {}) {
  if (!Array.isArray(toc) || toc.length === 0) return null;
  const href = String(location?.tocHref ?? '').trim();
  const title = String(location?.title ?? '').trim();

  if (href) {
    const hrefMatches = [];
    for (let index = 0; index < toc.length; index += 1) {
      if (String(toc[index]?.href ?? '').trim() === href) hrefMatches.push(index);
    }
    if (hrefMatches.length) {
      const exact = title
        ? hrefMatches.find(index => String(toc[index]?.label ?? '').trim() === title)
        : undefined;
      return exact ?? hrefMatches[0];
    }
  }

  if (title) {
    const byLabel = toc.findIndex(
      item => String(item?.label ?? '').trim() === title,
    );
    if (byLabel >= 0) return byLabel;
  }

  return null;
}

/**
 * 构建 PDF「页码-目录项」区间倒排索引。
 *
 * 输入为展平目录中带有效 pageNumber 的条目；同一物理页上存在多个目录项
 * （章与小节同页）时保留展平序最靠后的条目（更深、更具体的归属）。
 * 区间按 startPage 升序且首尾相接（endPage = 下一起点 - 1），
 * 供 resolveTocIndexByPage 二分检索。
 *
 * @param {Array<{label?: string, pageNumber?: number|null}>|null} toc 展平目录。
 * @param {number} [totalPages] 文档总页数（1 起始计数），越界目录项将被剔除。
 * @returns {Array<{startPage: number, endPage: number, tocIndex: number, title: string}>}
 */
export function buildTocPageIntervals(toc, totalPages = 0) {
  if (!Array.isArray(toc) || toc.length === 0) return [];
  const maxPage = Number.isFinite(totalPages) && totalPages >= 1
    ? Math.floor(totalPages)
    : null;

  const startByPage = new Map();
  for (let index = 0; index < toc.length; index += 1) {
    const page = Number(toc[index]?.pageNumber);
    if (!Number.isInteger(page) || page < 1) continue;
    if (maxPage !== null && page > maxPage) continue;
    // Map 后写覆盖：同页多目录项时保留展平序最后的条目。
    startByPage.set(page, index);
  }
  if (startByPage.size === 0) return [];

  const starts = [...startByPage.keys()].sort((a, b) => a - b);
  return starts.map((startPage, position) => {
    const nextStart = position + 1 < starts.length
      ? starts[position + 1]
      : (maxPage !== null ? maxPage + 1 : startPage + 1);
    const tocIndex = startByPage.get(startPage);
    return {
      startPage,
      endPage: nextStart - 1,
      tocIndex,
      title: String(toc[tocIndex]?.label ?? ''),
    };
  });
}

/**
 * 按物理页码二分检索所属目录条目索引。
 *
 * @param {Array<{startPage: number, endPage: number, tocIndex: number}>} intervals
 *   buildTocPageIntervals 产物（升序且无区间重叠）。
 * @param {number} page 1 起始物理页码。
 * @returns {number|null} 命中的目录条目索引；落在首个目录起点之前或区间缺失时为 null。
 */
export function resolveTocIndexByPage(intervals, page) {
  if (!Array.isArray(intervals) || intervals.length === 0) return null;
  const target = Math.floor(Number(page));
  if (!Number.isFinite(target)) return null;

  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const interval = intervals[mid];
    if (target < interval.startPage) {
      high = mid - 1;
    } else if (target > interval.endPage) {
      low = mid + 1;
    } else {
      return interval.tocIndex;
    }
  }
  return null;
}

/**
 * 纯内存自测套件（不触碰 DOM / 网络 / 存储）。
 *
 * @returns {Promise<boolean>} 全部通过返回 true，否则抛出断言错误。
 */
export async function __testTocFollowSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[toc-follow] ${message}`);
  };
  const toc = [
    { label: '封面', href: 'cover.xhtml', pageNumber: null },
    { label: '第一章 起点', href: 'ch1.xhtml', pageNumber: 3 },
    { label: '第一节', href: 'ch1.xhtml#s1', pageNumber: 4 },
    { label: '第二章', href: 'ch2.xhtml', pageNumber: 9 },
  ];

  assert(resolveFoliateTocIndex([], { tocHref: 'ch1.xhtml' }) === null,
    '空目录必须返回 null');
  assert(resolveFoliateTocIndex(toc, { tocHref: 'ch1.xhtml#s1', title: '第一节' }) === 2,
    'href+label 双精确应命中子条目');
  assert(resolveFoliateTocIndex(toc, { tocHref: 'ch1.xhtml', title: '第一章 起点' }) === 1,
    'href 精确且 label 匹配应命中章条目');
  assert(resolveFoliateTocIndex(toc, { tocHref: 'ch1.xhtml', title: '别的标题' }) === 1,
    'href 精确但 label 失配时应取首个 href 匹配');
  assert(resolveFoliateTocIndex(toc, { tocHref: '', title: '第二章' }) === 3,
    'href 缺失时按 label 回退匹配');
  assert(resolveFoliateTocIndex(toc, { tocHref: 'missing.xhtml', title: '不存在' }) === null,
    '全部失配必须返回 null 而不是错误索引');

  const intervals = buildTocPageIntervals(toc, 20);
  assert(JSON.stringify(intervals.map(i => [i.startPage, i.endPage, i.tocIndex]))
    === JSON.stringify([[3, 3, 1], [4, 8, 2], [9, 20, 3]]),
  '区间倒排索引应升序且首尾相接');
  const clustered = buildTocPageIntervals([
    { label: '章', pageNumber: 5 },
    { label: '节', pageNumber: 5 },
    { label: '下章', pageNumber: 7 },
  ], 12);
  assert(clustered.length === 2 && clustered[0].tocIndex === 1
    && clustered[0].endPage === 6,
  '同页多目录项应归属展平序最后的条目并延伸到下一起点');
  assert(buildTocPageIntervals(toc.filter(item => item.pageNumber === null), 10).length === 0,
    '无有效页码时必须返回空区间表');
  assert(buildTocPageIntervals([{ label: '越界', pageNumber: 99 }], 10).length === 0,
    '越界页码的目录项必须剔除');

  assert(resolveTocIndexByPage(intervals, 3) === 1, '起点页应命中章条目');
  assert(resolveTocIndexByPage(intervals, 5) === 2, '区间中段应命中所属条目');
  assert(resolveTocIndexByPage(intervals, 20) === 3, '末页应命中最后区间');
  assert(resolveTocIndexByPage(intervals, 2) === null, '首个目录起点之前应为 null');
  assert(resolveTocIndexByPage([], 1) === null && resolveTocIndexByPage(intervals, NaN) === null,
    '空区间表与非法页码必须返回 null');

  return true;
}
