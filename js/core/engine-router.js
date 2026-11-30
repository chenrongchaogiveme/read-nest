/**
 * @module core/engine-router
 * @description
 * 阅读器双引擎分流路由器，无第三方依赖，直接运行于浏览器 ESM 环境。
 *
 * 路由策略：
 * 1. 解析文件名后缀，获得候选格式。
 * 2. 最多读取前 68 字节，根据魔数优先校正候选格式。
 * 3. 未命中魔数时降级使用后缀；两者均无法识别时抛出友好错误。
 *
 * 魔数映射：
 * - PDF：偏移 0，25 50 44 46（%PDF）。
 * - ZIP/EPUB：偏移 0，50 4B 03 04（ZIP 本地文件头）。
 * - Palm/MOBI：偏移 60，BOOKMOBI 或 TEXtREAd。
 *
 * 探测限制：
 * - ZIP 魔数仅表明容器类型，本模块将其作为 EPUB 候选。
 *   完整 EPUB 合法性应由下游引擎检查 mimetype、container.xml 等内容。
 * - Palm 标识不能独立区分 MOBI 和 AZW3；合法的 .azw3 后缀会被保留。
 * - TEXtREAd 是 PalmDOC 标识，这里按业务契约归入 MOBI 路由。
 * - TXT、Markdown、FB2 无通用固定魔数，使用后缀降级识别。
 * - MIME 来自规范格式映射，不信任上传对象的 type 属性。
 */

export const ENGINE_TYPES = Object.freeze({
    FOLIATE: 'foliate',
    PDF: 'pdf',
});

export const SUPPORTED_FORMATS = Object.freeze([
    'epub',
    'pdf',
    'mobi',
    'azw3',
    'txt',
    'md',
    'fb2',
]);

/**
 * 各格式的规范 MIME 类型与引擎映射。
 * AZW3 使用 application/vnd.amazon.mobi8-ebook。
 */
const FORMAT_METADATA = Object.freeze({
    epub: Object.freeze({
        engineType: ENGINE_TYPES.FOLIATE,
        mimeType: 'application/epub+zip',
        isReflowable: true,
    }),
    pdf: Object.freeze({
        engineType: ENGINE_TYPES.PDF,
        mimeType: 'application/pdf',
        isReflowable: false,
    }),
    mobi: Object.freeze({
        engineType: ENGINE_TYPES.FOLIATE,
        mimeType: 'application/x-mobipocket-ebook',
        isReflowable: true,
    }),
    azw3: Object.freeze({
        engineType: ENGINE_TYPES.FOLIATE,
        mimeType: 'application/vnd.amazon.mobi8-ebook',
        isReflowable: true,
    }),
    txt: Object.freeze({
        engineType: ENGINE_TYPES.FOLIATE,
        mimeType: 'text/plain',
        isReflowable: true,
    }),
    md: Object.freeze({
        engineType: ENGINE_TYPES.FOLIATE,
        mimeType: 'text/markdown',
        isReflowable: true,
    }),
    fb2: Object.freeze({
        engineType: ENGINE_TYPES.FOLIATE,
        mimeType: 'application/x-fictionbook+xml',
        isReflowable: true,
    }),
});

const HEADER_BYTE_LENGTH = 68;

/** 字节按原始顺序比较，不进行整数转换，避免大小端差异。 */
const MAGIC_NUMBERS = Object.freeze([
    Object.freeze({
        format: 'pdf',
        offset: 0,
        bytes: Object.freeze([0x25, 0x50, 0x44, 0x46]),
    }),
    Object.freeze({
        format: 'epub',
        offset: 0,
        bytes: Object.freeze([0x50, 0x4b, 0x03, 0x04]),
    }),
    Object.freeze({
        format: 'mobi',
        offset: 60,
        bytes: Object.freeze([
            0x42, 0x4f, 0x4f, 0x4b, 0x4d, 0x4f, 0x42, 0x49,
        ]),
    }),
    Object.freeze({
        format: 'mobi',
        offset: 60,
        bytes: Object.freeze([
            0x54, 0x45, 0x58, 0x74, 0x52, 0x45, 0x41, 0x64,
        ]),
    }),
]);

/**
 * @typedef {Object} EngineRoute
 * @property {string} format 规范化的小写格式名。
 * @property {string} engineType foliate 或 pdf。
 * @property {string} mimeType 规范 MIME 类型。
 * @property {boolean} isReflowable 是否使用流式重排。
 * @property {boolean} supported 是否支持该格式。
 */

/**
 * @param {string} code
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {Error & { code: string }}
 */
function createRouterError(code, message, cause) {
    const error = new Error(message);
    error.name = 'EngineRouterError';
    error.code = code;

    if (cause !== undefined) {
        error.cause = cause;
    }

    return error;
}

/**
 * @param {unknown} input
 * @returns {number} 输入的总字节数。
 */
function getInputByteLength(input) {
    if (input instanceof ArrayBuffer) {
        return input.byteLength;
    }

    // File 继承 Blob，因此该判断同时覆盖浏览器 File。
    if (typeof Blob !== 'undefined' && input instanceof Blob) {
        return input.size;
    }

    throw createRouterError(
        'INVALID_INPUT',
        '请选择有效的 File、Blob 或 ArrayBuffer 文件数据。',
    );
}

/**
 * 从文件名最后一个后缀获取候选路由，不读取文件内容。
 *
 * @param {string} fileName 文件名，也允许包含路径。
 * @returns {{format: string, engineType: string, isReflowable: boolean} | null}
 */
export function getEngineTypeByExtension(fileName) {
    if (typeof fileName !== 'string') {
        return null;
    }

    const basename = fileName.trim().split(/[\\/]/).pop();
    const match = /\.([a-z0-9]+)$/i.exec(basename || '');

    if (!match) {
        return null;
    }

    const format = match[1].toLowerCase();

    if (!Object.prototype.hasOwnProperty.call(FORMAT_METADATA, format)) {
        return null;
    }

    const metadata = FORMAT_METADATA[format];

    return {
        format,
        engineType: metadata.engineType,
        isReflowable: metadata.isReflowable,
    };
}

/**
 * 仅嗅探文件头；空内容、短头或未知魔数返回 null。
 * 输入类型错误及读取失败分别抛出 INVALID_INPUT、FILE_READ_FAILED。
 *
 * @param {Blob | ArrayBuffer} bufferOrBlob
 * @returns {Promise<string | null>} pdf、epub、mobi 或 null。
 */
export async function sniffMagicNumber(bufferOrBlob) {
    const byteLength = getInputByteLength(bufferOrBlob);

    if (byteLength === 0) {
        return null;
    }

    let header;

    try {
        if (bufferOrBlob instanceof ArrayBuffer) {
            // Uint8Array 是原缓冲区的无符号字节视图，不复制整个文件。
            // 显式限制视图长度，探测最多只访问前 68 字节。
            header = new Uint8Array(
                bufferOrBlob,
                0,
                Math.min(byteLength, HEADER_BYTE_LENGTH),
            );
        } else {
            // 先切片再读取，避免把大型 PDF/EPUB 完整载入内存。
            const slice = bufferOrBlob.slice(0, HEADER_BYTE_LENGTH);
            header = new Uint8Array(await slice.arrayBuffer());
        }
    } catch (cause) {
        throw createRouterError(
            'FILE_READ_FAILED',
            '无法读取文件头，请重新选择文件后重试。',
            cause,
        );
    }

    for (const signature of MAGIC_NUMBERS) {
        const { offset, bytes, format } = signature;

        // 先验证完整签名可读，防止短文件被误判或越界访问。
        if (header.byteLength < offset + bytes.length) {
            continue;
        }

        let matches = true;

        for (let index = 0; index < bytes.length; index += 1) {
            // 每次比较一个 0~255 的字节，无需位移或有符号转换。
            if (header[offset + index] !== bytes[index]) {
                matches = false;
                break;
            }
        }

        if (matches) {
            return format;
        }
    }

    return null;
}

/**
 * 探测文件并生成标准路由决策。
 * 明确的魔数优先于后缀；读取失败不会静默降级。
 *
 * @param {File | Blob | ArrayBuffer} fileOrBlob
 * @param {string} [fileName] 显式提供时覆盖 File.name。
 * @returns {Promise<EngineRoute>}
 * @throws {Error} code 为 INVALID_INPUT、INVALID_FILE_NAME、
 * EMPTY_FILE、FILE_READ_FAILED 或 UNSUPPORTED_FORMAT。
 */
export async function detectFileFormat(fileOrBlob, fileName) {
    const byteLength = getInputByteLength(fileOrBlob);

    if (byteLength === 0) {
        throw createRouterError('EMPTY_FILE', '文件内容为空，无法打开阅读。');
    }

    if (fileName !== undefined && typeof fileName !== 'string') {
        throw createRouterError(
            'INVALID_FILE_NAME',
            '文件名必须是字符串，请提供包含后缀的文件名。',
        );
    }

    const resolvedName =
        fileName !== undefined
            ? fileName
            : typeof fileOrBlob.name === 'string'
                ? fileOrBlob.name
                : '';

    const extensionRoute = getEngineTypeByExtension(resolvedName);
    const sniffedFormat = await sniffMagicNumber(fileOrBlob);

    let format = sniffedFormat || extensionRoute?.format;

    // Palm 文件头无法区分 MOBI/AZW3；仅在该格式族内保留后缀细分。
    if (sniffedFormat === 'mobi' && extensionRoute?.format === 'azw3') {
        format = 'azw3';
    }

    if (!format) {
        throw createRouterError(
            'UNSUPPORTED_FORMAT',
            '暂不支持或无法识别此文件，请使用 EPUB、PDF、MOBI、AZW3、TXT、MD 或 FB2 格式。',
        );
    }

    return {
        format,
        ...FORMAT_METADATA[format],
        supported: true,
    };
}

/**
 * 纯内存自测，不访问 DOM、网络、IndexedDB 或本地文件系统。
 * 失败时抛出 TEST_FAILED，成功时返回 true；不会在模块导入时自动执行。
 *
 * @returns {Promise<boolean>}
 */
export async function __testEngineRouterSuite() {
    function assert(condition, message) {
        if (!condition) {
            throw createRouterError('TEST_FAILED', `Engine Router 自测失败：${message}`);
        }
    }

    async function assertRejects(operation, expectedCode, message) {
        try {
            await operation();
        } catch (error) {
            assert(error?.code === expectedCode, `${message}，错误码应为 ${expectedCode}`);
            return;
        }

        assert(false, `${message}，预期抛出错误`);
    }

    for (const format of SUPPORTED_FORMATS) {
        const route = getEngineTypeByExtension(`Book.${format.toUpperCase()}`);
        const isPdf = format === 'pdf';

        assert(route?.format === format, `${format} 后缀解析`);
        assert(
            route.engineType === (isPdf ? ENGINE_TYPES.PDF : ENGINE_TYPES.FOLIATE),
            `${format} 引擎分流`,
        );
        assert(route.isReflowable === !isPdf, `${format} 重排属性`);
    }

    assert(
        getEngineTypeByExtension('C:\\books\\my.book.EPUB ').format === 'epub',
        '路径、多个句点及空白解析',
    );

    for (const name of ['', 'book', 'book.', 'book.zip', 'book.epub.exe', null]) {
        assert(getEngineTypeByExtension(name) === null, '未知或空后缀防御');
    }

    const pdf = new Uint8Array(68);
    pdf.set([0x25, 0x50, 0x44, 0x46]);

    const zip = new Uint8Array(68);
    zip.set([0x50, 0x4b, 0x03, 0x04]);

    assert((await sniffMagicNumber(pdf.buffer)) === 'pdf', 'PDF 魔数');
    assert((await sniffMagicNumber(new Blob([zip]))) === 'epub', 'ZIP/EPUB 魔数');

    for (const signature of ['BOOKMOBI', 'TEXtREAd']) {
        const palm = new Uint8Array(68);

        for (let index = 0; index < signature.length; index += 1) {
            palm[60 + index] = signature.charCodeAt(index);
        }

        assert((await sniffMagicNumber(palm.buffer)) === 'mobi', `${signature} 魔数`);

        const azw3Route = await detectFileFormat(palm.buffer, 'book.azw3');
        assert(azw3Route.format === 'azw3', 'Palm 格式保留 AZW3 细分');
    }

    const corrected = await detectFileFormat(
        new Blob([pdf], { type: 'application/epub+zip' }),
        'renamed.epub',
    );

    assert(corrected.format === 'pdf', '篡改后缀修正格式');
    assert(corrected.engineType === ENGINE_TYPES.PDF, '篡改后缀修正引擎');
    assert(corrected.mimeType === 'application/pdf', '篡改后缀修正 MIME');
    assert(!corrected.isReflowable && corrected.supported, 'PDF 路由完整性');

    const reverseCorrected = await detectFileFormat(zip.buffer, 'renamed.pdf');
    assert(reverseCorrected.format === 'epub', 'ZIP 魔数覆盖 PDF 后缀');

    const unnamedPdf = await detectFileFormat(pdf.buffer);
    assert(unnamedPdf.format === 'pdf', '无文件名时使用魔数');

    const unknown = new Uint8Array([0x61, 0x62, 0x63]);

    for (const format of ['txt', 'md', 'fb2']) {
        const route = await detectFileFormat(unknown.buffer, `book.${format}`);
        assert(route.format === format && route.isReflowable, `${format} 后缀降级`);
    }

    if (typeof File !== 'undefined') {
        const route = await detectFileFormat(new File([unknown], 'book.txt'));
        assert(route.format === 'txt', '自动读取 File.name');
    }

    assert((await sniffMagicNumber(new ArrayBuffer(0))) === null, '空头返回 null');
    assert(
        (await sniffMagicNumber(new Uint8Array([0x25, 0x50]).buffer)) === null,
        '不完整魔数不误判',
    );
    assert((await sniffMagicNumber(unknown.buffer)) === null, '未知魔数返回 null');

    await assertRejects(
        () => detectFileFormat(unknown.buffer, 'book.exe'),
        'UNSUPPORTED_FORMAT',
        '不支持格式',
    );
    await assertRejects(
        () => detectFileFormat(unknown.buffer),
        'UNSUPPORTED_FORMAT',
        '无文件名且未知魔数',
    );
    await assertRejects(
        () => detectFileFormat(new Blob([]), 'empty.epub'),
        'EMPTY_FILE',
        '空 Blob',
    );
    await assertRejects(
        () => detectFileFormat(new ArrayBuffer(0), 'empty.pdf'),
        'EMPTY_FILE',
        '空 ArrayBuffer',
    );
    await assertRejects(
        () => detectFileFormat(null),
        'INVALID_INPUT',
        '空输入',
    );
    await assertRejects(
        () => sniffMagicNumber(undefined),
        'INVALID_INPUT',
        '非法嗅探输入',
    );
    await assertRejects(
        () => detectFileFormat(pdf.buffer, 123),
        'INVALID_FILE_NAME',
        '非法文件名',
    );

    return true;
}
