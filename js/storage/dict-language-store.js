/**
 * @module storage/dict-language-store
 * @description
 * 查词目标语种表的校验、FSA 真源读写与 localStorage 缓存。
 *
 * 真源优先级：
 * 1. 已绑定金库且 `config/dict-languages.json` 有效 → 文件为准；
 * 2. 文件缺失 → 使用 localStorage 缓存；
 * 3. 文件损坏 → 保留缓存并返回 `damaged`，绝不清空本地语种；
 * 4. 未绑定金库 → localStorage 既是存储也是缓存。
 *
 * 内置语种始终先合并，自定义语种不得覆盖同 code 的内置元数据。
 */

import {
    DEFAULT_TRANSLATE_TARGET_LANGS,
    STORAGE_KEYS,
} from '../config/constants.js';

/** 语种文件逻辑路径。 */
export const DICT_LANGUAGE_FILE_PATH = Object.freeze(['config', 'dict-languages.json']);

/** 语种文件 schema 版本。 */
export const DICT_LANGUAGE_FILE_VERSION = 1;

/** 语种 code：BCP-47 风格的小写语言码，可选地区后缀。 */
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/u;

/** 控制字符不得进入展示字段。 */
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u;

const MAX_LABEL_LENGTH = 48;
const MAX_PROMPT_NAME_LENGTH = 64;
const MAX_LANGUAGES = 60;

/**
 * 校验并规范化单个语种项。
 *
 * @param {*} value 原始语种项。
 * @returns {{code: string, label: string, promptName: string}|null} 规范化结果。
 */
export function normalizeDictLanguageEntry(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const code = String(value.code ?? '').trim().toLowerCase();
    const label = String(value.label ?? '').trim();
    const promptName = String(value.promptName ?? '').trim();
    if (!LANGUAGE_CODE_PATTERN.test(code)) return null;
    if (!label || label.length > MAX_LABEL_LENGTH) return null;
    if (!promptName || promptName.length > MAX_PROMPT_NAME_LENGTH) return null;
    if (CONTROL_CHARACTER_PATTERN.test(label) || CONTROL_CHARACTER_PATTERN.test(promptName)) {
        return null;
    }
    return { code, label, promptName };
}

/**
 * 校验并去重语种列表；保留首个合法项。
 *
 * @param {*} value 原始列表。
 * @param {{limit?: number}} [options] 数量上限。
 * @returns {Array<{code: string, label: string, promptName: string}>} 规范化列表。
 */
export function normalizeDictLanguageList(value, options = {}) {
    const limit = Number.isSafeInteger(options.limit) && options.limit > 0
        ? options.limit
        : MAX_LANGUAGES;
    const result = [];
    const seen = new Set();
    for (const item of Array.isArray(value) ? value : []) {
        const normalized = normalizeDictLanguageEntry(item);
        if (!normalized || seen.has(normalized.code)) continue;
        seen.add(normalized.code);
        result.push(normalized);
        if (result.length >= limit) break;
    }
    return result;
}

/**
 * 合并内置与自定义语种；内置项优先且同 code 只保留一次。
 *
 * @param {Array<Object>} builtin 内置语种。
 * @param {Array<Object>} custom 自定义语种。
 * @returns {Array<{code: string, label: string, promptName: string}>} 合并结果。
 */
export function mergeLanguages(builtin, custom) {
    return normalizeDictLanguageList([
        ...(Array.isArray(builtin) ? builtin : []),
        ...(Array.isArray(custom) ? custom : []),
    ]);
}

/**
 * 从有效语种表中提取非内置项。
 *
 * @param {Array<Object>} languages 有效语种表。
 * @param {Array<Object>} builtin 内置语种。
 * @returns {Array<Object>} 自定义语种。
 */
export function extractCustomLanguages(languages, builtin = DEFAULT_TRANSLATE_TARGET_LANGS) {
    const builtinCodes = new Set(
        (Array.isArray(builtin) ? builtin : [])
            .map(item => String(item?.code || '').trim().toLowerCase())
            .filter(Boolean),
    );
    return normalizeDictLanguageList(languages)
        .filter(item => !builtinCodes.has(item.code));
}

/**
 * 校验语种文件结构。
 *
 * @param {*} value 文件 JSON。
 * @returns {{version: number, updatedAt: string, languages: Array<Object>}|null} 规范化文件。
 */
export function normalizeDictLanguageFile(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.version !== DICT_LANGUAGE_FILE_VERSION) return null;
    if (!Array.isArray(value.languages)) return null;
    const languages = normalizeDictLanguageList(value.languages);
    if (!languages.length) return null;
    const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : '';
    return {
        version: DICT_LANGUAGE_FILE_VERSION,
        updatedAt,
        languages,
    };
}

function defaultStorage() {
    try {
        return globalThis.localStorage || null;
    } catch {
        return null;
    }
}

/**
 * 创建语种存储门面。
 *
 * @param {{
 *   adapter?: Object|null,
 *   storage?: Storage|null,
 *   builtin?: Array<Object>,
 *   cacheKey?: string,
 * }} [options] 依赖注入。
 * @returns {{
 *   load: function(): Promise<Object>,
 *   save: function(Array<Object>): Promise<Object>,
 *   getCached: function(): Array<Object>,
 * }} 语种存储门面。
 */
export function createDictLanguageStore(options = {}) {
    const adapter = options.adapter || null;
    const storage = options.storage === undefined ? defaultStorage() : options.storage;
    const builtin = normalizeDictLanguageList(
        Array.isArray(options.builtin) ? options.builtin : DEFAULT_TRANSLATE_TARGET_LANGS,
    );
    const cacheKey = typeof options.cacheKey === 'string' && options.cacheKey
        ? options.cacheKey
        : STORAGE_KEYS.DICT_CUSTOM_LANGS;

    function readCache() {
        if (!storage || typeof storage.getItem !== 'function') {
            return { languages: [], damaged: false };
        }
        const raw = storage.getItem(cacheKey);
        if (raw == null || raw === '') return { languages: [], damaged: false };
        try {
            const parsed = JSON.parse(raw);
            return {
                languages: normalizeDictLanguageList(parsed),
                damaged: !Array.isArray(parsed),
            };
        } catch {
            return { languages: [], damaged: true };
        }
    }

    function writeCache(languages) {
        if (!storage || typeof storage.setItem !== 'function') return false;
        try {
            storage.setItem(cacheKey, JSON.stringify(normalizeDictLanguageList(languages)));
            return true;
        } catch {
            return false;
        }
    }

    function combined(custom) {
        return mergeLanguages(builtin, custom);
    }

    async function load() {
        const cache = readCache();
        const cachedLanguages = cache.languages;
        const canReadVault = Boolean(
            adapter
            && typeof adapter.isDirectoryBound === 'function'
            && adapter.isDirectoryBound()
            && typeof adapter.readDictLanguages === 'function',
        );
        if (!canReadVault) {
            return {
                languages: combined(cachedLanguages),
                custom: cachedLanguages,
                source: cachedLanguages.length ? 'cache' : 'builtin',
                cacheDamaged: cache.damaged,
            };
        }

        const result = await adapter.readDictLanguages();
        if (result?.status === 'ok') {
            const file = normalizeDictLanguageFile(result.value);
            if (file) {
                const custom = extractCustomLanguages(file.languages, builtin);
                writeCache(custom);
                return {
                    languages: combined(custom),
                    custom,
                    source: 'vault',
                    cacheDamaged: cache.damaged,
                };
            }
            return {
                languages: combined(cachedLanguages),
                custom: cachedLanguages,
                source: 'damaged',
                cacheDamaged: cache.damaged,
            };
        }
        if (result?.status === 'damaged') {
            return {
                languages: combined(cachedLanguages),
                custom: cachedLanguages,
                source: 'damaged',
                cacheDamaged: cache.damaged,
            };
        }
        if (result?.status === 'error') {
            return {
                languages: combined(cachedLanguages),
                custom: cachedLanguages,
                source: 'error',
                cacheDamaged: cache.damaged,
            };
        }
        return {
            languages: combined(cachedLanguages),
            custom: cachedLanguages,
            source: cachedLanguages.length ? 'cache' : 'builtin',
            cacheDamaged: cache.damaged,
        };
    }

    async function save(languages) {
        const custom = extractCustomLanguages(normalizeDictLanguageList(languages), builtin);
        writeCache(custom);
        const canWriteVault = Boolean(
            adapter
            && typeof adapter.isDirectoryBound === 'function'
            && adapter.isDirectoryBound()
            && typeof adapter.saveDictLanguages === 'function',
        );
        if (!canWriteVault) {
            return { ok: true, source: 'cache', vault: false };
        }
        const payload = {
            version: DICT_LANGUAGE_FILE_VERSION,
            updatedAt: new Date().toISOString(),
            languages: combined(custom),
        };
        const written = await adapter.saveDictLanguages(payload);
        if (!written) {
            return { ok: false, source: 'cache', vault: false, code: 'write-failed' };
        }
        return { ok: true, source: 'vault', vault: true };
    }

    return {
        load,
        save,
        getCached: () => readCache().languages,
    };
}
