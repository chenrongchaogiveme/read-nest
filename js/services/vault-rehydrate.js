/**
 * @module services/vault-rehydrate
 * @description 本地金库原书二进制冷源自愈引擎：镜像派发 + 待挂载占位书反灌。
 *
 * 职责边界：
 *   - 只承接「原书文件镜像写入」与「database/files 冷源反灌」两件事；
 *   - 不触碰 UI、不引入任何构建依赖；所有异常就地吞没转 console.warn，
 *     保证前台阅读、书架渲染与即时交互永不被物理磁盘 IO 阻塞或击穿；
 *   - 落库数据一律经 deepToRaw() 递归脱敏，时间戳统一 Date.now() 毫秒整数。
 */

import fsAdapter from '../storage/fs-adapter.js';
import { resolveBookFileExtension } from '../storage/fs-adapter.js';

/** 冷源反灌允许合入图书对象的字段白名单（正文/目录/封面等重资产）。 */
const REHYDRATE_FIELDS = Object.freeze([
    'title', 'author', 'format', 'engineType', 'mimeType', 'fileSize',
    'chapters', 'toc', 'sectionCount', 'numPages', 'cover', 'coverImage',
    'readerFile', 'readerFileName',
]);

/**
 * 非阻塞派发原书二进制镜像写入。
 *
 * @param {string} bookId 书籍指纹 ID。
 * @param {Blob|File} file 原书文件。
 * @param {Object} [adapter] 文件金库适配器，缺省使用单例。
 * @returns {Promise<boolean>} 是否成功派发落盘（绝不 reject）。
 */
export function mirrorOriginalFileToVault(bookId, file, adapter = fsAdapter) {
    if (typeof bookId !== 'string' || !bookId || !file
        || typeof adapter?.saveOriginalBookFile !== 'function') {
        return Promise.resolve(false);
    }
    const ext = resolveBookFileExtension('', file);
    try {
        return Promise.resolve(adapter.saveOriginalBookFile(bookId, file, ext))
            .then(Boolean)
            .catch((error) => {
                console.warn('[vault-rehydrate] 原书文件镜像写入失败：' + bookId, error);
                return false;
            });
    } catch (error) {
        console.warn('[vault-rehydrate] 原书文件镜像写入失败：' + bookId, error);
        return Promise.resolve(false);
    }
}

/**
 * 冷源自愈：把 database/files 下已落盘的原书反灌给待挂载占位书。
 *
 * @param {Object} options
 * @param {Object[]} [options.books] 书架图书列表（含占位书）。
 * @param {Function} [options.parseBookFn] 解析函数；缺省时用 resolveParseFn 懒加载。
 * @param {Function} [options.resolveParseFn] 懒解析函数提供者（避免静态引入重依赖）。
 * @param {Object} [options.db] IndexedDB 门面，用于 saveBook 刷入。
 * @param {Object} [options.adapter] 文件金库适配器。
 * @param {Function} [options.deepToRaw] 递归脱敏函数。
 * @returns {Promise<number>} 成功自愈的书籍数量。
 */
export async function rehydratePendingBooksFromVault({
    books = [],
    parseBookFn = null,
    resolveParseFn = null,
    db = null,
    adapter = fsAdapter,
    deepToRaw = (value) => value,
} = {}) {
    const pending = (Array.isArray(books) ? books : []).filter((book) => book
        && book.isDeleted !== true
        && (book.isPlaceholder === true || !book.chapters?.length));
    if (!pending.length) return 0;
    if (typeof adapter?.listOriginalBookFiles !== 'function'
        || typeof adapter?.getOriginalBookFile !== 'function') return 0;

    let index = new Map();
    try {
        index = (await adapter.listOriginalBookFiles()) || new Map();
    } catch (error) {
        console.warn('[vault-rehydrate] 原书文件索引读取失败', error);
        return 0;
    }
    if (!index.size) return 0;

    let parseBook = typeof parseBookFn === 'function' ? parseBookFn : null;
    if (!parseBook && typeof resolveParseFn === 'function') {
        try {
            parseBook = await resolveParseFn();
        } catch (error) {
            console.warn('[vault-rehydrate] 解析器懒加载失败', error);
        }
    }
    if (typeof parseBook !== 'function') return 0;

    let healed = 0;
    for (const book of pending) {
        const entry = index.get(book.id);
        if (!entry) continue;
        try {
            const file = await adapter.getOriginalBookFile(book.id, entry.ext);
            if (!file) continue;
            const parsed = await parseBook(file);
            const chapters = Array.isArray(parsed?.chapters) ? parsed.chapters : null;
            if (!chapters?.length) throw new Error('冷源解析结果缺少有效章节');

            const fields = {};
            for (const key of REHYDRATE_FIELDS) {
                if (parsed[key] !== undefined && parsed[key] !== null) fields[key] = parsed[key];
            }
            fields.file = file;
            fields.fileName = book.fileName || entry.filename;
            fields.isPlaceholder = false;
            Object.assign(book, deepToRaw(fields), { updatedAt: Date.now() });
            if (db && typeof db.saveBook === 'function') await db.saveBook(deepToRaw(book));
            healed += 1;
        } catch (error) {
            // 单本失败只降级本本：保留占位状态，绝不污染其余图书与调用栈。
            console.warn('[vault-rehydrate] 冷源反灌失败，保持占位状态：' + book.id, error);
        }
    }
    return healed;
}
