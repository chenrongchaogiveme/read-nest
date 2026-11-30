/**
 * @module ui/heatmap-renderer
 * @description 阅读数据看板：近 N 周打卡热力图 + 知识领域投入比。
 *
 * 结构：纯函数计算层（可在 Node / 浏览器直接测试）+ 渲染控制器 `HeatmapRenderer`。
 *
 * 一、网格对齐算法（generateHeatmapGrid）
 * ```
 *  1. 取本地「今天」中午 12:00（规避夏令时导致的跨日偏移）；
 *  2. 以周一为一周之首：weekday = (getDay() + 6) % 7  → 周一=0 … 周日=6；
 *  3. 本周周一 = today - weekday；起点 = 本周周一 - (weeks-1)*7 天；
 *  4. 从起点按「列优先」(每列 7 天，周一在上) 连续生成 weeks*7 个格子；
 *  5. 晚于今天的格子 inRange=false（本周未到的日子），其余 true；
 *  6. 同一天多条日志的分钟数累加，再按阈值映射到 Level 0~4。
 * ```
 * 因此返回数组长度恒为 weeks*7，下标 i 对应 第 floor(i/7) 列、第 i%7 行。
 *
 * 二、阈值：0 → L0；1~15 → L1；16~45 → L2；46~90 → L3；>90 → L4。
 *
 * 三、领域占比（computeCategoryDistribution）
 * 仅统计 `!isDeleted && !isPlaceholder && readMinutes > 0` 的书；
 * 多标签书籍的分钟数平均分摊到各标签（保证百分比之和 ≈ 100%）；无标签归入 Uncategorized。
 *
 * 四、CSS 变量解耦
 * 渲染器只消费 css/themes.css 的 `--heat-l0..l4` 与 `--shelf-*` 主题 Token；
 * 本组件不复制任何主题色定义、不写死颜色或回退色，切换主题仅需切换容器类名。
 * 所有文本均经 textContent / 转义写入，杜绝 XSS。
 */

/** 未分类标签 */
export const UNCATEGORIZED = '未分类 (Uncategorized)';

/** 各级别分钟上限（含）；Level 4 为 >90。 */
export const LEVEL_THRESHOLDS = Object.freeze([0, 15, 45, 90]);

const STYLE_ID = 'heatmap-renderer-style';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 分钟数 → 打卡深度等级。
 * @param {number} minutes
 * @returns {0|1|2|3|4}
 */
export function minutesToLevel(minutes) {
    const m = num(minutes);
    if (m <= 0) return 0;
    if (m <= 15) return 1;
    if (m <= 45) return 2;
    if (m <= 90) return 3;
    return 4;
}

/** 本地日期 → 'YYYY-MM-DD'。 */
function fmtDate(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 生成热力图网格（列优先，周一为首行）。
 * @param {Array<{date:string,readMinutes:number,notesCreated?:number}>} logs 每日阅读日志，允许同日多条
 * @param {number} [weeks=14] 周数
 * @param {Date} [today=new Date()] 基准日（便于测试注入）
 * @returns {Array<{date:string,count:number,level:number,weekday:number,inRange:boolean,notes:number}>}
 *   长度 weeks*7；count 为当日阅读分钟数；weekday 0=周一…6=周日。
 */
export function generateHeatmapGrid(logs, weeks = 14, today = new Date()) {
    const w = Math.max(1, Math.floor(num(weeks)) || 14);
    const byDate = new Map();
    for (const log of Array.isArray(logs) ? logs : []) {
        if (!log || typeof log.date !== 'string') continue;
        const cur = byDate.get(log.date) || { min: 0, notes: 0 };
        cur.min += Math.max(0, num(log.readMinutes));
        cur.notes += Math.max(0, num(log.notesCreated));
        byDate.set(log.date, cur);
    }

    const base = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12);
    const todayStr = fmtDate(base);
    const monday = new Date(base);
    monday.setDate(base.getDate() - ((base.getDay() + 6) % 7));
    const start = new Date(monday);
    start.setDate(monday.getDate() - (w - 1) * 7);

    const cells = [];
    for (let i = 0; i < w * 7; i++) {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        const date = fmtDate(d);
        const rec = byDate.get(date);
        const count = rec ? rec.min : 0;
        cells.push({
            date,
            count,
            level: minutesToLevel(count),
            weekday: i % 7,
            inRange: date <= todayStr, // ISO 字符串可直接字典序比较
            notes: rec ? rec.notes : 0,
        });
    }
    return cells;
}

/**
 * 计算知识领域投入分布（降序，Top 5）。
 * @param {Array<object>} books 图书数组（含墓碑也可）
 * @returns {Array<{tag:string,totalMinutes:number,percentage:number,bookCount:number}>}
 *   percentage 为 0~100，保留 1 位小数；仅统计 readMinutes>0 的真实在读书籍。
 *   Top 5 之外的领域不输出，因此 Top 列表的百分比之和 ≤ 100（以全体总量为分母）。
 */
export function computeCategoryDistribution(books) {
    const map = new Map();
    let total = 0;
    for (const b of Array.isArray(books) ? books : []) {
        if (!b || b.isDeleted === true || b.isPlaceholder === true) continue;
        const minutes = num(b.readMinutes);
        if (minutes <= 0) continue;
        const tags = [...new Set((Array.isArray(b.tags) ? b.tags : [])
            .map((t) => String(t ?? '').trim()).filter(Boolean))];
        const keys = tags.length ? tags : [UNCATEGORIZED];
        const share = minutes / keys.length;
        for (const k of keys) {
            const e = map.get(k) || { tag: k, totalMinutes: 0, bookCount: 0 };
            e.totalMinutes += share;
            e.bookCount += 1;
            map.set(k, e);
        }
        total += minutes;
    }
    if (total <= 0) return [];
    return [...map.values()]
        .sort((a, b) => b.totalMinutes - a.totalMinutes || a.tag.localeCompare(b.tag))
        .slice(0, 5)
        .map((e) => ({
            tag: e.tag,
            totalMinutes: Math.round(e.totalMinutes * 10) / 10,
            percentage: Math.round((e.totalMinutes / total) * 1000) / 10,
            bookCount: e.bookCount,
        }));
}

/* ------------------------------------------------------------------ */
/* 轻量虚拟节点：同一棵树既可转真实 DOM，也可转（已转义的）HTML 字符串   */
/* ------------------------------------------------------------------ */

const h = (tag, attrs = {}, children = []) => ({ tag, attrs, children });
const esc = (s) => String(s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toHtml(n) {
    if (typeof n === 'string') return esc(n);
    const a = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
    return `<${n.tag}${a}>${n.children.map(toHtml).join('')}</${n.tag}>`;
}

function toDom(n) {
    if (typeof n === 'string') return document.createTextNode(n);
    const el = document.createElement(n.tag);
    for (const [k, v] of Object.entries(n.attrs)) el.setAttribute(k, v);
    for (const c of n.children) el.appendChild(toDom(c));
    return el;
}

/** 单格 tooltip 文案，如 "2026-10-17: 阅读 45 分钟，记录 3 条笔记"。 */
function cellTitle(c) {
    return `${c.date}: 阅读 ${c.count} 分钟，记录 ${c.notes} 条笔记`;
}

/** 构造看板虚拟节点树；showDistribution=false 时不渲染右侧领域占比列表。 */
function buildTree(grid, dist, showDistribution = true) {
    const cells = grid.map((c) => h('span', {
        class: `hm-cell hm-l${c.level}${c.inRange ? '' : ' hm-future'}`,
        title: c.inRange ? cellTitle(c) : c.date,
        'data-date': c.date,
    }));
    const rows = dist.length
        ? dist.map((d) => h('li', { class: 'hm-row', title: `${d.tag}: ${d.totalMinutes} 分钟，${d.bookCount} 本` }, [
            h('span', { class: 'hm-tag' }, [d.tag]),
            h('span', { class: 'hm-bar' }, [h('i', { style: `width:${d.percentage}%` })]),
            h('span', { class: 'hm-pct' }, [`${d.percentage}%`]),
        ]))
        : [h('li', { class: 'hm-empty' }, ['暂无阅读数据'])];
    const children = [h('div', { class: 'hm-grid', role: 'img', 'aria-label': '近期阅读热力图' }, cells)];
    if (showDistribution) children.push(h('ul', { class: 'hm-dist' }, rows));
    return h('section', { class: 'hm-board' }, children);
}

const STYLE = `
.hm-board{display:flex;gap:24px;flex-wrap:wrap;color:var(--shelf-text-primary)}
.hm-grid{display:grid;grid-auto-flow:column;grid-template-rows:repeat(7,12px);grid-auto-columns:12px;gap:3px}
.hm-cell{border-radius:2px;background:var(--heat-l0)}
.hm-l1{background:var(--heat-l1)}.hm-l2{background:var(--heat-l2)}
.hm-l3{background:var(--heat-l3)}.hm-l4{background:var(--heat-l4)}
.hm-future{opacity:.25}
.hm-dist{flex:1;min-width:200px;margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:8px;font-size:12px}
.hm-row{display:grid;grid-template-columns:110px 1fr 44px;align-items:center;gap:8px}
.hm-tag{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hm-bar{height:6px;border-radius:3px;background:var(--shelf-border-color);overflow:hidden}
.hm-bar i{display:block;height:100%;background:var(--heat-l3)}
.hm-pct,.hm-empty{color:var(--shelf-text-secondary);text-align:right}
`;

/**
 * 热力图渲染控制器。
 */
export class HeatmapRenderer {
    /**
     * @param {{container?:HTMLElement,theme?:string,weeks?:number,showDistribution?:boolean}} [options]
     *   container 为空时 render 仅返回节点/字符串；theme 如 'shelf-light'，会设置到 container 类名上；
     *   showDistribution=false 时只渲染打卡网格，不重复输出领域占比列表。
     */
    constructor(options = {}) {
        this.container = options.container || null;
        this.theme = options.theme || 'shelf-light';
        this.weeks = options.weeks || 14;
        this.showDistribution = options.showDistribution !== false;
        this._root = null;
        this._applyTheme();
    }

    /** @private 切换容器主题类名。 */
    _applyTheme() {
        const c = this.container;
        if (!c || !c.classList) return;
        [...c.classList].filter((n) => n.startsWith('theme-shelf-')).forEach((n) => c.classList.remove(n));
        c.classList.add(`theme-${this.theme}`);
    }

    /** @private 首次在浏览器中注入一次样式。 */
    _ensureStyle() {
        if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
        const s = document.createElement('style');
        s.id = STYLE_ID;
        s.textContent = STYLE;
        document.head.appendChild(s);
    }

    /**
     * 渲染看板。有 DOM 环境返回 HTMLElement（若有 container 则同时挂载），否则返回 HTML 字符串。
     * @param {Array<object>} logs 每日阅读日志
     * @param {Array<object>} books 图书数组
     * @returns {HTMLElement|string}
     */
    render(logs, books) {
        return this.renderGrid(generateHeatmapGrid(logs, this.weeks), books);
    }

    /**
     * 渲染已由书架视图服务计算完成的网格，避免重复计算日期边界。
     * @param {Array<object>} grid
     * @param {Array<object>} books
     * @returns {HTMLElement|string}
     */
    renderGrid(grid, books) {
        const dist = this.showDistribution ? computeCategoryDistribution(books) : [];
        const tree = buildTree(grid, dist, this.showDistribution);
        if (typeof document === 'undefined') return toHtml(tree);
        this._ensureStyle();
        const next = toDom(tree);
        if (this._root && this._root.parentNode) this._root.replaceWith(next);
        else if (this.container) this.container.appendChild(next);
        this._root = next;
        return next;
    }

    /**
     * 以新数据重绘（等价于 render，丢弃返回值）。
     * @param {Array<object>} logs
     * @param {Array<object>} books
     * @returns {void}
     */
    update(logs, books) {
        this.render(logs, books);
    }

    /**
     * 卸载 DOM 并释放引用。
     * @returns {void}
     */
    destroy() {
        if (this._root && this._root.remove) this._root.remove();
        this._root = null;
        this.container = null;
    }
}

/**
 * 纯内存自测套件。
 * @returns {Promise<boolean>} 全部通过返回 true，否则抛出 Error
 */
export async function __testHeatmapSuite() {
    const assert = (c, m) => { if (!c) throw new Error(`[heatmap] ${m}`); };
    const today = new Date(2026, 9, 17, 9); // 2026-10-17 周六

    // 1. 网格连续性与对齐
    const grid = generateHeatmapGrid([], 14, today);
    assert(grid.length === 98, '应有 98 格');
    assert(grid[0].weekday === 0 && grid[0].date === '2026-07-13', `起点应为周一 2026-07-13，实际 ${grid[0].date}`);
    for (let i = 1; i < grid.length; i++) {
        const gap = (new Date(`${grid[i].date}T12:00`) - new Date(`${grid[i - 1].date}T12:00`)) / 864e5;
        assert(Math.round(gap) === 1, `日期不连续 @${i}`);
        assert(grid[i].weekday === i % 7, `weekday 错位 @${i}`);
    }
    assert(grid.find((c) => c.date === '2026-10-17').inRange, '今天应在范围内');
    assert(grid.find((c) => c.date === '2026-10-18').inRange === false, '明天应 inRange=false');

    // 2. 阈值判定
    const cases = [[0, 0], [1, 1], [15, 1], [16, 2], [45, 2], [46, 3], [90, 3], [91, 4]];
    for (const [m, l] of cases) assert(minutesToLevel(m) === l, `${m} 分钟应为 L${l}`);
    const g2 = generateHeatmapGrid([
        { date: '2026-10-17', readMinutes: 30, notesCreated: 3 },
        { date: '2026-10-17', readMinutes: 20 },
    ], 14, today);
    const hit = g2.find((c) => c.date === '2026-10-17');
    assert(hit.count === 50 && hit.level === 3 && hit.notes === 3, '同日日志应累加');
    assert(cellTitle(hit) === '2026-10-17: 阅读 50 分钟，记录 3 条笔记', 'tooltip 文案');

    // 3. 纯净剔除
    const books = [
        { id: 'a', tags: ['技术'], readMinutes: 60 },
        { id: 'b', tags: ['技术', '历史'], readMinutes: 40 },
        { id: 'c', tags: [], readMinutes: 100 },
        { id: 'z1', tags: ['僵尸'], readMinutes: 0 },
        { id: 'z2', tags: ['占位'], readMinutes: 50, isPlaceholder: true },
        { id: 'z3', tags: ['墓碑'], readMinutes: 50, isDeleted: true },
    ];
    const dist = computeCategoryDistribution(books);
    const tags = dist.map((d) => d.tag);
    assert(!['僵尸', '占位', '墓碑'].some((t) => tags.includes(t)), '零阅读/占位/墓碑不得计入');
    assert(tags.includes(UNCATEGORIZED), '无标签应归入未分类');
    assert(dist[0].totalMinutes >= dist[dist.length - 1].totalMinutes, '应降序');

    // 4. 百分比求和
    const sum = dist.reduce((s, d) => s + d.percentage, 0);
    assert(Math.abs(sum - 100) <= 0.5, `百分比和应≈100，实际 ${sum}`);
    assert(computeCategoryDistribution([{ readMinutes: 0 }]).length === 0, '全零应返回空');

    // 5. 渲染（无 DOM 时为转义字符串）
    const out = new HeatmapRenderer().render([], [{ tags: ['<script>'], readMinutes: 10 }]);
    if (typeof out === 'string') assert(!out.includes('<script>'), '标签须转义');
    const compact = new HeatmapRenderer({ showDistribution: false }).render([], []);
    if (typeof compact === 'string') assert(!compact.includes('hm-dist'), '紧凑模式不得输出领域占比列表');
    return true;
}
