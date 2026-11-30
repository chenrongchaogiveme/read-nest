/**
 * @module services/card-exporter
 * @description 生词卡片导出：Anki TSV、Obsidian Markdown、白名单投影与下载胶水。
 * 除下载胶水与 Markdown 的 ISO 时间戳外，不读取 DOM、IndexedDB 或 Vue 运行时。
 */

import { projectVocabList, VOCAB_EXPORT_FIELDS } from './export-service.js';

const VOCAB_FIELDS = VOCAB_EXPORT_FIELDS;

export { projectVocabList };

const DOWNLOAD_URL_LIFETIME_MS = 60_000;

function text(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeAnkiText(value) {
    return text(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\t/g, ' ')
        .replace(/\r\n?|\n/g, '<br>');
}

function highlightAnki(context, word) {
    const source = text(context);
    const target = text(word).trim();
    if (!target) return escapeAnkiText(source);

    return source
        .split(new RegExp(`(${escapeRegExp(target)})`, 'gi'))
        .map((part, index) => index % 2 === 1
            ? `<b>${escapeAnkiText(part)}</b>`
            : escapeAnkiText(part))
        .join('');
}

function escapeMarkdown(value) {
    return text(value)
        .replace(/\\/g, '\\\\')
        .replace(/([`*_{}\[\]()#!|>~<])/g, '\\$1')
        .replace(/^([ \t]*)([-+])(?=\s)/gm, '$1\\$2')
        .replace(/^([ \t]*\d+)([.)])(?=\s)/gm, '$1\\$2');
}

function markdownInline(value) {
    return escapeMarkdown(value)
        .replace(/\t/g, ' ')
        .replace(/\r\n?|\n/g, '<br>');
}

function highlightMarkdown(context, word) {
    const source = text(context);
    const target = text(word).trim();
    if (!target) return markdownInline(source);

    return source
        .split(new RegExp(`(${escapeRegExp(target)})`, 'gi'))
        .map((part, index) => index % 2 === 1
            ? `**${escapeMarkdown(part)}**`
            : markdownInline(part))
        .join('');
}

function tagSegment(value) {
    return text(value)
        .trim()
        .replace(/[^\p{L}\p{N}_-]+/gu, '-')
        .replace(/-+/g, '-')
        .replace(/^[-_]+|[-_]+$/g, '') || '未分类';
}

function singleLine(value, fallback = '') {
    const line = text(value).replace(/\s+/g, ' ').trim();
    return line || fallback;
}

function resolveExportedAt(options) {
    const source = options.exportedAt ?? options.now ?? new Date();
    const date = source instanceof Date ? source : new Date(source);
    if (Number.isNaN(date.getTime())) throw new TypeError('exportedAt 必须是有效日期或 ISO 字符串。');
    return date.toISOString();
}

function groupVocabulary(projected, groupBy) {
    const groups = new Map();
    for (const item of projected) {
        const display = text(item.displayWord) || text(item.word) || '未命名单词';
        const key = groupBy === 'letter'
            ? (/^[a-z]$/i.test(Array.from(display)[0] || '') ? Array.from(display)[0].toUpperCase() : '#')
            : singleLine(item.bookTitle, '未命名书籍');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }

    for (const items of groups.values()) {
        items.sort((left, right) => {
            const leftWord = text(left.displayWord) || text(left.word);
            const rightWord = text(right.displayWord) || text(right.word);
            return leftWord.localeCompare(rightWord, 'zh-Hans-CN', { sensitivity: 'base' });
        });
    }

    return [...groups.entries()].sort(([left], [right]) => {
        if (left === '#') return 1;
        if (right === '#') return -1;
        return left.localeCompare(right, 'zh-Hans-CN');
    });
}

/**
 * 导出 Anki 制表符文本。每行固定四列，字段内换行转 `<br>`。
 *
 * @param {Array<Object>} vocabList 生词列表。
 * @returns {string} Anki TSV 文本。
 */
export function exportToAnkiTsv(vocabList) {
    if (!Array.isArray(vocabList)) throw new TypeError('vocabList 必须是数组。');
    const rows = projectVocabList(vocabList).map((item) => {
        const display = text(item.displayWord) || text(item.word);
        const context = highlightAnki(item.contextSentence, display);
        const bookTitle = escapeAnkiText(item.bookTitle);
        const source = bookTitle ? `— 《${bookTitle}》` : '';
        const contextAndBook = [context, source].filter(Boolean).join(' ');
        return [
            escapeAnkiText(display),
            escapeAnkiText(item.phonetic),
            escapeAnkiText(item.translation),
            contextAndBook,
        ].join('\t');
    });
    return rows.length ? `${rows.join('\n')}\n` : '';
}

/**
 * 导出带 YAML Frontmatter 的 Obsidian Markdown 文档。
 *
 * @param {Array<Object>} vocabList 生词列表。
 * @param {{groupBy?: 'book'|'letter'|'alphabet', exportedAt?: Date|string, now?: Date|string}} [options]
 * @returns {string} Markdown 文档。
 */
export function exportToObsidianMarkdown(vocabList, options = {}) {
    if (!Array.isArray(vocabList)) throw new TypeError('vocabList 必须是数组。');
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('options 必须是对象。');
    }

    const groupBy = options.groupBy === 'letter' || options.groupBy === 'alphabet'
        ? 'letter'
        : options.groupBy === undefined || options.groupBy === 'book' ? 'book' : null;
    if (!groupBy) throw new TypeError('options.groupBy 仅支持 book、letter 或 alphabet。');

    const projected = projectVocabList(vocabList);
    const exportedAt = resolveExportedAt(options);
    const groups = groupVocabulary(projected, groupBy);
    const body = groups.map(([group, items]) => {
        const heading = groupBy === 'book' ? `## 《${escapeMarkdown(group)}》` : `## ${group}`;
        const entries = items.map((item) => {
            const display = text(item.displayWord) || text(item.word) || '未命名单词';
            const phonetic = text(item.phonetic).trim();
            const bookTitle = singleLine(item.bookTitle, '未命名书籍');
            const translation = markdownInline(item.translation) || '—';
            const context = highlightMarkdown(item.contextSentence, display) || '—';
            return [
                `> [!note] **${escapeMarkdown(singleLine(display))}**${phonetic ? ` ${escapeMarkdown(singleLine(phonetic))}` : ''}`,
                '>',
                `> **释义**：${translation}`,
                '>',
                `> > ${context}`,
                '>',
                `> — 《${escapeMarkdown(singleLine(bookTitle))}》 #voc/${tagSegment(bookTitle)}`,
            ].join('\n');
        }).join('\n\n');
        return `${heading}\n\n${entries}`;
    }).join('\n\n');

    return [
        '---',
        'tags: [weread/vocabulary]',
        `totalCount: ${projected.length}`,
        `exportedAt: "${exportedAt}"`,
        '---',
        '',
        body || '_暂无生词_',
        '',
    ].join('\n');
}

/**
 * 使用 Blob 与临时 Object URL 触发浏览器下载。
 *
 * @param {string} content 文件内容。
 * @param {string} filename 下载文件名。
 * @param {string} mimeType MIME 类型。
 * @returns {void}
 */
export function downloadBlobFile(content, filename, mimeType) {
    if (typeof content !== 'string' || typeof filename !== 'string' || !filename.trim()) {
        throw new TypeError('downloadBlobFile 需要有效的内容与文件名。');
    }

    const document = globalThis.document;
    const BlobType = globalThis.Blob;
    const Url = globalThis.URL;
    if (!document?.body || typeof BlobType !== 'function'
        || typeof Url?.createObjectURL !== 'function'
        || typeof Url?.revokeObjectURL !== 'function') {
        return;
    }

    let objectUrl;
    let anchor;
    try {
        const blob = new BlobType([content], { type: mimeType || 'application/octet-stream' });
        objectUrl = Url.createObjectURL(blob);
        anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.hidden = true;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        anchor = undefined;

        const pendingUrl = objectUrl;
        objectUrl = undefined;
        globalThis.setTimeout(() => {
            try {
                Url.revokeObjectURL(pendingUrl);
            } catch {
                // 页面卸载后浏览器会回收残留对象 URL。
            }
        }, DOWNLOAD_URL_LIFETIME_MS);
    } catch {
        // 下载属于可降级能力，调用方不需要因浏览器下载策略中断主流程。
    } finally {
        anchor?.remove();
        if (objectUrl) {
            try {
                Url.revokeObjectURL(objectUrl);
            } catch {
                // 同上，不覆盖主流程结果。
            }
        }
    }
}

/**
 * 纯内存自测；不会创建 DOM、Blob URL 或下载文件。
 *
 * @returns {Promise<boolean>} 全部断言通过时为 true。
 */
export async function __testCardExporterSuite() {
    let passed = true;
    const assert = (condition, message) => {
        if (!condition) throw new Error(message);
    };

    try {
        const source = new Proxy({
            id: 'voc_1',
            word: 'apple',
            displayWord: 'Apple',
            phonetic: '/ˈæp.əl/',
            translation: '苹果\n可数名词',
            contextSentence: 'An Apple\tis\nfresh.',
            bookId: 'bk_1',
            bookTitle: 'Book A',
            createdAt: 123,
            uiExpanded: true,
            tempProxy: new Proxy({ dirty: true }, {}),
        }, {});

        const projected = projectVocabList([source]);
        assert(projected.length === 1 && projected[0] !== source, '投影应创建纯普通对象');
        assert(
            JSON.stringify(Object.keys(projected[0]).sort()) === JSON.stringify([...VOCAB_FIELDS].sort()),
            '投影必须严格限定白名单字段',
        );
        assert(!Object.hasOwn(projected[0], 'uiExpanded'), '临时 UI 状态必须剔除');
        assert(!Object.hasOwn(projected[0], 'tempProxy'), '扩展 Proxy 字段必须剔除');

        const anki = exportToAnkiTsv([source]);
        const ankiRow = anki.trimEnd().split('\n')[0];
        assert(ankiRow.split('\t').length === 4, 'Anki 每行必须严格四列');
        assert(ankiRow.includes('<br>'), 'Anki 换行必须转为 <br>');
        assert(ankiRow.includes('苹果<br>可数名词'), 'Anki 释义换行必须转为 <br>');
        assert(ankiRow.includes('<b>Apple</b>'), 'Anki 例句单词必须加粗');
        assert(ankiRow.includes('— 《Book A》'), 'Anki 例句尾部必须携带书籍来源');
        assert(ankiRow.includes('&quot;') === false, '无引号输入不应产生额外实体');
        assert(!ankiRow.includes('\r'), 'Anki 不得保留回车符');

        const markdown = exportToObsidianMarkdown([source], {
            exportedAt: '2026-10-30T08:00:00.000Z',
        });
        assert(markdown.startsWith('---\n'), 'Obsidian 文档必须以 Frontmatter 开始');
        assert(markdown.includes('tags: [weread/vocabulary]'), 'Frontmatter 必须含固定标签');
        assert(markdown.includes('totalCount: 1'), 'Frontmatter 必须含总数量');
        assert(markdown.includes('exportedAt: "2026-10-30T08:00:00.000Z"'), '必须输出 ISO 时间');
        assert(markdown.indexOf('\n---\n', 4) > 0, 'Frontmatter 必须正确闭合');
        assert(markdown.includes('## 《Book A》'), '默认必须按书名分组');
        assert(markdown.includes('> [!note] **Apple**'), '单词条目必须使用 Callout');
        assert(markdown.includes('**Apple**') && markdown.includes('#voc/Book-A'), '必须含高亮与双链标签');
        assert(!markdown.includes('\t'), 'Markdown 不应残留制表符');

        const letterMarkdown = exportToObsidianMarkdown([source], {
            groupBy: 'letter',
            exportedAt: '2026-10-30T08:00:00.000Z',
        });
        assert(letterMarkdown.includes('## A'), '字母索引模式必须输出 ## A 分组');

        const quoteRow = exportToAnkiTsv([{ word: 'quote', displayWord: 'quote', contextSentence: 'Say "yes" now' }])
            .trimEnd();
        assert(quoteRow.includes('&quot;yes&quot;'), '双引号必须安全转义');
        assert(quoteRow.split('\t').length === 4, '含引号内容仍须保持四列');
    } catch (error) {
        passed = false;
        console.error('[services/card-exporter] 自测失败：', error);
    }

    return passed;
}
