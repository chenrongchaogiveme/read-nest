/**
 * @module reader/bilingual-controller
 * @description 按需段落句级平行对照控制器。
 *
 * 职责边界：
 *   - 章节 iframe 加载完成后嗅探英文正文段落并注入轻量翻译按钮；
 *   - 点击按钮后把段落重组为“英文原句 + 下方译文”的句对块；
 *   - 再次点击按原始节点快照无损还原，保留原节点身份与事件监听；
 *   - 通过注入的翻译函数复用查词通道与 DICT_MEMORY_CACHE；
 *   - 章节重载与引擎销毁时幂等清理，不观察 iframe 尺寸，避免排版死循环。
 *
 * 本模块只操作传入的章节文档，不访问全局 window / app 单例。
 */

import { normalizeSentencePairs } from '../core/sentence-splitter.js';

export { normalizeSentencePairs };

const DEFAULT_SCAN_DELAY_MS = 90;
const MIN_TRANSLATABLE_CHARS = 30;
const MAX_HAN_RATIO = 0.15;
const HAN_RE = /\p{Script=Han}/u;
const LETTER_RE = /\p{L}/u;
const MEANINGFUL_RE = /[\p{L}\p{N}]/u;

/** 压缩段落空白，保留可翻译的纯文本语义。 */
export function normalizeParagraphText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

/**
 * 统计段落字符、汉字与有效字符占比。
 * @param {string} text 原始段落文本
 * @returns {{text: string, length: number, hanCount: number, meaningfulCount: number, hanRatio: number}}
 */
export function paragraphStats(text) {
  const normalized = normalizeParagraphText(text);
  const chars = Array.from(normalized);
  let hanCount = 0;
  let meaningfulCount = 0;
  for (const char of chars) {
    if (MEANINGFUL_RE.test(char)) meaningfulCount += 1;
    if (HAN_RE.test(char)) hanCount += 1;
  }
  return {
    text: normalized,
    length: chars.length,
    hanCount,
    meaningfulCount,
    hanRatio: meaningfulCount ? hanCount / meaningfulCount : 0,
  };
}

/**
 * 段落语言守卫：长度 ≥ 30，汉字占比 < 15%，且至少含一个非汉字字母。
 * 纯中文、短句、标题、页码与纯数字段落均不会挂载句级对照按钮。
 *
 * @param {string} text 段落文本
 * @param {{minChars?: number, maxHanRatio?: number}} [options]
 * @returns {boolean}
 */
export function shouldAttachSentence(text, options = {}) {
  const minChars = Number.isFinite(options.minChars)
    ? Math.max(1, Math.floor(options.minChars))
    : MIN_TRANSLATABLE_CHARS;
  const maxHanRatio = Number.isFinite(options.maxHanRatio)
    ? Math.min(1, Math.max(0, options.maxHanRatio))
    : MAX_HAN_RATIO;
  const stats = paragraphStats(text);
  if (stats.length < minChars || !stats.meaningfulCount) return false;
  if (stats.hanRatio >= maxHanRatio) return false;
  return Array.from(stats.text).some(char => LETTER_RE.test(char) && !HAN_RE.test(char));
}

/** 兼容上一阶段调用方。 */
export const shouldAttachBilingual = shouldAttachSentence;

/**
 * 基础 HTML 字符转义。所有模型返回的译文在拼入 innerHTML 前必须经过此函数。
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

/**
 * 英文排版微创愈合：消除缩写撇号周围空白、统一出版弯单引号，
 * 并清理标点前的意外空格。仅作用于展示文本，不改写原始段落快照。
 * @param {unknown} text
 * @returns {string}
 */
export function healEnglishTypography(text) {
  if (typeof text !== 'string') return '';
  return text
    // 仅愈合标准英文缩写白名单内的撇号空白；James' book 等复数所有格必须保留空格。
    .replace(/(?<=[a-zA-Z])['’]\s*(m|ve|ll|t|re|d|s)\b/gi, '’$1')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}
/**
 * 构建零 XSS 风险的句级对照 HTML。
 * @param {Array<{en: string, zh: string}>} pairs
 * @returns {string}
 */
export function buildSentencePairsHtml(pairs) {
  const safePairs = normalizeSentencePairs(pairs);
  return safePairs
    .map((pair) => {
      const en = healEnglishTypography(pair.en);
      const zhLine = pair.zh
        ? `<span class="wr-bilingual-zh" lang="zh-CN"><span class="wr-bilingual-arrow">↳</span>${escapeHtml(pair.zh)}</span>`
        : '';
      return `<span class="wr-bilingual-unit"><span class="wr-bilingual-en" lang="en">${escapeHtml(en)}</span>${zhLine}</span>`;
    })
    .join('');
}

function createAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('请求已中止', 'AbortError');
  }
  const error = new Error('请求已中止');
  error.name = 'AbortError';
  return error;
}

/**
 * 创建段落句级对照控制器。
 *
 * @param {Object} context
 * @param {(text: string, options?: {signal?: AbortSignal}) => Promise<Object>} context.translate 段落句对翻译函数
 * @param {(error: Error) => void} [context.onError] 非致命错误回调
 * @param {number} [context.scanDelayMs] 章节加载后的扫描防抖延迟
 * @param {Function} [context.setTimeout] 可注入定时器，便于纯内存测试
 * @param {Function} [context.clearTimeout]
 * @param {typeof AbortController} [context.AbortController]
 * @returns {Object}
 */
export function createBilingualController(context = {}) {
  if (typeof context.translate !== 'function') {
    throw new TypeError('createBilingualController 缺少 translate 翻译函数');
  }
  const translate = context.translate;
  const onError = typeof context.onError === 'function' ? context.onError : () => {};
  const setTimeoutFn = context.setTimeout || globalThis.setTimeout.bind(globalThis);
  const clearTimeoutFn = context.clearTimeout || globalThis.clearTimeout.bind(globalThis);
  const AbortControllerImpl = context.AbortController || globalThis.AbortController;
  const scanDelayMs = Number.isFinite(context.scanDelayMs)
    ? Math.max(0, Math.floor(context.scanDelayMs))
    : DEFAULT_SCAN_DELAY_MS;

  /** @type {Map<Document, {timer: number|null, scanned: boolean, released: boolean, listeners: Array<Function>, aborts: Set<AbortController>, detachDoc: Function|null}>} */
  const docs = new Map();
  /** @type {WeakMap<Element, {record: Object, sourceText: string, originalHTML: string, originalNodes: Node[], pairs: Array<{en:string,zh:string}>, active: boolean, loading: boolean, requestId: number, button: HTMLButtonElement|null}>} */
  const sentenceStates = new WeakMap();
  let generation = 0;
  let cleanedUp = false;

  function reportError(error) {
    try {
      onError(error);
    } catch {
      /* 错误回调不得中断章节扫描 */
    }
  }

  function cancelRequest(controller) {
    if (!controller) return;
    try {
      controller.abort(createAbortError());
    } catch {
      /* 部分环境不支持 abort(reason) */
      try { controller.abort(); } catch { /* ignore */ }
    }
  }

  function setButtonState(button, stateName) {
    if (!button) return;
    const labels = {
      ready: '翻译本段为中文',
      loading: '正在生成句级对照',
      active: '收起句级对照',
      error: '重新生成句级对照',
    };
    button.dataset.state = stateName;
    button.classList.toggle('is-loading', stateName === 'loading');
    button.classList.toggle('is-active', stateName === 'active');
    button.setAttribute('aria-busy', stateName === 'loading' ? 'true' : 'false');
    button.setAttribute('aria-label', labels[stateName] || labels.ready);
    button.setAttribute('title', stateName === 'error' ? '句级对照失败，点击重试' : (labels[stateName] || labels.ready));
  }

  /**
   * 深度快照段落原始 DOM，并在原位替换为句对块。
   * `_originalHTML` 是最近一次展开前 innerHTML 的外部只读诊断/还原快照，
   * 不作为控制器状态来源；还原时优先使用 originalNodes 保留节点身份与监听。
   */
  function applySentencePairs(paragraph, state) {
    const html = buildSentencePairsHtml(state.pairs);
    if (!html) throw new Error('句级对照为空');
    state.originalHTML = paragraph.innerHTML;
    state.originalNodes = Array.from(paragraph.childNodes || []);
    paragraph._originalHTML = state.originalHTML;
    for (const node of state.originalNodes) {
      if (node.parentNode === paragraph) paragraph.removeChild(node);
    }
    paragraph.innerHTML = html;
    if (state.button) paragraph.appendChild(state.button);
    state.active = true;
  }

  /** 重新挂回原始子节点，保留节点身份、链接与事件监听。 */
  function restoreParagraph(paragraph, state) {
    while (paragraph.firstChild) paragraph.removeChild(paragraph.firstChild);
    if (!state.originalNodes?.length && state.originalHTML) {
      paragraph.innerHTML = state.originalHTML;
      const restoredButton = paragraph.querySelector?.('.wr-para-translate-btn');
      restoredButton?.remove?.();
      if (state.button) paragraph.appendChild(state.button);
      state.active = false;
      return;
    }
    for (const node of state.originalNodes || []) paragraph.appendChild(node);
    if (state.button && !(state.originalNodes || []).includes(state.button)) {
      paragraph.appendChild(state.button);
    }
    state.active = false;
  }

  function startSentenceRequest(record, paragraph, state, sourceText) {
    const controller = typeof AbortControllerImpl === 'function'
      ? new AbortControllerImpl()
      : null;
    if (controller) record.aborts.add(controller);
    const requestGeneration = generation;
    const requestId = ++state.requestId;
    state.loading = true;
    let settled = false;

    const finish = () => {
      settled = true;
      if (controller) record.aborts.delete(controller);
    };

    Promise.resolve()
      .then(() => translate(sourceText, controller ? { signal: controller.signal } : {}))
      .then((result) => {
        if (settled || cleanedUp || requestGeneration !== generation
          || state.requestId !== requestId) return;
        if (!paragraph.isConnected) {
          state.loading = false;
          return;
        }
        const pairs = normalizeSentencePairs(result?.pairs);
        if (!pairs.length) throw new Error('翻译服务未返回句级对照');
        state.pairs = pairs;
        state.loading = false;
        applySentencePairs(paragraph, state);
        setButtonState(state.button, 'active');
        state.button?.setAttribute('aria-expanded', 'true');
      })
      .catch((error) => {
        if (settled || cleanedUp || requestGeneration !== generation
          || state.requestId !== requestId) return;
        if (error?.name === 'AbortError' || controller?.signal?.aborted) return;
        state.loading = false;
        setButtonState(state.button, 'error');
        if (state.button && error?.message) state.button.title = error.message;
        reportError(error);
      })
      .finally(finish);
  }

  function toggleParagraph(paragraph, state) {
    if (!state || state.loading) return;
    const button = state.button;
    if (state.active) {
      restoreParagraph(paragraph, state);
      setButtonState(button, 'ready');
      button?.setAttribute('aria-expanded', 'false');
      return;
    }
    if (state.pairs.length) {
      try {
        applySentencePairs(paragraph, state);
        setButtonState(button, 'active');
        button?.setAttribute('aria-expanded', 'true');
      } catch (error) {
        setButtonState(button, 'error');
        reportError(error);
      }
      return;
    }
    setButtonState(button, 'loading');
    button?.setAttribute('aria-expanded', 'false');
    startSentenceRequest(state.record, paragraph, state, state.sourceText);
  }

  function attachParagraph(doc, paragraph, record) {
    if (!paragraph || !paragraph.dataset) return false;
    if (paragraph.dataset.wrSentenceHost === 'true') {
      if (paragraph.querySelector?.('.wr-para-translate-btn')) return false;
      delete paragraph.dataset.wrSentenceHost;
      paragraph.classList.remove('wr-sentence-host');
    }
    if (paragraph.querySelector?.('.wr-para-translate-btn')) return false;
    if (paragraph.closest?.('.wr-chapter-nav, nav, [data-wr-sentence-ignore]')) return false;
    const sourceText = String(paragraph.textContent ?? '').trim();
    if (!shouldAttachSentence(sourceText)) return false;

    paragraph.dataset.wrSentenceHost = 'true';
    paragraph.classList.add('wr-sentence-host');
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'wr-para-translate-btn';
    button.textContent = '🌐 译';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('data-wr-sentence-action', 'translate');
    setButtonState(button, 'ready');

    const state = {
      record,
      sourceText,
      originalHTML: '',
      originalNodes: [],
      pairs: [],
      active: false,
      loading: false,
      requestId: 0,
      button,
    };
    sentenceStates.set(paragraph, state);

    const onClick = (event) => {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      if (cleanedUp || !paragraph.isConnected) return;
      toggleParagraph(paragraph, state);
    };
    button.addEventListener('click', onClick);
    record.listeners.push(() => button.removeEventListener('click', onClick));
    paragraph.appendChild(button);
    return true;
  }

  function scanDocument(doc, record) {
    if (cleanedUp || record.released || record.scanned || !doc?.body) return false;
    record.scanned = true;
    const paragraphs = Array.from(doc.querySelectorAll?.('p') || []);
    let attached = 0;
    for (const paragraph of paragraphs) {
      try {
        if (attachParagraph(doc, paragraph, record)) attached += 1;
      } catch (error) {
        reportError(error);
      }
    }
    if (doc.documentElement?.setAttribute) {
      doc.documentElement.setAttribute('data-wr-sentence-ready', 'true');
    }
    return attached > 0;
  }

  /**
   * 章节 iframe 加载完成回调；同一文档重复调用只扫描一次。
   * @param {{doc?: Document, index?: number}} payload
   * @returns {boolean} 是否新建了扫描任务
   */
  function handleSectionLoad(payload = {}) {
    const doc = payload.doc;
    if (cleanedUp || !doc || !doc.body) return false;

    const existing = docs.get(doc);
    if (existing) {
      if (!existing.scanned || existing.timer !== null) return false;
      if (doc.documentElement?.getAttribute?.('data-wr-sentence-ready') === 'true') return false;
      if (doc.querySelector?.('.wr-para-translate-btn')) return false;
      existing.scanned = false;
    }

    const record = existing || {
      timer: null,
      scanned: false,
      released: false,
      listeners: [],
      aborts: new Set(),
      detachDoc: null,
    };
    docs.set(doc, record);
    if (!record.detachDoc) {
      const onPageHide = () => { if (docs.get(doc) === record) docs.delete(doc); };
      record.detachDoc = () => doc.defaultView?.removeEventListener?.('pagehide', onPageHide);
      doc.defaultView?.addEventListener?.('pagehide', onPageHide, { once: true });
    }
    record.timer = setTimeoutFn(() => {
      record.timer = null;
      try {
        scanDocument(doc, record);
      } catch (error) {
        reportError(error);
      }
    }, scanDelayMs);
    return true;
  }

  /** 释放单个章节的定时器、请求与监听；引擎销毁或整章清理时调用。 */
  function releaseRecord(doc, record) {
    if (!record || record.released) return;
    record.released = true;
    if (record.timer !== null) clearTimeoutFn(record.timer);
    record.timer = null;
    for (const abort of record.aborts) cancelRequest(abort);
    record.aborts.clear();
    for (const remove of record.listeners) {
      try { remove(); } catch { /* ignore */ }
    }
    record.listeners.length = 0;
    try { record.detachDoc?.(); } catch { /* ignore */ }
    record.detachDoc = null;
    if (docs.get(doc) === record) docs.delete(doc);
  }

  /** 取消所有待扫描任务与未决翻译请求，只移除本控制器注入的监听。 */
  function cleanup() {
    cleanedUp = true;
    generation += 1;
    for (const [doc, record] of Array.from(docs.entries())) {
      releaseRecord(doc, record);
    }
    docs.clear();
  }

  /** 引擎销毁后重新允许下一本书挂载。 */
  function reset() {
    cleanup();
    cleanedUp = false;
  }

  return {
    handleSectionLoad,
    cleanup,
    reset,
    scanDocument,
  };
}

/**
 * 纯内存自测：语言守卫、XSS 转义与句级 DOM 结构。
 * @returns {Promise<boolean>}
 */
export async function __testBilingualControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[bilingual-controller] ${message}`);
  };
  const english = 'The history of reading is also a history of attention, memory, and the quiet spaces between words.';
  const chinese = '阅读的历史同样是一部注意力、记忆与词语之间空白的历史，这段文字足够长但不应挂载翻译按钮。';
  const shortEnglish = 'A short English line.';
  const belowThreshold = 'Short English text here now.';

  assert(shouldAttachSentence(english), '英文长段落应命中句级对照按钮');
  assert(!shouldAttachSentence(chinese), '中文长段落应被忽略');
  assert(!shouldAttachSentence(shortEnglish), '少于 30 字符的短文本应被拦截');
  assert(!shouldAttachSentence(belowThreshold), '未达到 30 字符的英文段落应被拦截');
  assert(!shouldAttachSentence('1234567890 1234567890 1234567890'), '纯数字长文本不应命中');
  assert(shouldAttachSentence(`${english} 阅读`), '少量汉字夹杂的英文长段落仍应命中');
  const tooMuchHan = '阅读阅读阅读abcdefghijklmnopqrstuvwxy';
  assert(!shouldAttachSentence(tooMuchHan), '汉字占比达到 15% 的段落应被拦截');
  assert(shouldAttachBilingual === shouldAttachSentence, '旧名称应保持向后兼容');

  const stats = paragraphStats(english);
  assert(stats.length >= 30 && stats.hanRatio === 0, '英文段落统计应无汉字');
  assert(normalizeParagraphText('  a\n\n b\t c  ') === 'a b c', '段落空白应被压缩');
  assert(healEnglishTypography("I'  m here.") === 'I’m here.', 'I\'m 缩写空格应愈合');
  assert(healEnglishTypography("I'  ve") === 'I’ve', 'I\'ve 缩写空格应愈合');
  assert(healEnglishTypography("That'  ll do.") === 'That’ll do.', 'That\'ll 缩写空格应愈合');
  assert(healEnglishTypography("isn'  t") === 'isn’t', 'isn\'t 缩写空格应愈合');
  assert(healEnglishTypography("who'  ve") === 'who’ve', 'who\'ve 缩写空格应愈合');
  assert(healEnglishTypography("James' book") === "James' book", '复数所有格后空格不得被缩写修复吞噬');
  assert(healEnglishTypography("students' work") === "students' work", '结尾撇号后空格必须完整保留');
  assert(healEnglishTypography('Hello , world .') === 'Hello, world.', '标点前多余空格应清除');
  assert(healEnglishTypography(null) === '', '非字符串输入应安全返回空串');

  const escaped = escapeHtml('<img src=x onerror="alert(1)">');
  assert(
    escaped === '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;',
    '模型文本必须经过基础 HTML 转义',
  );
  const healedHtml = buildSentencePairsHtml([
    { en: "I'  m here, and isn'  t it nice ?", zh: '我在这里，不是吗？' },
  ]);
  assert(
    healedHtml.includes('I’m here, and isn’t it nice?')
    && !healedHtml.includes("I'  m"),
    '句级 HTML 输出前必须执行缩写与标点愈合',
  );
  const sentenceHtml = buildSentencePairsHtml([
    {
      en: '<script>alert(1)</script> First sentence.',
      zh: '<b>第一句译文</b>',
    },
    { en: 'Second sentence.', zh: '第二句译文。' },
  ]);
  assert(
    sentenceHtml.includes('wr-bilingual-unit')
    && sentenceHtml.includes('wr-bilingual-en')
    && sentenceHtml.includes('wr-bilingual-zh')
    && sentenceHtml.includes('wr-bilingual-arrow')
    && sentenceHtml.includes('↳')
    && sentenceHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;')
    && sentenceHtml.includes('&lt;b&gt;第一句译文&lt;/b&gt;')
    && !sentenceHtml.includes('<script>'),
    '句级 HTML 必须转义模型文本并生成英文原句 + 下方译文结构',
  );
  const normalized = normalizeSentencePairs([
    { en: '  Hello.  ', zh: ' 你好。 ' },
    { en: '', zh: '空' },
    { en: 'Keep me.', zh: '' },
  ]);
  assert(normalized.length === 2 && normalized[0].en === 'Hello.', '空英文句应被过滤');
  assert(normalized[1].en === 'Keep me.' && normalized[1].zh === '', '缺失译文的英文句必须保留');

  return true;
}
