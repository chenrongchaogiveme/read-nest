/**
 * @module core/format-utils
 * @description 基础格式化与字符串工具库（Cut 20 剥离自 app.js 顶层纯函数区）：
 * HTML 转义、检索片段渲染、阅读时长/划线时间戳/统计区间格式化。
 *
 * 纯函数模块：零 DOM、零存储、零网络依赖，可被 Node 原生 import 直接驱动自测。
 */

/** HTML 转义，防止笔记原文注入 */
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * 渲染检索片段：先整体转义，再仅还原控制器生成的 `<mark>` 标签。
 *
 * @param {string} snippet BookshelfController 生成的片段
 * @returns {string} 可安全用于 v-html 的字符串
 */
export function renderSnippet(snippet) {
  return escapeHtml(snippet).replaceAll('&lt;mark&gt;', '<mark>').replaceAll('&lt;/mark&gt;', '</mark>');
}

/**
 * 把累计分钟数格式化为精确到秒的多阶时长文案。
 *
 * 先统一换算为整数秒，彻底避免浮点分钟的长尾小数直接进入 UI。
 *
 * @param {number} minutes 分钟数，允许小数
 * @returns {string} `X秒` / `M分S秒` / `H小时M分S秒`
 */
export function formatMinutes(minutes) {
  const totalSeconds = Math.max(0, Math.floor(Number(minutes) * 60 + 1e-7) || 0);
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) return `${hours}小时${mins}分${secs}秒`;
  if (mins > 0) return `${mins}分${secs}秒`;
  return `${secs}秒`;
}

/**
 * 把累计分钟数格式化为阅读器顶栏专用时长 `hh:mm`。
 * 分钟向下取整，避免尚未满一分钟时虚报时长。
 *
 * @param {number} minutes 分钟数
 * @returns {string} 如 "03:25"；超过 99 小时时保留实际位数
 */
export function formatReadingDuration(minutes) {
  const totalMinutes = Math.max(0, Math.floor(Number(minutes) || 0));
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

/** 格式化划线创建时间：yyyy-mm-dd hh:mm。 */
export function formatNoteTimestamp(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 本地日历日期，避免 UTC 转换导致午夜日志跨日。 */
export function calendarDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 计算可包含完整边界日的统计区间与热力图周数。 */
export function readingPeriodRange(period, now = new Date()) {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'ytd') start.setMonth(0, 1);
  else {
    const months = period === 'half' ? 6 : period === 'year' ? 12 : 3;
    const day = start.getDate();
    start.setDate(1);
    start.setMonth(start.getMonth() - months);
    start.setDate(Math.min(day, new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate()));
  }
  const days = Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86400000);
  return { start: start.getTime(), end: end.getTime(), startDate: calendarDate(start), endDate: calendarDate(now), weeks: Math.floor((days + (start.getDay() + 6) % 7) / 7) + 1 };
}

/**
 * 纯内存自测套件：转义、时长截断与时间戳/统计区间格式化。
 *
 * @returns {Promise<boolean>} 全部断言通过时返回 true，任一失败抛出 Error
 */
export async function __testFormatUtilsSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[format-utils] ${message}`);
    return true;
  };

  assert(
    escapeHtml('a<b>&"\'') === 'a&lt;b&gt;&amp;&quot;&#39;',
    'HTML 转义应覆盖 & < > " \' 五类字符',
  );
  assert(escapeHtml(null) === '' && escapeHtml(undefined) === '', '空值转义应得空串');
  assert(
    renderSnippet('<b>x</b><mark>y</mark>') === '&lt;b&gt;x&lt;/b&gt;<mark>y</mark>',
    '片段转义应仅还原 mark 标签',
  );

  assert(formatMinutes(30) === '30分0秒', '不足一小时应展示分秒');
  assert(formatMinutes(90) === '1小时30分0秒', '满一小时应展示时分秒');
  assert(formatMinutes(0.75) === '45秒' && formatMinutes(766.3166666666671) === '12小时46分19秒',
    '分钟应在换算整数秒后消除浮点长尾');
  assert(formatMinutes(undefined) === '0秒' && formatMinutes(-5) === '0秒', '非法与负值应钳制为零');

  assert(formatReadingDuration(0) === '00:00', '阅读时长零值格式');
  assert(formatReadingDuration(59.9) === '00:59', '阅读时长分钟向下取整，不虚报');
  assert(formatReadingDuration(205) === '03:25', '阅读时长 hh:mm 格式');
  assert(formatReadingDuration(6000) === '100:00', '阅读时长超过 99 小时不截断');

  const noteTs = formatNoteTimestamp(new Date(2026, 9, 27, 8, 5).getTime());
  assert(noteTs === '2026-10-27 08:05', '划线时间戳应为 yyyy-mm-dd hh:mm 本地时间');
  assert(formatNoteTimestamp(0) === '' && formatNoteTimestamp('not-a-date') === '', '非法时间戳应返回空串');

  assert(calendarDate(new Date(2026, 0, 5)) === '2026-01-05', '本地日历日期应补零且不走 UTC');

  const ytd = readingPeriodRange('ytd', new Date(2026, 9, 27));
  assert(ytd.startDate === '2026-01-01' && ytd.endDate === '2026-10-27', 'ytd 区间应从年初到今天');
  assert(ytd.end > ytd.start && Number.isInteger(ytd.weeks) && ytd.weeks >= 1, 'ytd 周数应为正整数且区间方向正确');
  const half = readingPeriodRange('half', new Date(2026, 9, 27));
  assert(half.startDate === '2026-04-27', 'half 区间应回退 6 个月且按月历钳制边界日');
  assert(readingPeriodRange('unknown', new Date(2026, 9, 27)).startDate === '2026-07-27', '未知周期应按默认季度回退');

  return true;
}
