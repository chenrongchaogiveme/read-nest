/**
 * @module storage/fs-json
 * @description File System Access 金库的纯数据层：JSON 脱敏序列化与轻量投影。
 * 本模块不接触浏览器句柄或存储介质，便于独立测试和复用。
 */

const BOOK_META_FIELDS = Object.freeze([
    'title', 'author', 'readingStatus', 'currentChapter', 'progress',
    'updatedAt', 'createdAt', 'lastReadAt', 'lastLocation', 'currentPage',
    'totalPages', 'totalChapters', 'tags', 'categoryTags', 'isPinned',
    'pinnedAt', 'isDeleted', 'isPlaceholder', 'wishAddedAt', 'wishMerge',
    'mergedIntoBookId', 'mergedAt', 'folderId', 'folders', 'finishHistory',
    'toc',
]);

const NOTE_FIELDS = Object.freeze([
    'id', 'chapterIndex', 'chapterTitle', 'pIdx', 'startOffset', 'endOffset',
    'cfi', 'color', 'styleType', 'createdAt', 'updatedAt', 'isDeleted',
    'quote', 'comment', 'text', 'content', 'thought', 'note', 'style',
    'chapter', 'page', 'location', 'progress',
]);

const SHELF_FIELDS = Object.freeze([
    'title', 'author', 'readingStatus', 'currentChapter', 'progress',
    'totalChapters', 'updatedAt', 'lastReadAt', 'tags', 'categoryTags',
    'isPinned', 'pinnedAt', 'isPlaceholder', 'wishAddedAt', 'isDeleted',
    'wishMerge', 'mergedIntoBookId', 'mergedAt',
]);

/** 重建普通对象，避免 `__proto__` 等键影响原型链。 */
function setOwn(target, key, value) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

/** 仅保留 JSON 可表达的数据，并逐层读取 Proxy，剥离其响应式外壳。 */
function toJsonValue(value, ancestors = new WeakSet()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }

    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }

    if (typeof value === 'undefined') return undefined;
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
        throw new TypeError('文件金库 JSON 不支持 BigInt、函数或 Symbol。');
    }

    if (ancestors.has(value)) {
        throw new TypeError('文件金库 JSON 不支持循环引用。');
    }

    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }

    const isArray = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!isArray && prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('文件金库 JSON 仅接受普通对象、数组和 Date。');
    }

    ancestors.add(value);
    let output;
    if (isArray) {
        output = value.map((item) => {
            const safe = toJsonValue(item, ancestors);
            return safe === undefined ? null : safe;
        });
    } else {
        output = {};
        for (const key of Object.keys(value)) {
            const safe = toJsonValue(value[key], ancestors);
            if (safe !== undefined) setOwn(output, key, safe);
        }
    }
    ancestors.delete(value);
    return output;
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyFields(source, fields) {
    const output = {};
    for (const field of fields) {
        if (Object.hasOwn(source, field) && source[field] !== undefined) {
            output[field] = source[field];
        }
    }
    return output;
}

/** 笔记投影：quote/comment 必须为字符串，空白 comment 不落盘。 */
function projectNote(note) {
    const output = copyFields(note, NOTE_FIELDS);
    if (typeof output.quote !== 'string') delete output.quote;
    if (typeof output.comment !== 'string' || !output.comment.trim()) delete output.comment;
    return output;
}

/** 目录项安全投影：仅保留 label/href/pageNumber/depth，递归处理 subitems。 */
function projectTocItem(item) {
    if (!isRecord(item)) return null;
    const output = {};
    if (typeof item.label === 'string') output.label = item.label;
    if (typeof item.href === 'string') output.href = item.href;
    if (Number.isInteger(item.pageNumber)) output.pageNumber = item.pageNumber;
    if (Number.isInteger(item.depth)) output.depth = item.depth;
    if (Array.isArray(item.subitems) && item.subitems.length) {
        output.subitems = item.subitems.map(projectTocItem).filter(Boolean);
    }
    return output;
}

function copyStringArray(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/**
 * 将输入安全序列化为可读 JSON 文本。
 *
 * @param {*} value 调用方对象，可包含 Vue 3 `reactive` / `ref` 解包后的 Proxy。
 * @returns {string} 带缩进和末尾换行的 JSON。
 */
export function serializeJson(value) {
    const text = JSON.stringify(toJsonValue(value), null, 2);
    if (typeof text !== 'string') throw new TypeError('文件金库 JSON 根值必须可序列化。');
    return `${text}\n`;
}

/**
 * 生成单书元数据快照，只保留阅读指标、笔记和想法，不写入章节正文或封面二进制。
 *
 * @param {string} bookId 稳定书籍指纹。
 * @param {Object} bookMeta 书籍对象或轻量元数据。
 * @returns {Object} 脱敏后的单书 JSON 载荷。
 */
export function projectBookMeta(bookId, bookMeta) {
    if (!isRecord(bookMeta)) throw new TypeError('bookMeta 必须是普通对象。');

    const output = { id: bookId, ...copyFields(bookMeta, BOOK_META_FIELDS) };
    if (Array.isArray(bookMeta.notes)) {
        output.notes = bookMeta.notes
            .filter(isRecord)
            .map(projectNote);
    }
    // toc 安全投影：递归保留 label/href/pageNumber/depth/subitems，剥离脏对象与函数引用。
    if (Array.isArray(output.toc)) {
        output.toc = output.toc.map(projectTocItem).filter(Boolean);
    }
    return output;
}

/** 生成不含正文、封面和笔记正文的书架轻量索引。 */
export function projectShelfIndex(booksList, now = Date.now()) {
    if (!Array.isArray(booksList)) throw new TypeError('booksList 必须是数组。');

    const books = booksList.filter(isRecord).map((book) => {
        const output = { id: String(book.id ?? '') };
        Object.assign(output, copyFields(book, SHELF_FIELDS));
        if (Object.hasOwn(output, 'tags')) output.tags = copyStringArray(book.tags);
        if (Object.hasOwn(output, 'categoryTags')) output.categoryTags = copyStringArray(book.categoryTags);
        output.noteCount = Array.isArray(book.notes)
            ? book.notes.filter((note) => isRecord(note) && note.isDeleted !== true).length
            : 0;
        return output;
    }).filter((book) => book.id !== '');

    return {
        version: 1,
        updatedAt: Number.isFinite(now) ? Math.trunc(now) : Date.now(),
        bookCount: books.length,
        books,
    };
}
