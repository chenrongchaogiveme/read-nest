/**
 * @module storage/fingerprint
 * @description
 * 为书籍生成跨设备、确定性的内容特征指纹。
 *
 * 在动静分离架构中，IndexedDB 存储原书正文，GitHub Gist 同步划线与笔记；
 * 两侧通过稳定的书籍标识关联。随机时间戳 ID 会使同一本书在不同设备上获得
 * 不同标识，因此本模块使用标准化书名、章节数及正文样本构造特征种子。
 *
 * 本模块供 IndexedDB 书籍存储层及 Gist 笔记同步层调用，不直接访问任何存储、
 * DOM 或网络，也不修改全局状态。
 *
 * 注意：
 * 1. SHA-256 与同步 FNV-1a 是不同算法，各自确定，但两者输出不相同。
 *    自动降级也会改变所用算法；跨设备关联必须统一算法策略。
 *    若需要覆盖所有环境且保持同步、异步调用之间一致，应统一使用同步导出。
 * 2. 本指纹不是全文校验和：样本以外的正文变化不会影响结果。
 * 3. 截断 SHA-256 与 32 位散列均存在碰撞可能，不应作为安全凭证。
 */

/**
 * 调用方提供的章节结构；运行时仍会防御空值及其他非预期输入。
 *
 * @typedef {Object} FingerprintChapter
 * @property {string} [title] 章节标题，不参与当前版本的特征提取。
 * @property {string} [content] 章节正文。
 */

/** 稳定书籍标识前缀；更改特征提取规则时，应同时考虑历史标识迁移。 */
const FINGERPRINT_PREFIX = 'bk_st_';

/**
 * 取清洗后前 200 个 Unicode 码点。
 * 此阈值限制种子长度，同时保留足够的开篇特征；码点计数避免截断 emoji 代理对。
 */
const SAMPLE_CODE_POINT_LIMIT = 200;

/** 保留 SHA-256 前 8 字节，即 16 位十六进制、64 位摘要。 */
const SHA256_PREFIX_BYTES = 8;

/**
 * FNV-1a 标准 32 位偏移基与质数。
 * 0x811c9dc5 初始化散列状态；0x01000193 用于每个 UTF-8 字节的混合。
 */
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * Unicode White_Space 加 BOM 的显式集合。
 * 使用固定字符范围，避免依赖不同引擎版本对 Unicode 属性转义的支持。
 */
const WHITESPACE_PATTERN =
    /[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;

/**
 * 常见不可见格式字符：软连字符、零宽字符、方向控制符、BOM 等。
 * ZWJ/ZWNJ 在部分语言及 emoji 中具有语义；这里按正文特征清洗契约移除，
 * 仅影响取样，不会修改调用方保存的原始正文。
 */
const INVISIBLE_PATTERN =
    /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

/**
 * 其余 C0/C1 控制字符；换行、制表符与 NEL 先按空白处理，避免词语直接粘连。
 */
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * 书名著录归一化时剔除的标点与符号集合。
 * 使用 Unicode 属性转义覆盖全部 P（标点）与 S（符号）类，包括 emoji、
 * 货币符号与几何/箭头等字符；现代浏览器与 Node 18+ 均原生支持。
 */
const TITLE_KEY_PUNCTUATION_PATTERN = /[\p{P}\p{S}]/gu;

/**
 * Keycap 序列（数字/#/* + 可选变体选择符 + U+20E3）整体剔除。
 * 若不先整体剔除，基字符数字会残留为有效键。
 */
const TITLE_KEY_KEYCAP_PATTERN = /[0-9#*]\ufe0f?\u20e3/gu;

/**
 * emoji 组合残留：ZWJ、Keycap 组合符、变体选择符与 emoji tags。
 * 这些码位不属于 P/S 类，需在标点剔除前后单独清理。
 */
const TITLE_KEY_EMOJI_RESIDUE_PATTERN =
    /[\u200d\u20e3\ufe00-\ufe0f\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/**
 * 将固定集合中的连续空白折叠为一个 ASCII 空格，并去除首尾空格。
 *
 * @param {string} value 待规范化字符串。
 * @returns {string} 空白规范化结果。
 */
function normalizeWhitespace(value) {
    return value.replace(WHITESPACE_PATTERN, ' ').replace(/^ +| +$/g, '');
}

/**
 * 标准化书名。
 *
 * @param {string|null|undefined} title 原始书名；非字符串按缺失处理。
 * @returns {string} 小写书名，缺失或清洗为空时返回 "untitled"。
 */
function normalizeTitle(title) {
    if (typeof title !== 'string') {
        return 'untitled';
    }

    // 先折叠空白，使扩展名之后的空格不干扰后缀识别。
    const compactTitle = normalizeWhitespace(title);

    // 仅剔除末尾一个已知扩展名，避免误删书名中间的 ".txt" 等文字。
    // 不使用 locale-sensitive 转换，以免设备语言设置影响标识。
    const withoutExtension = compactTitle.replace(
        /\.(?:txt|epub|pdf|mobi|azw3|fb2)$/i,
        '',
    );

    return normalizeWhitespace(withoutExtension).toLowerCase() || 'untitled';
}

/**
 * 归一化书名著录键，供“同名想读去重”等产品匹配复用。
 *
 * 与指纹算法完全解耦：不读取章节、不生成 ID，也不改变 `normalizeTitle()`
 * 或 `generateBookFingerprint*()` 的既有行为。规则依次为：先剔除原始输入中的
 * P/S 标点与符号（避免 NFKC 把 ™、℠、№、℡、㍿ 等兼容符号展开成字母或文字）、
 * 再 NFKC（统一全角/半角）、小写、二次剔除 P/S 与 emoji 组合残留、剔除全部空白。
 *
 * @param {string|null|undefined} title 原始书名；非字符串按空值处理。
 * @returns {string} 归一化键；空书名返回空字符串。
 */
export function normalizeBookTitleKey(title) {
    if (typeof title !== 'string') {
        return '';
    }

    // 先在原始形态剔除 P/S：NFKC 会把 ™→TM、№→NO、㍿→株式会社 等
    // 兼容符号展开为字母/文字，若后置剔除会残留非空键。
    return title
        .replace(TITLE_KEY_KEYCAP_PATTERN, '')
        .replace(TITLE_KEY_PUNCTUATION_PATTERN, '')
        .replace(TITLE_KEY_EMOJI_RESIDUE_PATTERN, '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(TITLE_KEY_KEYCAP_PATTERN, '')
        .replace(TITLE_KEY_EMOJI_RESIDUE_PATTERN, '')
        .replace(TITLE_KEY_PUNCTUATION_PATTERN, '')
        .replace(WHITESPACE_PATTERN, '');
}

/**
 * 计算两个归一化书名键的 Levenshtein 相似度，按 Unicode 码点比较。
 *
 * @param {string} left 左侧归一化键
 * @param {string} right 右侧归一化键
 * @returns {number} 0 到 1 的相似度
 */
function titleKeySimilarity(left, right) {
    if (left === right) return 1;
    const a = Array.from(left);
    const b = Array.from(right);
    if (!a.length || !b.length) return 0;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i += 1) {
        const current = [i];
        for (let j = 1; j <= b.length; j += 1) {
            current[j] = Math.min(
                current[j - 1] + 1,
                previous[j] + 1,
                previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        previous = current;
    }
    return 1 - previous[b.length] / Math.max(a.length, b.length);
}

/**
 * 为导入真书查找需要用户确认的想读候选。
 * 精确命中始终保留；相似候选要求两侧键长至少为 4 且相似度不低于 0.80。
 * 作者冲突候选仅在相似度达到 0.90 时展示，并按精确、相似度、作者一致排序。
 *
 * @param {{title?: string, author?: string}} importedBook 已解析的导入书籍
 * @param {Array<Object>} wishes 当前书架书籍列表
 * @returns {Array<Object>} 只读候选列表，不修改任何输入对象
 */
export function findWishImportCandidates(importedBook, wishes) {
    const importedKey = normalizeBookTitleKey(importedBook?.title);
    if (!importedKey || !Array.isArray(wishes)) return [];
    const importedAuthor = normalizeBookTitleKey(importedBook?.author);
    const candidates = [];
    for (const wish of wishes) {
        if (!wish || wish.isDeleted || !wish.isPlaceholder) continue;
        const wishKey = normalizeBookTitleKey(wish.title);
        if (!wishKey) continue;
        const exact = wishKey === importedKey;
        const similarity = titleKeySimilarity(importedKey, wishKey);
        const importedLength = Array.from(importedKey).length;
        const wishLength = Array.from(wishKey).length;
        if (!exact && (importedLength < 4 || wishLength < 4 || similarity < 0.8)) continue;
        const wishAuthor = normalizeBookTitleKey(wish.author);
        const authorConflict = Boolean(importedAuthor && wishAuthor && importedAuthor !== wishAuthor);
        if (authorConflict && similarity < 0.9) continue;
        candidates.push({
            wishId: wish.id,
            title: wish.title,
            author: wish.author || '',
            exact,
            similarity,
            authorConflict,
            reason: exact ? '书名相同' : '相似书名',
        });
    }
    return candidates.sort((left, right) => Number(right.exact) - Number(left.exact)
        || right.similarity - left.similarity
        || Number(left.authorConflict) - Number(right.authorConflict));
}

/**
 * 清洗章节正文，保留普通文字与标点。
 *
 * @param {string} content 原始正文。
 * @returns {string} 去除不可见字符及控制字符、折叠空白后的正文。
 */
function cleanContent(content) {
    return normalizeWhitespace(
        content
            .replace(INVISIBLE_PATTERN, '')
            .replace(WHITESPACE_PATTERN, ' ')
            .replace(CONTROL_PATTERN, ''),
    );
}

/**
 * 从章节顺序中选取第一段清洗后非空的正文。
 *
 * @param {Array<FingerprintChapter>} chapters 已验证为数组的章节列表。
 * @returns {string} 最多 200 个 Unicode 码点的正文样本；无正文则为空字符串。
 */
function extractSample(chapters) {
    for (const chapter of chapters) {
        if (
            chapter === null ||
            typeof chapter !== 'object' ||
            typeof chapter.content !== 'string'
        ) {
            continue;
        }

        // 先清洗再截取，避免不同设备的换行或空白差异挤占样本长度。
        // 全空白或仅含不可见字符的章节不算有效正文，继续向后查找。
        const cleaned = cleanContent(chapter.content);
        if (!cleaned) {
            continue;
        }

        let sample = '';
        let count = 0;

        // 字符串迭代按 Unicode 码点进行，不会把有效 UTF-16 代理对切成两半。
        for (const character of cleaned) {
            sample += character;
            count += 1;
            if (count === SAMPLE_CODE_POINT_LIMIT) {
                break;
            }
        }

        return sample;
    }

    return '';
}

/**
 * 构造共享特征种子，保证两种散列使用完全相同的特征提取规则。
 *
 * @param {string|null|undefined} title 原始书名。
 * @param {Array<FingerprintChapter>|null|undefined} chapters 原始章节列表。
 * @returns {string} 格式为 "书名___章节数___正文样本" 的种子。
 */
function createSeed(title, chapters) {
    // 真正的 Array.length 已由语言保证是合法的非负整数。
    // 保留数组槽位数量，包括空章节；不以正文是否存在改变章节计数。
    const validChapters = Array.isArray(chapters) ? chapters : [];

    return `${normalizeTitle(title)}___${validChapters.length}___${extractSample(validChapters)}`;
}

/**
 * 将字符串编码为标准 UTF-8，不依赖 TextEncoder 或浏览器宿主对象。
 *
 * @param {string} value 待编码字符串。
 * @returns {Uint8Array} UTF-8 字节；孤立代理项按标准替换为 U+FFFD。
 */
function encodeUtf8(value) {
    const bytes = [];

    for (const character of value) {
        let codePoint = character.codePointAt(0);

        // 有效代理对已被字符串迭代器合并；剩余代理项都是不合法的孤立代理项。
        // 与 TextEncoder 一致地替换它们，避免不同编码路径产生不同种子字节。
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
            codePoint = 0xfffd;
        }

        if (codePoint <= 0x7f) {
            bytes.push(codePoint);
        } else if (codePoint <= 0x7ff) {
            bytes.push(
                0xc0 | (codePoint >>> 6),
                0x80 | (codePoint & 0x3f),
            );
        } else if (codePoint <= 0xffff) {
            bytes.push(
                0xe0 | (codePoint >>> 12),
                0x80 | ((codePoint >>> 6) & 0x3f),
                0x80 | (codePoint & 0x3f),
            );
        } else {
            bytes.push(
                0xf0 | (codePoint >>> 18),
                0x80 | ((codePoint >>> 12) & 0x3f),
                0x80 | ((codePoint >>> 6) & 0x3f),
                0x80 | (codePoint & 0x3f),
            );
        }
    }

    return new Uint8Array(bytes);
}

/**
 * 计算带最终雪崩混合的 32 位 FNV-1a 散列。
 *
 * @param {Uint8Array} bytes 特征种子的 UTF-8 字节。
 * @returns {string} 带 "bk_st_" 前缀的固定 8 位十六进制标识。
 */
function hashSync(bytes) {
    let hash = FNV_OFFSET_BASIS;

    for (const byte of bytes) {
        // 按 UTF-8 字节而非 UTF-16 代码单元散列，完整支持中文及补充平面字符。
        // Math.imul 保留精确的低 32 位，避免浮点乘法造成整数精度损失。
        hash = Math.imul(hash ^ byte, FNV_PRIME);
    }

    // 使用 MurmurHash3 的 fmix32 最终混合增强位扩散；
    // 这些固定常量属于算法定义，修改它们会改变所有同步指纹。
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x85ebca6b);
    hash ^= hash >>> 13;
    hash = Math.imul(hash, 0xc2b2ae35);
    hash ^= hash >>> 16;

    // >>> 0 将有符号运算结果解释为无符号 32 位整数。
    const hexadecimal = (hash >>> 0).toString(16);
    return FINGERPRINT_PREFIX + ('00000000' + hexadecimal).slice(-8);
}

/**
 * 异步生成书籍特征指纹，优先使用原生 SHA-256。
 *
 * 同一算法下，相同特征始终生成相同标识。SHA-256 不可用或调用失败时，
 * 返回同步散列结果；该结果与 SHA-256 标识不同，调用方应统一设备算法策略。
 *
 * @param {string} title 书名；null、undefined、空值或非字符串回退为 "untitled"。
 * @param {Array<FingerprintChapter>} chapters 章节数组；非数组按空数组处理。
 * @returns {Promise<string>} 例如 "bk_st_a1b2c3d4e5f60718"；
 * 降级时为固定 8 位十六进制，例如 "bk_st_a1b2c3d4"。
 */
export async function generateBookFingerprint(title, chapters) {
    const bytes = encodeUtf8(createSeed(title, chapters));

    try {
        // 仅做能力探测，不引用 window，兼容浏览器、Worker 及其他 ESM 环境。
        // typeof 保护缺少 globalThis 的宿主，属性访问也置于 try 内。
        const cryptoProvider =
            typeof globalThis === 'undefined' ? undefined : globalThis.crypto;
        const subtle = cryptoProvider && cryptoProvider.subtle;

        if (subtle && typeof subtle.digest === 'function') {
            const digest = await subtle.digest('SHA-256', bytes);
            const prefix = new Uint8Array(digest).subarray(0, SHA256_PREFIX_BYTES);

            let hexadecimal = '';
            for (const byte of prefix) {
                hexadecimal += ('0' + byte.toString(16)).slice(-2);
            }

            return FINGERPRINT_PREFIX + hexadecimal;
        }
    } catch {
        // 非安全上下文、受限宿主或 digest 拒绝时，使用同一份种子字节降级。
        // 不输出日志、不修改全局状态，也不让原生摘要失败阻断书籍导入。
    }

    return hashSync(bytes);
}

/**
 * 同步生成确定性的书籍特征指纹。
 *
 * 使用 UTF-8 字节上的 FNV-1a 与最终雪崩混合，不依赖 SubtleCrypto。
 * 32 位散列适合轻量标识，但不能保证大规模书库绝无碰撞。
 *
 * @param {string} title 书名；null、undefined、空值或非字符串回退为 "untitled"。
 * @param {Array<FingerprintChapter>} chapters 章节数组；非数组按空数组处理。
 * @returns {string} 固定格式 "bk_st_" 加 8 位十六进制，例如 "bk_st_a1b2c3d4"。
 */
export function generateBookFingerprintSync(title, chapters) {
    return hashSync(encodeUtf8(createSeed(title, chapters)));
}

/**
 * 手动运行轻量自测；模块导入时不会自动执行。
 *
 * console.assert 用于控制台诊断，返回值便于调用方判断整体是否通过。
 * 异步校验假定运行期间宿主的摘要能力保持稳定。
 *
 * @returns {Promise<boolean>} 所有断言通过时为 true，否则为 false。
 * @example
 * const passed = await __testFingerprintSuite();
 */
export function __testFingerprintSuite() {
    return (async () => {
        let passed = true;

        /**
         * 记录断言；无控制台的宿主仍可通过返回值读取测试结果。
         *
         * @param {boolean} condition 断言条件。
         * @param {string} message 失败说明。
         * @returns {void}
         */
        function assert(condition, message) {
            passed = passed && condition;
            if (
                typeof console !== 'undefined' &&
                typeof console.assert === 'function'
            ) {
                console.assert(condition, `[fingerprint] ${message}`);
            }
        }

        try {
            const title = '三体.epub';
            const chapters = [{ content: '宇宙很大，生活更大。🌌' }];
            const baseline = generateBookFingerprintSync(title, chapters);
            const differentCount = [...chapters, { content: '第二章' }];
            const differentContent = [{ content: '另一版本的正文。' }];

            assert(
                baseline === generateBookFingerprintSync(title, chapters),
                '同步幂等性：相同输入应得到相同结果',
            );
            assert(
                baseline !== generateBookFingerprintSync(title, differentCount),
                '章节数量不同的测试样本应得到不同结果',
            );
            assert(
                baseline !== generateBookFingerprintSync(title, differentContent),
                '正文不同的测试样本应得到不同结果',
            );
            assert(
                generateBookFingerprintSync('  BOOK   Title.EPUB  ', chapters) ===
                generateBookFingerprintSync('book title', chapters),
                '书名应折叠空白、移除扩展名并转为小写',
            );
            assert(
                generateBookFingerprintSync('样本', [
                    null,
                    { content: '\u200b \n' },
                    { content: '甲\r\n\t乙\u0000' },
                ]) ===
                generateBookFingerprintSync('样本', [
                    {},
                    {},
                    { content: '甲 乙' },
                ]),
                '应跳过空章节并清洗正文空白、不可见字符及控制字符',
            );
            assert(
                Array.from(encodeUtf8('中🌌\ud800')).join(',') ===
                '228,184,173,240,159,140,140,239,191,189',
                'UTF-8 应正确编码中文、emoji 及孤立代理项',
            );
            assert(
                extractSample([{ content: '🌌'.repeat(201) }]) === '🌌'.repeat(200),
                '正文截取不应拆开 Unicode 代理对',
            );

            const emptyFingerprint = generateBookFingerprintSync('untitled', []);
            const edgeCases = [
                [null, null],
                [undefined, undefined],
                ['', []],
                ['   ', {}],
            ];

            for (const [edgeTitle, edgeChapters] of edgeCases) {
                assert(
                    generateBookFingerprintSync(edgeTitle, edgeChapters) ===
                    emptyFingerprint,
                    '边界输入应安全回退到空书特征',
                );
                assert(
                    /^bk_st_(?:[0-9a-f]{8}|[0-9a-f]{16})$/.test(
                        await generateBookFingerprint(edgeTitle, edgeChapters),
                    ),
                    '异步边界输入应安全返回合法指纹',
                );
            }

            assert(
                /^bk_st_[0-9a-f]{8}$/.test(
                    generateBookFingerprintSync(title, [null, undefined, {}, 42]),
                ),
                '缺失正文或无效章节对象不应导致崩溃',
            );

            const asyncBaseline = await generateBookFingerprint(title, chapters);
            assert(
                asyncBaseline === await generateBookFingerprint(title, chapters),
                '异步幂等性：相同输入应得到相同结果',
            );
            assert(
                asyncBaseline !== await generateBookFingerprint(title, differentCount),
                '异步算法应区分章节数量不同的测试样本',
            );
            assert(
                asyncBaseline !== await generateBookFingerprint(title, differentContent),
                '异步算法应区分正文不同的测试样本',
            );
        } catch {
            assert(false, '自测过程中不应出现未预期异常');
        }

        return passed;
    })();
}
