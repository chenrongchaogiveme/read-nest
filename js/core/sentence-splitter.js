/**
 * @module core/sentence-splitter
 * @description 英文完整句切分与句对匹配归一化。
 *
 * 设计目标：
 *   - 仅在句号、感叹号、问号、分号等完整句边界切分；
 *   - 不在小数、常见缩写、单字母姓名首字母内部切分；
 *   - 保留原句内部标点与大小写，供句级平行对照原样展示。
 */

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc',
  'e.g', 'i.e', 'fig', 'no', 'vol', 'p', 'pp', 'ch', 'sec', 'inc',
  'ltd', 'co', 'u.s', 'u.k', 'u.s.a', 'a.m', 'p.m', 'ph.d', 'm.d', 'b.a', 'm.a', 'b.sc', 'm.sc', 'd.c',
]);
const CLOSERS = new Set(['"', "'", '”', '’', ')', ']', '}', '」', '』']);
const BOUNDARY_MARKS = new Set(['.', '!', '?', ';']);

/** 压缩段落空白，保留句内文本。 */
export function normalizeSentenceText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

/** 仅用于模型句与本地句匹配，不用于展示。 */
export function normalizeSentenceForMatch(value) {
  return normalizeSentenceText(value)
    .toLowerCase()
    .replace(/[“”"'’‘«»]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 清洗展示句对；纯函数，不修改输入，不访问 DOM 或存储。
 * @param {unknown} pairs 句对数组；非数组返回空数组。
 * @param {{collapseWhitespace?: boolean}} [options] 是否压缩句内空白，默认保留旧展示行为。
 * @returns {Array<{en:string, zh:string}>} 最多 40 对，每字段最多 8000 字符。
 */
export function normalizeSentencePairs(pairs, options = {}) {
  if (!Array.isArray(pairs)) return [];
  const clean = value => {
    const text = String(value ?? '');
    return (options.collapseWhitespace ? text.replace(/\s+/gu, ' ') : text).trim().slice(0, 8000);
  };
  return pairs.slice(0, 40)
    .map(item => ({ en: clean(item?.en), zh: clean(item?.zh) }))
    .filter(item => item.en);
}

/**
 * 兼容模型数组或 {pairs} 包装；复用纯清洗实现并保留服务层空白压缩行为。
 * @param {unknown} value 模型 JSON 值。
 * @returns {Array<{en:string, zh:string}>} 安全句对，无外部副作用。
 */
export function normalizeModelSentencePairs(value) {
  const pairs = Array.isArray(value) ? value : value?.pairs;
  return normalizeSentencePairs(pairs, { collapseWhitespace: true });
}

function nextWord(source, index) {
  const after = source.slice(index);
  const match = after.match(/^\s*([A-Za-z][A-Za-z'’\-]*)/u);
  if (!match) return null;
  return {
    word: match[1],
    index: index + after.indexOf(match[1]),
  };
}

function isAbbreviation(source, start, dotIndex) {
  const before = source.slice(start, dotIndex);
  const match = before.match(/([A-Za-z][A-Za-z.]*)$/u);
  if (!match) return false;
  const token = match[1];
  if (ABBREVIATIONS.has(token.toLowerCase())) return true;
  if (!/^[A-Z]$/u.test(token)) return false;

  // J. K. Rowling / H. G. Wells：连续首字母缩写不切分。
  const beforeToken = before.slice(0, before.length - token.length);
  if (/(?:^|\s)[A-Z]\.\s*$/u.test(beforeToken)) return true;

  const next = nextWord(source, dotIndex + 1);
  if (!next) return false;
  if (/^[A-Z]$/u.test(next.word)) {
    const afterNext = source.slice(next.index + next.word.length);
    if (/^\s*\./u.test(afterNext)) return true;
  }
  // “Dr. Smith”一类已知缩写已在上面处理；首字母后接小写姓氏时也不切分。
  return /^[a-z]/u.test(next.word);
}

/**
 * 按完整句标点切分英文段落，保留原句内部字符。
 * @param {string} text 原文段落
 * @returns {string[]}
 */
export function splitEnglishSentences(text) {
  const source = String(text ?? '');
  if (!source.trim()) return [];
  const sentences = [];
  let start = 0;
  let index = 0;

  while (index < source.length) {
    const char = source[index];
    if (!BOUNDARY_MARKS.has(char)) {
      index += 1;
      continue;
    }

    // 小数：3.14 不切分。
    if (char === '.' && /\d/u.test(source[index - 1] || '') && /\d/u.test(source[index + 1] || '')) {
      index += 1;
      continue;
    }

    // 常见缩写与姓名首字母不切分。
    if (char === '.' && isAbbreviation(source, start, index)) {
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < source.length && CLOSERS.has(source[end])) end += 1;

    // 标点后必须跟空白或文本结束，避免把 I’m / 缩写内部切开。
    if (end < source.length && !/\s/u.test(source[end])) {
      index += 1;
      continue;
    }

    // 句号/感叹号/问号后的新句通常以大写、引号、数字或括号开头；
    // 分号按任务契约直接作为边界。
    if (char !== ';') {
      let next = end;
      while (next < source.length && /\s/u.test(source[next])) next += 1;
      const nextChar = source[next] || '';
      if (nextChar && !/[A-Z0-9"'“‘(]/u.test(nextChar)) {
        index += 1;
        continue;
      }
    }

    const sentence = source.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = end;
    index = end;
  }

  const tail = source.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

/** 纯内存自测：完整句边界、缩写、小数、引号与原有字符保留。 */
export async function __testSentenceSplitterSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[sentence-splitter] ${message}`);
  };
  const kathy = splitEnglishSentences(
    'My name is Kathy H. I’m thirty-one years old, and I’ve been a carer now for over eleven years.',
  );
  assert(kathy.length === 2, 'Kathy H. 后应切出完整第二句');
  assert(kathy[0] === 'My name is Kathy H.', '第一句必须保留原始句点与大小写');
  assert(kathy[1].startsWith('I’m thirty-one'), '第二句必须保留 I’m 完整缩写');

  const doctor = splitEnglishSentences('Dr. Smith went home. He slept well.');
  assert(doctor.length === 2 && doctor[0] === 'Dr. Smith went home.', 'Dr. 缩写内部不得切分');

  const initial = splitEnglishSentences('J. K. Rowling wrote the book.');
  assert(initial.length === 1, '连续姓名首字母 J. K. 不得切分');

  const decimal = splitEnglishSentences('Pi is 3.14 and that is fine.');
  assert(decimal.length === 1, '小数 3.14 不得切分');

  const quotes = splitEnglishSentences('He said, "Hello." Then he left.');
  assert(quotes.length === 2 && quotes[0].endsWith('"Hello."'), '引号内句点应随完整句保留');

  const semicolons = splitEnglishSentences('First part; second part; third part.');
  assert(semicolons.length === 3, '分号应按契约作为句级边界');

  const straightApostrophe = splitEnglishSentences("I'm here. You're there.");
  assert(straightApostrophe.length === 2 && straightApostrophe[0] === "I'm here.", 'I\'m 不得被腰斩');

  assert(
    normalizeSentenceForMatch('  “Hello.”  ') === 'hello.',
    '句对匹配归一化应忽略大小写与引号',
  );

  return true;
}
