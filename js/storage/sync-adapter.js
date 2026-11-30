/**
 * @module storage/sync-adapter
 * @description
 * WeRead Web 动静分离同步适配器。
 *
 * IndexedDB 保存正文、章节、封面及内嵌图片；GitHub Gist 仅保存经过字段白名单
 * 投影的阅读进度、笔记和用户设置。书籍通过稳定指纹 bk_st_xxxx 关联。
 * 本模块不读取 IndexedDB，不生成书籍指纹，也不上传原始书籍对象。
 *
 * 冲突模型：
 * - 阅读进度：以 progressUpdatedAt 执行 Last-Write-Wins（LWW）。
 * - 同 ID 笔记：以 updatedAt 执行 LWW；同时间戳时墓碑优先。
 * - 不同 ID 划线：同章节、同段落且闭区间相交时求区间并集。
 * - 用户设置：逐字段合并，本地有效值优先。
 *
 * 区间合并是二路启发式合流，不是真正的 three-way merge 或完整 CRDT：
 * 当前协议没有基准版本、区间成员 ID 集合或向量时钟。区间合并采用一个
 * 确定性的代表 ID，因此无法完整表达被合并成员后续的独立删除。
 * 若业务要求严格的分布式删除收敛，应升级协议保存成员 ID / 操作日志。
 *
 * Gist 的 Pull → Merge → Push 也不是服务器原子事务；并发设备仍可能互相覆盖。
 * 本模块串行化同一适配器的同步操作，但不宣称跨设备线性一致。
 *
 * 所有输出均通过白名单投影；API Key、chapters、coverImage 等字段不会进入
 * 同步 JSON。笔记正文属于用户文本，调用方仍应避免主动在其中填写凭据。
 */

import {
    computeSyncContentHash,
    detectSyncFork,
    readSyncLineage,
} from './sync-fingerprint.js';
import { fetchWithRetry, isRetryableHttpStatus, sleepWithSignal } from '../utils/network-retry.js';

/** 当前同步协议版本；遇到未知版本时拒绝写回，避免破坏未来格式。 */
const PROTOCOL_VERSION = 1;

/** 当前快照 schema 版本；缺省按 v1 读取，未来版本明确拒绝。 */
export const SYNC_SCHEMA_VERSION = 1;

/** Gist 内约定的唯一同步文件名称。 */
const SYNC_FILENAME = 'weread_pro_sync_v1.json';

/** 固定 GitHub API 地址；令牌不会发送到 Gist 返回的任意 raw_url。 */
const API_ROOT = 'https://api.github.com';

/** 每个请求的超时，包括响应体读取，不包括调度队列等待。 */
const REQUEST_TIMEOUT_MS = 10_000;

/** 同一驱动实例的请求起点至少间隔一秒，降低突发请求压力。 */
const REQUEST_INTERVAL_MS = 1_000;

/**
 * 同步文件硬上限为 1 MiB。
 * 10–50 KiB 是常规目标而非无限笔记量下的保证；超限明确拒绝，不静默丢笔记。
 */
const MAX_PAYLOAD_BYTES = 1024 * 1024;

/** 缺失同步时间的确定性默认值，纯函数内不读取当前时钟。 */
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';

/**
 * @typedef {Object} SyncPayload
 * @property {number} version 协议版本，当前为 1。
 * @property {string} lastSyncedAt ISO 8601 时间戳。
 * @property {string} deviceId 生成该快照的设备标识。
 * @property {Object} userSettings 白名单用户设置，不包含 API Key。
 * @property {Object<string, BookMeta>} booksMeta 按稳定书籍指纹索引的元数据。
 */

/**
 * @typedef {Object} BookMeta
 * @property {number} currentChapter 当前章节下标。
 * @property {boolean} [currentChapterTrusted] 当前章节是否可信；旧快照缺省时兼容为 true。
 * @property {number} [sectionCount] 已验证的渲染 section 总数；旧快照可缺省。
 * @property {string} readingStatus 阅读状态。
 * @property {number} progressUpdatedAt 进度编辑时间，Unix 毫秒。
 * @property {Array<SyncNote>} notes 笔记与需要继续传播的墓碑。
 */

/**
 * @typedef {Object} SyncNote
 * @property {string} id 笔记主键。
 * @property {number} chapterIndex 章节下标。
 * @property {boolean} [chapterIndexTrusted] 章节下标是否可信；旧快照缺省时兼容为 true。
 * @property {string} chapterTitle 章节标题。
 * @property {number} pIdx 段落下标。
 * @property {number} startOffset 区间起点。
 * @property {number} endOffset 区间终点。
 * @property {string} [cfi] EPUB CFI 坐标。
 * @property {string} quote 划线原文。
 * @property {string} styleType 划线样式。
 * @property {string} [color] 颜色。
 * @property {string} [comment] 想法批注。
 * @property {string|number} createdAt 创建时间。
 * @property {number} updatedAt 编辑或删除时间，Unix 毫秒。
 * @property {boolean} [isDeleted] 删除墓碑；业务展示层应过滤。
 */

/**
 * 判断普通数据对象，避免把 Blob、数组等当成元数据。
 *
 * @param {*} value 待检查值。
 * @returns {boolean} 是否为普通对象。
 */
function isRecord(value) {
    if (value === null || typeof value !== 'object') return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * 校验非负安全整数。
 *
 * @param {*} value 待检查数值。
 * @param {string} field 字段名称。
 * @returns {number} 原数值。
 * @throws {TypeError} 数值不合法。
 */
function integer(value, field) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`${field} 必须是非负安全整数。`);
    }
    return value;
}

/**
 * 校验可选的正安全整数。
 *
 * @param {*} value 待检查数值。
 * @param {string} field 字段名称。
 * @returns {number} 原数值。
 * @throws {TypeError} 数值不合法。
 */
function positiveInteger(value, field) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new TypeError(`${field} 必须是正安全整数。`);
    }
    return value;
}

/**
 * 校验文本，不进行隐式对象字符串化。
 *
 * @param {*} value 待检查文本。
 * @param {string} field 字段名称。
 * @returns {string} 原文本。
 * @throws {TypeError} 不是字符串。
 */
function text(value, field) {
    if (typeof value !== 'string') {
        throw new TypeError(`${field} 必须是字符串。`);
    }
    return value;
}

/**
 * 规范化带明确时区的 ISO 时间，避免无时区字符串在设备间解释不同。
 *
 * @param {*} value ISO 时间。
 * @returns {string} 标准 UTC ISO 时间。
 * @throws {TypeError} 时间格式无效。
 */
function isoTime(value) {
    if (
        typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
        !Number.isFinite(Date.parse(value))
    ) {
        throw new TypeError('时间必须是包含时区的 ISO 8601 字符串。');
    }
    return new Date(value).toISOString();
}

/**
 * 提取允许漫游的偏好设置。
 *
 * @param {*} value 原始设置。
 * @returns {Object} 新建的白名单设置对象。
 * @throws {TypeError} 设置容器无效。
 */
function projectSettings(value = {}) {
    if (!isRecord(value)) throw new TypeError('userSettings 必须是普通对象。');

    const result = {};
    for (const key of ['theme', 'fontFamily', 'layoutMode']) {
        if (typeof value[key] === 'string' && value[key].trim()) {
            result[key] = value[key];
        }
    }

    if (Number.isFinite(value.fontSize) && value.fontSize > 0) {
        result.fontSize = value.fontSize;
    }

    if (isRecord(value.aiConfig)) {
        const aiConfig = {};
        for (const key of ['name', 'model']) {
            if (typeof value.aiConfig[key] === 'string' && value.aiConfig[key].trim()) {
                aiConfig[key] = value.aiConfig[key];
            }
        }

        if (typeof value.aiConfig.baseUrl === 'string') {
            try {
                const url = new URL(value.aiConfig.baseUrl);

                // 不同步 URL 用户信息、查询参数及 fragment，避免常见 URL 内嵌密钥泄露。
                if (
                    ['https:', 'http:'].includes(url.protocol) &&
                    !url.username && !url.password && !url.search && !url.hash
                ) {
                    aiConfig.baseUrl = url.href;
                }
            } catch {
                // 无效配置不是同步失败的理由；只省略该无效字段。
            }
        }

        if (Object.keys(aiConfig).length) result.aiConfig = aiConfig;
    }

    return result;
}

/**
 * 创建笔记白名单副本，不携带任意扩展字段。
 *
 * @param {*} value 原始笔记。
 * @returns {SyncNote} 独立的笔记副本。
 * @throws {TypeError|RangeError} 笔记字段或坐标无效。
 */
function projectNote(value) {
    if (!isRecord(value)) throw new TypeError('笔记必须是普通对象。');

    const id = text(value.id, 'note.id');
    if (!id.trim()) throw new TypeError('note.id 不能为空。');

    const startOffset = integer(value.startOffset, 'startOffset');
    const endOffset = integer(value.endOffset, 'endOffset');
    if (endOffset < startOffset) throw new RangeError('笔记终点不能小于起点。');

    const createdAt = typeof value.createdAt === 'number'
        ? integer(value.createdAt, 'createdAt')
        : isoTime(value.createdAt);

    const note = {
        id,
        chapterIndex: integer(value.chapterIndex, 'chapterIndex'),
        chapterIndexTrusted: true,
        chapterTitle: text(value.chapterTitle, 'chapterTitle'),
        pIdx: integer(value.pIdx, 'pIdx'),
        startOffset,
        endOffset,
        quote: text(value.quote, 'quote'),
        styleType: text(value.styleType, 'styleType'),
        createdAt,
        updatedAt: integer(value.updatedAt, 'updatedAt'),
    };

    for (const key of ['cfi', 'color', 'comment']) {
        if (value[key] !== undefined) note[key] = text(value[key], key);
    }
    if (value.chapterIndexTrusted !== undefined) {
        if (typeof value.chapterIndexTrusted !== 'boolean') {
            throw new TypeError('chapterIndexTrusted 必须是布尔值。');
        }
        note.chapterIndexTrusted = value.chapterIndexTrusted;
    }
    if (value.isDeleted !== undefined) {
        if (typeof value.isDeleted !== 'boolean') {
            throw new TypeError('isDeleted 必须是布尔值。');
        }
        note.isDeleted = value.isDeleted;
    }

    return note;
}

/**
 * 将输入投影为严格白名单协议结构。
 *
 * 未知字段被丢弃，但损坏的主键、笔记或协议版本会明确报错；
 * 不通过静默丢弃笔记掩盖远端数据损坏。
 *
 * @param {*} value 原始 Payload。
 * @returns {SyncPayload} 不引用输入对象的协议快照。
 * @throws {TypeError} 协议版本或数据字段无效。
 */
function projectPayload(value) {
    if (!isRecord(value) || value.version !== PROTOCOL_VERSION) {
        throw new TypeError('不支持的同步协议；当前仅支持 version: 1。');
    }
    const schemaVersion = value.schemaVersion === undefined
        ? SYNC_SCHEMA_VERSION
        : value.schemaVersion;
    if (
        !Number.isSafeInteger(schemaVersion)
        || schemaVersion < 1
        || schemaVersion > SYNC_SCHEMA_VERSION
    ) {
        throw new TypeError(
            `不支持的同步快照 schemaVersion：${String(value.schemaVersion)}；`
            + `当前最高支持 ${SYNC_SCHEMA_VERSION}。`,
        );
    }
    if (!isRecord(value.booksMeta)) {
        throw new TypeError('booksMeta 必须是普通对象。');
    }

    const booksMeta = {};
    for (const id of Object.keys(value.booksMeta).sort()) {
        if (!/^bk_st_[0-9a-f]{8,16}$/.test(id)) {
            throw new TypeError(`无效书籍指纹：${id}`);
        }

        const book = value.booksMeta[id];
        if (!isRecord(book) || !Array.isArray(book.notes)) {
            throw new TypeError(`书籍 ${id} 的元数据无效。`);
        }

        const notes = book.notes.map(projectNote);
        const noteIds = new Set();
        for (const note of notes) {
            if (noteIds.has(note.id)) {
                throw new TypeError(`书籍 ${id} 的笔记 ID 重复：${note.id}`);
            }
            noteIds.add(note.id);
        }

        const projected = {
            currentChapter: integer(book.currentChapter, 'currentChapter'),
            currentChapterTrusted: true,
            readingStatus: text(book.readingStatus, 'readingStatus'),
            progressUpdatedAt: integer(book.progressUpdatedAt, 'progressUpdatedAt'),
            notes,
        };
        if (book.currentChapterTrusted !== undefined) {
            if (typeof book.currentChapterTrusted !== 'boolean') {
                throw new TypeError('currentChapterTrusted 必须是布尔值。');
            }
            projected.currentChapterTrusted = book.currentChapterTrusted;
        }
        if (Object.prototype.hasOwnProperty.call(book, 'sectionCount')) {
            projected.sectionCount = positiveInteger(book.sectionCount, 'sectionCount');
        }
        booksMeta[id] = projected;
    }

    return {
        version: PROTOCOL_VERSION,
        schemaVersion,
        lastSyncedAt: isoTime(value.lastSyncedAt ?? EPOCH_ISO),
        deviceId: text(value.deviceId, 'deviceId'),
        userSettings: projectSettings(value.userSettings),
        booksMeta,
    };
}

/**
 * 使用 UTF-16 字典序比较，避免 localeCompare 随设备语言设置变化。
 *
 * @param {string} a 左值。
 * @param {string} b 右值。
 * @returns {number} -1、0 或 1。
 */
function compareText(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 同 ID 笔记选择胜者；时间相同时墓碑优先，再按规范字段 JSON 确定决胜。
 *
 * @param {SyncNote} a 左侧笔记。
 * @param {SyncNote} b 右侧笔记。
 * @returns {SyncNote} 胜出笔记。
 */
function chooseNote(a, b) {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
    if (Boolean(a.isDeleted) !== Boolean(b.isDeleted)) return a.isDeleted ? a : b;
    if (a.chapterIndexTrusted !== b.chapterIndexTrusted) {
        return a.chapterIndexTrusted ? a : b;
    }
    return compareText(JSON.stringify(a), JSON.stringify(b)) >= 0 ? a : b;
}

/**
 * 较新笔记的索引不可信时，从旧笔记保留可定位坐标，同时继续采用较新的
 * 批注、更新时间与墓碑状态。quote/cfi 必须和章节/区间来自同一侧，避免拼接出
 * 指向错误位置的混合坐标。
 *
 * @param {SyncNote} winner 按时间与墓碑规则选出的笔记。
 * @param {SyncNote} fallback 另一侧笔记。
 * @returns {SyncNote} 可安全输出的笔记。
 */
function preserveTrustedLocation(winner, fallback) {
    if (winner.isDeleted || winner.chapterIndexTrusted !== false || fallback.chapterIndexTrusted === false) {
        return winner;
    }
    const merged = {
        ...winner,
        chapterIndex: fallback.chapterIndex,
        chapterIndexTrusted: true,
        chapterTitle: fallback.chapterTitle,
        pIdx: fallback.pIdx,
        startOffset: fallback.startOffset,
        endOffset: fallback.endOffset,
        quote: fallback.quote,
    };
    if (fallback.cfi === undefined) delete merged.cfi;
    else merged.cfi = fallback.cfi;
    return merged;
}

/**
 * 笔记展示排序：章节、段落、起点、终点、ID。
 *
 * @param {SyncNote} a 左侧笔记。
 * @param {SyncNote} b 右侧笔记。
 * @returns {number} 排序比较结果。
 */
function compareNotes(a, b) {
    return a.chapterIndex - b.chapterIndex ||
        a.pIdx - b.pIdx ||
        a.startOffset - b.startOffset ||
        a.endOffset - b.endOffset ||
        compareText(a.id, b.id);
}

/**
 * 合并一组相交区间。
 *
 * 当前元数据不包含完整段落，不能可靠重建并集 quote 或新的 CFI。
 * 因此保留最新笔记的 quote；区间扩大后移除失效的 CFI，避免错位定位。
 *
 * @param {Array<SyncNote>} group 同一相交连通分量。
 * @returns {SyncNote} 合并后的代表笔记。
 */
function mergeIntervalGroup(group) {
    let winner = group[0];
    for (const note of group.slice(1)) winner = chooseNote(winner, note);

    const result = {
        ...winner,
        id: group.map((note) => note.id).sort()[0],
        startOffset: Math.min(...group.map((note) => note.startOffset)),
        endOffset: Math.max(...group.map((note) => note.endOffset)),
    };

    // 分行保留不同想法；固定排序同时去重，使相同输入集合不受端顺序影响。
    const comments = [...new Set(group.flatMap((note) =>
        (note.comment || '').split('\n').map((line) => line.trim()).filter(Boolean),
    ))].sort();

    if (comments.length) result.comment = comments.join('\n');
    else delete result.comment;

    if (
        result.startOffset !== winner.startOffset ||
        result.endOffset !== winner.endOffset
    ) {
        delete result.cfi;
    }

    return result;
}

/**
 * 执行笔记主键合流、墓碑裁决及闭区间合并。
 *
 * 状态流程：
 *
 * local.notes ----+
 *                 +--> 按 id 做 LWW --> tombstone --> 保留，供后续设备删除
 * remote.notes ---+                 |
 *                                   +--> live --> 坐标排序 --> 区间连通分量
 *
 * [2------8] + [6------12] + [11----15] => [2-------------15]
 *
 * 墓碑仅按同一 ID 生效，不按空间位置删除其他独立笔记。
 * 新编辑时间严格晚于墓碑时允许显式恢复；同时间戳由墓碑胜出。
 *
 * @param {Array<SyncNote>} local 本地笔记。
 * @param {Array<SyncNote>} remote 远端笔记。
 * @returns {Array<SyncNote>} 排序后的合并笔记，包含墓碑。
 */
function mergeNotes(local, remote) {
    const byId = new Map();
    for (const note of [...local, ...remote]) {
        const previous = byId.get(note.id);
        if (!previous) {
            byId.set(note.id, note);
            continue;
        }
        const winner = chooseNote(previous, note);
        const fallback = winner === previous ? note : previous;
        byId.set(note.id, preserveTrustedLocation(winner, fallback));
    }

    const tombstones = [];
    const active = [];
    for (const note of byId.values()) {
        (note.isDeleted ? tombstones : active).push(note);
    }
    active.sort(compareNotes);

    const result = [];
    let group = [];
    let groupEnd = -1;

    for (const note of active) {
        const first = group[0];
        const overlaps = first &&
            first.chapterIndexTrusted !== false &&
            note.chapterIndexTrusted !== false &&
            first.chapterIndex === note.chapterIndex &&
            first.pIdx === note.pIdx &&
            note.startOffset <= groupEnd;

        if (!overlaps && group.length) {
            result.push(mergeIntervalGroup(group));
            group = [];
        }

        group.push(note);
        groupEnd = overlaps ? Math.max(groupEnd, note.endOffset) : note.endOffset;
    }

    if (group.length) result.push(mergeIntervalGroup(group));
    return [...result, ...tombstones].sort(compareNotes);
}

/**
 * 离线合并两个同步快照，不修改输入、不读取时钟、不执行网络或存储操作。
 *
 * 进度时间相同且值不同时，使用固定字段字典序决胜；不将“阅读更远”误认为更新。
 * userSettings 按字段保留本地有效值；deviceId 保留本地设备标识。
 *
 * @param {SyncPayload} localPayload 本地快照。
 * @param {SyncPayload} remotePayload 远端快照。
 * @returns {SyncPayload} 新创建的合并快照。
 * @throws {TypeError|RangeError} 协议或字段无效。
 * @example
 * const merged = mergeConflict(localPayload, remotePayload);
 */
export function mergeConflict(localPayload, remotePayload) {
    const local = projectPayload(localPayload);
    const remote = projectPayload(remotePayload);
    const booksMeta = {};

    const ids = [...new Set([
        ...Object.keys(local.booksMeta),
        ...Object.keys(remote.booksMeta),
    ])].sort();

    for (const id of ids) {
        const a = local.booksMeta[id];
        const b = remote.booksMeta[id];

        if (!a || !b) {
            const only = a || b;
            booksMeta[id] = { ...only, notes: mergeNotes(only.notes, []) };
            continue;
        }

        const progressKey = (book) =>
            JSON.stringify([book.currentChapter, book.readingStatus]);

        const latest = a.progressUpdatedAt !== b.progressUpdatedAt
            ? (a.progressUpdatedAt > b.progressUpdatedAt ? a : b)
            : (compareText(progressKey(a), progressKey(b)) >= 0 ? a : b);
        const latestTrusted = latest.currentChapterTrusted !== false;
        const trustedLocation = latestTrusted
            ? latest
            : (a.currentChapterTrusted !== false ? a : b.currentChapterTrusted !== false ? b : null);
        const location = latestTrusted ? latest : (trustedLocation || latest);

        const sectionCount = a.sectionCount === undefined
            ? b.sectionCount
            : b.sectionCount === undefined || a.sectionCount === b.sectionCount
                ? a.sectionCount
                : undefined;
        const projected = {
            currentChapter: location.currentChapter,
            // 不可信的新进度可以更新时间与阅读状态，但不能覆盖另一端的可信章节位置。
            currentChapterTrusted: location.currentChapterTrusted !== false,
            // 两端声明不一致时无法判断哪一端对应当前 EPUB 版本，宁可省略，
            // 让设备打开书籍后重新探测真实 section 数，而不是静默选一边。
            sectionCount,
            readingStatus: latest.readingStatus,
            progressUpdatedAt: latest.progressUpdatedAt,
            notes: mergeNotes(a.notes, b.notes),
        };
        if (projected.sectionCount === undefined) delete projected.sectionCount;
        booksMeta[id] = projected;
    }

    const userSettings = { ...remote.userSettings, ...local.userSettings };
    if (remote.userSettings.aiConfig || local.userSettings.aiConfig) {
        userSettings.aiConfig = {
            ...remote.userSettings.aiConfig,
            ...local.userSettings.aiConfig,
        };
    }

    return {
        version: PROTOCOL_VERSION,
        schemaVersion: Math.max(local.schemaVersion, remote.schemaVersion),
        lastSyncedAt: Date.parse(local.lastSyncedAt) >= Date.parse(remote.lastSyncedAt)
            ? local.lastSyncedAt
            : remote.lastSyncedAt,
        deviceId: local.deviceId,
        userSettings,
        booksMeta,
    };
}

/**
 * 合并两个同步快照，并在新快照上附加内容哈希与父快照谱系。
 *
 * 与 `mergeConflict()` 的差异：
 * - 保留既有字段级 LWW、墓碑、区间合并与设置合并语义；
 * - 检测到多父分叉时，把双方完整快照写入 `syncConflict.branches`，
 *   并让 `syncLineage.parents` 同时记录两个父分支；
 * - 旧 v1 缺哈希时按原 LWW 读取，并补写可验证谱系；
 * - 不修改输入对象，不读取时钟，不执行网络或存储操作。
 *
 * @param {SyncPayload} localPayload 本地快照。
 * @param {SyncPayload} remotePayload 远端快照。
 * @returns {Promise<SyncPayload>} 带谱系的合并快照。
 * @throws {TypeError|RangeError} 协议或字段无效。
 * @example
 * const merged = await mergeSyncPayloads(localPayload, remotePayload);
 */
export async function mergeSyncPayloads(localPayload, remotePayload) {
    const local = projectPayload(localPayload);
    const remote = projectPayload(remotePayload);
    const localLineage = readSyncLineage(localPayload);
    const remoteLineage = readSyncLineage(remotePayload);
    const localNode = localLineage ? { ...local, syncLineage: localLineage } : local;
    const remoteNode = remoteLineage ? { ...remote, syncLineage: remoteLineage } : remote;
    const fork = await detectSyncFork(localNode, remoteNode);
    const merged = mergeConflict(local, remote);
    const hash = await computeSyncContentHash(merged);

    if (fork.detected) {
        merged.syncConflict = {
            detected: true,
            baseHash: fork.baseHash || null,
            localHash: fork.localHash,
            remoteHash: fork.remoteHash,
            branches: fork.branches,
        };
        merged.syncLineage = {
            hash,
            parentHash: fork.baseHash || null,
            parents: [fork.localHash, fork.remoteHash],
        };
        return merged;
    }

    const parentHash = fork.remoteHash || await computeSyncContentHash(remote);
    merged.syncLineage = { hash, parentHash, parents: [] };
    return merged;
}

/**
 * 暂停网络调度。
 *
 * @param {number} milliseconds 等待毫秒数。
 * @returns {Promise<void>} 等待完成。
 */
function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * 校验 Gist ID，禁止将任意路径拼接进认证请求。
 *
 * @param {string} gistId Gist 标识。
 * @returns {string} 已验证 ID。
 * @throws {TypeError} 格式无效。
 */
function validateGistId(gistId) {
    if (typeof gistId !== 'string' || !/^[0-9a-f]+$/i.test(gistId)) {
        throw new TypeError('gistId 必须是十六进制标识。');
    }
    return gistId;
}

/**
 * 原生 GitHub Gist 驱动。
 *
 * 请求在实例内串行执行，不自动重试写入，避免超时后重复创建 Gist。
 * 403/429 限流触发冷却；冷却期间快速拒绝，调用方可读取 error.retryAt。
 */
export class GistSyncDriver {
    #tail = Promise.resolve();
    #lastStartedAt = 0;
    #blockedUntil = 0;

    /**
     * 执行带调度、超时和限流防护的认证请求。
     *
     * @param {string} token GitHub 令牌，仅用于 Authorization 请求头。
     * @param {string} path 固定 API 根路径下的相对路径。
     * @param {Object} [options] fetch 选项。
     * @returns {Promise<*>} 解析后的 JSON 响应。
     * @throws {Error} 网络、HTTP、超时或限流错误。
     */
    async #request(token, path, options = {}) {
        if (typeof token !== 'string' || !token.trim()) {
            throw new TypeError('GitHub token 不能为空。');
        }

        const run = async () => {
            if (Date.now() < this.#blockedUntil) {
                const error = new Error('GitHub API 正在限流冷却，请稍后重试。');
                error.retryAt = this.#blockedUntil;
                throw error;
            }

            await delay(Math.max(
                0,
                REQUEST_INTERVAL_MS - (Date.now() - this.#lastStartedAt),
            ));
            this.#lastStartedAt = Date.now();

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

            try {
                const requestURL = `${API_ROOT}${path}`;
                const requestInit = {
                    ...options,
                    signal: controller.signal,
                    redirect: 'error',
                    credentials: 'omit',
                    cache: 'no-store',
                    headers: {
                        Accept: 'application/vnd.github+json',
                        Authorization: `Bearer ${token.trim()}`,
                        'X-GitHub-Api-Version': '2022-11-28',
                        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                    },
                };
                const safeGet = !options.method
                    || String(options.method).toUpperCase() === 'GET';
                let firstAttempt = true;
                const response = safeGet
                    ? await fetchWithRetry(async (url, init) => {
                        if (!firstAttempt) {
                            await sleepWithSignal(Math.max(
                                0,
                                REQUEST_INTERVAL_MS - (Date.now() - this.#lastStartedAt),
                            ), init.signal);
                            this.#lastStartedAt = Date.now();
                        }
                        firstAttempt = false;
                        return fetch(url, init);
                    }, requestURL, requestInit, {
                        isRetryableStatus: status => status !== 429 && isRetryableHttpStatus(status),
                    })
                    : await fetch(requestURL, requestInit);

                if (!response.ok) {
                    if (response.status === 403 || response.status === 429) {
                        const retryAfter = response.headers.get('retry-after');
                        const seconds = retryAfter === null ? NaN : Number(retryAfter);
                        const retryDate = retryAfter === null ? NaN : Date.parse(retryAfter);
                        const resetSeconds = Number(response.headers.get('x-ratelimit-reset'));

                        const suggested = Number.isFinite(seconds)
                            ? Date.now() + seconds * 1000
                            : Number.isFinite(retryDate) ? retryDate : 0;

                        // 403 也可能是权限错误；保守冷却一分钟，避免业务重试形成请求风暴。
                        const resetAt = response.headers.get('x-ratelimit-remaining') === '0'
                            ? resetSeconds * 1000 : 0;

                        this.#blockedUntil = Math.max(
                            Date.now() + 60_000,
                            suggested,
                            Number.isFinite(resetAt) ? resetAt : 0,
                        );
                    }

                    const error = new Error(`GitHub API 请求失败：HTTP ${response.status}`);
                    error.status = response.status;
                    if (this.#blockedUntil > Date.now()) error.retryAt = this.#blockedUntil;
                    throw error;
                }

                return await response.json();
            } catch (error) {
                if (controller.signal.aborted) {
                    throw new Error('GitHub 请求超过 10 秒，已中断。');
                }
                throw error;
            } finally {
                clearTimeout(timer);
            }
        };

        const task = this.#tail.then(run);
        this.#tail = task.catch(() => undefined);
        return task;
    }

    /**
     * 读取指定 Gist 的同步文件。
     *
     * @param {string} token GitHub 令牌。
     * @param {string} gistId Gist 标识。
     * @returns {Promise<SyncPayload>} 已验证的同步快照。
     * @throws {Error|TypeError|SyntaxError} 文件缺失、截断、超限或内容无效。
     */
    async #readPayload(token, gistId) {
        const gist = await this.#request(token, `/gists/${validateGistId(gistId)}`);
        const file = gist.files?.[SYNC_FILENAME];

        if (!file || typeof file.content !== 'string') {
            throw new Error(`Gist 缺少 ${SYNC_FILENAME}，拒绝覆盖不相关文件。`);
        }

        // 不携带 token 请求任意 raw_url；截断时明确失败，避免误用残缺 JSON。
        if (file.truncated) throw new Error('Gist 同步文件已被截断，请缩减或迁移数据。');
        if (new TextEncoder().encode(file.content).byteLength > MAX_PAYLOAD_BYTES) {
            throw new RangeError('Gist 同步文件超过 1 MiB 限制。');
        }

        return projectPayload(JSON.parse(file.content));
    }

    /**
     * 验证令牌能否访问 GitHub 用户 API；不保证具备指定 Gist 的写入权限。
     *
     * @param {string} token GitHub 令牌。
     * @returns {Promise<boolean>} 连接与认证成功时为 true，否则为 false。
     * @throws {never} 错误统一转换为 false。
     * @example
     * const connected = await driver.testConnection(token);
     */
    async testConnection(token) {
        try {
            await this.#request(token, '/user');
            return true;
        } catch {
            return false;
        }
    }

    /**
     * 读取已有 Gist，或在未提供 ID 时创建私密 Gist。
     *
     * 不在已有 ID 读取失败时自动新建，避免认证错误导致重复云端仓库。
     * 新建返回 payload: null，表示没有需要与本地合并的历史数据。
     *
     * @param {string} token 具有 Gist 权限的令牌。
     * @param {string} [gistId] 已有 Gist ID；省略时创建。
     * @returns {Promise<{gistId: string, payload: SyncPayload|null}>} Gist 与历史快照。
     * @throws {Error|TypeError} 创建、读取或验证失败。
     * @example
     * const result = await driver.getOrCreateGist(token, savedGistId);
     */
    async getOrCreateGist(token, gistId) {
        if (gistId !== undefined) {
            return { gistId, payload: await this.#readPayload(token, gistId) };
        }

        const empty = {
            version: PROTOCOL_VERSION,
            schemaVersion: SYNC_SCHEMA_VERSION,
            lastSyncedAt: EPOCH_ISO,
            deviceId: '',
            userSettings: {},
            booksMeta: {},
        };

        const gist = await this.#request(token, '/gists', {
            method: 'POST',
            body: JSON.stringify({
                description: 'WeRead Web lightweight sync metadata',
                public: false,
                files: {
                    [SYNC_FILENAME]: { content: JSON.stringify(empty) },
                },
            }),
        });

        return { gistId: validateGistId(gist.id), payload: null };
    }

    /**
     * 上传白名单元数据，不上传原始输入对象及未知字段。
     *
     * @param {string} token GitHub 令牌。
     * @param {string} gistId 目标 Gist ID。
     * @param {SyncPayload} payload 待上传快照。
     * @returns {Promise<{success: boolean, updatedAt: string}>} 服务器确认的更新时间。
     * @throws {Error|TypeError|RangeError} 输入、大小、权限或网络错误。
     * @example
     * await driver.pushToGist(token, gistId, payload);
     */
    async pushToGist(token, gistId, payload) {
        const content = JSON.stringify(projectPayload(payload));
        if (new TextEncoder().encode(content).byteLength > MAX_PAYLOAD_BYTES) {
            throw new RangeError('同步数据超过 1 MiB，请归档笔记或升级同步协议。');
        }

        const gist = await this.#request(token, `/gists/${validateGistId(gistId)}`, {
            method: 'PATCH',
            body: JSON.stringify({
                files: { [SYNC_FILENAME]: { content } },
            }),
        });

        return { success: true, updatedAt: isoTime(gist.updated_at) };
    }

    /**
     * 拉取并验证远端同步快照。
     *
     * @param {string} token GitHub 令牌。
     * @param {string} gistId 目标 Gist ID。
     * @returns {Promise<SyncPayload>} 白名单协议快照。
     * @throws {Error|TypeError|SyntaxError} 读取或验证失败。
     * @example
     * const remote = await driver.pullFromGist(token, gistId);
     */
    async pullFromGist(token, gistId) {
        return this.#readPayload(token, gistId);
    }
}

/** 共享网络驱动，令牌只作为调用参数存在，不写入配置或同步文件。 */
const driver = new GistSyncDriver();

/** 串行化同一页面中的完整同步流水线，避免 Pull/Push 交错。 */
let syncTail = Promise.resolve();

/**
 * 业务层同步外观。
 *
 * @type {{sync: function(string, string, SyncPayload): Promise<SyncPayload>}}
 */
export const syncAdapter = Object.freeze({
    /**
     * 执行 Pull → Merge → Push，并返回实际提交的快照。
     *
     * lastSyncedAt 记录本次快照创建时间；只有 Push 成功后才返回给调用方。
     * 该字段不参与书籍进度或笔记 LWW，避免同步行为冒充用户编辑。
     *
     * @param {string} gistToken GitHub 令牌。
     * @param {string} gistId 已存在的同步 Gist ID。
     * @param {SyncPayload} localPayload 当前本地元数据。
     * @returns {Promise<SyncPayload>} 已成功推送的合并快照。
     * @throws {Error|TypeError|RangeError} 拉取、合并或推送失败。
     * @example
     * const merged = await syncAdapter.sync(token, gistId, localPayload);
     */
    async sync(gistToken, gistId, localPayload) {
        // 入队前复制，避免等待期间业务层修改原对象。
        const local = projectPayload(localPayload);
        const task = syncTail.then(async () => {
            const remote = await driver.pullFromGist(gistToken, gistId);
            const merged = mergeConflict(local, remote);
            merged.lastSyncedAt = new Date().toISOString();

            await driver.pushToGist(gistToken, gistId, merged);
            return merged;
        });

        syncTail = task.catch(() => undefined);
        return task;
    },
});

export default syncAdapter;

/**
 * 纯内存自测，不联网、不读取 IndexedDB、不写入全局测试数据。
 *
 * @returns {Promise<boolean>} 全部断言通过时为 true。
 * @throws {never} 测试异常捕获后返回 false。
 * @example
 * const passed = await __testSyncAdapterSuite();
 */
export async function __testSyncAdapterSuite() {
    const bookId = 'bk_st_a1b2c3d4';

    /**
     * 构造独立测试笔记。
     *
     * @param {Object} [overrides] 字段覆盖。
     * @returns {SyncNote} 测试笔记。
     */
    function note(overrides = {}) {
        return {
            id: 'note-a',
            chapterIndex: 0,
            chapterTitle: '第一章',
            pIdx: 0,
            startOffset: 0,
            endOffset: 4,
            quote: '测试原文',
            styleType: 'underline',
            createdAt: 1,
            updatedAt: 10,
            ...overrides,
        };
    }

    /**
     * 构造独立测试快照。
     *
     * @param {Array<SyncNote>} notes 测试笔记。
     * @param {number} [timestamp] 进度时间。
     * @param {number} [chapter] 当前章节。
     * @param {number} [sectionCount] 已验证的渲染 section 总数。
     * @returns {SyncPayload} 测试快照。
     */
    function payload(notes, timestamp = 10, chapter = 0, sectionCount) {
        const meta = {
            currentChapter: chapter,
            readingStatus: 'reading',
            progressUpdatedAt: timestamp,
            notes,
        };
        if (sectionCount !== undefined) meta.sectionCount = sectionCount;
        return {
            version: 1,
            lastSyncedAt: EPOCH_ISO,
            deviceId: 'test-device',
            userSettings: {},
            booksMeta: {
                [bookId]: meta,
            },
        };
    }

    /**
     * 控制台断言与异常中止。
     *
     * @param {boolean} condition 断言条件。
     * @param {string} message 断言说明。
     * @returns {void}
     * @throws {Error} 断言失败。
     */
    function assert(condition, message) {
        console.assert(condition, `[sync-adapter] ${message}`);
        if (!condition) throw new Error(message);
    }

    function throwsMatching(fn, pattern, message) {
        try {
            fn();
        } catch (error) {
            assert(pattern.test(String(error?.message ?? error)), message);
            return;
        }
        assert(false, `${message}，预期抛出错误`);
    }

    try {
        const local = payload([note()], 100, 8);
        const remote = payload([note({ id: 'note-b', pIdx: 1 })], 200, 2);
        const beforeLocal = JSON.stringify(local);
        const beforeRemote = JSON.stringify(remote);

        let merged = mergeConflict(local, remote);
        assert(merged.booksMeta[bookId].currentChapter === 2, '较新进度胜出，而非较大章节号');
        assert(merged.booksMeta[bookId].currentChapterTrusted === true, '旧快照缺进度可信标记时应兼容为 true');
        assert(merged.booksMeta[bookId].notes.length === 2, '双端新增不同段落笔记应保留');
        assert(JSON.stringify(local) === beforeLocal, '不得修改本地输入');
        assert(JSON.stringify(remote) === beforeRemote, '不得修改远端输入');

        merged = mergeConflict(payload([], 10, 0, 3), payload([], 20, 1, 3));
        assert(merged.booksMeta[bookId].sectionCount === 3, '两端 sectionCount 相同应保留');

        merged = mergeConflict(payload([], 10, 0, 3), payload([], 20, 1));
        assert(merged.booksMeta[bookId].sectionCount === 3, '仅本地声明 sectionCount 时应采用本地值');

        merged = mergeConflict(payload([], 10, 0), payload([], 20, 1, 4));
        assert(merged.booksMeta[bookId].sectionCount === 4, '仅远端声明 sectionCount 时应采用远端值');

        merged = mergeConflict(payload([], 10, 0, 3), payload([], 20, 1, 4));
        assert(!Object.prototype.hasOwnProperty.call(merged.booksMeta[bookId], 'sectionCount'),
            '两端 sectionCount 不一致时应省略字段');

        for (const invalidCount of [0, -1, 1.5, '3']) {
            throwsMatching(
                () => mergeConflict(payload([], 10, 0, invalidCount), payload([])),
                /sectionCount/,
                `非法 sectionCount ${String(invalidCount)} 应被拒绝`,
            );
        }

        const trustedProgress = payload([], 10, 2, 4);
        const untrustedNewerProgress = payload([], 20, 0, 4);
        untrustedNewerProgress.booksMeta[bookId].currentChapterTrusted = false;
        untrustedNewerProgress.booksMeta[bookId].readingStatus = 'finished';
        merged = mergeConflict(trustedProgress, untrustedNewerProgress);
        assert(merged.booksMeta[bookId].currentChapter === 2,
            '不可信的新进度不得覆盖本地可信章节');
        assert(merged.booksMeta[bookId].currentChapterTrusted === true,
            '合并结果应保留可信章节的来源标记');
        assert(merged.booksMeta[bookId].readingStatus === 'finished'
            && merged.booksMeta[bookId].progressUpdatedAt === 20,
        '不可信的新进度仍应更新时间与阅读状态');

        merged = mergeConflict(payload([], 10, 1), payload([], 20, 0));
        assert(merged.booksMeta[bookId].currentChapter === 0
            && merged.booksMeta[bookId].currentChapterTrusted === true,
        '旧快照缺少进度可信标记时应按可信值参与 LWW');

        const untrustedProgressA = payload([], 10, 0, 4);
        const untrustedProgressB = payload([], 20, 3, 4);
        untrustedProgressA.booksMeta[bookId].currentChapterTrusted = false;
        untrustedProgressB.booksMeta[bookId].currentChapterTrusted = false;
        merged = mergeConflict(untrustedProgressA, untrustedProgressB);
        assert(merged.booksMeta[bookId].currentChapterTrusted === false,
            '两端进度均不可信时不得把合并结果恢复为可信');

        const invalidProgressTrust = payload([], 10, 0);
        invalidProgressTrust.booksMeta[bookId].currentChapterTrusted = 'false';
        throwsMatching(
            () => mergeConflict(invalidProgressTrust, payload([])),
            /currentChapterTrusted/,
            '非布尔 currentChapterTrusted 应被协议层拒绝',
        );

        const trustedLocation = note({
            id: 'trusted-location',
            chapterIndex: 2,
            chapterIndexTrusted: true,
            chapterTitle: '第三章',
            pIdx: 3,
            startOffset: 10,
            endOffset: 18,
            quote: '本地可靠原文',
            cfi: 'epubcfi(/6/6!/4/2,/1:0,/1:4)',
            comment: '旧想法',
            updatedAt: 10,
        });
        merged = mergeConflict(
            payload([trustedLocation], 10, 0, 4),
            payload([note({
                id: trustedLocation.id,
                chapterIndex: 0,
                chapterIndexTrusted: false,
                chapterTitle: '未知章节',
                pIdx: 0,
                startOffset: 0,
                endOffset: 2,
                quote: '损坏坐标',
                comment: '较新的想法',
                updatedAt: 20,
            })], 20, 0, 4),
        );
        const protectedLocation = merged.booksMeta[bookId].notes[0];
        assert(protectedLocation.comment === '较新的想法', '不可信较新笔记的批注仍应保留');
        assert(protectedLocation.chapterIndex === 2
            && protectedLocation.quote === '本地可靠原文'
            && protectedLocation.cfi === trustedLocation.cfi
            && protectedLocation.chapterIndexTrusted === true,
            '不可信索引不得覆盖可信的整组定位字段');

        merged = mergeConflict(
            payload([note({ chapterIndex: 2, chapterIndexTrusted: false, updatedAt: 10 })]),
            payload([note({ chapterIndex: 3, chapterIndexTrusted: false, updatedAt: 20 })]),
        );
        assert(merged.booksMeta[bookId].notes[0].chapterIndexTrusted === false,
            '两端笔记坐标均不可信时必须保留不可信标记');

        merged = mergeConflict(
            payload([note({ chapterIndex: 3, chapterIndexTrusted: false, updatedAt: 20 })]),
            payload([note({ chapterIndex: 1, chapterIndexTrusted: true, updatedAt: 20 })]),
        );
        assert(merged.booksMeta[bookId].notes[0].chapterIndex === 1
            && merged.booksMeta[bookId].notes[0].chapterIndexTrusted === true,
            '同时间戳应优先可信索引，而不是随意选择 JSON 字典序');

        merged = mergeConflict(
            payload([note({ chapterIndexTrusted: undefined })]),
            payload([]),
        );
        assert(merged.booksMeta[bookId].notes[0].chapterIndexTrusted === true,
            '旧快照缺 chapterIndexTrusted 时应兼容为 true');

        throwsMatching(
            () => mergeConflict(payload([note(), note()]), payload([])),
            /重复/,
            '协议层应拒绝重复笔记 ID，避免 Map 静默覆盖',
        );

        merged = mergeConflict(
            payload([note({ startOffset: 2, endOffset: 8, comment: '想法甲' })]),
            payload([note({
                id: 'note-b',
                startOffset: 6,
                endOffset: 12,
                updatedAt: 20,
                comment: '想法乙',
            })]),
        );

        const union = merged.booksMeta[bookId].notes;
        assert(union.length === 1, '相交区间应合并');
        assert(union[0].startOffset === 2 && union[0].endOffset === 12, '应生成区间并集');
        assert(
            union[0].comment.includes('想法甲') && union[0].comment.includes('想法乙'),
            '不同想法应保留',
        );

        merged = mergeConflict(
            payload([note({ updatedAt: 10 })]),
            payload([note({ updatedAt: 20, isDeleted: true })]),
        );
        assert(merged.booksMeta[bookId].notes[0].isDeleted === true, '新墓碑应覆盖旧编辑');

        merged = mergeConflict(merged, payload([note({ updatedAt: 10 })]));
        assert(merged.booksMeta[bookId].notes[0].isDeleted === true, '旧设备不得复活已删笔记');
        assert(
            merged.booksMeta[bookId].notes.filter((item) => !item.isDeleted).length === 0,
            '展示层过滤墓碑后不应出现已删笔记',
        );

        merged = mergeConflict(
            payload([note({ updatedAt: 20 })]),
            payload([note({ updatedAt: 20, isDeleted: true })]),
        );
        assert(merged.booksMeta[bookId].notes[0].isDeleted === true, '同时间戳墓碑优先');

        const unsafe = payload([]);
        unsafe.booksMeta[bookId].chapters = [{ content: '不应上传的正文' }];
        unsafe.booksMeta[bookId].coverImage = 'data:image/png;base64,SECRET';
        unsafe.userSettings.aiConfig = { model: 'example', apiKey: 'SECRET_KEY' };

        const serialized = JSON.stringify(mergeConflict(unsafe, payload([])));
        assert(!serialized.includes('chapters'), '必须剔除章节');
        assert(!serialized.includes('coverImage'), '必须剔除封面');
        assert(!serialized.includes('SECRET_KEY'), '必须剔除 API Key');

        return true;
    } catch (error) {
        console.error('[sync-adapter] 自测失败：', error);
        return false;
    }
}
