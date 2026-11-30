/**
 * @module storage/db
 * @description
 * WeRead Web 原生 IndexedDB 存储引擎。
 *
 * 本模块持久化书籍正文、章节、内嵌图片及阅读行为日志。它不负责书籍解析、
 * 指纹生成或 GitHub Gist 同步：调用方使用 storage/fingerprint 生成书籍 ID，
 * 云端同步层按该 ID 关联轻量笔记元数据，实现动静分离。
 *
 * IndexedDB 使用结构化克隆算法保存数据，不能直接克隆 Vue 3 响应式 Proxy。
 * 本模块在写入前递归重建数据快照，剥离普通对象及数组的 Proxy 外壳，
 * 保留 Blob、Date、二进制数据等可持久化类型，不依赖 Vue 或 JSON 序列化。
 * 函数与 Symbol 由脱敏工具剔除，BigInt 转为安全值，避免结构化克隆失败。
 *
 * 所有写操作在事务提交后才返回成功；请求成功不代表事务最终提交成功。
 * 模块导入不会打开数据库，也不会自动运行自测。
 */

import { deepToRaw } from '../utils/raw.js';
import { compareTimestampWithTieBreaker } from '../utils/sort.js';
import { createCursorPageCollector, normalizeCursorOffset } from '../utils/cursor-page.js';

/** 数据库名称；保留旧 Demo 名称以兼容已有本地书籍。 */
const DB_NAME = 'WeReadProDB';

/**
 * 数据库版本：
 * v1：books。
 * v2：新增 books 索引及 reading_logs，不删除或重写已有书籍。
 * v3：新增 settings 轻量配置快照仓库，绑定敏感模型与 Gist 凭证。
 * v4：新增 vocabulary 生词本仓库及 word/bookId/createdAt 索引。
 */
const DB_VERSION = 4;

/** 书籍仓库，使用调用方提供的稳定指纹 id 作为内联主键。 */
const BOOKS_STORE = 'books';

/** 阅读日志仓库，使用本地日历日期 YYYY-MM-DD 作为内联主键。 */
const LOGS_STORE = 'reading_logs';

/** 可迁移配置快照仓库，使用 weread:* 设置键作为主键。 */
const SETTINGS_STORE = 'settings';

/** 生词本仓库；主键由调用方或本模块生成。 */
export const VOCABULARY_STORE = 'vocabulary';

/** 生词本索引名称；不区分大小写的单词以规范化字段作为键值。 */
export const WORD_INDEX = 'word';

/** 生词本所属书籍索引。 */
export const BOOK_ID_INDEX = 'bookId';

/** 生词本创建时间索引，单位 Unix 毫秒。 */
export const CREATED_AT_INDEX = 'createdAt';

/** 书籍更新时间索引；时间值统一使用 Unix 毫秒时间戳。 */
const UPDATED_AT_INDEX = 'updatedAt';

/** 阅读状态索引；状态枚举由业务层定义，本模块不绑定具体 UI 文案。 */
const READING_STATUS_INDEX = 'readingStatus';

/**
 * @typedef {Object} Book
 * @property {string} id 稳定书籍指纹；兼容读取旧版本保存的非指纹 ID。
 * @property {string} title 书名。
 * @property {string} [author] 作者。
 * @property {string|Blob|null} [coverImage] 封面 DataURL 或 Blob。
 * @property {number} [currentChapter] 当前章节下标。
 * @property {Array<Object>} [notes] 阅读笔记。
 * @property {Array<Object>} [chapters] 章节、段落及内嵌资源。
 * @property {Array<string>} [categoryTags] 分类标签。
 * @property {string} [readingStatus] 阅读状态。
 * @property {number} [updatedAt] 最近更新时间，由 saveBook 更新。
 */

/**
 * @typedef {Object} ReadingLog
 * @property {string} date 本地日历日期，格式为 YYYY-MM-DD。
 * @property {number} readMinutes 非负、有限的累计分钟数，支持小数。
 * @property {number} notesCreated 非负整数；本模块记录时长时保留该值。
 * @property {number} updatedAt 最近更新时间，Unix 毫秒时间戳。
 */

/**
 * @typedef {Object} VocabularyWord
 * @property {string} id 生词主键，形如 voc_<毫秒时间戳>_<随机后缀>。
 * @property {string} word 规范化后的小写单词，供索引和大小写不敏感查询使用。
 * @property {string} displayWord 调用方提供的原始词形。
 * @property {string|null} bookId 来源书籍 ID。
 * @property {string} contextSentence 截断后的上下文例句。
 * @property {number} reviewStage 复习阶段，默认 0。
 * @property {number} createdAt 创建时间，Unix 毫秒整数。
 * @property {number} updatedAt 最近写入时间，Unix 毫秒整数。
 */

/** 上下文例句最多保留 500 个 UTF-16 单元，避免把整章正文写入生词本。 */
const MAX_CONTEXT_SENTENCE_LENGTH = 500;

/** 默认分页大小与单次上限。 */
const DEFAULT_VOCABULARY_LIMIT = 100;
const MAX_VOCABULARY_LIMIT = 500;

/** 同毫秒内生成多个 ID 时的进程内递增后缀。 */
let vocabularySequence = 0;

function createVocabularyId(now = Date.now()) {
    vocabularySequence = (vocabularySequence + 1) % 0x10000;
    let entropy;
    try {
        const random = new Uint32Array(1);
        globalThis.crypto.getRandomValues(random);
        entropy = random[0];
    } catch {
        entropy = Math.floor(Math.random() * 0xFFFFFFFF);
    }
    return `voc_${now}_${entropy.toString(36)}${vocabularySequence.toString(36)}`;
}

function validateVocabularyId(id) {
    if (typeof id !== 'string' || !id.trim()) {
        throw new TypeError('vocabulary.id 必须是非空字符串。');
    }
}

function normalizeVocabularyWord(value) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError('vocabulary.word 必须是非空字符串。');
    }
    const displayWord = value.trim();
    return { displayWord, word: displayWord.toLowerCase() };
}

function normalizeBookId(bookId) {
    if (bookId === null || bookId === undefined) return null;
    if (typeof bookId !== 'string') {
        throw new TypeError('vocabulary.bookId 必须是非空字符串或 null。');
    }
    if (!bookId.trim()) return null;
    return bookId.trim();
}

function normalizeReviewStage(value, fallback = 0) {
    if (value === undefined) return fallback;
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('vocabulary.reviewStage 必须是非负整数。');
    }
    return value;
}

function normalizeVocabularyCursor(cursor) {
    if (cursor === null || cursor === undefined) return null;
    if (Number.isSafeInteger(cursor)) return { createdAt: cursor, id: null };
    if (cursor && typeof cursor === 'object' && Number.isSafeInteger(cursor.createdAt)) {
        return {
            createdAt: cursor.createdAt,
            id: typeof cursor.id === 'string' && cursor.id ? cursor.id : null,
        };
    }
    throw new TypeError('vocabulary cursor 必须是 createdAt 毫秒整数或含 id 的记录。');
}

function normalizeVocabularyLimit(limit) {
    if (limit === undefined) return DEFAULT_VOCABULARY_LIMIT;
    if (!Number.isSafeInteger(limit)) {
        throw new TypeError('vocabulary limit 必须是安全整数。');
    }
    // limit <= 0 表示「本页无内容」：由 getVocabularyList 直接短路，
    // 不建立事务、不打开游标，避免空查询付出任何 IndexedDB 成本。
    if (limit <= 0) return 0;
    return Math.min(limit, MAX_VOCABULARY_LIMIT);
}

/**
 * 判断记录是否严格位于生词游标之后。
 *
 * 有 id 的游标委托 `compareTimestampWithTieBreaker()`，与内存排序共用同一
 * 平局仲裁；数字游标（无 id）仍按时间戳严格比较，保持旧语义：同毫秒记录
 * 全部跳过。函数不修改记录与游标。
 *
 * @param {Object} record 待判断记录。
 * @param {{createdAt: number, id: string|null}|null} cursor 已归一化游标。
 * @param {boolean} descending 是否降序。
 * @returns {boolean} 记录在游标之后时为 true。
 */
export function isAfterVocabularyCursor(record, cursor, descending) {
    if (!cursor) return true;
    if (!cursor.id) {
        return descending
            ? record.createdAt < cursor.createdAt
            : record.createdAt > cursor.createdAt;
    }
    return compareTimestampWithTieBreaker(
        record,
        cursor,
        'createdAt',
        'id',
        descending,
    ) > 0;
}

function sortVocabularyRecords(records, descending) {
    // 同毫秒平局交由 utils/sort 的确定性仲裁处理：createdAt 优先、id 字典序兜底。
    return records.sort((left, right) =>
        compareTimestampWithTieBreaker(left, right, 'createdAt', 'id', descending));
}

/**
 * 使用全局脱敏工具创建可结构化克隆的快照。
 *
 * @param {*} value 待处理的业务数据。
 * @param {WeakMap<object, *>} [seen] 循环引用副本映射。
 * @returns {*} 不包含 Vue 响应式 Proxy 的快照。
 */
function snapshot(value, seen = new WeakMap()) {
    return deepToRaw(value, seen);
}

/**
 * 校验字符串 ID；不强制指纹正则，以兼容旧 Demo 的历史 ID。
 *
 * @param {string} id 书籍 ID。
 * @returns {void}
 * @throws {TypeError} ID 为空或不是字符串。
 */
function validateId(id) {
    if (typeof id !== 'string' || id.trim() === '') {
        throw new TypeError('书籍 id 必须是非空字符串。');
    }
}

/**
 * 校验设置快照键；只接受应用命名空间，避免 settings 仓库被任意键污染。
 *
 * @param {string} key 设置键。
 * @returns {void}
 * @throws {TypeError} 键不是 weread 命名空间下的非空字符串。
 */
function validateSettingKey(key) {
    if (typeof key !== 'string' || !key.trim() || !key.startsWith('weread:')) {
        throw new TypeError('settings.key 必须是 weread: 命名空间下的非空字符串。');
    }
}

/**
 * 校验真实存在的公历日期，避免 Date 自动将无效日期滚动到下个月。
 *
 * @param {string} date YYYY-MM-DD 格式日期。
 * @returns {void}
 * @throws {TypeError} 日期格式或日期值无效。
 */
function validateDate(date) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        throw new TypeError('日期必须使用 YYYY-MM-DD 格式。');
    }

    const [year, month, day] = date.split('-').map(Number);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

    if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) {
        throw new TypeError(`无效日期：${date}`);
    }
}

/**
 * 获取用户所在时区的今天，避免 UTC 日期导致午夜附近日志归属错误。
 *
 * @returns {string} 本地日期 YYYY-MM-DD。
 */
function localToday() {
    const now = new Date();
    return [
        String(now.getFullYear()).padStart(4, '0'),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
    ].join('-');
}

/**
 * 原生 IndexedDB 服务。
 *
 * 默认导出的实例供应用复用；可使用独立数据库名称创建测试实例。
 */
export class StorageDB {
    #name;
    #connection = null;
    #opening = null;

    /**
     * 创建存储服务，不立即打开数据库。
     *
     * @param {string} [name='WeReadProDB'] 数据库名称；测试应使用独立名称。
     * @returns {StorageDB} 存储服务实例。
     * @throws {TypeError} 数据库名称不是非空字符串。
     * @example
     * const storage = new StorageDB('WeReadProDB_test');
     */
    constructor(name = DB_NAME) {
        if (typeof name !== 'string' || !name.trim()) {
            throw new TypeError('数据库名称必须是非空字符串。');
        }
        this.#name = name;
    }

    /**
     * 打开或复用数据库连接，合并并发打开请求。
     *
     * @returns {Promise<IDBDatabase>} 已完成升级且可用的数据库连接。
     * @throws {Error|DOMException} IndexedDB 不可用、升级受阻或打开失败。
     * @example
     * const connection = await db.open();
     */
    async open() {
        if (this.#connection) {
            try {
                // 已被外部 close() 的连接不能继续创建事务；探测后重新打开。
                this.#connection.transaction(BOOKS_STORE, 'readonly');
                return this.#connection;
            } catch (error) {
                if (error.name !== 'InvalidStateError') {
                    throw error;
                }
                this.#connection = null;
            }
        }

        if (this.#opening) {
            return this.#opening;
        }

        const pending = new Promise((resolve, reject) => {
            let request;
            let abandoned = false;
            let upgradeError = null;

            try {
                if (!globalThis.indexedDB) {
                    throw new Error('当前环境不支持 IndexedDB。');
                }
                request = globalThis.indexedDB.open(this.#name, DB_VERSION);
            } catch (error) {
                reject(error);
                return;
            }

            request.onupgradeneeded = (event) => {
                const connection = request.result;
                const transaction = request.transaction;
                const oldVersion = event.oldVersion;

                try {
                    // 升级操作全部处于同一个 versionchange 事务，失败时整体回滚。
                    // 每个版本只增加缺失资产，不重建或清空已有业务仓库。
                    if (oldVersion < 2) {
                        const books = connection.objectStoreNames.contains(BOOKS_STORE)
                            ? transaction.objectStore(BOOKS_STORE)
                            : connection.createObjectStore(BOOKS_STORE, { keyPath: 'id' });

                        if (books.keyPath !== 'id') {
                            throw new Error('books 仓库主键不兼容，需要显式数据迁移。');
                        }

                        for (const name of [UPDATED_AT_INDEX, READING_STATUS_INDEX]) {
                            if (!books.indexNames.contains(name)) {
                                books.createIndex(name, name, { unique: false });
                            }
                        }

                        const logs = connection.objectStoreNames.contains(LOGS_STORE)
                            ? transaction.objectStore(LOGS_STORE)
                            : connection.createObjectStore(LOGS_STORE, { keyPath: 'date' });

                        if (logs.keyPath !== 'date') {
                            throw new Error('reading_logs 仓库主键不兼容，需要显式数据迁移。');
                        }
                    }

                    if (oldVersion < 3) {
                        const settings = connection.objectStoreNames.contains(SETTINGS_STORE)
                            ? transaction.objectStore(SETTINGS_STORE)
                            : connection.createObjectStore(SETTINGS_STORE, { keyPath: 'key' });

                        if (settings.keyPath !== 'key') {
                            throw new Error('settings 仓库主键不兼容，需要显式数据迁移。');
                        }
                    }

                    if (oldVersion < 4) {
                        const vocabulary = connection.objectStoreNames.contains(VOCABULARY_STORE)
                            ? transaction.objectStore(VOCABULARY_STORE)
                            : connection.createObjectStore(VOCABULARY_STORE, { keyPath: 'id' });

                        if (vocabulary.keyPath !== 'id') {
                            throw new Error('vocabulary 仓库主键不兼容，需要显式数据迁移。');
                        }

                        for (const name of [WORD_INDEX, BOOK_ID_INDEX, CREATED_AT_INDEX]) {
                            if (!vocabulary.indexNames.contains(name)) {
                                vocabulary.createIndex(name, name, { unique: false });
                            }
                        }
                    }
                } catch (error) {
                    upgradeError = error;
                    transaction.abort();
                }
            };

            request.onblocked = () => {
                // 旧标签页未释放连接时明确拒绝，不让调用方无限等待。
                // open 请求无法取消；若以后成功，onsuccess 会关闭迟到的连接。
                abandoned = true;
                reject(new Error('数据库升级被其他标签页阻塞，请关闭旧页面后重试。'));
            };

            request.onerror = () => {
                reject(upgradeError || request.error || new Error('数据库打开失败。'));
            };

            request.onsuccess = () => {
                const connection = request.result;

                if (abandoned) {
                    connection.close();
                    return;
                }

                const release = () => {
                    if (this.#connection === connection) {
                        this.#connection = null;
                    }
                };

                // 主动让出旧版本连接，避免本标签页阻塞另一个标签页升级。
                connection.onversionchange = () => {
                    connection.close();
                    release();
                };

                // 浏览器异常关闭连接时清空缓存，下次操作重新打开。
                connection.onclose = release;
                this.#connection = connection;
                resolve(connection);
            };
        });

        this.#opening = pending;
        try {
            return await pending;
        } finally {
            if (this.#opening === pending) {
                this.#opening = null;
            }
        }
    }

    /**
     * 关闭连接；已发起事务仍由 IndexedDB 完成。
     *
     * @returns {Promise<void>} 连接已进入关闭状态。
     * @throws {Error|DOMException} 正在进行的打开操作失败。
     * @example
     * await storage.close();
     */
    async close() {
        try {
            if (this.#opening) {
                await this.#opening;
            }
        } finally {
            if (this.#connection) {
                this.#connection.close();
                this.#connection = null;
            }
        }
    }

    /**
     * 执行单仓库事务，在 complete 而非 request.success 时兑现结果。
     *
     * enqueue 必须同步排队请求，后续请求仅可在 IDB 请求回调内添加；
     * 事务存活期间不能 await 网络或其他异步任务，否则可能自动提交。
     *
     * @param {string} storeName 仓库名称。
     * @param {IDBTransactionMode} mode 事务模式。
     * @param {Function} enqueue 同步请求排队函数。
     * @returns {Promise<*>} 完整事务提交后的结果。
     * @throws {Error|DOMException} 请求、事务或数据处理失败。
     */
    async #transaction(storeName, mode, enqueue) {
        const connection = await this.open();

        return new Promise((resolve, reject) => {
            let transaction;
            let result;
            let failure = null;

            const fail = (error) => {
                failure = error;
                try {
                    transaction.abort();
                } catch {
                    reject(error);
                }
            };

            try {
                transaction = connection.transaction(storeName, mode);
                transaction.oncomplete = () => resolve(result);
                transaction.onabort = () => reject(
                    failure || transaction.error || new Error('数据库事务已中止。'),
                );

                // 请求错误通常冒泡到事务并导致自动回滚；不 preventDefault。
                transaction.onerror = (event) => {
                    failure ||= event.target.error || transaction.error;
                };

                /**
                 * 安装请求回调，并把回调内异常转为事务回滚。
                 *
                 * @param {IDBRequest} request IDB 请求。
                 * @param {Function} consume 请求结果处理函数。
                 * @returns {void}
                 */
                const watch = (request, consume) => {
                    request.onsuccess = () => {
                        try {
                            consume(request.result);
                        } catch (error) {
                            fail(error);
                        }
                    };
                };

                enqueue(
                    transaction.objectStore(storeName),
                    (value) => { result = value; },
                    watch,
                );
            } catch (error) {
                if (transaction) {
                    fail(error);
                } else {
                    reject(error);
                }
            }
        });
    }

    /**
     * 批量写入 weread 配置快照；每个值以字符串保存，并写入毫秒整数时间戳。
     *
     * @param {Object<string, *>|Map<string, *>|Array<[string, *]>} entries 设置键值集合
     * @returns {Promise<string[]>} 已提交的设置键
     * @throws {TypeError|Error|DOMException} 键或值无效、复制失败或事务失败
     */
    async saveSettings(entries) {
        const pairs = entries instanceof Map
            ? [...entries]
            : Array.isArray(entries)
                ? entries
                : Object.entries(entries || {});
        if (!pairs.length) return [];

        const updatedAt = Date.now();
        const seen = new Set();
        const records = pairs.map(([key, value], index) => {
            validateSettingKey(key);
            if (seen.has(key)) throw new TypeError(`settings 包含重复键：${key}`);
            seen.add(key);
            const normalized = typeof value === 'string' ? value : JSON.stringify(snapshot(value));
            if (typeof normalized !== 'string') {
                throw new TypeError(`settings[${index}].value 无法序列化为字符串。`);
            }
            return { key, value: normalized, updatedAt };
        });

        return this.#transaction(SETTINGS_STORE, 'readwrite', (store, set, watch) => {
            const keys = [];
            let pending = records.length;
            for (const record of records) {
                watch(store.put(record), () => {
                    keys.push(record.key);
                    pending -= 1;
                    if (pending === 0) set(keys);
                });
            }
        });
    }

    /**
     * 读取单个设置快照。
     *
     * @param {string} key 设置键
     * @returns {Promise<{key: string, value: string, updatedAt: number}|null>} 快照或 null
     */
    async getSetting(key) {
        validateSettingKey(key);
        return this.#transaction(SETTINGS_STORE, 'readonly', (store, set, watch) => {
            watch(store.get(key), (record) => set(record ?? null));
        });
    }

    /**
     * 读取全部设置快照，供启动时在 localStorage 缺失时回填。
     *
     * @returns {Promise<Array<{key: string, value: string, updatedAt: number}>>} 快照数组
     */
    async getAllSettings() {
        return this.#transaction(SETTINGS_STORE, 'readonly', (store, set, watch) => {
            watch(store.getAll(), (records) => set(records || []));
        });
    }

    /**
     * 删除单个设置快照。
     *
     * @param {string} key 设置键
     * @returns {Promise<boolean>} 原记录存在并删除成功时为 true
     */
    async deleteSetting(key) {
        validateSettingKey(key);
        return this.#transaction(SETTINGS_STORE, 'readwrite', (store, set, watch) => {
            watch(store.getKey(key), (existing) => {
                if (existing === undefined) {
                    set(false);
                    return;
                }
                watch(store.delete(key), () => set(true));
            });
        });
    }

    /**
     * 新增或更新一条生词；创建时间与更新时间均使用 Unix 毫秒整数。
     *
     * @param {Object} item 生词数据，word 必填。
     * @returns {Promise<string>} 事务提交后的生词 ID。
     */
    async saveVocabularyWord(item) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new TypeError('vocabulary item 必须是对象。');
        }

        const raw = snapshot(item);
        const now = Date.now();
        const normalized = normalizeVocabularyWord(raw.word);
        const word = normalized.word;
        const displayWord = typeof raw.displayWord === 'string' && raw.displayWord.trim()
            ? raw.displayWord.trim()
            : normalized.displayWord;
        const id = typeof raw.id === 'string' && raw.id.trim()
            ? raw.id.trim()
            : createVocabularyId(now);
        validateVocabularyId(id);

        const record = {
            ...raw,
            id,
            word,
            displayWord,
            bookId: normalizeBookId(raw.bookId),
            contextSentence: typeof raw.contextSentence === 'string'
                ? raw.contextSentence.trim().slice(0, MAX_CONTEXT_SENTENCE_LENGTH)
                : '',
            createdAt: now,
            updatedAt: now,
        };

        return this.#transaction(VOCABULARY_STORE, 'readwrite', (store, set, watch) => {
            watch(store.get(id), (existing) => {
                record.createdAt = Number.isSafeInteger(existing?.createdAt)
                    ? existing.createdAt
                    : now;
                record.reviewStage = normalizeReviewStage(
                    raw.reviewStage,
                    Number.isSafeInteger(existing?.reviewStage) ? existing.reviewStage : 0,
                );
                watch(store.put(record), () => set(id));
            });
        });
    }

    /**
     * 按 ID 读取单条生词。
     *
     * @param {string} id 生词 ID。
     * @returns {Promise<VocabularyWord|null>} 生词记录或 null。
     */
    async getVocabulary(id) {
        validateVocabularyId(id);
        return this.#transaction(VOCABULARY_STORE, 'readonly', (store, set, watch) => {
            watch(store.get(id), (record) => set(record ?? null));
        });
    }

    /**
     * 拉取生词列表。优先按 bookId 或 word 索引筛选；无筛选时使用 createdAt 索引游标。
     *
     * 分页契约：
     *   - `limit <= 0` 直接返回 []，不开启事务与游标；
     *   - 无筛选路径使用原生 `cursor.advance(offset)` 物理跳页，被跳过的记录
     *     不会触发结构化反序列化；`offset` 越界时游标回调收到 null，安全返回 []；
     *   - `cursor` 仍为键集续页游标；与 `offset` 同时提供时先物理跳页，
     *     再按键集条件过滤；
     *   - bookId / word 索引路径的组内顺序是主键而非 createdAt，无法安全 advance，
     *     保留内存筛选 + `slice(offset, offset + limit)` 兜底，出参与游标路径一致。
     *
     * @param {Object} [filter] 支持 bookId、word、cursor、offset、limit、descending/order。
     * @returns {Promise<VocabularyWord[]>} 默认按创建时间倒序返回。
     */
    async getVocabularyList(filter = {}) {
        if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
            throw new TypeError('vocabulary filter 必须是对象。');
        }

        const bookId = normalizeBookId(filter.bookId);
        const normalizedWord = filter.word === undefined
            ? null
            : normalizeVocabularyWord(filter.word).word;
        const cursor = normalizeVocabularyCursor(filter.cursor);
        const limit = normalizeVocabularyLimit(filter.limit);
        const offset = normalizeCursorOffset(filter.offset);
        const descending = !(filter.order === 'asc' || filter.descending === false);

        // 契约要求：limit <= 0 短路返回，不建立事务、不打开游标。
        if (limit <= 0) return [];

        const finalize = (records, startOffset = 0) => {
            const filtered = (records || [])
                .filter((record) => Number.isSafeInteger(record?.createdAt))
                .filter((record) => normalizedWord === null || record.word === normalizedWord)
                .filter((record) => isAfterVocabularyCursor(record, cursor, descending));
            return sortVocabularyRecords(filtered, descending)
                .slice(startOffset, startOffset + limit);
        };

        return this.#transaction(VOCABULARY_STORE, 'readonly', (store, set, watch) => {
            if (bookId !== null) {
                watch(
                    store.index(BOOK_ID_INDEX).getAll(bookId),
                    (records) => set(finalize(records, offset)),
                );
                return;
            }
            if (normalizedWord !== null) {
                watch(
                    store.index(WORD_INDEX).getAll(normalizedWord),
                    (records) => set(finalize(records, offset)),
                );
                return;
            }

            // createdAt 索引的顺序是 (createdAt, id)，与 sortVocabularyRecords 完全一致，
            // 因此 offset 可以用 advance() 物理跳过，而不是整表反序列化后 slice()。
            const range = cursor
                ? descending
                    ? IDBKeyRange.upperBound(cursor.createdAt)
                    : IDBKeyRange.lowerBound(cursor.createdAt)
                : undefined;
            const collect = createCursorPageCollector({
                offset,
                limit,
                accept: (record) => Number.isSafeInteger(record?.createdAt)
                    && isAfterVocabularyCursor(record, cursor, descending),
                done: (records) => set(sortVocabularyRecords(records, descending)),
            });
            watch(
                store.index(CREATED_AT_INDEX).openCursor(range, descending ? 'prev' : 'next'),
                collect,
            );
        });
    }

    /**
     * 物理删除单条生词。
     *
     * @param {string} id 生词 ID。
     * @returns {Promise<boolean>} 原记录存在并删除成功时为 true。
     */
    async deleteVocabularyWord(id) {
        validateVocabularyId(id);
        return this.#transaction(VOCABULARY_STORE, 'readwrite', (store, set, watch) => {
            watch(store.getKey(id), (existing) => {
                if (existing === undefined) {
                    set(false);
                    return;
                }
                watch(store.delete(id), () => set(true));
            });
        });
    }

    /**
     * 使用 word 索引进行大小写不敏感匹配，并返回最新一条记录。
     *
     * @param {string} word 待查询单词。
     * @param {string|null} [bookId=null] 可选的书籍范围。
     * @returns {Promise<VocabularyWord|null>} 最新记录或 null。
     */
    async isWordCollected(word, bookId = null) {
        const normalizedWord = normalizeVocabularyWord(word).word;
        const normalizedBookId = normalizeBookId(bookId);
        return this.#transaction(VOCABULARY_STORE, 'readonly', (store, set, watch) => {
            watch(store.index(WORD_INDEX).getAll(normalizedWord), (records) => {
                const matches = (records || [])
                    .filter((record) => normalizedBookId === null || record.bookId === normalizedBookId)
                    .filter((record) => Number.isSafeInteger(record.createdAt));
                set(sortVocabularyRecords(matches, true)[0] ?? null);
            });
        });
    }

    /**
     * 统计生词数量。
     *
     * @param {string|null} [bookId=null] 可选的书籍范围。
     * @returns {Promise<number>} 生词数量。
     */
    async countVocabulary(bookId = null) {
        const normalizedBookId = normalizeBookId(bookId);
        return this.#transaction(VOCABULARY_STORE, 'readonly', (store, set, watch) => {
            const request = normalizedBookId === null
                ? store.count()
                : store.index(BOOK_ID_INDEX).count(normalizedBookId);
            watch(request, (count) => set(count));
        });
    }

    /**
     * 获取所有书籍。空库返回 []；真实存储错误通过 Promise 拒绝传递。
     *
     * @returns {Promise<Array<Book>>} 按主键顺序返回的书籍数组。
     * @throws {Error|DOMException} 数据库打开或读取失败。
     * @example
     * const books = await db.getAllBooks();
     */
    async getAllBooks() {
        return this.#transaction(BOOKS_STORE, 'readonly', (store, set, watch) => {
            watch(store.getAll(), (books) => set(books || []));
        });
    }

    /**
     * 按 ID 读取书籍。
     *
     * @param {string} id 书籍指纹或兼容的旧 ID。
     * @returns {Promise<Book|null>} 书籍；不存在时返回 null。
     * @throws {TypeError|Error|DOMException} ID 无效或存储读取失败。
     * @example
     * const book = await db.getBook('bk_st_a1b2c3d4');
     */
    async getBook(id) {
        validateId(id);
        return this.#transaction(BOOKS_STORE, 'readonly', (store, set, watch) => {
            watch(store.get(id), (book) => set(book ?? null));
        });
    }

    /**
     * 保存完整书籍快照，使用 put 插入或覆盖，而不是部分字段合并。
     *
     * @param {Book} book 书籍数据，支持普通对象及其深层响应式 Proxy。
     * @returns {Promise<string>} 事务提交后的书籍 ID。
     * @throws {TypeError|Error|DOMException} 输入无效、克隆失败、配额不足或事务失败。
     * @example
     * await db.saveBook({ id: 'bk_st_a1b2c3d4', title: '示例', chapters: [] });
     */
    async saveBook(book) {
        if (!book || typeof book !== 'object' || Array.isArray(book)) {
            throw new TypeError('book 必须是书籍对象。');
        }

        // 快照在创建事务之前完成，既不修改调用方数据，也不延长事务存活时间。
        const record = snapshot(book);
        validateId(record.id);

        if (typeof record.title !== 'string') {
            throw new TypeError('book.title 必须是字符串。');
        }

        record.updatedAt = Date.now();

        return this.#transaction(BOOKS_STORE, 'readwrite', (store, set, watch) => {
            watch(store.put(record), () => set(record.id));
        });
    }

    /**
     * 原子更新书籍轻量字段，调用方无需复制章节正文。
     * 仅允许 tags/updatedAt 等元数据切片，禁止借本方法写入大正文或无关资产。
     *
     * @param {string} id 目标书籍 ID。
     * @param {Object} patch 轻量字段补丁。
     * @returns {Promise<{id:string, updatedAt:number}>} 提交标识与毫秒时间戳。
     */
    async updateBookFields(id, patch) {
        validateId(id);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new TypeError('patch 必须是对象。');
        }
        const fields = snapshot(patch);
        if (Object.hasOwn(fields, 'id') && fields.id !== id) {
            throw new TypeError('patch.id 不得覆盖目标书籍 ID。');
        }
        const forbidden = ['chapters', 'coverImage', 'file', 'readerFile', 'notes'];
        if (forbidden.some(key => Object.hasOwn(fields, key))) {
            throw new TypeError('轻量字段更新不得携带章节正文、文件或笔记全集。');
        }
        const updatedAt = Date.now();
        fields.updatedAt = updatedAt;
        return this.#transaction(BOOKS_STORE, 'readwrite', (store, set, watch) => {
            watch(store.get(id), (existing) => {
                if (!existing) throw new Error(`书籍不存在：${id}`);
                watch(store.put({ ...existing, ...fields, id, updatedAt }), () => {
                    set({ id, updatedAt });
                });
            });
        });
    }

    /**
     * 物理删除书籍；存在性检查与删除在同一事务内执行。
     *
     * @param {string} id 待删除书籍 ID。
     * @returns {Promise<boolean>} 原记录存在并删除成功时为 true，不存在时为 false。
     * @throws {TypeError|Error|DOMException} ID 无效或事务失败。
     * @example
     * const deleted = await db.deleteBook('bk_st_a1b2c3d4');
     */
    async deleteBook(id) {
        validateId(id);
        return this.#transaction(BOOKS_STORE, 'readwrite', (store, set, watch) => {
            // getKey 避免为存在性检查加载巨型正文。
            watch(store.getKey(id), (key) => {
                if (key === undefined) {
                    set(false);
                    return;
                }
                watch(store.delete(id), () => set(true));
            });
        });
    }

    /**
     * 按包含两端的日期区间读取日志，默认读取全部，按日期升序返回。
     *
     * 分页契约：
     *   - 不传 `page` 时保持旧零/一/二参全量读取语义；
     *   - 仅显式传入 `page` 对象时启用物理游标分页，`limit` 缺省 Infinity，
     *     非安全整数且非 Infinity 的 `limit` 抛 TypeError；
     *   - `limit <= 0` 在日期校验后、建立事务前直接返回 []；
     *   - `offset` 复用 normalizeCursorOffset()，目标页通过 `cursor.advance(offset)`
     *     物理跳页，严禁 `getAll()` 后切片。
     *
     * @param {string} [startDate] 起始日期 YYYY-MM-DD。
     * @param {string} [endDate] 结束日期 YYYY-MM-DD。
     * @param {{offset?: number, limit?: number}} [page] 可选分页参数。
     * @returns {Promise<Array<ReadingLog>>} 日志数组，无记录时为 []。
     * @throws {TypeError|RangeError|Error|DOMException} 日期无效、区间反向、分页参数非法或读取失败。
     * @example
     * const logs = await db.getReadingLogs('2026-10-01', '2026-10-31');
     * const page = await db.getReadingLogs('2026-10-01', '2026-10-31', { offset: 20, limit: 10 });
     */
    async getReadingLogs(startDate, endDate, page) {
        if (startDate !== undefined) validateDate(startDate);
        if (endDate !== undefined) validateDate(endDate);
        if (startDate !== undefined && endDate !== undefined && startDate > endDate) {
            throw new RangeError('startDate 不能晚于 endDate。');
        }

        let paging = false;
        let offset = 0;
        let limit = Infinity;
        if (page !== undefined) {
            if (!page || typeof page !== 'object' || Array.isArray(page)) {
                throw new TypeError('reading log 分页参数必须是对象。');
            }
            paging = true;
            const requestedLimit = page.limit === undefined ? Infinity : page.limit;
            if (requestedLimit !== Infinity && !Number.isSafeInteger(requestedLimit)) {
                throw new TypeError('reading log limit 必须是安全整数或 Infinity。');
            }
            limit = requestedLimit;
            offset = normalizeCursorOffset(page.offset);
            // 契约要求：limit <= 0 短路返回，不建立事务、不打开游标。
            if (limit <= 0) return [];
        }

        return this.#transaction(LOGS_STORE, 'readonly', (store, set, watch) => {
            let range;
            if (startDate !== undefined && endDate !== undefined) {
                range = IDBKeyRange.bound(startDate, endDate);
            } else if (startDate !== undefined) {
                range = IDBKeyRange.lowerBound(startDate);
            } else if (endDate !== undefined) {
                range = IDBKeyRange.upperBound(endDate);
            }

            if (paging) {
                // 日期主键的 next 游标天然按 YYYY-MM-DD 升序，与旧 getAll 顺序一致。
                const collect = createCursorPageCollector({
                    offset,
                    limit: limit === Infinity ? Number.MAX_SAFE_INTEGER : limit,
                    done: (logs) => set(logs),
                });
                watch(store.openCursor(range, 'next'), collect);
                return;
            }

            watch(store.getAll(range), (logs) => set(logs || []));
        });
    }

    /**
     * 原子累加指定日期的阅读分钟数。
     *
     * @param {number} minutes 非负有限分钟数，支持小数；0 为无写入操作。
     * @param {string} [date] 本地日期 YYYY-MM-DD，默认今天。
     * @returns {Promise<void>} 累加事务已提交。
     * @throws {TypeError|RangeError|Error|DOMException} 参数、已有数据无效或事务失败。
     * @example
     * await db.recordReadingTime(12.5);
     */
    async recordReadingTime(minutes, date = localToday()) {
        if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) {
            throw new TypeError('minutes 必须是非负有限数值。');
        }
        validateDate(date);
        if (minutes === 0) return;

        await this.#transaction(LOGS_STORE, 'readwrite', (store, set, watch) => {
            // 同一仓库的 readwrite 事务由 IndexedDB 串行协调，包括跨标签页连接。
            // 将 get 与 put 放在同一事务内，防止并发读取旧值后相互覆盖。
            watch(store.get(date), (existing) => {
                const previous = existing?.readMinutes ?? 0;
                const notesCreated = existing?.notesCreated ?? 0;

                if (
                    typeof previous !== 'number' ||
                    !Number.isFinite(previous) ||
                    previous < 0 ||
                    !Number.isSafeInteger(notesCreated) ||
                    notesCreated < 0
                ) {
                    throw new TypeError('已有阅读日志包含无效计数，拒绝覆盖。');
                }

                const total = previous + minutes;
                if (!Number.isFinite(total)) {
                    throw new RangeError('累计阅读分钟数溢出。');
                }

                store.put({
                    ...existing,
                    date,
                    readMinutes: total,
                    notesCreated,
                    updatedAt: Date.now(),
                });
            });
        });
    }

    /**
     * 原子替换全站书籍、阅读日志与生词，用于 v2 冷备份恢复。
     *
     * 所有输入在创建事务前完成校验和快照，三个对象仓库在同一 readwrite 事务内
     * 先清空再写入；任一书、日志或生词无效时不会改动现有数据。书籍恢复记录的
     * updatedAt 统一为本次恢复的 Unix 毫秒时间，避免依赖时区字符串；生词保留
     * 原始 createdAt/updatedAt，以维持复习顺序与创建时间。
     *
     * @param {Array<Book>} books 待恢复书籍，必须包含唯一非空 id 与字符串 title。
     * @param {Array<ReadingLog>} [logs=[]] 待恢复阅读日志。
     * @param {Array<VocabularyWord>} [vocabulary=[]] 待恢复生词。
     * @returns {Promise<{books: number, logs: number, vocabulary: number, updatedAt: number}>} 提交结果。
     * @throws {TypeError|Error|DOMException} 数据无效、克隆失败或事务失败。
     * @example
     * await db.replaceBackupData([{ id: 'bk_st_a1b2c3d4', title: '示例' }], [], []);
     */
    async replaceBackupData(books, logs = [], vocabulary = []) {
        if (!Array.isArray(books)) throw new TypeError('books 必须是数组。');
        if (!Array.isArray(logs)) throw new TypeError('logs 必须是数组。');
        if (!Array.isArray(vocabulary)) throw new TypeError('vocabulary 必须是数组。');

        const restoredAt = Date.now();
        const ids = new Set();
        const bookRecords = books.map((book, index) => {
            if (!book || typeof book !== 'object' || Array.isArray(book)) {
                throw new TypeError(`books[${index}] 必须是书籍对象。`);
            }

            const record = snapshot(book);
            validateId(record.id);
            if (ids.has(record.id)) {
                throw new TypeError(`books 包含重复 id：${record.id}`);
            }
            if (typeof record.title !== 'string') {
                throw new TypeError(`books[${index}].title 必须是字符串。`);
            }
            ids.add(record.id);
            record.updatedAt = restoredAt;
            return record;
        });

        const dates = new Set();
        const logRecords = logs.map((log, index) => {
            if (!log || typeof log !== 'object' || Array.isArray(log)) {
                throw new TypeError(`logs[${index}] 必须是对象。`);
            }
            validateDate(log.date);
            if (dates.has(log.date)) {
                throw new TypeError(`logs 包含重复日期：${log.date}`);
            }
            if (
                typeof log.readMinutes !== 'number' ||
                !Number.isFinite(log.readMinutes) ||
                log.readMinutes < 0
            ) {
                throw new TypeError(`logs[${index}].readMinutes 必须是非负有限数值。`);
            }

            const notesCreated = log.notesCreated ?? 0;
            if (!Number.isSafeInteger(notesCreated) || notesCreated < 0) {
                throw new TypeError(`logs[${index}].notesCreated 必须是非负整数。`);
            }

            dates.add(log.date);
            return {
                ...snapshot(log),
                date: log.date,
                readMinutes: log.readMinutes,
                notesCreated,
                updatedAt: restoredAt,
            };
        });

        const vocabularyIds = new Set();
        const vocabularyRecords = vocabulary.map((item, index) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                throw new TypeError(`vocabulary[${index}] 必须是对象。`);
            }
            const record = snapshot(item);
            validateVocabularyId(record.id);
            const id = record.id.trim();
            if (vocabularyIds.has(id)) {
                throw new TypeError(`vocabulary 包含重复 id：${id}`);
            }
            const normalized = normalizeVocabularyWord(record.word);
            const createdAt = Number.isSafeInteger(record.createdAt) && record.createdAt >= 0
                ? record.createdAt
                : restoredAt;
            const updatedAt = Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0
                ? record.updatedAt
                : restoredAt;
            const projected = {
                id,
                word: normalized.word,
                displayWord: typeof record.displayWord === 'string' && record.displayWord.trim()
                    ? record.displayWord.trim()
                    : normalized.displayWord,
                bookId: normalizeBookId(record.bookId),
                contextSentence: typeof record.contextSentence === 'string'
                    ? record.contextSentence.trim().slice(0, MAX_CONTEXT_SENTENCE_LENGTH)
                    : '',
                reviewStage: normalizeReviewStage(record.reviewStage, 0),
                createdAt,
                updatedAt,
            };
            for (const field of ['phonetic', 'translation', 'bookTitle']) {
                if (typeof record[field] === 'string') projected[field] = record[field];
            }
            for (const field of ['lastReviewedAt', 'correctCount', 'wrongCount']) {
                if (Number.isSafeInteger(record[field]) && record[field] >= 0) {
                    projected[field] = record[field];
                }
            }
            if (typeof record.mastered === 'boolean') projected.mastered = record.mastered;
            vocabularyIds.add(id);
            return projected;
        });

        const connection = await this.open();
        return new Promise((resolve, reject) => {
            let transaction;
            let failure = null;

            try {
                transaction = connection.transaction(
                    [BOOKS_STORE, LOGS_STORE, VOCABULARY_STORE],
                    'readwrite',
                );
                transaction.oncomplete = () => resolve({
                    books: bookRecords.length,
                    logs: logRecords.length,
                    vocabulary: vocabularyRecords.length,
                    updatedAt: restoredAt,
                });
                transaction.onabort = () => reject(
                    failure || transaction.error || new Error('冷备份恢复事务已中止。'),
                );
                transaction.onerror = (event) => {
                    failure ||= event.target.error || transaction.error;
                };

                const booksStore = transaction.objectStore(BOOKS_STORE);
                const logsStore = transaction.objectStore(LOGS_STORE);
                const vocabularyStore = transaction.objectStore(VOCABULARY_STORE);
                booksStore.clear();
                logsStore.clear();
                vocabularyStore.clear();
                for (const record of bookRecords) booksStore.put(record);
                for (const record of logRecords) logsStore.put(record);
                for (const record of vocabularyRecords) vocabularyStore.put(record);
            } catch (error) {
                if (!transaction) {
                    reject(error);
                    return;
                }
                failure = error;
                try {
                    transaction.abort();
                } catch {
                    reject(error);
                }
            }
        });
    }
}

/** 应用共享的惰性连接实例；导入本模块不会触发 IndexedDB 请求。 */
const db = new StorageDB();
export default db;

/**
 * 手动执行存储自测。
 *
 * 使用独立随机数据库而非生产仓库；finally 关闭全部测试连接并删除测试库，
 * 同时清除测试书籍和日志。清理失败也计为测试失败。
 *
 * @returns {Promise<boolean>} 全部断言及清理成功时返回 true，否则返回 false。
 * @throws {never} 测试错误会被捕获并报告，不向调用方抛出。
 * @example
 * const passed = await __testStorageDBSuite();
 */
export async function __testStorageDBSuite() {
    let passed = true;
    let testName;
    let primary;
    let secondary;

    /**
     * 输出断言并在失败时终止当前测试流程。
     *
     * @param {boolean} condition 断言结果。
     * @param {string} message 说明。
     * @returns {void}
     * @throws {Error} 断言失败。
     */
    function assert(condition, message) {
        console.assert(condition, `[storage/db] ${message}`);
        if (!condition) throw new Error(message);
    }

    try {
        // UUID 仅用于隔离临时测试数据库，与生产书籍指纹无关。
        const random = new Uint32Array(4);
        globalThis.crypto.getRandomValues(random);
        testName = `${DB_NAME}__selftest__${Array.from(random, (n) =>
            n.toString(16).padStart(8, '0')).join('')}`;

        primary = new StorageDB(testName);
        secondary = new StorageDB(testName);

        const [connection, reused] = await Promise.all([
            primary.open(),
            primary.open(),
        ]);
        assert(connection === reused, '并发 open 应复用同一连接');
        assert(connection.version === DB_VERSION, '数据库版本应为 v4');

        const schema = connection.transaction(
            [BOOKS_STORE, LOGS_STORE, SETTINGS_STORE, VOCABULARY_STORE],
            'readonly',
        );
        const books = schema.objectStore(BOOKS_STORE);
        assert(books.keyPath === 'id', 'books 应使用 id 主键');
        assert(schema.objectStore(LOGS_STORE).keyPath === 'date', '日志应使用 date 主键');
        assert(schema.objectStore(SETTINGS_STORE).keyPath === 'key', '设置快照应使用 key 主键');
        const vocabulary = schema.objectStore(VOCABULARY_STORE);
        assert(vocabulary.keyPath === 'id', '生词本应使用 id 主键');
        assert(vocabulary.indexNames.contains(WORD_INDEX), '生词本应存在 word 索引');
        assert(vocabulary.indexNames.contains(BOOK_ID_INDEX), '生词本应存在 bookId 索引');
        assert(vocabulary.indexNames.contains(CREATED_AT_INDEX), '生词本应存在 createdAt 索引');
        assert(books.indexNames.contains(UPDATED_AT_INDEX), '应存在 updatedAt 索引');
        assert(books.indexNames.contains(READING_STATUS_INDEX), '应存在 readingStatus 索引');
        assert((await primary.getAllBooks()).length === 0, '空库应返回空数组');

        await primary.saveSettings({
            'weread:ai:profiles': new Proxy({ apiKey: 'secret' }, {}),
            'weread:gist:token': 'gist-token',
        });
        const savedSetting = await primary.getSetting('weread:ai:profiles');
        assert(savedSetting?.value === '{"apiKey":"secret"}', '设置对象应脱敏后序列化为字符串');
        assert(Number.isSafeInteger(savedSetting.updatedAt), '设置快照应写入毫秒整数时间戳');
        assert((await primary.getAllSettings()).length === 2, '应读取全部设置快照');
        assert(await primary.deleteSetting('weread:gist:token'), '应删除已有设置快照');
        assert(await primary.getSetting('weread:gist:token') === null, '删除后设置快照应为空');

        const bookId = 'bk_st_0000000000000001';
        const image = new Blob(['test-image'], { type: 'image/png' });
        const book = new Proxy({
            id: bookId,
            title: '存储测试书籍',
            chapters: new Proxy([
                new Proxy({
                    title: '第一章',
                    content: '中文正文 🌌',
                    paragraphs: new Proxy([{ text: '深层段落' }], {}),
                    image,
                    bytes: new Uint8Array([0, 128, 255]),
                }, {}),
            ], {}),
            notes: [],
        }, {});

        assert(await primary.saveBook(book) === bookId, '保存应返回书籍 ID');
        const restored = await primary.getBook(bookId);
        assert(restored?.title === book.title, '书名应一致');
        assert(restored.chapters[0].content === '中文正文 🌌', 'Unicode 正文应一致');
        assert(restored.chapters[0].paragraphs[0].text === '深层段落', '深层 Proxy 应被复制');
        assert(await restored.chapters[0].image.text() === 'test-image', 'Blob 内容应保留');
        assert(restored.chapters[0].bytes[2] === 255, '二进制数据应保留');
        assert(!Object.hasOwn(book, 'updatedAt'), '保存不得修改调用方对象');

        const today = localToday();
        await secondary.open();

        // 两个独立连接并发累加，验证 readwrite 事务不会丢失更新。
        await Promise.all(Array.from({ length: 12 }, (_, index) =>
            (index % 2 === 0 ? primary : secondary).recordReadingTime(0.5, today)));

        const logs = await primary.getReadingLogs(today, today);
        assert(logs.length === 1 && logs[0].readMinutes === 6, '并发累计应为 6 分钟');
        assert(logs[0].notesCreated === 0, '新增日志笔记数应为 0');

        assert(await primary.deleteBook(bookId), '删除已有书籍应返回 true');
        assert(await primary.getBook(bookId) === null, '删除后应返回 null');
        assert(await primary.deleteBook(bookId) === false, '重复删除应返回 false');
    } catch (error) {
        passed = false;
        console.error('[storage/db] 自测失败：', error);
    } finally {
        const closed = await Promise.allSettled(
            [primary, secondary].filter(Boolean).map((storage) => storage.close()),
        );
        if (closed.some((result) => result.status === 'rejected')) {
            passed = false;
        }

        if (testName) {
            try {
                await new Promise((resolve, reject) => {
                    const request = globalThis.indexedDB.deleteDatabase(testName);
                    request.onsuccess = () => resolve();
                    request.onerror = () => reject(request.error);
                    request.onblocked = () => reject(new Error(`测试库清理被阻塞：${testName}`));
                });
            } catch (error) {
                passed = false;
                console.error('[storage/db] 测试数据清理失败：', error);
            }
        }
    }

    return passed;
}

/**
 * 生词本仓库与 v3 → v4 迁移隔离自测。
 * 使用独立随机 UUID 数据库，finally 关闭连接并删除测试库。
 *
 * @returns {Promise<boolean>} 全部断言与清理成功时为 true。
 */
export async function __testVocabularyDBSuite() {
    let passed = true;
    let testName;
    let storage;

    function assert(condition, message) {
        console.assert(condition, `[storage/vocabulary] ${message}`);
        if (!condition) throw new Error(message);
    }

    function randomUuid() {
        if (typeof globalThis.crypto?.randomUUID === 'function') {
            return globalThis.crypto.randomUUID();
        }
        const bytes = new Uint8Array(16);
        globalThis.crypto.getRandomValues(bytes);
        bytes[6] = (bytes[6] & 0x0F) | 0x40;
        bytes[8] = (bytes[8] & 0x3F) | 0x80;
        const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }

    function createLegacyV3Database(name, bookId) {
        return new Promise((resolve, reject) => {
            const request = globalThis.indexedDB.open(name, 3);
            request.onupgradeneeded = () => {
                const database = request.result;
                const books = database.createObjectStore(BOOKS_STORE, { keyPath: 'id' });
                books.createIndex(UPDATED_AT_INDEX, UPDATED_AT_INDEX, { unique: false });
                books.createIndex(READING_STATUS_INDEX, READING_STATUS_INDEX, { unique: false });
                database.createObjectStore(LOGS_STORE, { keyPath: 'date' });
                database.createObjectStore(SETTINGS_STORE, { keyPath: 'key' });
            };
            request.onerror = () => reject(request.error || new Error('旧版本测试库创建失败。'));
            request.onsuccess = () => {
                const database = request.result;
                const transaction = database.transaction(
                    [BOOKS_STORE, LOGS_STORE, SETTINGS_STORE],
                    'readwrite',
                );
                transaction.objectStore(BOOKS_STORE).put({
                    id: bookId,
                    title: '迁移前旧书',
                    updatedAt: 1,
                });
                transaction.objectStore(LOGS_STORE).put({
                    date: '2026-10-30',
                    readMinutes: 12,
                    notesCreated: 2,
                    updatedAt: 1,
                });
                transaction.objectStore(SETTINGS_STORE).put({
                    key: 'weread:legacy',
                    value: 'preserved',
                    updatedAt: 1,
                });
                transaction.oncomplete = () => {
                    database.close();
                    resolve();
                };
                transaction.onerror = () => {
                    database.close();
                    reject(transaction.error || new Error('旧版本测试数据写入失败。'));
                };
                transaction.onabort = () => {
                    database.close();
                    reject(transaction.error || new Error('旧版本测试数据写入已中止。'));
                };
            };
        });
    }

    try {
        testName = `${DB_NAME}__vocab_selftest__${randomUuid()}`;
        const legacyBookId = 'bk_st_legacy0000001';
        await createLegacyV3Database(testName, legacyBookId);

        storage = new StorageDB(testName);
        const connection = await storage.open();
        assert(connection.version === DB_VERSION && DB_VERSION === 4, '数据库应迁移至 v4');
        assert(connection.objectStoreNames.contains(VOCABULARY_STORE), '应创建 vocabulary 仓库');
        assert(connection.objectStoreNames.contains(BOOKS_STORE), '迁移不得删除 books 仓库');
        assert(connection.objectStoreNames.contains(LOGS_STORE), '迁移不得删除 reading_logs 仓库');
        assert(connection.objectStoreNames.contains(SETTINGS_STORE), '迁移不得删除 settings 仓库');

        const schema = connection.transaction([VOCABULARY_STORE], 'readonly');
        const vocabulary = schema.objectStore(VOCABULARY_STORE);
        assert(vocabulary.keyPath === 'id', 'vocabulary 应使用 id 主键');
        for (const name of [WORD_INDEX, BOOK_ID_INDEX, CREATED_AT_INDEX]) {
            const index = vocabulary.index(name);
            assert(index.unique === false, `${name} 应是非唯一索引`);
        }

        assert((await storage.getBook(legacyBookId))?.title === '迁移前旧书', 'books 数据不得丢失');
        const legacyLogs = await storage.getReadingLogs('2026-10-30', '2026-10-30');
        assert(legacyLogs[0]?.readMinutes === 12, 'reading_logs 数据不得丢失');
        assert((await storage.getSetting('weread:legacy'))?.value === 'preserved', 'settings 数据不得丢失');

        const bookId = 'bk_st_vocabulary001';
        const otherBookId = 'bk_st_vocabulary002';
        const alphaId = await storage.saveVocabularyWord(new Proxy({
            word: 'alpha',
            displayWord: 'Alpha',
            bookId,
            contextSentence: 'context-'.repeat(100),
            extra: 'kept',
            ignored: () => 'drop',
        }, {}));
        const betaId = await storage.saveVocabularyWord({ word: 'BETA', bookId });
        const gammaId = await storage.saveVocabularyWord({ word: 'Gamma', bookId: otherBookId });
        const deltaId = await storage.saveVocabularyWord({ word: 'Delta', bookId });

        assert(/^voc_\d+_[a-z0-9]+$/.test(alphaId), '应生成规范生词主键');
        const alpha = await storage.getVocabulary(alphaId);
        assert(alpha.word === 'alpha' && alpha.displayWord === 'Alpha', 'word 应规范化并保留原词形');
        assert(alpha.reviewStage === 0, 'reviewStage 默认应为 0');
        assert(alpha.contextSentence.length === MAX_CONTEXT_SENTENCE_LENGTH, '上下文例句应截断');
        assert(alpha.extra === 'kept' && !Object.hasOwn(alpha, 'ignored'), '扩展字段应脱敏保留');
        assert(Number.isSafeInteger(alpha.createdAt) && Number.isSafeInteger(alpha.updatedAt), '时间戳应为毫秒整数');

        const createdAt = alpha.createdAt;
        await storage.saveVocabularyWord({
            id: alphaId,
            word: 'ALPHA',
            bookId,
            reviewStage: 3,
            contextSentence: 'updated context',
        });
        const updatedAlpha = await storage.getVocabulary(alphaId);
        assert(updatedAlpha.createdAt === createdAt, '更新不得改写 createdAt');
        assert(updatedAlpha.reviewStage === 3, '更新应保存 reviewStage');

        const collected = await storage.isWordCollected('aLpHa', bookId);
        assert(collected?.id === alphaId, '大小写不敏感查询应命中最新记录');
        assert(await storage.isWordCollected('alpha', otherBookId) === null, 'bookId 过滤应隔离');
        assert((await storage.getVocabularyList({ bookId })).length === 3, 'bookId 索引应返回本书记录');
        assert((await storage.getVocabularyList({ word: 'BETA' })).length === 1, 'word 索引应大小写不敏感');
        assert(await storage.countVocabulary() === 4, '总生词数应为 4');
        assert(await storage.countVocabulary(bookId) === 3, '本书生词数应为 3');

        const pageOne = await storage.getVocabularyList({ bookId, limit: 1 });
        const pageTwo = await storage.getVocabularyList({ bookId, limit: 1, cursor: pageOne[0] });
        assert(pageOne.length === 1 && pageTwo.length === 1, 'createdAt 游标应支持分页');
        assert(pageOne[0].id !== pageTwo[0].id, '游标分页不得重复记录');
        const defaultPageOne = await storage.getVocabularyList({ limit: 1 });
        const defaultPageTwo = await storage.getVocabularyList({ limit: 1, cursor: defaultPageOne[0] });
        assert(defaultPageOne[0].id !== defaultPageTwo[0].id, '默认 createdAt 索引游标不得重复记录');
        assert(defaultPageOne[0].createdAt >= defaultPageTwo[0].createdAt, '默认列表应按时间倒序');
        const ascending = await storage.getVocabularyList({ bookId, order: 'asc' });
        assert(ascending.length === 3, '应支持升序输出');

        // advance() 物理跳页：以全量倒序结果作为基准，逐页比对同序切片。
        const allDescending = await storage.getVocabularyList({ limit: 100 });
        const offsetFirst = await storage.getVocabularyList({ limit: 2, offset: 0 });
        const offsetSecond = await storage.getVocabularyList({ limit: 2, offset: 2 });
        assert(allDescending.length === 4, '全量倒序应返回 4 条');
        assert(offsetFirst.length === 2 && offsetSecond.length === 2, '前两页应各满 2 条');
        assert(offsetFirst.every((record, index) => record.id === allDescending[index].id),
            'offset=0 必须与全量倒序前两条完全一致');
        assert(offsetSecond.every((record, index) => record.id === allDescending[index + 2].id),
            'offset=2 必须在物理跳页后接续后两条');
        const beyondOffset = await storage.getVocabularyList({ limit: 2, offset: 9999 });
        assert(Array.isArray(beyondOffset) && beyondOffset.length === 0,
            '越界 offset 必须安全返回空数组而不是抛错');
        const negativeOffset = await storage.getVocabularyList({ limit: 2, offset: -1 });
        assert(negativeOffset.length === 2 && negativeOffset[0].id === allDescending[0].id,
            '负 offset 必须回落为 0');
        const zeroLimit = await storage.getVocabularyList({ limit: 0 });
        assert(Array.isArray(zeroLimit) && zeroLimit.length === 0, 'limit=0 必须短路返回空数组');
        const filteredOffset = await storage.getVocabularyList({ bookId, limit: 1, offset: 1 });
        assert(filteredOffset.length === 1 && filteredOffset[0].id === ascending[1].id,
            '索引筛选路径必须与游标路径保持同一 offset 切片语义');

        assert(await storage.deleteVocabularyWord(alphaId), '删除已有生词应返回 true');
        assert(await storage.getVocabulary(alphaId) === null, '删除后应返回 null');
        assert(await storage.deleteVocabularyWord(alphaId) === false, '重复删除应返回 false');
        assert(await storage.countVocabulary() === 3, '删除后总数应减少');
        assert(betaId && gammaId && deltaId, '其余生词应已写入');
    } catch (error) {
        passed = false;
        console.error('[storage/db] 生词本自测失败：', error);
    } finally {
        if (storage) {
            try {
                await storage.close();
            } catch (error) {
                passed = false;
                console.error('[storage/db] 生词本测试连接关闭失败：', error);
            }
        }
        if (testName) {
            try {
                await new Promise((resolve, reject) => {
                    const request = globalThis.indexedDB.deleteDatabase(testName);
                    request.onsuccess = () => resolve();
                    request.onerror = () => reject(request.error);
                    request.onblocked = () => reject(new Error(`生词本测试库清理被阻塞：${testName}`));
                });
            } catch (error) {
                passed = false;
                console.error('[storage/db] 生词本测试库清理失败：', error);
            }
        }
    }

    return passed;
}

/**
 * 纯内存短路自测：limit <= 0 必须在开启任何 IndexedDB 事务前返回 []。
 *
 * 该套件刻意不依赖 indexedDB 全局：若短路被破坏，构造函数与 open()
 * 会在 Node 环境中直接失败，从而把回归暴露成红灯。
 *
 * @returns {Promise<boolean>} 全部断言通过时为 true。
 */
export async function __testVocabularyPageShortCircuitSuite() {
    let passed = true;
    const assert = (condition, message) => {
        if (!condition) throw new Error('[storage/vocabulary-page] ' + message);
    };
    const storage = new StorageDB(`${DB_NAME}__shortcircuit__`);

    try {
        assert(Array.isArray(await storage.getVocabularyList({ limit: 0 }))
            && (await storage.getVocabularyList({ limit: 0 })).length === 0,
        'limit=0 必须返回空数组且不触碰 IndexedDB');
        assert((await storage.getVocabularyList({ limit: -3 })).length === 0,
            '负 limit 必须优雅返回空数组');
        assert((await storage.getVocabularyList({ offset: -1, limit: 0 })).length === 0,
            '负 offset 与零 limit 组合仍应短路');

        let rejected = null;
        try {
            await storage.getVocabularyList({ limit: 2.5 });
        } catch (error) {
            rejected = error;
        }
        assert(rejected instanceof TypeError, '非整数 limit 仍应抛 TypeError');

        let filterRejected = null;
        try {
            await storage.getVocabularyList(null);
        } catch (error) {
            filterRejected = error;
        }
        assert(filterRejected instanceof TypeError, '非对象 filter 仍应抛 TypeError');
    } catch (error) {
        passed = false;
        console.error('[storage/vocabulary-page] 自测失败：', error);
    }

    return passed;
}
