/**
 * @module core/location-validation-bridge
 * @description
 * 定位校验调试桥（Cut 21 物理剥离自 app.js 顶层「定位校验调试接口」区）。
 *
 * 职责边界：
 * - 只保存「当前活动 Foliate 适配器」这一个引用，不持有阅读状态、不读 DOM；
 * - 引擎适配器生命周期由 setLocationValidationAdapter / clearLocationValidationAdapter
 *   显式注册与注销，PDF 会话与阅读器关闭时必须注销，避免旧会话泄漏；
 * - 对外门面 LOCATION_VALIDATION_API 与剥离前逐字段等价，控制台调试脚本零改动；
 * - 诊断报告下载默认使用安全投影，只有显式 `{ safe: false }` 才进入完整尽力脱敏模式。
 */

/** 当前活动 Foliate 适配器；仅在打开非 PDF 书籍期间存在。 */
let activeLocationValidationAdapter = null;

/**
 * 注册当前活动适配器（传 null / undefined 等价于注销）。
 * @param {Object|null|undefined} adapter 实现了定位校验接口的适配器
 * @returns {Object|null} 注册后的当前适配器
 */
export function setLocationValidationAdapter(adapter) {
  activeLocationValidationAdapter = adapter || null;
  return activeLocationValidationAdapter;
}

/** 注销当前适配器；阅读器关闭或宿主卸载时必须调用。 */
export function clearLocationValidationAdapter() {
  activeLocationValidationAdapter = null;
}

/** @returns {Object|null} 当前适配器（未打开 Foliate 书籍时为 null） */
export function getActiveLocationValidationAdapter() {
  return activeLocationValidationAdapter;
}

/** @returns {boolean} 是否存在可用的定位校验适配器 */
export function hasActiveLocationValidationAdapter() {
  return activeLocationValidationAdapter != null;
}

/**
 * 获取当前可用的 Foliate 适配器。
 * @returns {Object}
 * @throws {Error} code=READER_NOT_OPEN 当前未打开 Foliate 书籍
 */
export function requireActiveLocationValidationAdapter() {
  if (!activeLocationValidationAdapter) {
    const error = new Error('当前未打开 Foliate 书籍，无法访问定位校验报告。');
    error.code = 'READER_NOT_OPEN';
    throw error;
  }
  return activeLocationValidationAdapter;
}

/**
 * 切换当前阅读会话的定位校验模式。
 * @param {'lenient'|'strict'} mode
 * @returns {'lenient'|'strict'}
 */
export function setLocationValidationMode(mode) {
  return requireActiveLocationValidationAdapter().setLocationValidationMode(mode);
}

/** @returns {'lenient'|'strict'} 当前定位校验模式。 */
export function getLocationValidationMode() {
  return requireActiveLocationValidationAdapter().getLocationValidationMode();
}

/**
 * 导出当前阅读会话的定位校验报告；报告为快照，不会随阅读继续变化。
 * @returns {Object}
 */
export function getLocationValidationReport() {
  return requireActiveLocationValidationAdapter().getLocationValidationReport();
}

/** 清空当前阅读会话的定位校验报告；返回清除条数。 */
export function clearLocationValidationReport() {
  return requireActiveLocationValidationAdapter().clearLocationValidationReport();
}

const REPORT_SUMMARY_FIELDS = Object.freeze(['total', 'warnings', 'errors', 'corrections']);
const REPORT_ENTRY_FIELDS = Object.freeze([
  'timestamp', 'mode', 'level', 'code', 'message', 'source', 'bookId', 'noteId',
  'chapterIndex', 'originalIndex', 'correctedIndex', 'sectionCount', 'cfi',
]);
const SAFE_REPORT_ENTRY_FIELDS = Object.freeze([
  'timestamp', 'mode', 'level', 'bookId', 'noteId',
  'chapterIndex', 'originalIndex', 'correctedIndex', 'sectionCount', 'cfi',
]);
const VALID_MODES = new Set(['lenient', 'strict']);
const VALID_LEVELS = new Set(['info', 'warning', 'error']);
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SAFE_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_CFI = /^epubcfi\([A-Za-z0-9!(),.;:/\-]{1,512}\)$/;

/**
 * 对诊断字符串统一脱敏：移除 Windows/Unix 路径、URL userinfo、Bearer Token、
 * query 凭据与 JSON key/value 形式凭据。
 *
 * @param {*} value 原始消息。
 * @returns {string} 脱敏后的单行消息。
 */
function sanitizeDiagnosticString(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    // JSON 键值先于 query 处理，避免 query 占位符被再次替换。
    .replace(
      /(^|[^?&])(["']?)(token|api[_-]?key|secret|password|credential|authorization)(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1$2$3$4[redacted]',
    )
    .replace(/([?&](?:token|api[_-]?key|secret|password|credential|authorization)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\\\\|\/+)[^"'\r\n]*\1/gi, '$1[redacted-path]$1')
    .replace(
      /(?:\\\\(?:[?.]\\(?:UNC[\\/]|[A-Za-z]:[\\/])|(?:[^\\/:*?"<>|\r\n]+[\\/]))|(?:\b[A-Za-z]:[\\/]))(?:[^\\/:*?"<>|\r\n]*[\\/])*[^\\/:*?"<>|\r\n]*?\.[A-Za-z0-9]{1,16}(?=$|[\s"'()\[\]{},;，。；！？])/gi,
      '[redacted-path]',
    )
    .replace(
      /(^|[\s"'=(])(?<!epubcfi\()\/+(?:[^\s"'/]+\/)*[^\s"'/]+(?=$|[\s"'()\[\]{},;，。；！？])/gi,
      '$1[redacted-path]',
    )
    // 无扩展名兜底：中间目录段允许空格（如 "Jane Doe\"），末段也允许空格（如 "My Book"）。
    // 末段边界规则：首段为任意非空白文件名（允许 CJK），其后可接「空格 + 延续词」；
    // 延续词不含空白、路径分隔符、ASCII 标点/引号/括号、全角标点，也不以 CJK 开头。
    // 因此 "My Book" 整段剥离，"My Book 中无法定位" 在 CJK 前收口，后继中文诊断文本保留；
    // 全角括号/冒号与 ASCII 逗号/分号是分隔符，收口并保留其后文本；连字符并入末段。
    // UNC、扩展盘符、设备前缀先于裸盘符处理，避免残留 \\?\ 或 \\.\ 前缀。
    .replace(
      /\\\\(?:[?.]\\(?:UNC[\\/]|[A-Za-z]:[\\/])|(?:[^\\/:*?"<>|\r\n]+[\\/]))(?:[^\\/:*?"<>|\r\n]+[\\/])*[^\s\\/:*?"<>|'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65]+(?: [^\s\\/:*?"<>|'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65\u4e00-\u9fff][^\s\\/:*?"<>|'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65]*)*(?=$|[\s"'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65])/gi,
      '[redacted-path]',
    )
    .replace(
      /\b[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\s\\/:*?"<>|'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65]+(?: [^\s\\/:*?"<>|'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65\u4e00-\u9fff][^\s\\/:*?"<>|'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65]*)*(?=$|[\s"'()\[\]{},;，。；！？\u3000-\u303f\uff01-\uff65])/gi,
      '[redacted-path]',
    )
    .slice(0, 1000);
}

/**
 * 对非白名单格式的字符串执行脱敏；格式合法时原样保留。
 *
 * @param {*} value 原始值。
 * @param {RegExp} pattern 严格结构约束。
 * @returns {string|undefined} 安全字符串。
 */
function sanitizeStructuredString(value, pattern) {
  if (typeof value !== 'string') return undefined;
  if (pattern.test(value)) return value;
  return sanitizeDiagnosticString(value) || undefined;
}

/**
 * 只保留数值/布尔/空值诊断标量；字符串必须走结构化脱敏。
 *
 * @param {*} value 原始值。
 * @returns {number|boolean|null|undefined} 安全标量。
 */
function sanitizeDiagnosticScalar(value) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

/**
 * 将定位校验报告投影为脱敏 JSON 结构。
 *
 * 只保留 mode/generatedAt/summary/entries；summary 只保留四个计数，
 * entries 只保留诊断字段白名单，且消息中的路径与凭据片段会被替换。
 *
 * @param {Object} report 适配器返回的原始报告。
 * @returns {{mode: string, generatedAt: string, summary: Object, entries: Array<Object>}}
 *   独立普通对象；不会透传 Token、凭据、目录句柄、路径或底层错误对象。
 * @throws {TypeError} 报告不是对象。
 */
export function sanitizeLocationValidationReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new TypeError('定位校验报告必须是对象。');
  }

  const summary = {};
  for (const field of REPORT_SUMMARY_FIELDS) {
    const value = report.summary?.[field];
    summary[field] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  const entries = Array.isArray(report.entries)
    ? report.entries
      .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => {
        const output = {};
        for (const field of REPORT_ENTRY_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(entry, field)) continue;
          if (field === 'message') {
            const message = sanitizeDiagnosticString(entry.message);
            if (message) output.message = message;
            continue;
          }
          if (field === 'mode') {
            if (VALID_MODES.has(entry.mode)) output.mode = entry.mode;
            continue;
          }
          if (field === 'level') {
            if (VALID_LEVELS.has(entry.level)) output.level = entry.level;
            continue;
          }
          if (field === 'code' || field === 'source') {
            const text = sanitizeDiagnosticString(entry[field]);
            if (text) output[field] = text;
            continue;
          }
          if (field === 'bookId' || field === 'noteId') {
            const text = sanitizeStructuredString(entry[field], SAFE_IDENTIFIER);
            if (text) output[field] = text;
            continue;
          }
          if (field === 'cfi') {
            const text = sanitizeStructuredString(entry[field], SAFE_CFI);
            if (text) output[field] = text;
            continue;
          }
          if (field === 'timestamp') {
            const text = sanitizeStructuredString(entry[field], ISO_TIMESTAMP);
            if (text) output[field] = text;
            continue;
          }
          const value = sanitizeDiagnosticScalar(entry[field]);
          if (value !== undefined) output[field] = value;
        }
        return output;
      })
    : [];

  return {
    mode: VALID_MODES.has(report.mode) ? report.mode : 'unknown',
    generatedAt: sanitizeStructuredString(report.generatedAt, ISO_TIMESTAMP) ?? '',
    summary,
    entries,
  };
}

/**
 * 将定位校验报告投影为默认安全 JSON 结构。
 *
 * 安全模式只保留 mode/generatedAt/summary/entries；entry 仅保留结构化定位字段，
 * 不包含 code/source/message 等自由文本，也不通过改键名的方式夹带自由文本。
 * 非法 ID、非 ISO 时间戳与非 EPUB CFI 直接丢弃，而不是二次脱敏后保留。
 *
 * @param {Object} report 适配器返回的原始报告。
 * @returns {{mode: string, generatedAt: string, summary: Object, entries: Array<Object>}}
 *   独立普通对象；不会透传错误详情、路径、Token 或其他自由文本。
 * @throws {TypeError} 报告不是对象。
 */
export function buildSafeLocationValidationReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new TypeError('定位校验报告必须是对象。');
  }

  const summary = {};
  for (const field of REPORT_SUMMARY_FIELDS) {
    const value = report.summary?.[field];
    summary[field] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  const entries = Array.isArray(report.entries)
    ? report.entries
      .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
      .map((entry) => {
        const output = {};
        for (const field of SAFE_REPORT_ENTRY_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(entry, field)) continue;
          if (field === 'mode') {
            if (VALID_MODES.has(entry.mode)) output.mode = entry.mode;
            continue;
          }
          if (field === 'level') {
            if (VALID_LEVELS.has(entry.level)) output.level = entry.level;
            continue;
          }
          if (field === 'timestamp') {
            if (typeof entry.timestamp === 'string' && ISO_TIMESTAMP.test(entry.timestamp)) {
              output.timestamp = entry.timestamp;
            }
            continue;
          }
          if (field === 'bookId' || field === 'noteId') {
            if (typeof entry[field] === 'string' && SAFE_IDENTIFIER.test(entry[field])) {
              output[field] = entry[field];
            }
            continue;
          }
          if (field === 'cfi') {
            if (typeof entry.cfi === 'string' && SAFE_CFI.test(entry.cfi)) {
              output.cfi = entry.cfi;
            }
            continue;
          }
          if (entry[field] === null) {
            output[field] = null;
            continue;
          }
          if (typeof entry[field] === 'number' && Number.isFinite(entry[field])) {
            output[field] = entry[field];
          }
        }
        return output;
      })
    : [];

  return {
    mode: VALID_MODES.has(report.mode) ? report.mode : 'unknown',
    generatedAt: typeof report.generatedAt === 'string' && ISO_TIMESTAMP.test(report.generatedAt)
      ? report.generatedAt
      : '',
    summary,
    entries,
  };
}

/**
 * 生成诊断报告的稳定下载文件名。
 *
 * @param {Date} [now] 本地时刻。
 * @returns {string} weread_location_validation_YYYYMMDD_HHmmss.json。
 */
function buildDiagnosticFilename(now = new Date()) {
  const date = [
    String(now.getFullYear()).padStart(4, '0'),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  const time = [
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  return `weread_location_validation_${date}_${time}.json`;
}

/**
 * 归一化诊断下载模式；只有显式布尔 false 才关闭安全模式。
 *
 * @param {*} options 调用方参数。
 * @param {boolean} fallbackSafe 未提供 safe 字段时的默认模式。
 * @returns {{safe: boolean}}
 */
function normalizeReportDownloadOptions(options, fallbackSafe) {
  if (!options || typeof options !== 'object') return { safe: fallbackSafe };
  if (!Object.prototype.hasOwnProperty.call(options, 'safe')) return { safe: fallbackSafe };
  return { safe: options.safe !== false };
}

/**
 * 构造诊断报告脱敏 JSON 下载载荷，不触发 DOM。
 *
 * @param {Object} report 原始报告。
 * @param {Date} [now] 文件名时间。
 * 省略 options 时保持既有完整载荷构造兼容；`{safe:true}` 输出安全投影，
 * `{safe:false}` 输出完整尽力脱敏载荷。真正的下载入口默认安全。
 *
 * @param {{safe?: boolean}} [options] 载荷模式。
 * @returns {{filename: string, json: string, report: Object, safe: boolean}} 下载载荷。
 */
export function buildLocationValidationReportDownload(report, now = new Date(), options = {}) {
  let at = now;
  let modeOptions = options;
  if (now && typeof now === 'object' && !(now instanceof Date)) {
    at = new Date();
    modeOptions = now;
  }
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) at = new Date();
  const { safe } = normalizeReportDownloadOptions(modeOptions, false);
  const projected = safe
    ? buildSafeLocationValidationReport(report)
    : sanitizeLocationValidationReport(report);
  return {
    filename: buildDiagnosticFilename(at),
    json: JSON.stringify(projected, null, 2),
    report: projected,
    safe,
  };
}

/**
 * 导出当前阅读会话的脱敏定位诊断 JSON。
 *
 * 无活动适配器时由 getLocationValidationReport() 抛出 READER_NOT_OPEN，
 * 不会伪造空报告；浏览器缺少 Blob/DOM 下载能力时抛出 DOWNLOAD_UNAVAILABLE。
 * 省略参数或 `{safe:true}` 时只导出结构化安全报告；只有显式 `{safe:false}`
 * 才导出包含 code/source/message 的完整尽力脱敏报告。
 *
 * @param {{safe?: boolean}} [options] 下载模式。
 * @returns {{success: true, filename: string, report: Object, safe: boolean}} 下载结果。
 * @throws {Error} READER_NOT_OPEN 或 DOWNLOAD_UNAVAILABLE。
 */
export function downloadLocationValidationReport(options = {}) {
  const { safe } = normalizeReportDownloadOptions(options, true);
  const built = buildLocationValidationReportDownload(
    getLocationValidationReport(),
    new Date(),
    { safe },
  );
  if (
    typeof Blob === 'undefined'
    || typeof document === 'undefined'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
  ) {
    const error = new Error('当前浏览器不支持诊断报告下载。');
    error.code = 'DOWNLOAD_UNAVAILABLE';
    throw error;
  }

  const blob = new Blob([built.json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = built.filename;
  anchor.setAttribute?.('download', built.filename);
  anchor.style?.setProperty?.('display', 'none');
  document.body?.appendChild?.(anchor);
  anchor.click?.();
  anchor.remove?.();
  URL.revokeObjectURL?.(url);
  return { success: true, filename: built.filename, report: built.report, safe: built.safe };
}

/** 浏览器控制台和模块调用方可共用的稳定调试入口。 */
export const LOCATION_VALIDATION_API = Object.freeze({
  setMode: setLocationValidationMode,
  getMode: getLocationValidationMode,
  getReport: getLocationValidationReport,
  clearReport: clearLocationValidationReport,
  downloadReport: downloadLocationValidationReport,
});

/**
 * 纯内存自测套件：注册/注销生命周期、空引用守卫与门面冻结。
 *
 * @returns {Promise<boolean>} 全部断言通过时返回 true，任一失败抛出 Error
 */
export async function __testLocationValidationBridgeSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error('[location-validation-bridge] ' + message);
    return true;
  };

  clearLocationValidationAdapter();
  assert(hasActiveLocationValidationAdapter() === false, '初始状态不应存在活动适配器');
  assert(getActiveLocationValidationAdapter() === null, '初始状态适配器引用应为 null');

  let thrownOnEmpty = null;
  try {
    requireActiveLocationValidationAdapter();
  } catch (error) {
    thrownOnEmpty = error;
  }
  assert(thrownOnEmpty instanceof Error, '空引用时 require 必须抛错');
  assert(thrownOnEmpty?.code === 'READER_NOT_OPEN', '空引用错误码应为 READER_NOT_OPEN');
  let thrownOnFacade = null;
  try {
    LOCATION_VALIDATION_API.setMode('strict');
  } catch (error) {
    thrownOnFacade = error;
  }
  assert(thrownOnFacade?.code === 'READER_NOT_OPEN', '门面在空引用时应透出同一个 READER_NOT_OPEN 错误');

  const calls = [];
  const fakeAdapter = {
    setLocationValidationMode(mode) { calls.push(['setMode', mode]); return mode; },
    getLocationValidationMode() { calls.push(['getMode']); return 'strict'; },
    getLocationValidationReport() { calls.push(['getReport']); return { summary: { total: 0, errors: 0 }, entries: [] }; },
    clearLocationValidationReport() { calls.push(['clearReport']); return 3; },
  };

  assert(setLocationValidationAdapter(fakeAdapter) === fakeAdapter, '注册应回填当前适配器');
  assert(hasActiveLocationValidationAdapter() === true, '注册后 has 应为 true');
  assert(getActiveLocationValidationAdapter() === fakeAdapter, '注册后 get 应返回同一引用');
  assert(LOCATION_VALIDATION_API.setMode('strict') === 'strict', 'setMode 应透传参数与返回值');
  assert(LOCATION_VALIDATION_API.getMode() === 'strict', 'getMode 应透传适配器返回值');
  assert(LOCATION_VALIDATION_API.getReport().summary.total === 0, 'getReport 应透传报告对象');
  assert(LOCATION_VALIDATION_API.clearReport() === 3, 'clearReport 应透传清除条数');
  assert(calls.map((entry) => entry[0]).join(',') === 'setMode,getMode,getReport,clearReport', '门面调用顺序应与适配器调用一一对应');

  assert(setLocationValidationAdapter(null) === null, '显式传 null 应等价于注销');
  assert(hasActiveLocationValidationAdapter() === false, '传入 null 后 has 应为 false');
  setLocationValidationAdapter(fakeAdapter);
  clearLocationValidationAdapter();
  assert(getActiveLocationValidationAdapter() === null && hasActiveLocationValidationAdapter() === false, '注销后引用与 has 必须复位');

  assert(Object.isFrozen(LOCATION_VALIDATION_API), '门面必须被 Object.freeze 保护');
  assert(
    ['setMode', 'getMode', 'getReport', 'clearReport']
      .every((key) => typeof LOCATION_VALIDATION_API[key] === 'function'),
    '门面方法应齐全',
  );
  try {
    LOCATION_VALIDATION_API.setMode = null;
  } catch { /* 严格模式下冻结对象赋值应抛错，非严格模式静默失败 */ }
  assert(typeof LOCATION_VALIDATION_API.setMode === 'function', '冻结后门面方法不可被替换');

  clearLocationValidationAdapter();
  return true;
}
