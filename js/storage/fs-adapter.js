/**
 * @module storage/fs-adapter
 * @description 本地文件金库门面：目录绑定、单书 JSON 分治、防抖串行落盘与恢复。
 *
 * 运行时仍以 IndexedDB 为热点存储；本适配器只承接异步物理镜像。相同路径的
 * createWritable 调用由内存队列串行化，避免同一文件出现并行写流。
 */

import { VaultDriver } from './fs-driver.js';
import { projectBookMeta, projectShelfIndex, serializeJson } from './fs-json.js';
import { buildFilename, generateBookMarkdown } from '../services/export-service.js';

const DEBOUNCE_MS = 500;
const BOOKS_DIRECTORY = Object.freeze(['database', 'books']);
/** 原书二进制金库目录：与 database/books/ 同级同构。 */
const FILES_DIRECTORY = Object.freeze(['database', 'files']);
const SAFE_EXTENSION = /^[a-z0-9]{1,8}$/;
const MIME_EXTENSION_FALLBACK = Object.freeze({
    'application/epub+zip': 'epub',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'application/x-mobipocket-ebook': 'mobi',
    'application/vnd.amazon.ebook': 'azw3',
    'application/x-mobi8-ebook': 'azw3',
    'application/fb2+xml': 'fb2',
    'application/x-fictionbook+xml': 'fb2',
});
const NOTES_DIRECTORY = 'notes';
/** 无法解析 frontmatter 归属的镜像：对所有 bookId 都按“他人占用”处理，绝不覆盖或删除。 */
const MIRROR_UNKNOWN_OWNER = '__unknown__';
/** 镜像 frontmatter 里的归属行：用于跨会话判定 notes/{书名}.md 属于哪本书。 */
const MIRROR_BOOK_ID_LINE = /^bookId:\s*"?([^"\r\n]+)"?\s*$/m;
const SHELF_INDEX_PATH = Object.freeze(['database', 'shelf-index.json']);
/** 查词语种表逻辑路径；与绑定根目录下的 config/dict-languages.json 对应。 */
const DICT_LANGUAGES_PATH = Object.freeze(['config', 'dict-languages.json']);
const RESERVED_WINDOWS_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** 文件系统门面稳定错误枚举；调用方据此区分输入、序列化、写入与镜像失败。 */
export const FS_ERROR_CODES = Object.freeze({
    INVALID_INPUT: 'invalid-input',
    UNBOUND: 'unbound',
    SERIALIZE_FAILED: 'serialize-failed',
    WRITE_FAILED: 'write-failed',
    READ_FAILED: 'read-failed',
    SHELF_INDEX_EMPTY_BLOCKED: 'shelf-index-empty-blocked',
    SHELF_INDEX_SHRINK_BLOCKED: 'shelf-index-shrink-blocked',
    SHELF_INDEX_READ_FAILED: 'shelf-index-read-failed',
    MIRROR_FAILED: 'mirror-failed',
    UNKNOWN: 'unknown',
});

/**
 * 从镜像 Markdown 的 frontmatter 解析 bookId 归属；解析不到返回空串。
 *
 * @param {string} text 镜像全文。
 * @returns {string} frontmatter 中的 bookId。
 */
function parseMirrorBookId(text) {
    if (typeof text !== 'string' || !text.startsWith('---')) return '';
    const end = text.indexOf('\n---', 3);
    const frontmatter = end === -1 ? text.slice(0, 512) : text.slice(0, end);
    const match = MIRROR_BOOK_ID_LINE.exec(frontmatter);
    return match ? match[1].trim() : '';
}

/**
 * 镜像生命周期错误：code 直接映射到 lastMirrorFailure，用于区分“无法确认归属”与“确实不存在”。
 */
class MirrorLifecycleError extends Error {
    constructor(code, path, message, cause) {
        super(message);
        this.name = 'MirrorLifecycleError';
        this.code = code;
        this.path = path;
        this.cause = cause;
    }
}

/**
 * 把 `notes/{name}.md` 归一成相对文件名；已是相对名则原样返回，避免出现 notes/notes/ 前缀。
 *
 * @param {string|null|undefined} path 目标路径。
 * @returns {string|null} 相对 notes/ 的文件名，或 null。
 */
function mirrorNameFromPath(path) {
    if (typeof path !== 'string' || !path) return null;
    const prefix = NOTES_DIRECTORY + '/';
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function hasRenderableNotes(notes) {
    return Array.isArray(notes) && notes.some((note) =>
        note && typeof note === 'object' && note.isDeleted !== true
        && ((typeof note.quote === 'string' && note.quote.trim())
            || (typeof note.comment === 'string' && note.comment.trim())));
}

function assertBookId(bookId) {
    if (typeof bookId !== 'string' || !bookId || bookId !== bookId.trim()) {
        throw new TypeError('bookId 必须是非空字符串且不能包含首尾空白。');
    }
    if (bookId === '.' || bookId === '..' || /[\/\\\u0000-\u001f<>:"|?*]/.test(bookId)) {
        throw new TypeError('bookId 包含不安全的文件名字符。');
    }
    if (RESERVED_WINDOWS_NAME.test(bookId.split('.')[0])) {
        throw new TypeError('bookId 使用了系统保留文件名。');
    }
}

/**
 * 解析安全文件扩展名：显式 ext → file.name 后缀 → MIME 降级 → 'bin'。
 *
 * @param {string} [ext] 显式扩展名（可带前导点）。
 * @param {{name?:string, type?:string}} [file] 原书 File/Blob。
 * @returns {string} 仅含 [a-z0-9]{1,8} 的安全扩展名。
 */
export function resolveBookFileExtension(ext, file = null) {
    const explicit = typeof ext === 'string' ? ext.trim().toLowerCase().replace(/^\./, '') : '';
    if (SAFE_EXTENSION.test(explicit)) return explicit;

    const name = typeof file?.name === 'string' ? file.name : '';
    const dot = name.lastIndexOf('.');
    if (dot > 0 && dot < name.length - 1) {
        const fromName = name.slice(dot + 1).trim().toLowerCase();
        if (SAFE_EXTENSION.test(fromName)) return fromName;
    }

    const mime = typeof file?.type === 'string' ? file.type.trim().toLowerCase() : '';
    return MIME_EXTENSION_FALLBACK[mime] || 'bin';
}

export class FileSystemAdapter {
    #driver;
    #debounceMs;
    #setTimer;
    #clearTimer;
    #writeQueue = new Map();
    #scheduled = new Map();
    #bound = null;
    #bookQueues = new Map();
    #mirrorFilesByBook = new Map();
    #mirrorBookByFile = new Map();
    #mirrorQueue = Promise.resolve();
    #lastMirrorFailure = null;
    #lastError = null;

    constructor({
        driver = new VaultDriver(),
        debounceMs = DEBOUNCE_MS,
        setTimer = globalThis.setTimeout.bind(globalThis),
        clearTimer = globalThis.clearTimeout.bind(globalThis),
    } = {}) {
        this.#driver = driver;
        this.#debounceMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : DEBOUNCE_MS;
        this.#setTimer = setTimer;
        this.#clearTimer = clearTimer;
    }

    isSupported() {
        return this.#driver.isSupported();
    }

    async bindDirectory() {
        try {
            this.#bound = Boolean(await this.#driver.bindDirectory());
            return this.#bound;
        } catch {
            this.#bound = false;
            return false;
        }
    }

    async getStoredHandle() {
        const handle = await this.#driver.getStoredHandle();
        this.#bound = Boolean(handle);
        return handle;
    }

    /** 最近一次镜像生命周期失败详情（bookId/code/path/message）；成功或未操作为 null。 */
    get lastMirrorFailure() {
        return this.#lastMirrorFailure;
    }

    /** 最近一次门面失败详情（code/message/cause）；成功操作后清空。 */
    get lastError() {
        return this.#lastError;
    }

    #recordError(code, message, cause = null, details = {}) {
        this.#lastError = {
            code,
            message: String(message || ''),
            ...details,
        };
        if (cause) this.#lastError.cause = cause;
    }

    #clearError() {
        this.#lastError = null;
    }

    async verifyPermission(handle, readWrite = true) {
        return this.#driver.verifyPermission(handle, readWrite);
    }

    async unbindDirectory() {
        // 解绑前先冲刷防抖队列与按书串行队列，避免用户刚触发的元数据与镜像写入被静默丢弃。
        await this.#flushScheduled();
        await Promise.allSettled([...this.#bookQueues.values()]);
        await this.#driver.unbindDirectory();
        this.#bound = false;
    }

    async writeFile(pathSegments, content) {
        try {
            await this.#enqueueWrite(pathSegments, content);
            this.#clearError();
            return true;
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.WRITE_FAILED, error?.message || '写入失败', error);
            return false;
        }
    }

    async readFile(pathSegments, isJson = true) {
        let text;
        try {
            text = await this.#driver.readFile(pathSegments);
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.READ_FAILED, error?.message || '读取失败', error);
            return null;
        }
        if (text === null) return null;
        try {
            const result = isJson ? JSON.parse(text) : text;
            this.#clearError();
            return result;
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.READ_FAILED, error?.message || '解析失败', error);
            return null;
        }
    }

    /** 恢复阶段逐项读取配置；单文件损坏只降级本项为空对象。 */
    async #readRestoreObject(pathSegments, label) {
        try {
            const text = await this.#driver.readFile(pathSegments);
            if (text == null) return {};
            const value = JSON.parse(text);
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new TypeError(label + ' JSON 根值必须是对象。');
            }
            return value;
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.READ_FAILED, error?.message || '读取失败', error);
            console.warn(
                '[storage/fs-adapter] ' + label + '读取失败，已隔离并回退为空对象：' + pathSegments.join('/'),
                error,
            );
            return {};
        }
    }

    /**
     * 写入单书元数据，并同步 notes/{安全书名}.md 派生镜像的生命周期。
     *
     * database/books/{bookId}.json 始终是唯一真源：JSON 写入失败照旧抛出；镜像侧失败不回滚
     * JSON，只写 lastMirrorFailure 并返回 false。同一 bookId 的 JSON、镜像写入与旧镜像清理
     * 走同一串行队列；改名先写新镜像再删旧镜像，删空清理该 bookId 名下镜像；不同 bookId
     * 撞同名镜像时禁止覆盖，返回 mirror-conflict。
     *
     * @param {string} bookId 书籍指纹 ID。
     * @param {Object} bookMeta 书籍元数据（含 notes）。
     * @returns {Promise<boolean>} JSON 与镜像生命周期全部成功时为 true。
     */
    async saveBookMeta(bookId, bookMeta) {
        try {
            assertBookId(bookId);
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.INVALID_INPUT, error?.message || 'bookId 无效', error);
            return false;
        }
        if (this.#bound !== true) {
            this.#recordError(FS_ERROR_CODES.UNBOUND, '本地工作区尚未绑定目录。');
            return false;
        }
        try {
            return await this.#withBookQueue(bookId, async () => {
                let payload;
                let serialized;
                try {
                    payload = projectBookMeta(bookId, bookMeta);
                    serialized = serializeJson(payload);
                } catch (error) {
                    this.#recordError(
                        FS_ERROR_CODES.SERIALIZE_FAILED,
                        error?.message || '单书 JSON 序列化失败',
                        error,
                    );
                    return false;
                }
                try {
                    await this.#enqueueWrite(
                        [...BOOKS_DIRECTORY, `${bookId}.json`],
                        serialized,
                    );
                } catch (error) {
                    this.#recordError(
                        FS_ERROR_CODES.WRITE_FAILED,
                        error?.message || '单书 JSON 写入失败',
                        error,
                    );
                    return false;
                }
                const mirrored = await this.#syncBookMirror(bookId, payload);
                if (!mirrored) {
                    this.#recordError(
                        FS_ERROR_CODES.MIRROR_FAILED,
                        this.#lastMirrorFailure?.message || '镜像生命周期失败',
                        null,
                        {
                            mirrorCode: this.#lastMirrorFailure?.code,
                            path: this.#lastMirrorFailure?.path,
                        },
                    );
                    return false;
                }
                this.#clearError();
                return true;
            });
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.UNKNOWN, error?.message || '单书保存失败', error);
            return false;
        }
    }

    /** 同一 bookId 的保存串行化；任务失败不阻断后续队列。 */
    #withBookQueue(bookId, task) {
        const previous = this.#bookQueues.get(bookId) || Promise.resolve();
        const run = previous.then(task, task);
        const settled = run.catch(() => {});
        this.#bookQueues.set(bookId, settled);
        settled.then(() => {
            if (this.#bookQueues.get(bookId) === settled) this.#bookQueues.delete(bookId);
        });
        return run;
    }

    /**
     * 镜像生命周期统一临界区：所有 bookId 的归属检查、写入与清理都排进同一条串行队列，
     * 避免两本书同时判定“目标不存在”后依次覆盖同一份镜像。
     *
     * @param {string} bookId 书籍指纹 ID。
     * @param {Object} payload projectBookMeta 投影后的单书快照。
     * @returns {Promise<boolean>} 镜像侧全部成功时为 true。
     */
    #syncBookMirror(bookId, payload) {
        const run = this.#mirrorQueue.then(
            () => this.#syncBookMirrorLocked(bookId, payload),
            () => this.#syncBookMirrorLocked(bookId, payload),
        );
        this.#mirrorQueue = run.then(() => {}, () => {});
        return run;
    }

    /** 临界区内部实现：调用方必须已进入 #mirrorQueue。 */
    async #syncBookMirrorLocked(bookId, payload) {
        let owned;
        try {
            owned = await this.#ownedMirrorFiles(bookId);
        } catch (error) {
            const code = error?.code === 'mirror-owner-read-failed' ? 'mirror-owner-read-failed' : 'mirror-scan-failed';
            return this.#mirrorFailure(bookId, code, null, error);
        }

        let target = null;
        let markdown = null;

        if (hasRenderableNotes(payload.notes)) {
            target = buildFilename(payload, new Date(), { mirror: true });
            try {
                markdown = generateBookMarkdown(payload, { domain: '/' });
            } catch (error) {
                return this.#mirrorFailure(bookId, 'mirror-render-failed', target, error);
            }
            try {
                await this.#refreshMirrorOwners();
            } catch (error) {
                const code = error?.code === 'mirror-owner-read-failed' ? 'mirror-owner-read-failed' : 'mirror-scan-failed';
                return this.#mirrorFailure(bookId, code, target, error);
            }
            if (this.#hasForeignOwner(bookId, target)) {
                return this.#mirrorFailure(bookId, 'mirror-conflict', target,
                    new Error(`镜像已被其他书籍占用：${NOTES_DIRECTORY}/${target}`));
            }
            try {
                await this.#enqueueWrite([NOTES_DIRECTORY, target], markdown);
            } catch (error) {
                return this.#mirrorFailure(bookId, 'mirror-write-failed', target, error);
            }
            this.#registerMirror(target, bookId);
            owned.add(target);
        }

        const cleanupFailures = [];
        for (const name of [...owned]) {
            if (name === target) continue;
            try {
                await this.#removeMirrorFile(name);
            } catch (error) {
                cleanupFailures.push({ name, error });
                continue;
            }
            owned.delete(name);
            if (this.#mirrorBookByFile.get(name) === bookId) this.#mirrorBookByFile.delete(name);
        }

        this.#mirrorFilesByBook.set(bookId, new Set(owned));

        if (cleanupFailures.length) {
            const first = cleanupFailures[0];
            return this.#mirrorFailure(bookId, 'mirror-cleanup-failed', first.name, first.error);
        }
        this.#lastMirrorFailure = null;
        return true;
    }

    /**
     * 该 bookId 名下已知镜像集合：先刷新归属索引，再取本书记名文件。
     *
     * @param {string} bookId 书籍指纹 ID。
     * @returns {Promise<Set<string>>} 文件名集合。
     */
    async #ownedMirrorFiles(bookId) {
        await this.#refreshMirrorOwners();
        return new Set(this.#mirrorFilesByBook.get(bookId) || []);
    }

    /**
     * 刷新 notes/ 归属索引：每次同步都重新列举目录，只读取尚未登记的镜像 frontmatter。
     * 列举失败抛 `mirror-scan-failed`、归属读取失败抛 `mirror-owner-read-failed`，都不缓存
     * “已完成”，下一次保存会重试。
     *
     * @returns {Promise<void>}
     * @throws {MirrorLifecycleError} 目录列举或归属读取失败。
     */
    async #refreshMirrorOwners() {
        let names;
        try {
            names = await this.#driver.listFiles([NOTES_DIRECTORY]);
        } catch (error) {
            throw new MirrorLifecycleError('mirror-scan-failed', null,
                `无法枚举 ${NOTES_DIRECTORY}/ 目录，镜像归属不可信。`, error);
        }

        for (const name of names || []) {
            if (this.#mirrorBookByFile.has(name)) continue;
            let text;
            try {
                text = await this.#driver.readFile([NOTES_DIRECTORY, name]);
            } catch (error) {
                throw new MirrorLifecycleError('mirror-owner-read-failed', `${NOTES_DIRECTORY}/${name}`,
                    `无法读取既有镜像归属：${NOTES_DIRECTORY}/${name}`, error);
            }
            // 列举与读取之间文件已消失：按“确实不存在”处理。
            if (text == null) continue;
            const owner = parseMirrorBookId(text);
            this.#registerMirror(name, owner || MIRROR_UNKNOWN_OWNER);
        }
    }

    #registerMirror(name, owner) {
        this.#mirrorBookByFile.set(name, owner);
        if (!this.#mirrorFilesByBook.has(owner)) this.#mirrorFilesByBook.set(owner, new Set());
        this.#mirrorFilesByBook.get(owner).add(name);
    }

    /**
     * 目标镜像是否已被其他 bookId 占用；判定只依赖已刷新的归属索引。
     * 归属不明（无 frontmatter bookId）按他人占用处理，绝不覆盖。
     *
     * @param {string} bookId 当前书籍。
     * @param {string} name 目标镜像文件名。
     * @returns {boolean} 存在外部归属返回 true。
     */
    #hasForeignOwner(bookId, name) {
        const known = this.#mirrorBookByFile.get(name);
        return Boolean(known) && known !== bookId;
    }

    async #removeMirrorFile(name) {
        if (typeof this.#driver.removeFile !== 'function') {
            throw new Error('金库驱动不支持删除文件，无法清理旧镜像。');
        }
        await this.#driver.removeFile([NOTES_DIRECTORY, name]);
    }

    #mirrorFailure(bookId, code, path, error) {
        // 优先用调用点给的相对名；缺省时回退到错误对象携带的 path，并统一去掉 notes/ 前缀。
        const name = mirrorNameFromPath(path ?? error?.path ?? null);
        this.#lastMirrorFailure = {
            bookId,
            code,
            path: name ? `${NOTES_DIRECTORY}/${name}` : '',
            message: error?.message || String(error || ''),
        };
        this.#recordError(
            FS_ERROR_CODES.MIRROR_FAILED,
            this.#lastMirrorFailure.message,
            error,
            { mirrorCode: code, path: this.#lastMirrorFailure.path },
        );
        console.warn(`[storage/fs-adapter] 镜像生命周期失败（${code}）：${bookId}` +
            (name ? ` → ${NOTES_DIRECTORY}/${name}` : ''), error);
        return false;
    }

    /**
     * 读取既有书架索引的 ID 集合；缺失视为空集合，读取或结构异常时 fail-closed。
     *
     * @returns {Promise<Set<string>|null>} 旧索引 ID 集合；未知旧状态返回 null。
     */
    async #readShelfIndexIds() {
        let text;
        try {
            text = await this.#driver.readFile([...SHELF_INDEX_PATH]);
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                error?.message || '书架索引读取失败',
                error,
            );
            return null;
        }
        if (text == null) return new Set();

        let index;
        try {
            index = JSON.parse(text);
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                error?.message || '书架索引解析失败',
                error,
            );
            return null;
        }
        if (!index || typeof index !== 'object' || Array.isArray(index) || !Array.isArray(index.books)) {
            this.#recordError(
                FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                '书架索引结构无效：books 必须是数组。',
            );
            return null;
        }

        const ids = new Set();
        for (const book of index.books) {
            if (!book || typeof book !== 'object' || Array.isArray(book)
                || typeof book.id !== 'string' || !book.id.trim()) {
                this.#recordError(
                    FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                    '书架索引结构无效：书籍条目缺少有效 id。',
                );
                return null;
            }
            ids.add(book.id);
        }
        return ids;
    }

    /**
     * 判断 database/books 是否仍有有效单书 JSON；用于阻止空索引覆盖真源。
     *
     * @returns {Promise<boolean|null>} 有/无有效单书；扫描或读取失败返回 null。
     */
    async #hasValidBookMetaFiles() {
        let names;
        try {
            names = typeof this.#driver.listFiles === 'function'
                ? await this.#driver.listFiles([...BOOKS_DIRECTORY])
                : null;
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                error?.message || '单书索引枚举失败',
                error,
            );
            return null;
        }
        if (!Array.isArray(names)) {
            this.#recordError(
                FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                '单书索引不可用，无法确认书架是否为空。',
            );
            return null;
        }

        for (const name of names) {
            if (typeof name !== 'string' || !name.endsWith('.json')) continue;
            let text;
            try {
                text = await this.#driver.readFile([...BOOKS_DIRECTORY, name]);
            } catch (error) {
                this.#recordError(
                    FS_ERROR_CODES.SHELF_INDEX_READ_FAILED,
                    error?.message || '单书索引读取失败',
                    error,
                );
                return null;
            }
            if (text == null) continue;
            let book;
            try {
                book = JSON.parse(text);
            } catch {
                continue;
            }
            if (!book || typeof book !== 'object' || Array.isArray(book)) continue;
            if (book.isDeleted === true) continue;
            const fallbackId = name.slice(0, -'.json'.length);
            if (typeof book.id === 'string' && book.id.trim()) return true;
            if (fallbackId) return true;
        }
        return false;
    }

    /**
     * 写入书架轻量索引，默认拒绝空覆盖与静默 ID 缩减。
     *
     * 旧索引缺失视为首次写入；读取或解析失败时 fail-closed，不覆盖未知旧状态。
     * 合法删除必须显式传入 `allowShrink: true`，建议同时传入 `deletedIds` 精确放行；
     * 只要存在不在 `deletedIds` 内的被移除 ID，仍按缩减拒绝。
     *
     * @param {Object[]} booksList 当前书架轻量条目。
     * @param {{allowShrink?: boolean, deletedIds?: string[]}} [options] 显式删除放行。
     * @returns {Promise<boolean>} 通过护栏并写入成功返回 true；护栏拒绝或写入失败返回 false。
     */
    async saveShelfIndex(booksList, options = {}) {
        if (this.#bound !== true) {
            this.#recordError(FS_ERROR_CODES.UNBOUND, '本地工作区尚未绑定目录。');
            return false;
        }
        if (!Array.isArray(booksList)) {
            this.#recordError(FS_ERROR_CODES.INVALID_INPUT, 'booksList 必须是数组。');
            return false;
        }
        let payload;
        try {
            payload = projectShelfIndex(booksList);
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.SERIALIZE_FAILED, error?.message || '书架索引序列化失败', error);
            return false;
        }

        const oldIds = await this.#readShelfIndexIds();
        if (oldIds === null) return false;

        const incomingIds = new Set(payload.books.map((book) => book.id));
        const removedIds = [...oldIds].filter((id) => !incomingIds.has(id));
        const allowedIds = Array.isArray(options?.deletedIds)
            ? new Set(options.deletedIds.map((id) => String(id ?? '').trim()).filter(Boolean))
            : null;
        const allowedShrink = options?.allowShrink === true
            && (allowedIds === null || removedIds.every((id) => allowedIds.has(id)));

        if (incomingIds.size === 0 && !allowedShrink) {
            if (oldIds.size > 0) {
                this.#recordError(
                    FS_ERROR_CODES.SHELF_INDEX_EMPTY_BLOCKED,
                    '拒绝用空书架覆盖非空索引。',
                    null,
                    { existingCount: oldIds.size },
                );
                return false;
            }
            const hasBookFiles = await this.#hasValidBookMetaFiles();
            if (hasBookFiles !== false) {
                if (hasBookFiles === true) {
                    this.#recordError(
                        FS_ERROR_CODES.SHELF_INDEX_EMPTY_BLOCKED,
                        '索引为空但 database/books 仍有有效单书，拒绝再次写入空索引。',
                    );
                }
                return false;
            }
        }

        if (removedIds.length > 0 && !allowedShrink) {
            this.#recordError(
                FS_ERROR_CODES.SHELF_INDEX_SHRINK_BLOCKED,
                '拒绝未显式放行的书架索引 ID 缩减。',
                null,
                { removedIds },
            );
            return false;
        }

        let serialized;
        try {
            serialized = serializeJson(payload);
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.SERIALIZE_FAILED, error?.message || '书架索引序列化失败', error);
            return false;
        }
        try {
            await this.#scheduleWrite(SHELF_INDEX_PATH, serialized);
            this.#clearError();
            return true;
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.WRITE_FAILED, error?.message || '书架索引写入失败', error);
            return false;
        }
    }

    async saveConfig(type, payload) {
        if (type !== 'settings') {
            this.#recordError(FS_ERROR_CODES.INVALID_INPUT, 'saveConfig type 仅支持 settings。');
            return false;
        }
        if (this.#bound !== true) {
            this.#recordError(FS_ERROR_CODES.UNBOUND, '本地工作区尚未绑定目录。');
            return false;
        }
        let serialized;
        try {
            serialized = serializeJson(payload);
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.SERIALIZE_FAILED, error?.message || '配置序列化失败', error);
            return false;
        }
        try {
            await this.#enqueueWrite(['config', 'settings.json'], serialized);
            this.#clearError();
            return true;
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.WRITE_FAILED, error?.message || '配置写入失败', error);
            return false;
        }
    }

    /** 当前是否已绑定本地工作区目录。 */
    isDirectoryBound() {
        return this.#bound === true;
    }

    /**
     * 读取查词语种文件。
     *
     * 返回值通过 status 区分未绑定、缺失、损坏与成功；
     * 损坏文件不得返回半解析值，调用方应保留本地缓存。
     *
     * @returns {Promise<{status: 'ok'|'missing'|'damaged'|'unbound'|'error', value: Object|null}>}
     *   读取结果。
     */
    async readDictLanguages() {
        if (this.#bound !== true) {
            return { status: 'unbound', value: null };
        }
        let text;
        try {
            text = await this.#driver.readFile([...DICT_LANGUAGES_PATH]);
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.READ_FAILED,
                error?.message || '查词语种文件读取失败',
                error,
            );
            return { status: 'error', value: null };
        }
        if (text == null) return { status: 'missing', value: null };
        try {
            const value = JSON.parse(text);
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new TypeError('查词语种 JSON 根值必须是对象。');
            }
            this.#clearError();
            return { status: 'ok', value };
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.READ_FAILED,
                error?.message || '查词语种文件损坏',
                error,
            );
            console.warn('[storage/fs-adapter] 查词语种文件损坏，已隔离并保留本地缓存', error);
            return { status: 'damaged', value: null };
        }
    }

    /**
     * 写入查词语种文件；未绑定或序列化/物理写入失败返回 false。
     *
     * @param {Object} payload 语种文件载荷。
     * @returns {Promise<boolean>} 是否写入成功。
     */
    async saveDictLanguages(payload) {
        if (this.#bound !== true) {
            this.#recordError(FS_ERROR_CODES.UNBOUND, '本地工作区尚未绑定目录。');
            return false;
        }
        if (
            !payload
            || typeof payload !== 'object'
            || Array.isArray(payload)
            || !Array.isArray(payload.languages)
        ) {
            this.#recordError(FS_ERROR_CODES.INVALID_INPUT, '查词语种载荷必须包含 languages 数组。');
            return false;
        }
        let serialized;
        try {
            serialized = serializeJson(payload);
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.SERIALIZE_FAILED,
                error?.message || '查词语种序列化失败',
                error,
            );
            return false;
        }
        try {
            await this.#enqueueWrite([...DICT_LANGUAGES_PATH], serialized);
            this.#clearError();
            return true;
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.WRITE_FAILED,
                error?.message || '查词语种文件写入失败',
                error,
            );
            return false;
        }
    }

    async restoreFromVault() {
        await this.#flushScheduled();
        const [settings, shelfIndex, names] = await Promise.all([
            this.#readRestoreObject(['config', 'settings.json'], '普通设置'),
            this.#readRestoreObject([...SHELF_INDEX_PATH], '书架索引'),
            this.#driver.listFiles([...BOOKS_DIRECTORY]).catch(() => []),
        ]);

        const bookNames = names.filter((name) => name.endsWith('.json'));
        const entries = (await Promise.all(bookNames.map(async (name) => {
            try {
                const book = await this.readFile([...BOOKS_DIRECTORY, name]);
                if (!book || typeof book !== 'object' || Array.isArray(book)) {
                    throw new TypeError('单书 JSON 根值必须是对象。');
                }
                const fallbackId = name.slice(0, -'.json'.length);
                return [typeof book.id === 'string' ? book.id : fallbackId, book];
            } catch (error) {
                console.warn(`[storage/fs-adapter] 跳过损坏的单书文件：${name}`, error);
                return null;
            }
        }))).filter(Boolean);

        return {
            settings,
            shelfIndex,
            books: new Map(entries),
        };
    }

    /**
     * 原书二进制流式落盘至 database/files/{bookId}.{ext}。
     * 未绑定目录或只读态静默早退 false；同名路径复用既有串行写队列，杜绝句柄竞态。
     *
     * @param {string} bookId 书籍指纹 ID。
     * @param {Blob|File} fileBlob 原书二进制。
     * @param {string} [ext] 扩展名，缺省由 file.name / MIME 推导。
     * @returns {Promise<boolean>} 落盘成功返回 true。
     */
    async saveOriginalBookFile(bookId, fileBlob, ext) {
        if (this.#bound !== true) {
            this.#recordError(FS_ERROR_CODES.UNBOUND, '本地工作区尚未绑定目录。');
            return false;
        }
        try {
            assertBookId(bookId);
            if (!fileBlob || typeof fileBlob !== 'object') {
                this.#recordError(FS_ERROR_CODES.INVALID_INPUT, 'fileBlob 必须是 Blob/File。');
                return false;
            }
            const suffix = resolveBookFileExtension(ext, fileBlob);
            const pathSegments = [...FILES_DIRECTORY, `${bookId}.${suffix}`];
            try {
                await this.#scheduleWrite(
                    pathSegments,
                    fileBlob,
                    (segments, blob) => this.#driver.writeBinaryFile(segments, blob),
                );
                this.#clearError();
                return true;
            } catch (error) {
                this.#recordError(FS_ERROR_CODES.WRITE_FAILED, error?.message || '原书写入失败', error);
                return false;
            }
        } catch (error) {
            this.#recordError(FS_ERROR_CODES.INVALID_INPUT, error?.message || '原书输入无效', error);
            console.warn(`[storage/fs-adapter] 原书文件落盘失败：${bookId}`, error);
            return false;
        }
    }

    /**
     * 读取已落盘原书二进制；缺失或未绑定一律返回 null，绝不抛未捕获异常。
     * 索引不可用（扫描失败/返回非 Map）时同样返回 null，并保留扫描留下的 lastError。
     *
     * @param {string} bookId 书籍指纹 ID。
     * @param {string} [ext] 扩展名；缺省时先查索引表再精准取件。
     * @returns {Promise<File|Blob|null>} 原始 File/Blob 或 null。
     */
    async getOriginalBookFile(bookId, ext) {
        try {
            assertBookId(bookId);
            const suffix = resolveBookFileExtension(ext, null);
            if (suffix !== 'bin') {
                const file = await this.#driver.readBinaryFile([...FILES_DIRECTORY, `${bookId}.${suffix}`]);
                if (file) this.#clearError();
                return file;
            }
            const mirrors = await this.listOriginalBookFiles();
            if (!(mirrors instanceof Map)) return null;
            const entry = mirrors.get(bookId);
            if (!entry) return null;
            const file = await this.#driver.readBinaryFile([...FILES_DIRECTORY, entry.filename]);
            if (file) this.#clearError();
            return file;
        } catch (error) {
            console.warn(`[storage/fs-adapter] 原书文件读取失败：${bookId}`, error);
            return null;
        }
    }

    /**
     * 扫描 database/files，构建 Map<bookId, {ext, filename, handle}> 索引表（O(1) 查找）。
     * 成功（含空目录）返回 Map 并清空 lastError；枚举异常记录 read-failed 并返回 null，
     * 调用方不得把 null 误读为“没有任何既有镜像”。
     *
     * @returns {Promise<Map<string, {ext:string, filename:string, handle:Object}>|null>}
     *   索引表；扫描失败返回 null。
     */
    async listOriginalBookFiles() {
        // 未绑定目录是确定态（没有任何金库），不是扫描失败；保持既有空 Map 语义。
        if (this.#bound !== true) return new Map();
        try {
            const entries = typeof this.#driver.listFileEntries === 'function'
                ? await this.#driver.listFileEntries([...FILES_DIRECTORY])
                : [];
            const index = new Map();
            for (const { name, handle } of entries || []) {
                const dot = name.lastIndexOf('.');
                if (dot <= 0 || dot === name.length - 1) continue;
                const bookId = name.slice(0, dot);
                index.set(bookId, { ext: name.slice(dot + 1).toLowerCase(), filename: name, handle });
            }
            this.#clearError();
            return index;
        } catch (error) {
            this.#recordError(
                FS_ERROR_CODES.READ_FAILED,
                error?.message || '原书文件索引枚举失败',
                error,
            );
            console.warn('[storage/fs-adapter] 原书文件索引枚举失败', error);
            return null;
        }
    }

    /** 为后续 watcher 预留；当前 File System Access API 无稳定的跨标签页事件。 */
    onExternalVaultChange(_callback) {}

    #scheduleWrite(pathSegments, content, writeFn = null) {
        const key = pathSegments.join('/');
        let entry = this.#scheduled.get(key);
        if (entry) this.#clearTimer(entry.timer);

        if (!entry) {
            entry = {};
            entry.promise = new Promise((resolve, reject) => {
                entry.resolve = resolve;
                entry.reject = reject;
            });
        }
        entry.pathSegments = [...pathSegments];
        entry.content = content;
        entry.writeFn = writeFn;
        entry.timer = this.#setTimer(() => this.#dispatchScheduled(key), this.#debounceMs);
        this.#scheduled.set(key, entry);
        return entry.promise;
    }

    #dispatchScheduled(key) {
        const entry = this.#scheduled.get(key);
        if (!entry) return;
        this.#scheduled.delete(key);
        this.#enqueueWrite(entry.pathSegments, entry.content, entry.writeFn)
            .then(entry.resolve, entry.reject);
    }

    #enqueueWrite(pathSegments, content, writeFn = null) {
        const key = pathSegments.join('/');
        const previous = this.#writeQueue.get(key) || Promise.resolve();
        const operation = previous.catch(() => {}).then(async () => {
            const written = typeof writeFn === 'function'
                ? await writeFn(pathSegments, content)
                : await this.#driver.writeFile(pathSegments, content);
            if (!written) throw new Error(`物理落盘失败：${key}`);
            return true;
        });

        this.#writeQueue.set(key, operation);
        operation.finally(() => {
            if (this.#writeQueue.get(key) === operation) this.#writeQueue.delete(key);
        }).catch(() => {});
        return operation;
    }

    async #flushScheduled() {
        const tasks = [];
        for (const [key, entry] of this.#scheduled) {
            this.#clearTimer(entry.timer);
            this.#scheduled.delete(key);
            const task = this.#enqueueWrite(entry.pathSegments, entry.content, entry.writeFn);
            task.then(entry.resolve, entry.reject);
            tasks.push(task);
        }
        await Promise.allSettled([...tasks, ...this.#writeQueue.values()]);
    }

}

export const fsAdapter = new FileSystemAdapter();
export default fsAdapter;

/**
 * 纯内存 File System Access Mock 自测。不会申请目录权限或写入真实磁盘。
 *
 * @returns {Promise<boolean>} 全部断言通过时为 true。
 */
export async function __testFileSystemAdapterSuite() {
    let passed = true;
    const check = (condition, message) => {
        if (!condition) throw new Error(message);
    };

    function notFound(name) {
        const error = new Error(`Missing: ${name}`);
        error.name = 'NotFoundError';
        return error;
    }

    function createMemoryVault(writeDelay = 2) {
        let activeWriters = 0;
        let peakWriters = 0;
        const allFiles = [];

        function createFile(name) {
            let activeForFile = 0;
            const file = {
                kind: 'file',
                name,
                content: '',
                binary: null,
                peakWriters: 0,
                async text() { return file.content; },
                async getFile() {
                    if (file.binary) return file.binary;
                    return typeof Blob === 'function' ? new Blob([file.content], { type: 'text/plain' }) : null;
                },
                async createWritable() {
                    activeWriters += 1;
                    activeForFile += 1;
                    peakWriters = Math.max(peakWriters, activeWriters);
                    file.peakWriters = Math.max(file.peakWriters, activeForFile);
                    let buffer = '';
                    const binaryParts = [];
                    let settled = false;
                    const finish = () => {
                        if (!settled) {
                            activeWriters -= 1;
                            activeForFile -= 1;
                        }
                        settled = true;
                    };
                    const sink = {
                        async write(chunk) {
                            await new Promise((resolve) => setTimeout(resolve, writeDelay));
                            if (typeof chunk === 'string') buffer += chunk;
                            else binaryParts.push(chunk);
                        },
                        async close() {
                            await new Promise((resolve) => setTimeout(resolve, writeDelay));
                            if (binaryParts.length) {
                                file.binary = typeof Blob === 'function'
                                    ? new Blob(binaryParts, { type: binaryParts[0]?.type || 'application/octet-stream' })
                                    : { parts: binaryParts };
                                file.content = '';
                            } else {
                                file.content = buffer;
                                file.binary = null;
                            }
                            finish();
                        },
                        async abort() { finish(); },
                    };
                    // 真实 FileSystemWritableFileStream 同时具备 getWriter 与 write/close，
                    // Mock 以真 WritableStream 承载 pipeTo 流式路径，并补齐便捷方法。
                    if (typeof WritableStream === 'function') {
                        const stream = new WritableStream(sink);
                        // 惰性取 writer：文本路径用 write/close，二进制路径交给 pipeTo 自行加锁，
                        // 二者互斥，避免「Cannot pipe to a locked stream」竞态。
                        let writer = null;
                        const lock = () => (writer ??= stream.getWriter());
                        stream.write = (chunk) => lock().write(chunk);
                        stream.close = () => lock().close();
                        stream.abort = (reason) => lock().abort(reason);
                        return stream;
                    }
                    return sink;
                },
            };
            allFiles.push(file);
            return file;
        }

        function createDirectory(name) {
            const directory = {
                kind: 'directory',
                name,
                dirs: new Map(),
                files: new Map(),
                queryPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                async getDirectoryHandle(childName, { create = false } = {}) {
                    if (!this.dirs.has(childName)) {
                        if (!create) throw notFound(childName);
                        this.dirs.set(childName, createDirectory(childName));
                    }
                    return this.dirs.get(childName);
                },
                async getFileHandle(fileName, { create = false } = {}) {
                    if (!this.files.has(fileName)) {
                        if (!create) throw notFound(fileName);
                        this.files.set(fileName, createFile(fileName));
                    }
                    return this.files.get(fileName);
                },
                async *entries() {
                    yield* this.dirs.entries();
                    yield* this.files.entries();
                },
                async removeEntry(childName) {
                    if (!this.dirs.delete(childName) && !this.files.delete(childName)) {
                        throw notFound(childName);
                    }
                },
            };
            return directory;
        }

        const root = createDirectory('memory-vault');
        return { root, getPeakWriters: () => peakWriters, getMaxFilePeakWriters: () => Math.max(0, ...allFiles.map(file => file.peakWriters)) };
    }

    function createMemoryHandleStore() {
        let stored = null;
        return {
            async get() { return stored; },
            async put(handle) { stored = handle; },
            async delete() { stored = null; },
        };
    }

    try {
        const vault = createMemoryVault();
        const handleStore = createMemoryHandleStore();
        const driver = new VaultDriver({
            handleStore,
            scope: { showDirectoryPicker: async () => vault.root },
        });
        const adapter = new FileSystemAdapter({ driver, debounceMs: 8 });

        check(adapter.isSupported(), '应嗅探到 showDirectoryPicker');
        check(await adapter.bindDirectory(), '内存目录应绑定成功');
        check(await adapter.getStoredHandle() === vault.root, '目录句柄应持久化并回读');
        check(await adapter.verifyPermission(vault.root, true), '读写权限校验应通过');

        const bookId = 'bk_st_mock0001';
        const reactiveBook = new Proxy({
            title: '旧标题',
            chapters: new Proxy([{ content: '不应落盘的大正文' }], {}),
            coverImage: new Uint8Array([1, 2, 3]),
            toc: new Proxy([
                new Proxy({ label: '第一章', href: 'ch0.xhtml', pageNumber: 1,
                    subitems: [{ label: '1.1 节', href: 'ch0.xhtml#s1' }] }, {}),
                new Proxy({ label: '第二章', href: 'ch1.xhtml', depth: 0 }, {}),
            ], {}),
            notes: new Proxy([new Proxy({
                id: 'note-1',
                chapterIndex: 0,
                chapterTitle: '第一章',
                pIdx: 2,
                startOffset: 3,
                endOffset: 7,
                quote: '划线内容',
                comment: '想法内容',
                styleType: 'underline',
                text: '划线内容',
                thought: '想法内容',
                paragraphText: '不应落盘',
                createdAt: new Date('2026-10-30T00:00:00.000Z'),
            }, {})], {}),
        }, {});
        const firstSave = adapter.saveBookMeta(bookId, reactiveBook);
        const finalSave = adapter.saveBookMeta(bookId, { ...reactiveBook, title: '最终标题' });
        await Promise.all([firstSave, finalSave]);

        const bookPayload = await adapter.readFile(['database', 'books', `${bookId}.json`]);
        check(bookPayload.title === '最终标题', '防抖应保留最后一次单书快照');
        check(bookPayload.notes[0].thought === '想法内容', '划线与想法应落盘');
        check(bookPayload.notes[0].quote === '划线内容' && bookPayload.notes[0].comment === '想法内容',
            'quote/comment 白名单字段必须无损保留');
        check(bookPayload.notes[0].pIdx === 2 && bookPayload.notes[0].endOffset === 7,
            '笔记坐标字段必须无损保留');
        check(!Object.hasOwn(bookPayload.notes[0], 'paragraphText'), '非白名单笔记字段不得落盘');
        check(bookPayload.notes[0].createdAt === '2026-10-30T00:00:00.000Z', 'Date 应安全序列化');
        check(!Object.hasOwn(bookPayload, 'chapters'), '章节正文不得进入单书 JSON');
        check(!Object.hasOwn(bookPayload, 'coverImage'), '封面二进制不得进入单书 JSON');
        check(Array.isArray(bookPayload.toc) && bookPayload.toc.length === 2, 'toc 应随元数据安全落盘');
        check(bookPayload.toc[0].label === '第一章' && bookPayload.toc[0].href === 'ch0.xhtml',
            'toc 条目应保留 label/href');
        check(bookPayload.toc[0].pageNumber === 1, 'toc 条目应保留 pageNumber');
        check(Array.isArray(bookPayload.toc[0].subitems) && bookPayload.toc[0].subitems[0].label === '1.1 节',
            'toc 嵌套子项应递归投影保留');
        check(bookPayload.toc[1].depth === 0, 'toc 条目应保留 depth');

        const notesDirectory = vault.root.dirs.get('notes');
        const markdown = notesDirectory?.files.get('最终标题.md')?.content || '';
        check(!notesDirectory?.files.has('《最终标题》.md'), '镜像文件名不得再带书名号');
        check(markdown.includes('title: "最终标题"'), 'notes 目录应生成安全书名 Markdown');
        check(markdown.includes('totalNotes: 1'), 'Markdown Frontmatter 应统计有效笔记');
        check(markdown.includes('> 划线内容') && markdown.includes('发表想法**：想法内容'),
            'Markdown 应保留引用原文与想法批注');

        await adapter.saveShelfIndex([{
            id: bookId,
            title: '最终标题',
            progress: 42,
            notes: [{ id: 'n1', text: 'x' }, { id: 'n2', text: 'y', isDeleted: true }],
            chapters: [{ content: 'heavy' }],
            coverImage: new Blob(['heavy']),
        }]);
        const shelf = await adapter.readFile(['database', 'shelf-index.json']);
        check(shelf.bookCount === 1 && shelf.books[0].progress === 42, '书架索引应保留轻量指标');
        check(shelf.books[0].noteCount === 1, '书架索引应统计有效笔记数');
        check(!Object.hasOwn(shelf.books[0], 'chapters'), '书架索引不得包含正文');
        check(!Object.hasOwn(shelf.books[0], 'coverImage'), '书架索引不得包含封面');

        await adapter.saveConfig('settings', new Proxy({ theme: 'snow' }, {}));
        check((await adapter.readFile(['config', 'settings.json'])).theme === 'snow', '普通设置应独立落盘');
        check(await adapter.saveConfig('secure', new Proxy({ apiKey: 'secret' }, {})) === false,
            '工作区适配器必须拒绝保存 secure 配置');
        check(adapter.lastError?.code === FS_ERROR_CODES.INVALID_INPUT, '拒绝 secure 配置应记录 invalid-input');
        check(await adapter.readFile(['config', 'secure-keys.json']) === null, '拒绝后不得生成 secure-keys.json');
        await adapter.writeFile(['config', 'secure-keys.json'], JSON.stringify({ apiKey: 'legacy-secret' }));

        await Promise.all([
            adapter.writeFile(['database', 'queue.json'], 'A'),
            adapter.writeFile(['database', 'queue.json'], 'B'),
            adapter.writeFile(['database', 'queue.json'], 'C'),
        ]);
        check(await adapter.readFile(['database', 'queue.json'], false) === 'C', '同路径写队列应保持调用顺序');
        check(vault.getMaxFilePeakWriters() === 1, '同一路径不得并行打开 createWritable');
        check(await adapter.writeFile(['../escape.json'], 'x') === false, '路径穿越必须被拒绝');
        await adapter.writeFile(['database', 'books', 'broken.json'], '{not-json');

        const originalWarn = console.warn;
        const warnings = [];
        console.warn = (...args) => warnings.push(args);
        let restored;
        try {
            restored = await adapter.restoreFromVault();
        } finally {
            console.warn = originalWarn;
        }
        check(restored.settings.theme === 'snow', '恢复应包含设置');
        check(!Object.hasOwn(restored, 'secureKeys'), '恢复不得读取 secure-keys.json');
        check(restored.shelfIndex.books.length === 1, '恢复应包含书架索引');
        check(restored.books.get(bookId)?.title === '最终标题', '恢复应按 bookId 重建 Map');
        check(restored.books.size === 1, '损坏单书文件不应中断其余书籍恢复');
        check(warnings.some(args => String(args[0]).includes('broken.json')), '损坏单书应输出警告');

        await adapter.writeFile(['config', 'settings.json'], '{broken');
        await adapter.writeFile(['config', 'secure-keys.json'], '{broken-secret');
        await adapter.writeFile(['database', 'shelf-index.json'], '[]');
        const originalWarnForConfigs = console.warn;
        const configWarnings = [];
        console.warn = (...args) => configWarnings.push(args);
        let degraded;
        try {
            degraded = await adapter.restoreFromVault();
        } finally {
            console.warn = originalWarnForConfigs;
        }
        check(Object.keys(degraded.settings).length === 0, '损坏设置应降级为空对象');
        check(!Object.hasOwn(degraded, 'secureKeys'), '损坏的 secure-keys.json 不得被读取或告警');
        check(Object.keys(degraded.shelfIndex).length === 0, '损坏书架索引应独立降级');
        check(degraded.books.get(bookId)?.title === '最终标题', '配置损坏不得阻断有效单书恢复');
        check(configWarnings.filter(args => String(args[0]).includes('已隔离并回退')).length >= 2,
            '设置与书架索引损坏应分别输出隔离 warning');

        // ── 场景 1：原书二进制流式落盘 + database/files 索引 + 路径串行锁 ──
        const binaryBlob = new Blob(
            [new Uint8Array(100 * 1024).fill(7), 'test-binary-data'],
            { type: 'application/epub+zip' },
        );
        check(await adapter.saveOriginalBookFile('bk_st_mock_01', binaryBlob, 'epub') === true,
            '原书二进制落盘应返回 true');
        const filesDir = vault.root.dirs.get('database')?.dirs.get('files');
        const landed = filesDir?.files.get('bk_st_mock_01.epub');
        check(Boolean(landed), 'database/files/ 下应生成 bk_st_mock_01.epub');
        check(landed?.binary?.size === binaryBlob.size, '落盘字节数应与源 Blob 完全一致');
        check(landed?.peakWriters === 1, '单个原书文件不得并行打开 createWritable');
        const filesIndex = await adapter.listOriginalBookFiles();
        check(filesIndex.get('bk_st_mock_01')?.ext === 'epub', '索引应包含 bk_st_mock_01 且 ext=epub');
        check(filesIndex.get('bk_st_mock_01')?.filename === 'bk_st_mock_01.epub', '索引应记录完整文件名');
        check(typeof filesIndex.get('bk_st_mock_01')?.handle?.getFile === 'function',
            '索引应携带文件句柄以支持 O(1) 取用');
        const roundTripped = await adapter.getOriginalBookFile('bk_st_mock_01', 'epub');
        check(roundTripped?.size === binaryBlob.size, 'getOriginalBookFile 应回读同尺寸二进制');
        const roundTrippedNoExt = await adapter.getOriginalBookFile('bk_st_mock_01');
        check(roundTrippedNoExt?.size === binaryBlob.size, '省略扩展名时应经索引表精准取件');
        check(await adapter.getOriginalBookFile('bk_st_missing', 'epub') === null, '缺失文件必须安全返回 null');
        check(await adapter.getOriginalBookFile('../escape', 'epub') === null, '路径穿越 bookId 必须被拒绝为 null');
        check(await adapter.saveOriginalBookFile('bk_st_mock_01', null, 'epub') === false,
            '空 Blob 入参应静默失败');
        // 并发同名写入 3 次：防抖 + 路径串行锁收敛为单一写流，无句柄竞态与锁泄漏
        const concurrentWrites = await Promise.all([
            adapter.saveOriginalBookFile('bk_st_mock_01', binaryBlob, 'epub'),
            adapter.saveOriginalBookFile('bk_st_mock_01', binaryBlob, 'epub'),
            adapter.saveOriginalBookFile('bk_st_mock_01', binaryBlob, 'epub'),
        ]);
        check(concurrentWrites.every(Boolean) === true, '并发同名写入应全部返回 true');
        check(landed.peakWriters === 1, '并发同名写入必须维持单文件串行流');
        check(vault.getMaxFilePeakWriters() === 1, '并发后全局写流峰值仍应为 1（无锁泄漏）');

        // ── 场景 4：同名不同版本指纹幂等性（各自独立持久化 / 同文件安全覆写）──
        const { generateBookFingerprint } = await import('./fingerprint.js');
        const idV1 = await generateBookFingerprint('同名书', [{ title: '第一章', content: '版本一正文' }]);
        const idV2 = await generateBookFingerprint('同名书', [{ title: '第一章', content: '版本二修订正文' }]);
        check(idV1 !== idV2, '同名不同内容必须派生不同 bookId');
        const blobV1 = new Blob(['v1-binary'], { type: 'application/epub+zip' });
        const blobV2 = new Blob(['v2-binary-longer'], { type: 'application/epub+zip' });
        check(await adapter.saveOriginalBookFile(idV1, blobV1, 'epub') === true, '版本一原书应落盘');
        check(await adapter.saveOriginalBookFile(idV2, blobV2, 'epub') === true, '版本二原书应独立落盘');
        let vaultIndex = await adapter.listOriginalBookFiles();
        check(vaultIndex.has(idV1) && vaultIndex.has(idV2), '两个版本应各自独立持久化，互不覆盖碰撞');
        check((await adapter.getOriginalBookFile(idV1, 'epub'))?.size === blobV1.size
            && (await adapter.getOriginalBookFile(idV2))?.size === blobV2.size,
        '两版本回读尺寸应各自匹配');
        check(await adapter.saveOriginalBookFile(idV1, new Blob(['v1-binary'], { type: 'application/epub+zip' }), 'epub') === true,
            '相同文件重复导入应命中同一 bookId 并安全覆写');
        vaultIndex = await adapter.listOriginalBookFiles();
        check(vaultIndex.size === 3, '重复导入不得新增磁盘条目（单一真源）：实际 ' + vaultIndex.size);
        check(filesDir.files.size === 3, 'database/files 物理文件数应恒为 3：实际 ' + filesDir.files.size);

        adapter.onExternalVaultChange(() => {});
        const pendingFlush = adapter.saveBookMeta(bookId, { title: '解绑前冲刷', notes: [] });
        await adapter.unbindDirectory();
        await pendingFlush;
        const directBookFile = vault.root.dirs.get('database')?.dirs.get('books')
            ?.files.get(`${bookId}.json`);
        check(JSON.parse(directBookFile?.content || '{}').title === '解绑前冲刷', '解绑前必须冲刷防抖写入');
        check(await adapter.getStoredHandle() === null, '解绑后不应残留目录句柄');
        check(await adapter.writeFile(['database', 'after-unbind.json'], 'x') === false, '解绑后写入应失败');
        check(await adapter.saveOriginalBookFile('bk_st_mock_01', binaryBlob, 'epub') === false,
            '未绑定/只读态原书落盘必须静默早退 false');
        check(await adapter.getOriginalBookFile('bk_st_mock_01', 'epub') === null,
            '未绑定态原书读取必须安全返回 null');
        check((await adapter.listOriginalBookFiles()).size === 0,
            '未绑定态索引枚举必须降级为空 Map');

        const unsupported = new FileSystemAdapter({
            driver: new VaultDriver({ handleStore: createMemoryHandleStore(), scope: {} }),
        });
        check(!unsupported.isSupported(), '不支持 API 时应准确返回 false');
        check(await unsupported.bindDirectory() === false, '不支持 API 时绑定应返回 false');
    } catch (error) {
        passed = false;
        console.error('[storage/fs-adapter] 自测失败：', error);
    }

    return passed;
}
