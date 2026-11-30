/**
 * @module ui/bookshelf-controller
 * @description 书架首页的交互与数据编排中枢（纯逻辑，零 DOM 依赖）。
 *
 * 职责：
 *  1. 四层梯级排序（Tiered Sorting）：置顶 → 文件夹 → 在读/已读 → 待激活沉底；
 *  2. 全局穿透式检索（书名/作者/标签/笔记正文），搜索态自动拉平文件夹；
 *  3. 文件夹抽屉（仅维护 bookIds 引用，不复制图书实体）；
 *  4. 批量管理（多选集合 + 批量移动/标记/删除的委托）；
 *  5. 微指标统计纯函数。
 *
 * 数据流（状态 → 视图）：
 * ```
 *  books[] ─┐                       ┌─ query 非空 ─→ searchBooks ─→ 拉平 + 四层排序(无文件夹)
 *  folders[]┼─→ filterAndSearch ──→ ┤
 *  query/tag┘                       └─ query 为空 ─→ 标签过滤 ─→ 折叠图书入文件夹 ─→ sortBooks
 * ```
 * 控制器内部状态均为普通属性，可直接包进 Vue 3 `reactive()`；
 * 所有 `sort/filter/stats` 函数为纯函数，不修改入参。
 *
 * 图书数据约定（宽松读取，缺省字段均有兜底）：
 * `{ id, title, author, tags[], notes[], isPinned, pinnedAt, updatedAt,
 *    progress, readingStatus, isPlaceholder, isDeleted }`
 * 笔记：`{ id, text|content (划线), thought|note (想法), isDeleted }`
 */

/** @typedef {{id:string,name:string,bookIds:string[],updatedAt:number}} Folder */
/** @typedef {{by?:'activity'|'progress'|'title',order?:'asc'|'desc',folderBy?:'updated'|'name'}} SortOption */
/** @typedef {{type:'book',tier:number,book:object,match?:object}|{type:'folder',tier:number,folder:Folder,books:object[]}} ShelfEntry */

import { compareTieBreakerKey, compareTimestampWithTieBreaker } from '../utils/sort.js';

export const TIER = Object.freeze({ PINNED: 1, FOLDER: 2, NORMAL: 3, DORMANT: 4 });

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const alive = (x) => x && !x.isDeleted;
const lower = (s) => String(s ?? '').toLowerCase();

/**
 * 判断图书是否属于 Tier 4（待激活沉底）。
 * @param {object} book
 * @returns {boolean}
 */
const isDormant = (book) => book.isPlaceholder === true || book.readingStatus === 'wish';

/**
 * 归一化排序选项（兼容字符串简写）。
 * @param {SortOption|string} [opt]
 * @returns {Required<SortOption>}
 */
function normalizeSort(opt) {
    const o = typeof opt === 'string' ? { by: opt } : opt || {};
    const by = ['activity', 'progress', 'title'].includes(o.by) ? o.by : 'activity';
    return {
        by,
        order: o.order || (by === 'title' ? 'asc' : 'desc'),
        folderBy: o.folderBy === 'name' ? 'name' : 'updated',
    };
}

/** 构造 Tier 3/4 使用的基础比较器。 */
function baseComparator({ by, order }) {
    const dir = order === 'asc' ? 1 : -1;
    return (a, b) => {
        if (by === 'activity') {
            return compareTimestampWithTieBreaker(a, b, 'updatedAt', 'id', dir === -1);
        }
        const r = by === 'title'
            ? String(a.title ?? '').localeCompare(String(b.title ?? ''), 'zh-Hans-CN')
            : num(a.progress) - num(b.progress);
        // D-13：title/progress 平局直接走原生 id 码元仲裁，不再借道时间戳比较器伪造 0 时间戳。
        return r * dir || compareTieBreakerKey(a?.id, b?.id, dir === -1);
    };
}

/**
 * 四层梯级排序，返回书架顶层条目序列。
 * 属于任一文件夹的图书不出现在顶层（仅作为文件夹内容）。
 * 文件夹内部的图书按基础规则排序，其中置顶书仍优先。
 *
 * @param {object[]} books 图书列表（墓碑自动忽略）
 * @param {Folder[]} folders 文件夹列表；传空数组等价于“拉平”
 * @param {SortOption|string} [sortOption]
 * @returns {ShelfEntry[]}
 */
export function sortBooks(books, folders = [], sortOption) {
    const opt = normalizeSort(sortOption);
    const cmp = baseComparator(opt);
    const live = (books || []).filter(alive);
    const byId = new Map(live.map((b) => [b.id, b]));

    const foldered = new Set();
    const folderEntries = [];
    for (const f of folders || []) {
        const inner = [...new Set(f.bookIds || [])].map((id) => byId.get(id)).filter(Boolean);
        inner.forEach((b) => foldered.add(b.id));
        folderEntries.push({ type: 'folder', tier: TIER.FOLDER, folder: f, books: sortInner(inner, cmp) });
    }

    const top = live.filter((b) => !foldered.has(b.id));
    const pinned = top
        .filter((b) => b.isPinned === true)
        .sort((a, b) => compareTimestampWithTieBreaker(
            { id: a.id, pinnedTime: num(a.pinnedAt) || num(a.updatedAt) },
            { id: b.id, pinnedTime: num(b.pinnedAt) || num(b.updatedAt) },
            'pinnedTime', 'id', true));
    const rest = top.filter((b) => b.isPinned !== true);
    const normal = rest.filter((b) => !isDormant(b)).sort(cmp);
    const dormant = rest.filter(isDormant).sort(cmp);

    folderEntries.sort((a, b) =>
        opt.folderBy === 'name'
            ? String(a.folder.name).localeCompare(String(b.folder.name), 'zh-Hans-CN')
                || compareTieBreakerKey(a.folder?.id, b.folder?.id, true)
            : compareTimestampWithTieBreaker(
                { id: a.folder.id, updatedAt: num(a.folder.updatedAt) },
                { id: b.folder.id, updatedAt: num(b.folder.updatedAt) },
                'updatedAt', 'id', true));

    const asBook = (tier) => (book) => ({ type: 'book', tier, book });
    return [
        ...pinned.map(asBook(TIER.PINNED)),
        ...folderEntries,
        ...normal.map(asBook(TIER.NORMAL)),
        ...dormant.map(asBook(TIER.DORMANT)),
    ];
}

/** 文件夹内部排序：置顶优先，其余按基础规则。 */
function sortInner(inner, cmp) {
    return [...inner].sort((a, b) => (b.isPinned === true) - (a.isPinned === true) || cmp(a, b));
}

/**
 * 全局穿透式检索。
 * 匹配维度：书名 / 作者 / 标签（`#标签` 或直接标签名）/ 笔记正文（划线与想法）。
 *
 * @param {object[]} books
 * @param {string} query
 * @param {{currentTag?:string, snippetRadius?:number}} [options]
 * @returns {{book:object, matchedNotesCount:number, snippets:string[], matchedBy:string[]}[]}
 */
export function searchBooks(books, query, options = {}) {
    const raw = String(query ?? '').trim();
    const radius = options.snippetRadius ?? 20;
    const live = (books || []).filter(alive).filter((b) => !options.currentTag || hasTag(b, options.currentTag));
    if (!raw) return live.map((book) => ({ book, matchedNotesCount: 0, snippets: [], matchedBy: [] }));

    const q = lower(raw);
    const tagQ = q.startsWith('#') ? q.slice(1) : q;
    const out = [];
    for (const book of live) {
        const matchedBy = [];
        if (lower(book.title).includes(q)) matchedBy.push('title');
        if (lower(book.author).includes(q)) matchedBy.push('author');
        if (tagQ && (book.tags || []).some((t) => lower(t).includes(tagQ))) matchedBy.push('tag');

        let count = 0;
        const snippets = [];
        // 以 # 开头的查询视为纯标签检索，不穿透笔记
        if (!q.startsWith('#')) {
            for (const n of (book.notes || []).filter(alive)) {
                const hit = [n.text ?? n.content, n.thought ?? n.note].find((s) => lower(s).includes(q));
                if (hit === undefined) continue;
                count++;
                snippets.push(makeSnippet(String(hit), q, radius));
            }
        }
        if (count) matchedBy.push('note');
        if (matchedBy.length) out.push({ book, matchedNotesCount: count, snippets, matchedBy });
    }
    return out;
}

/** 生成带 `<mark>` 高亮的片段（调用方负责在渲染时转义其余文本前先处理）。 */
function makeSnippet(text, q, radius) {
    const i = lower(text).indexOf(q);
    const s = Math.max(0, i - radius);
    const e = Math.min(text.length, i + q.length + radius);
    return `${s > 0 ? '…' : ''}${text.slice(s, i)}<mark>${text.slice(i, i + q.length)}</mark>${text.slice(i + q.length, e)}${e < text.length ? '…' : ''}`;
}

const hasTag = (book, tag) => (book.tags || []).some((t) => lower(t) === lower(tag));

/**
 * 过滤 + 检索 + 排序的一站式管线。
 * - query 非空：拉平文件夹，平铺所有命中书（仍遵循 Tier 1/3/4 排序），附带 `match` 元数据；
 * - query 为空：按标签过滤后恢复文件夹层级（标签激活时隐藏空文件夹）。
 *
 * @param {object[]} books
 * @param {string} query
 * @param {string|null} currentTag
 * @param {Folder[]} folders
 * @param {SortOption|string} [sortOption]
 * @returns {{entries:ShelfEntry[], flattened:boolean}}
 */
export function filterAndSearch(books, query, currentTag, folders = [], sortOption) {
    const searching = String(query ?? '').trim() !== '';
    if (searching) {
        const hits = searchBooks(books, query, { currentTag });
        const matchMap = new Map(hits.map((h) => [h.book.id, h]));
        const entries = sortBooks(hits.map((h) => h.book), [], sortOption).map((e) => ({
            ...e,
            match: matchMap.get(e.book.id),
        }));
        return { entries, flattened: true };
    }
    const filtered = (books || []).filter(alive).filter((b) => !currentTag || hasTag(b, currentTag));
    const ids = new Set(filtered.map((b) => b.id));
    let scoped = folders || [];
    if (currentTag) {
        scoped = scoped
            .map((f) => ({ ...f, bookIds: (f.bookIds || []).filter((id) => ids.has(id)) }))
            .filter((f) => f.bookIds.length);
    }
    return { entries: sortBooks(filtered, scoped, sortOption), flattened: false };
}

/**
 * 微指标统计纯函数。
 * @param {object[]} books
 * @returns {{totalBooks:number,readingCount:number,placeholderCount:number,finishedCount:number,totalNotesCount:number}}
 */
export function computeShelfStats(books) {
    const s = { totalBooks: 0, readingCount: 0, placeholderCount: 0, finishedCount: 0, totalNotesCount: 0 };
    for (const b of (books || []).filter(alive)) {
        s.totalBooks++;
        if (b.isPlaceholder === true) s.placeholderCount++;
        else if (b.readingStatus === 'finished') s.finishedCount++;
        else if (b.readingStatus === 'reading') s.readingCount++;
        s.totalNotesCount += (b.notes || []).filter(alive).length;
    }
    return s;
}

/** 与需求命名一致的别名：`calculateShelfMetrics`。 */
export const calculateShelfMetrics = computeShelfStats;

/**
 * 书架控制器：持有 books/folders/查询/选择等状态，并编排上述纯函数。
 * 变更通过 `onChange` 回调通知持久层与视图（控制器自身不触碰 IndexedDB/DOM）。
 */
export class BookshelfController {
    /**
     * @param {{books?:object[],folders?:Folder[],sort?:SortOption|string,onChange?:(snapshot:{books:object[],folders:Folder[]})=>void,now?:()=>number}} [init]
     */
    constructor({ books = [], folders = [], sort, onChange, now = Date.now } = {}) {
        this.books = books;
        this.folders = folders;
        this.sort = sort;
        this.query = '';
        this.currentTag = null;
        /** @type {Set<string>} */
        this.selectedBookIds = new Set();
        this.onChange = onChange || (() => {});
        this.now = now;
        this._seq = 0;
    }

    /** @returns {{entries:ShelfEntry[], flattened:boolean}} 当前视图 */
    get view() {
        return filterAndSearch(this.books, this.query, this.currentTag, this.folders, this.sort);
    }

    /** @returns {ReturnType<typeof computeShelfStats>} */
    get stats() {
        return computeShelfStats(this.books);
    }

    /** 设置搜索关键字（空串恢复文件夹层级）。 */
    setQuery(q) { this.query = String(q ?? ''); }

    /** 设置标签筛选（null 清除）。 */
    setTag(tag) { this.currentTag = tag || null; }

    _emit() { this.onChange({ books: this.books, folders: this.folders }); }

    _folder(id) {
        const f = this.folders.find((x) => x.id === id);
        if (!f) throw new Error(`文件夹不存在: ${id}`);
        return f;
    }

    // ---------- 文件夹抽屉 ----------

    /**
     * 创建文件夹，可同时放入初始图书。
     * @param {string} name
     * @param {string[]} [bookIds]
     * @returns {Folder}
     */
    createFolder(name, bookIds = []) {
        const title = String(name ?? '').trim();
        if (!title) throw new Error('文件夹名称不能为空');
        const folder = { id: `folder_${this.now().toString(36)}_${++this._seq}`, name: title, bookIds: [], updatedAt: this.now() };
        this.folders.push(folder);
        if (bookIds.length) this.moveToFolder(bookIds, folder.id);
        else this._emit();
        return folder;
    }

    renameFolder(id, name) {
        const f = this._folder(id);
        const title = String(name ?? '').trim();
        if (!title) throw new Error('文件夹名称不能为空');
        f.name = title;
        f.updatedAt = this.now();
        this._emit();
    }

    /** 解散文件夹：图书回到顶层，实体不受影响。 */
    dissolveFolder(id) {
        this._folder(id);
        this.folders = this.folders.filter((f) => f.id !== id);
        this._emit();
    }

    /**
     * 移入文件夹（单本或批量）。一本书同一时刻只属于一个文件夹，会自动从原文件夹移出。
     * @param {string|string[]} bookIds
     * @param {string} folderId
     */
    moveToFolder(bookIds, folderId) {
        const target = this._folder(folderId);
        const ids = [].concat(bookIds).filter((id) => this.books.some((b) => b.id === id && alive(b)));
        const idSet = new Set(ids);
        const t = this.now();
        for (const f of this.folders) {
            const before = f.bookIds.length;
            f.bookIds = f.bookIds.filter((id) => !idSet.has(id));
            if (f.bookIds.length !== before) f.updatedAt = t;
        }
        target.bookIds.push(...idSet);
        target.updatedAt = t;
        this._emit();
    }

    /** 将图书移出其所在文件夹。 */
    removeFromFolder(bookIds) {
        const idSet = new Set([].concat(bookIds));
        const t = this.now();
        for (const f of this.folders) {
            const before = f.bookIds.length;
            f.bookIds = f.bookIds.filter((id) => !idSet.has(id));
            if (f.bookIds.length !== before) f.updatedAt = t;
        }
        this._emit();
    }

    // ---------- 批量管理浮岛 ----------

    toggleSelect(id) {
        if (!this.selectedBookIds.delete(id)) this.selectedBookIds.add(id);
    }

    /** 全选当前视图内的所有可见图书（含文件夹内）。 */
    selectAll() {
        this.selectedBookIds = new Set(this._visibleBookIds());
    }

    /** 反选当前视图内的图书。 */
    invertSelection() {
        const next = new Set();
        for (const id of this._visibleBookIds()) if (!this.selectedBookIds.has(id)) next.add(id);
        this.selectedBookIds = next;
    }

    clearSelection() { this.selectedBookIds = new Set(); }

    _visibleBookIds() {
        const ids = [];
        for (const e of this.view.entries) {
            if (e.type === 'book') ids.push(e.book.id);
            else e.books.forEach((b) => ids.push(b.id));
        }
        return ids;
    }

    /** 批量移动已选图书至文件夹，并清空选择。 */
    batchMoveToFolder(folderId) {
        this.moveToFolder([...this.selectedBookIds], folderId);
        this.clearSelection();
    }

    /** 批量标记阅读状态（如 'finished'），并清空选择。 */
    batchSetStatus(status) {
        const t = this.now();
        for (const b of this.books) {
            if (this.selectedBookIds.has(b.id)) { b.readingStatus = status; b.updatedAt = t; }
        }
        this.clearSelection();
        this._emit();
    }

    /** 批量删除（软删除墓碑，利于云同步），同步清理文件夹引用。 */
    batchDelete() {
        const t = this.now();
        const ids = [...this.selectedBookIds];
        for (const b of this.books) {
            if (this.selectedBookIds.has(b.id)) { b.isDeleted = true; b.updatedAt = t; }
        }
        this.clearSelection();
        this.removeFromFolder(ids);
    }
}

/**
 * 内置自测套件（纯内存）。
 * @returns {Promise<boolean>} 全部通过返回 true
 */
export async function __testBookshelfSuite() {
    const results = [];
    const check = (name, cond) => { results.push(!!cond); if (!cond) console.error(`❌ ${name}`); };
    const mk = (id, extra = {}) => ({ id, title: id, author: '', tags: [], notes: [], updatedAt: 1, progress: 0, readingStatus: 'reading', ...extra });

    const books = [
        mk('read-old', { updatedAt: 10 }),
        mk('read-new', { updatedAt: 50, title: '活着', author: '余华', tags: ['文学'] }),
        mk('pin-a', { isPinned: true, pinnedAt: 5 }),
        mk('pin-b', { isPinned: true, pinnedAt: 9 }),
        mk('ph', { isPlaceholder: true, updatedAt: 100 }),
        mk('wish', { readingStatus: 'wish', updatedAt: 99 }),
        mk('inbox', { updatedAt: 20, notes: [
            { id: 'n1', text: 'The quick brown fox', thought: '', },
            { id: 'n2', text: 'gone fox', isDeleted: true },
            { id: 'n3', text: 'x', thought: '想法里有 FOX 字样' },
        ] }),
        mk('done', { readingStatus: 'finished', updatedAt: 30 }),
        mk('dead', { isDeleted: true }),
    ];
    const folders = [{ id: 'f1', name: 'F', bookIds: ['inbox'], updatedAt: 1 }];

    // 1. 四层排序
    const order = sortBooks(books, folders).map((e) => (e.type === 'folder' ? `F:${e.folder.id}` : e.book.id));
    check('tier order', JSON.stringify(order) === JSON.stringify(
        ['pin-b', 'pin-a', 'F:f1', 'read-new', 'done', 'read-old', 'ph', 'wish']));
    check('title sort keeps tiers', sortBooks(books, [], 'title')[0].book.id === 'pin-a'
        || sortBooks(books, [], 'title')[0].tier === TIER.PINNED);
    check('dormant last', sortBooks(books, [], 'title').slice(-2).every((e) => e.tier === TIER.DORMANT));

    // 2. 穿透笔记搜索
    const hit = searchBooks(books, 'fox').find((h) => h.book.id === 'inbox');
    check('note count excl. tombstone', hit && hit.matchedNotesCount === 2);
    check('snippet highlight', hit && /<mark>fox<\/mark>/i.test(hit.snippets[0]));
    check('author search', searchBooks(books, '余华').length === 1);
    check('tag search #', searchBooks(books, '#文学').length === 1 && searchBooks(books, '文学').length === 1);
    check('tombstone hidden', !searchBooks(books, 'dead').length);

    // 3. 文件夹平铺 / 折叠
    const flat = filterAndSearch(books, 'inbox', null, folders);
    check('flatten on search', flat.flattened && flat.entries.every((e) => e.type === 'book') && flat.entries[0].match.book.id === 'inbox');
    const back = filterAndSearch(books, '', null, folders);
    check('restore folders', !back.flattened && back.entries.some((e) => e.type === 'folder'));

    // 4. 微指标
    const s = computeShelfStats(books);
    check('stats', s.totalBooks === 8 && s.placeholderCount === 1 && s.finishedCount === 1
        && s.readingCount === 5 && s.totalNotesCount === 2);

    // 5. 控制器：文件夹与批量
    let t = 1000;
    const ctl = new BookshelfController({ books: books.map((b) => ({ ...b })), folders: [], now: () => ++t });
    const f = ctl.createFolder('读书会', ['read-old']);
    ctl.moveToFolder(['read-new'], f.id);
    check('folder refs only', f.bookIds.length === 2 && ctl.books.length === books.length);
    const f2 = ctl.createFolder('B', ['read-new']);
    check('single membership', !f.bookIds.includes('read-new') && f2.bookIds.includes('read-new'));
    ctl.selectAll();
    check('selectAll', ctl.selectedBookIds.has('read-old') && !ctl.selectedBookIds.has('dead'));
    ctl.clearSelection();
    ctl.toggleSelect('done');
    ctl.invertSelection();
    check('invert', !ctl.selectedBookIds.has('done') && ctl.selectedBookIds.size > 0);
    ctl.clearSelection();
    ctl.toggleSelect('done'); ctl.batchSetStatus('wish');
    check('batch status', ctl.books.find((b) => b.id === 'done').readingStatus === 'wish' && ctl.selectedBookIds.size === 0);
    ctl.toggleSelect('read-old'); ctl.batchDelete();
    check('batch delete', ctl.books.find((b) => b.id === 'read-old').isDeleted && !f.bookIds.includes('read-old'));
    ctl.dissolveFolder(f2.id);
    check('dissolve', !ctl.folders.some((x) => x.id === f2.id) && ctl.books.some((b) => b.id === 'read-new'));

    // 6. D-09 同毫秒平局 · 破坏性洗牌确定性（xorshift32 可复现）
    const twinStamp = 1730000000000;
    const twinBooks = [
        mk('bk_c', { updatedAt: twinStamp }),
        mk('bk_a', { updatedAt: twinStamp }),
        mk('bk_b', { updatedAt: twinStamp }),
        mk('bk_newer', { updatedAt: twinStamp + 1000 }),
        mk('bk_older', { updatedAt: twinStamp - 1000 }),
    ];
    const twinPinned = [
        mk('bk_c', { isPinned: true, pinnedAt: twinStamp }),
        mk('bk_a', { isPinned: true, pinnedAt: twinStamp }),
        mk('bk_b', { isPinned: true, pinnedAt: twinStamp }),
    ];
    let twinSeed = 0x9e3779b9;
    const shuffleTwins = (list) => {
        const copy = [...list];
        for (let i = copy.length - 1; i > 0; i -= 1) {
            twinSeed ^= twinSeed << 13; twinSeed >>>= 0;
            twinSeed ^= twinSeed >>> 17;
            twinSeed ^= twinSeed << 5; twinSeed >>>= 0;
            const j = twinSeed % (i + 1);
            [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
    };
    for (let round = 0; round < 24; round += 1) {
        const got = sortBooks(shuffleTwins(twinBooks), []).map((e) => e.book.id).join(',');
        check('twin shuffle round ' + round + ' 恒等收敛', got === 'bk_newer,bk_c,bk_b,bk_a,bk_older');
        const gotPinned = sortBooks(shuffleTwins(twinPinned), []).map((e) => e.book.id).join(',');
        check('twin pinned shuffle round ' + round + ' 恒等收敛', gotPinned === 'bk_c,bk_b,bk_a');
    }

    const ok = results.every(Boolean);
    console.log(ok ? `✅ bookshelf-controller: ${results.length} 项断言全部通过` : '❌ bookshelf-controller 自测失败');
    return ok;
}
