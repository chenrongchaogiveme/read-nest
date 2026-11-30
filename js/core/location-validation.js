/**
 * @module core/location-validation
 * @description
 * 阅读定位索引的统一校验与修复规则。该模块无 DOM、网络或存储依赖，
 * 同时供 FoliateAdapter 和离线数据修复脚本使用，避免两套规则产生偏差。
 */

/** 支持的定位校验模式。 */
export const LOCATION_VALIDATION_MODES = Object.freeze(['lenient', 'strict']);

/**
 * 规范化校验模式。传入值非法时返回 fallback；fallback 本身非法时返回 null。
 * @param {*} value 待校验模式
 * @param {'lenient'|'strict'|null} [fallback='lenient']
 * @returns {'lenient'|'strict'|null}
 */
export function normalizeValidationMode(value, fallback = 'lenient') {
    const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (LOCATION_VALIDATION_MODES.includes(mode)) return mode;
    return LOCATION_VALIDATION_MODES.includes(fallback) ? fallback : null;
}

/**
 * 将章节总数规整为可用于越界判断的正整数；未知或非法时返回 0。
 * @param {*} sectionCount
 * @returns {number}
 */
function normalizeSectionCount(sectionCount) {
    return Number.isSafeInteger(sectionCount) && sectionCount > 0 ? sectionCount : 0;
}

/**
 * 解析可用于阅读定位校验的真实 section 总数。
 *
 * 优先级依次为显式 sectionCount、sections、spine。chapters 是解析器生成的内容
 * 章节列表，EPUB 解析可能跳过空正文 section，因此只有调用方明确声明该书的
 * chapters 与渲染 section 一一对应时才可通过 useChapters 启用。
 *
 * @param {*} book 书籍对象
 * @param {{useChapters?: boolean}} [options]
 * @returns {{count:number, source:string, known:boolean, inferred:boolean}}
 */
export function resolveSectionCount(book, options = {}) {
    if (Number.isSafeInteger(book?.sectionCount) && book.sectionCount > 0) {
        return {
            count: book.sectionCount,
            source: 'book.sectionCount',
            known: true,
            inferred: false,
        };
    }
    if (Array.isArray(book?.sections) && book.sections.length > 0) {
        return {
            count: book.sections.length,
            source: 'book.sections.length',
            known: true,
            inferred: false,
        };
    }
    if (Array.isArray(book?.spine) && book.spine.length > 0) {
        return {
            count: book.spine.length,
            source: 'book.spine.length',
            known: true,
            inferred: false,
        };
    }
    if (options.useChapters === true && Array.isArray(book?.chapters) && book.chapters.length > 0) {
        return {
            count: book.chapters.length,
            source: 'book.chapters.length',
            known: true,
            inferred: true,
        };
    }
    return { count: 0, source: 'unknown', known: false, inferred: false };
}

/**
 * 规范化章节索引。
 *
 * lenient:
 * - 数字字符串会转成安全整数并记录 warning；
 * - 超过已知末章的索引会钳制到末章并记录 warning；
 * - 负数、空值、小数、NaN 等无法安全推断的输入仍返回 null。
 *
 * strict:
 * - 不转换、不钳制；
 * - 所有异常均返回 null 并产生 error 事件。
 *
 * 返回对象中的 index 是可直接交给 renderer 的安全索引；调用方应将 events
 * 写入同一份诊断报告。corrected/clamped 仅表示越界钳制，coerced 表示字符串转换。
 * 函数本身没有日志或状态副作用。
 *
 * @param {*} index 原始章节索引
 * @param {*} sectionCount 已知章节总数；0 表示未知
 * @param {{mode?: 'lenient'|'strict', source?: string, context?: Object}} [options]
 * @returns {{
 *   index: number|null,
 *   originalIndex: *,
 *   sectionCount: number,
 *   mode: 'lenient'|'strict',
 *   valid: boolean,
 *   corrected: boolean,
 *   coerced: boolean,
 *   clamped: boolean,
 *   events: Array<Object>
 * }}
 */
export function normalizeLocationIndex(index, sectionCount, options = {}) {
    const mode = normalizeValidationMode(options.mode, 'lenient');
    const count = normalizeSectionCount(sectionCount);
    const source = typeof options.source === 'string' && options.source
        ? options.source : 'unknown';
    const context = options.context && typeof options.context === 'object'
        ? { ...options.context } : {};
    const events = [];
    const emit = (level, code, message, extra = {}) => {
        events.push({
            level,
            code,
            message,
            source,
            mode,
            ...context,
            originalIndex: index,
            sectionCount: count,
            ...extra,
        });
    };

    let candidate = index;
    let coerced = false;
    if (typeof candidate === 'string') {
        const text = candidate.trim();
        if (/^\d+$/.test(text)) {
            const parsed = Number(text);
            if (mode === 'strict') {
                emit(
                    'error',
                    'INVALID_CHAPTER_INDEX',
                    `严格模式要求 chapterIndex 为整数，实际收到数字字符串 "${text}"`,
                );
                return {
                    index: null, originalIndex: index, sectionCount: count,
                    mode, valid: false, corrected: false, coerced, clamped: false, events,
                };
            }
            if (Number.isSafeInteger(parsed)) {
                candidate = parsed;
                coerced = true;
                emit(
                    'warning',
                    'CHAPTER_INDEX_COERCED',
                    `已将章节索引字符串 "${text}" 转换为整数 ${parsed}`,
                    { correctedIndex: parsed },
                );
            }
        }
    }

    if (!Number.isSafeInteger(candidate) || candidate < 0) {
        emit(
            'error',
            'INVALID_CHAPTER_INDEX',
            `非法的章节索引：${String(index)}；必须是安全非负整数`,
        );
        return {
            index: null, originalIndex: index, sectionCount: count,
            mode, valid: false, corrected: false, coerced, clamped: false, events,
        };
    }

    if (count && candidate >= count) {
        if (mode === 'strict') {
            emit(
                'error',
                'CHAPTER_INDEX_OUT_OF_RANGE',
                `章节索引 ${candidate} 超出范围 [0, ${count - 1}]`,
                { correctedIndex: null },
            );
            return {
                index: null, originalIndex: index, sectionCount: count,
                mode, valid: false, corrected: false, coerced, clamped: false, events,
            };
        }
        const correctedIndex = count - 1;
        emit(
            'warning',
            'CHAPTER_INDEX_CLAMPED',
            `章节索引 ${candidate} 超出范围，已修正为末章索引 ${correctedIndex}`,
            { correctedIndex },
        );
        return {
            index: correctedIndex, originalIndex: index, sectionCount: count,
            mode, valid: true, corrected: true, coerced, clamped: true, events,
        };
    }

    return {
        index: candidate, originalIndex: index, sectionCount: count,
        mode, valid: true, corrected: false, coerced, clamped: false, events,
    };
}
