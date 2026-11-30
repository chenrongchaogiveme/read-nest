/**
 * @module services/reading-board-service
 * @description 阅读风向标 L1 实时抓取、L2 动态温备与 L3 内置底池三级级联。
 *
 * 网络请求统一经 CORS 代理并挂载 AbortController 超时门禁；成功数据会先清洗为
 * 纯标量数组，再通过 `deepToRaw` 脱敏写入 localStorage，供离线轮换复用。
 */

import {
  BOARD_FETCH_TIMEOUT_MS,
  BOARD_POOLS,
  READING_BOARD_CACHE_KEY,
  READING_BOARD_CACHE_VERSION,
  READING_BOARD_FALLBACK_POOL,
  READING_BOARD_ITEM_FIELDS,
  READING_BOARD_TEXT_LIMITS,
  projectBoardItem,
} from '../config/reading-board-data.js';
import { deepToRaw } from '../utils/raw.js';
import { wrapWithCorsProxy } from './network-proxy.js';

export {
  BOARD_FETCH_TIMEOUT_MS,
  READING_BOARD_CACHE_KEY,
  READING_BOARD_CACHE_VERSION,
  READING_BOARD_ITEM_FIELDS,
};

/** 兼容旧命名：L1 实时层超时门禁，与契约常量 BOARD_FETCH_TIMEOUT_MS 等价。 */
export const READING_BOARD_FETCH_TIMEOUT_MS = BOARD_FETCH_TIMEOUT_MS;
export const READING_BOARD_REFRESH_TTL_MS = 30000;

/** 契约层级标签与内部来源枚举的映射：L1 实时 / L2 温备 / L3 冷备。 */
export const READING_BOARD_SOURCE_LEVELS = Object.freeze({
  L1: 'live',
  L2: 'cache',
  L3: 'fallback',
});

/** 公开书单源；真实榜单不可用时由三级级联自动保护。 */
export const READING_BOARD_LIVE_SOURCES = Object.freeze({
  weread: 'https://openlibrary.org/trending/daily.json?limit=30',
  douban: 'https://openlibrary.org/subjects/best_sellers.json?limit=30',
  world: 'https://openlibrary.org/subjects/fiction.json?limit=30',
  zhanlu: 'https://openlibrary.org/subjects/business.json?limit=30',
});

const BOARD_KEYS = Object.freeze(Object.keys(BOARD_POOLS));
const MAX_BOARD_ITEMS = 40;

function text(value, limit = 200) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ').slice(0, limit);
}

function resolveStorage(storage) {
  if (storage && typeof storage.getItem === 'function') return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

function normalizeHttpLink(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

function createAbortError(message = '阅读风向标请求已中止') {
  if (typeof DOMException === 'function') return new DOMException(message, 'AbortError');
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * 将远端条目清洗为可 JSON 持久化的白名单标量对象。
 *
 * 字段投影统一委托 config 层的 projectBoardItem，因此 L1 实时渲染与 L2 温备
 * 落盘共用同一份结构；外链规范字段为 detailUrl（历史 link 亦被接受）。
 */
export function normalizeReadingBoardItem(raw = {}) {
  const title = text(raw.title, READING_BOARD_TEXT_LIMITS.title);
  if (!title) return null;
  const author = text(raw.author || raw.author_name?.[0] || '未知作者', READING_BOARD_TEXT_LIMITS.author);
  const id = text(raw.id || raw.key || title, READING_BOARD_TEXT_LIMITS.id);
  const desc = text(raw.desc || raw.description || raw.first_sentence || '', READING_BOARD_TEXT_LIMITS.desc);
  const cover = normalizeHttpLink(raw.cover);
  const link = normalizeHttpLink(raw.detailUrl) || normalizeHttpLink(raw.link)
    || `https://openlibrary.org/search?q=${encodeURIComponent(title)}`;
  const numericRating = Number(raw.rating);
  const rating = Number.isFinite(numericRating) ? numericRating : null;
  return projectBoardItem({
    id,
    title,
    author,
    desc,
    cover,
    detailUrl: link,
    rating,
  });
}

function normalizeBoardItems(items) {
  const seen = new Set();
  const output = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const item = normalizeReadingBoardItem(raw);
    if (!item || seen.has(item.title)) continue;
    seen.add(item.title);
    output.push(item);
    if (output.length >= MAX_BOARD_ITEMS) break;
  }
  return output;
}

function normalizeBoardMap(rawBoards) {
  const boards = {};
  for (const key of BOARD_KEYS) {
    const rows = normalizeBoardItems(rawBoards?.[key]);
    if (rows.length) boards[key] = rows;
  }
  return boards;
}

/** 读取 L2 动态温备；损坏、版本不符或缺榜单时安全返回 null。 */
export function readDynamicReadingBoardCache(storage) {
  const store = resolveStorage(storage);
  if (!store?.getItem) return null;
  let parsed;
  try {
    parsed = JSON.parse(store.getItem(READING_BOARD_CACHE_KEY) || 'null');
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object'
    || parsed.version !== READING_BOARD_CACHE_VERSION) return null;
  const boards = normalizeBoardMap(parsed.boards);
  if (!Object.keys(boards).length) return null;
  const updatedAt = Math.max(0, Math.trunc(Number(parsed.updatedAt) || 0));
  return {
    updatedAt: Number.isSafeInteger(updatedAt) ? updatedAt : 0,
    version: READING_BOARD_CACHE_VERSION,
    boards,
  };
}

/** 写入 L2 动态温备；落盘前统一 `deepToRaw` 并强制整数毫秒时间戳。 */
export function writeDynamicReadingBoardCache(boards, options = {}) {
  const store = resolveStorage(options.storage);
  if (!store?.setItem) return null;
  const normalized = normalizeBoardMap(boards);
  if (!Object.keys(normalized).length) return null;
  const now = Number.isFinite(options.now) ? Math.trunc(options.now) : Date.now();
  const payload = deepToRaw({
    updatedAt: now,
    version: READING_BOARD_CACHE_VERSION,
    boards: normalized,
  });
  try {
    store.setItem(READING_BOARD_CACHE_KEY, JSON.stringify(payload));
    return payload;
  } catch {
    return null;
  }
}

function readOpenLibraryAuthor(raw) {
  if (Array.isArray(raw?.authors)) {
    return raw.authors
      .map(author => author?.name || author?.author?.name || author)
      .filter(Boolean)
      .join(' / ');
  }
  if (Array.isArray(raw?.author_name)) return raw.author_name.join(' / ');
  return text(raw?.author, 160);
}

/** Open Library 榜单/主题响应 → 统一书目卡片。 */
export function parseOpenLibraryBoard(payload) {
  const works = Array.isArray(payload?.works)
    ? payload.works
    : Array.isArray(payload?.docs)
      ? payload.docs
      : [];
  return normalizeBoardItems(works.map((work) => {
    const workKey = text(work?.key, 180);
    const coverId = Number(work?.cover_id ?? work?.cover_i);
    return {
      id: workKey || text(work?.title, 160),
      title: text(work?.title, 160),
      author: readOpenLibraryAuthor(work),
      desc: work?.description?.value || work?.description || work?.first_sentence?.value || work?.first_sentence || '',
      cover: Number.isInteger(coverId) && coverId > 0
        ? `https://covers.openlibrary.org/b/id/${coverId}-M.jpg`
        : '',
      link: /^\/works\//u.test(workKey) ? `https://openlibrary.org${workKey}` : '',
      rating: work?.ratings_average ?? work?.rating,
    };
  }));
}

/** 缺省网络驱动：调用时解析 globalThis.fetch，保证零注入调用也能直连 L1。 */
function defaultBoardFetcher(...args) {
  if (typeof globalThis.fetch !== 'function') {
    throw new TypeError('当前环境缺少 fetch 驱动，无法执行 L1 实时抓取');
  }
  return globalThis.fetch(...args);
}

/**
 * 组合中止信号：AbortController（计时器硬切断）+ 外部信号 + 原生
 * AbortSignal.timeout。原生超时信号可用时由运行时兜底截断请求；
 * 环境不支持 AbortSignal.any 时安全回退控制器信号，计时器门禁始终生效。
 */
function composeAbortSignal(timeout, controller, externalSignal) {
  const signals = [];
  if (controller?.signal) signals.push(controller.signal);
  if (externalSignal) signals.push(externalSignal);
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    try {
      signals.push(AbortSignal.timeout(timeout));
    } catch {
      /* 原生超时信号不可用：保留 AbortController 计时器门禁 */
    }
  }
  if (!signals.length) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === 'function') {
    try {
      return AbortSignal.any(signals);
    } catch {
      /* 组合失败：退回控制器信号，计时器到点仍会 abort */
    }
  }
  return controller?.signal || signals[0];
}

async function fetchJsonWithTimeout(url, options = {}) {
  const fetcher = options.fetch;
  if (typeof fetcher !== 'function') throw new TypeError('缺少阅读风向标网络驱动');
  const timeout = Number.isFinite(options.timeout) && options.timeout > 0
    ? Math.trunc(options.timeout)
    : READING_BOARD_FETCH_TIMEOUT_MS;
  const timerApi = options.timer || globalThis;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const externalSignal = options.signal;
  if (externalSignal?.aborted) throw createAbortError();
  const abortFromExternal = () => controller?.abort();
  if (controller && externalSignal) {
    externalSignal.addEventListener('abort', abortFromExternal, { once: true });
  }
  let timer = 0;
  try {
    const expired = new Promise((_, reject) => {
      timer = timerApi.setTimeout(() => {
        controller?.abort();
        const error = new Error(`阅读风向标请求超时（${timeout}ms）`);
        error.name = 'TimeoutError';
        reject(error);
      }, timeout);
    });
    const response = await Promise.race([
      fetcher(url, {
        method: 'GET',
        credentials: 'omit',
        signal: composeAbortSignal(timeout, controller, externalSignal),
        headers: { Accept: 'application/json' },
      }),
      expired,
    ]);
    if (!response || response.ok === false) {
      throw new Error(`阅读风向标请求失败（HTTP ${response?.status ?? 'unknown'}）`);
    }
    if (typeof response.json !== 'function') throw new Error('阅读风向标响应不支持 JSON 解析');
    return await response.json();
  } finally {
    timerApi.clearTimeout?.(timer);
    externalSignal?.removeEventListener?.('abort', abortFromExternal);
  }
}

function cachedOrFallback(key, cache, error = null) {
  const fallback = Array.isArray(BOARD_POOLS[key]) ? BOARD_POOLS[key] : [];
  const cached = cache?.boards?.[key];
  if (Array.isArray(cached) && cached.length) {
    return {
      key,
      items: cached,
      source: 'cache',
      updatedAt: cache.updatedAt,
      error: error ? String(error.message || error) : '',
    };
  }
  return {
    key,
    items: fallback,
    source: 'fallback',
    updatedAt: 0,
    error: error ? String(error.message || error) : '',
  };
}

/**
 * 执行单榜单 L1 → L2 → L3 级联。`forceLive: false` 时优先 L2。
 *
 * @param {string} key 榜单键。
 * @param {Object} [options] 网络、代理、存储与时钟注入。
 * @returns {Promise<{key:string, items:Array, source:'live'|'cache'|'fallback', updatedAt:number, error:string}>}
 */
export async function resolveReadingBoardPool(key, options = {}) {
  const normalizedKey = String(key ?? '').trim();
  const cache = readDynamicReadingBoardCache(options.storage);
  if (options.forceLive === false) return cachedOrFallback(normalizedKey, cache);

  const sourceUrl = READING_BOARD_LIVE_SOURCES[normalizedKey];
  if (!sourceUrl) return cachedOrFallback(normalizedKey, cache, new Error('未知榜单键'));
  try {
    const requestUrl = wrapWithCorsProxy(sourceUrl, options.customProxy, {
      enabled: options.useProxy !== false,
    });
    const totalTimeout = Number.isFinite(options.timeout) && options.timeout > 0
      ? Math.trunc(options.timeout)
      : READING_BOARD_FETCH_TIMEOUT_MS;
    const proxyAttemptTimeout = Math.max(1200, Math.floor(totalTimeout * 0.55));
    const requestOptions = {
      fetch: options.fetch,
      timeout: Math.min(totalTimeout, proxyAttemptTimeout),
      signal: options.signal,
      timer: options.timer,
    };
    const startedAt = Date.now();
    let payload;
    try {
      payload = await fetchJsonWithTimeout(requestUrl, requestOptions);
    } catch (proxyError) {
      if (options.useProxy === false || options.signal?.aborted) throw proxyError;
      const remaining = totalTimeout - (Date.now() - startedAt);
      if (remaining < 250) throw proxyError;
      console.info('[reading-board] CORS 代理不可用，尝试源站直连', {
        key: normalizedKey,
        reason: proxyError?.message || String(proxyError),
      });
      payload = await fetchJsonWithTimeout(sourceUrl, {
        ...requestOptions,
        timeout: remaining,
      });
    }
    const items = parseOpenLibraryBoard(payload);
    if (!items.length) throw new Error('实时榜单返回空数据');
    const mergedBoards = { ...(cache?.boards || {}), [normalizedKey]: items };
    const stored = writeDynamicReadingBoardCache(mergedBoards, {
      storage: options.storage,
      now: options.now,
    });
    return {
      key: normalizedKey,
      items,
      source: 'live',
      updatedAt: stored?.updatedAt || Math.trunc(Number(options.now) || Date.now()),
      error: '',
    };
  } catch (error) {
    if (options.signal?.aborted && error?.name === 'AbortError') throw error;
    const result = cachedOrFallback(normalizedKey, cache, error);
    console.warn('[reading-board] L1 不可用，已启用离线降级', {
      key: normalizedKey,
      source: result.source,
      reason: result.error,
    });
    return result;
  }
}

/**
 * 创建带内存 TTL 的榜单服务，避免连续点击「换一批」重复打满公网代理。
 *
 * @param {Object} [context] fetch/storage/timer/now 注入。
 * @returns {{keys:string[], peek:Function, refresh:Function, warmAll:Function, readCache:Function}}
 */
export function createReadingBoardService(context = {}) {
  const fetcher = typeof context.fetch === 'function'
    ? context.fetch
    : (...args) => globalThis.fetch(...args);
  const timer = context.timer || {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
  };
  const now = typeof context.now === 'function' ? context.now : Date.now;
  const cache = readDynamicReadingBoardCache(context.storage);
  const memory = new Map();
  for (const key of BOARD_KEYS) {
    const cached = cache?.boards?.[key];
    memory.set(key, Array.isArray(cached) && cached.length
      ? { key, items: cached, source: 'cache', updatedAt: cache.updatedAt, fetchedAt: 0, error: '' }
      : { key, items: BOARD_POOLS[key] || [], source: 'fallback', updatedAt: 0, fetchedAt: 0, error: '' });
  }

  function peek(key) {
    return memory.get(String(key ?? '')) || {
      key,
      items: [],
      source: 'fallback',
      updatedAt: 0,
      fetchedAt: 0,
      error: '',
    };
  }

  async function refresh(key, options = {}) {
    const normalizedKey = String(key ?? '').trim();
    const previous = peek(normalizedKey);
    const ttl = Number.isFinite(options.ttl) ? options.ttl : READING_BOARD_REFRESH_TTL_MS;
    if (!options.force && previous.source === 'live'
      && now() - previous.fetchedAt < ttl) return previous;
    const result = await resolveReadingBoardPool(normalizedKey, {
      ...options,
      fetch: options.fetch || fetcher,
      storage: options.storage || context.storage,
      timer,
      now: options.now || now,
    });
    const next = {
      ...result,
      fetchedAt: result.source === 'live' ? now() : previous.fetchedAt,
    };
    memory.set(normalizedKey, next);
    return next;
  }

  async function warmAll(options = {}) {
    const settled = await Promise.allSettled(
      BOARD_KEYS.map(key => refresh(key, options)),
    );
    return settled.map((entry, index) => entry.status === 'fulfilled'
      ? entry.value
      : peek(BOARD_KEYS[index]));
  }

  /**
   * 契约入口：复用实例注入的 fetch/storage/timer/now 与内存 TTL 节流，
   * 对外返回 { source: 'L1'|'L2'|'L3', data } 契约结构，永不抛异常。
   *
   * @param {string} boardType 榜单键。
   * @param {Object} [options] corsProxy/useProxy/fetcher/timeoutMs/signal/force/ttl。
   */
  async function fetchBoard(boardType, options = {}) {
    const key = String(boardType ?? '').trim();
    const previous = peek(key);
    const ttl = Number.isFinite(options.ttl) ? options.ttl : READING_BOARD_REFRESH_TTL_MS;
    if (!options.force && previous.source === 'live' && now() - previous.fetchedAt < ttl) {
      return toContractBoardResult(previous);
    }
    const result = await fetchBoardListWithFallback(key, {
      ...options,
      fetcher: options.fetcher || fetcher,
      storage: options.storage || context.storage,
      timer,
      now: options.now || now,
    });
    memory.set(key, {
      key: result.boardType,
      items: result.data,
      source: READING_BOARD_SOURCE_LEVELS[result.source] || 'fallback',
      updatedAt: result.updatedAt,
      fetchedAt: result.source === 'L1' ? now() : previous.fetchedAt,
      error: result.error,
    });
    return result;
  }

  return {
    keys: [...BOARD_KEYS],
    peek,
    refresh,
    warmAll,
    fetchBoard,
    fetchBoardListWithFallback: fetchBoard,
    readCache: () => readDynamicReadingBoardCache(context.storage),
    readBoardCache: boardType => readDynamicBoardCache(boardType, { storage: context.storage }),
  };
}

/** 内部来源枚举 → 契约层级标签：live→L1 / cache→L2 / fallback→L3。 */
export function toBoardSourceLevel(source) {
  const normalized = String(source ?? '').trim();
  if (normalized === 'L1' || normalized === 'L2' || normalized === 'L3') return normalized;
  const hit = Object.entries(READING_BOARD_SOURCE_LEVELS)
    .find(([, value]) => value === normalized);
  return hit ? hit[0] : 'L3';
}

/** L3 静态冷备池读取器：只读、零网络、0ms 返回内置精选榜单。 */
export function getFallbackBoardData(boardType) {
  const pool = READING_BOARD_FALLBACK_POOL[String(boardType ?? '').trim()];
  return Array.isArray(pool) ? pool : [];
}

/**
 * 读取单榜单 L2 动态温备。
 *
 * @param {string} boardType 榜单键。
 * @param {Object} [storageOrOptions] localStorage 兼容对象或包含 storage 的选项。
 * @returns {{boardType:string, items:Array, updatedAt:number, version:number}|null}
 */
export function readDynamicBoardCache(boardType, storageOrOptions) {
  const storage = storageOrOptions && typeof storageOrOptions.getItem === 'function'
    ? storageOrOptions
    : storageOrOptions?.storage;
  const cache = readDynamicReadingBoardCache(storage);
  const key = String(boardType ?? '').trim();
  const items = cache?.boards?.[key];
  if (!Array.isArray(items) || !items.length) return null;
  return { boardType: key, items, updatedAt: cache.updatedAt, version: cache.version };
}

/**
 * 反哺单榜单 L2 动态温备。
 *
 * 落盘前统一执行白名单投影与 deepToRaw 脱敏，时间戳强制 Date.now() 整数毫秒；
 * 配额耗尽或存储不可用时静默返回 null，绝不阻断渲染主流程。
 *
 * @param {string} boardType 榜单键。
 * @param {Array} items 待反哺的榜单条目。
 * @param {{storage?:Object, now?:number}} [options] 存储与时钟注入。
 * @returns {Object|null} 落盘成功的温备快照。
 */
export function saveDynamicBoardCache(boardType, items, options = {}) {
  const key = String(boardType ?? '').trim();
  const rows = normalizeBoardItems(items);
  if (!key || !rows.length) return null;
  const cache = readDynamicReadingBoardCache(options.storage);
  return writeDynamicReadingBoardCache({ ...(cache?.boards || {}), [key]: rows }, {
    storage: options.storage,
    now: options.now,
  });
}

function toContractBoardResult(result) {
  const level = toBoardSourceLevel(result?.source);
  const data = Array.isArray(result?.items) ? result.items : [];
  return {
    boardType: String(result?.key ?? ''),
    key: String(result?.key ?? ''),
    source: level,
    level,
    data,
    items: data,
    updatedAt: Number(result?.updatedAt) || 0,
    error: String(result?.error || ''),
  };
}

/**
 * 契约核心调度器：单榜单 L1 实时 → L2 温备 → L3 冷备三级级联。
 *
 * 永不向调用方抛异常（外部主动 abort 亦收敛为降级结果），保证 UI 无感平滑衔接；
 * L1 成功即返回新鲜榜单，并自动序列化反哺覆写 L2 动态温备池。
 *
 * @param {string} boardType 榜单键（weread / douban / world / zhanlu）。
 * @param {Object} [options] 调度选项。
 * @param {string} [options.corsProxy] 自定义 CORS 代理前缀或含 {url} 的模板。
 * @param {boolean} [options.useProxy] 是否经代理转发，缺省跟随设置项。
 * @param {Function} [options.fetcher] 自定义 fetch 驱动（测试可注入）。
 * @param {number} [options.timeoutMs] L1 超时门禁，缺省 BOARD_FETCH_TIMEOUT_MS。
 * @param {Object} [options.storage] localStorage 兼容对象。
 * @param {AbortSignal} [options.signal] 外部中止信号。
 * @returns {Promise<{boardType:string, source:string, level:string, data:Array, items:Array, updatedAt:number, error:string}>}
 */
export async function fetchBoardListWithFallback(boardType, options = {}) {
  try {
    return toContractBoardResult(await resolveReadingBoardPool(boardType, {
      customProxy: options.corsProxy ?? options.customProxy ?? '',
      useProxy: options.useProxy,
      fetch: options.fetcher ?? options.fetch ?? defaultBoardFetcher,
      timeout: options.timeoutMs ?? options.timeout,
      storage: options.storage,
      timer: options.timer,
      now: options.now,
      signal: options.signal,
      forceLive: options.forceLive,
    }));
  } catch (error) {
    const cached = readDynamicBoardCache(boardType, { storage: options.storage });
    console.warn('[reading-board] L1 实时层异常中断，已级联降级', {
      boardType: String(boardType ?? '').trim(),
      source: cached ? 'L2' : 'L3',
      reason: error?.message || String(error),
    });
    return toContractBoardResult({
      key: String(boardType ?? '').trim(),
      items: cached ? cached.items : getFallbackBoardData(boardType),
      source: cached ? 'cache' : 'fallback',
      updatedAt: cached ? cached.updatedAt : 0,
      error: error?.message || String(error),
    });
  }
}

/** 契约别名：loadBoardData(boardType, context) 与 fetchBoardListWithFallback 同构。 */
export async function loadBoardData(boardType, context = {}) {
  return fetchBoardListWithFallback(boardType, context);
}

/** 纯内存自测：三级级联、白名单投影、温备反哺、超时截断与代理包装。 */
export async function __testReadingBoardServiceSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reading-board-service] ${message}`);
  };
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const payload = {
    works: [
      {
        key: '/works/OL123W',
        title: 'Live Book',
        authors: [{ name: 'Live Author' }],
        cover_i: 42,
        ratings_average: 4.6,
      },
    ],
  };
  const live = await resolveReadingBoardPool('weread', {
    storage,
    useProxy: false,
    now: 1730000000123,
    fetch: async (url) => {
      assert(url === READING_BOARD_LIVE_SOURCES.weread, '实时源应被正确传递');
      return { ok: true, json: async () => payload };
    },
  });
  assert(live.source === 'live' && live.items[0].title === 'Live Book',
    'L1 成功时必须返回清洗后的实时榜单');
  const warmed = JSON.parse(values.get(READING_BOARD_CACHE_KEY));
  assert(
    warmed.updatedAt === 1730000000123
      && Number.isInteger(warmed.updatedAt)
      && warmed.version === READING_BOARD_CACHE_VERSION
      && warmed.boards.weread[0].title === 'Live Book',
    'L1 成功后必须异步落盘动态温备、时间戳与数据契约正确',
  );

  const offline = await resolveReadingBoardPool('weread', {
    storage,
    useProxy: false,
    fetch: async () => { throw new Error('offline'); },
  });
  assert(offline.source === 'cache' && offline.items[0].title === 'Live Book',
    'L1 断网时必须优先读取 L2 动态温备');

  values.delete(READING_BOARD_CACHE_KEY);
  const cold = await resolveReadingBoardPool('weread', {
    storage,
    useProxy: false,
    fetch: async () => { throw new Error('offline'); },
  });
  assert(
    cold.source === 'fallback'
      && cold.items[0] === BOARD_POOLS.weread[0],
    'L2 为空时首次冷启动必须安全回退 L3 静态池',
  );

  let proxyUrl = '';
  await resolveReadingBoardPool('douban', {
    storage,
    customProxy: 'https://worker.example/?url={url}',
    now: 1730000000456,
    fetch: async (url) => {
      proxyUrl = url;
      return { ok: true, json: async () => payload };
    },
  });
  assert(proxyUrl.includes('https://worker.example/?url=')
    && decodeURIComponent(proxyUrl.split('url=')[1]).startsWith('https://openlibrary.org/'),
  'L1 榜单必须经通用 CORS 代理包装');

  const service = createReadingBoardService({ storage, fetch: async () => { throw new Error('offline'); } });
  const cachedPeek = service.peek('weread');
  assert(['cache', 'fallback'].includes(cachedPeek.source),
    '服务初始化必须同步装载 L2/L3 榜单池');

  // —— 契约调度器 fetchBoardListWithFallback / loadBoardData：L1 → L2 → L3 ——
  values.clear();
  const contractLive = await fetchBoardListWithFallback('weread', {
    storage,
    useProxy: false,
    now: 1730000000789,
    fetcher: async () => ({ ok: true, json: async () => payload }),
  });
  assert(contractLive.source === 'L1' && contractLive.level === 'L1'
    && contractLive.boardType === 'weread'
    && contractLive.data[0].title === 'Live Book',
    '契约调度器 L1 成功必须返回 source=L1 与清洗后的新鲜榜单');

  const contractWarmed = readDynamicBoardCache('weread', { storage });
  assert(
    contractWarmed
      && contractWarmed.updatedAt === 1730000000789
      && Number.isInteger(contractWarmed.updatedAt)
      && contractWarmed.version === READING_BOARD_CACHE_VERSION
      && contractWarmed.items[0].title === 'Live Book'
      && contractWarmed.items[0].detailUrl === 'https://openlibrary.org/works/OL123W',
    'L1 成功必须自动反哺 L2 温备：整数毫秒时间戳 + detailUrl 规范外链',
  );
  const persistedRow = JSON.parse(values.get(READING_BOARD_CACHE_KEY)).boards.weread[0];
  assert(
    Object.keys(persistedRow).every(field => READING_BOARD_ITEM_FIELDS.includes(field))
      && !('link' in persistedRow),
    '温备落盘条目必须严格遵循字段投影白名单，不得残留历史 link 字段',
  );

  const contractCached = await loadBoardData('weread', {
    storage,
    useProxy: false,
    fetcher: async () => { throw new Error('offline'); },
  });
  assert(contractCached.source === 'L2'
    && contractCached.data[0].title === 'Live Book'
    && contractCached.error.includes('offline'),
    'L1 抛错必须降级 L2 温备、数据与缓存一致并保留轻量告警上下文');

  values.delete(READING_BOARD_CACHE_KEY);
  const contractCold = await loadBoardData('weread', {
    storage,
    useProxy: false,
    fetcher: async () => { throw new Error('offline'); },
  });
  assert(contractCold.source === 'L3' && contractCold.data.length > 0
    && contractCold.data[0] === BOARD_POOLS.weread[0],
    'L1/L2 皆空必须 0ms 回退 L3 静态冷备常量池');
  assert(getFallbackBoardData('weread')[0] === BOARD_POOLS.weread[0]
    && getFallbackBoardData('unknown').length === 0,
    'L3 冷备读取器必须返回只读静态池并对未知榜单键返回空数组');
  assert(toBoardSourceLevel('live') === 'L1' && toBoardSourceLevel('cache') === 'L2'
    && toBoardSourceLevel('fallback') === 'L3' && toBoardSourceLevel('L2') === 'L2'
    && toBoardSourceLevel('weird') === 'L3',
    '来源枚举与契约层级标签必须可双向映射且未知值收敛为 L3');

  // —— saveDynamicBoardCache：白名单投影、整数毫秒、配额耗尽不阻断 ——
  const savedSnapshot = saveDynamicBoardCache('douban', [
    { title: 'Cached Book', author: '作者', link: 'https://book.douban.com/subject/1/', dirty: () => 1 },
  ], { storage, now: 1730000001000 });
  assert(savedSnapshot
    && savedSnapshot.updatedAt === 1730000001000
    && Number.isInteger(savedSnapshot.updatedAt)
    && savedSnapshot.boards.douban[0].detailUrl === 'https://book.douban.com/subject/1/'
    && !('dirty' in savedSnapshot.boards.douban[0]),
    'saveDynamicBoardCache 必须白名单投影、剔除函数脏属性并写入整数毫秒时间戳');
  const quotaStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  assert(saveDynamicBoardCache('douban', [{ title: 'Quota Book' }], { storage: quotaStorage }) === null
    && saveDynamicBoardCache('douban', [], { storage }) === null,
    '配额耗尽与空榜单必须被安全吞掉并返回 null，不得中断主流程');

  // —— 超时截断：AbortSignal 必须在阈值到点后中止在途请求并级联降级 ——
  values.delete(READING_BOARD_CACHE_KEY);
  let aborted = false;
  const timeoutStartedAt = Date.now();
  const timedOut = await fetchBoardListWithFallback('weread', {
    storage,
    useProxy: false,
    timeoutMs: 40,
    fetcher: (url, init) => new Promise((resolve, reject) => {
      const onAbort = () => {
        aborted = true;
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        reject(abortError);
      };
      if (init?.signal?.aborted) onAbort();
      else init?.signal?.addEventListener('abort', onAbort, { once: true });
    }),
  });
  assert(aborted, '超过阈值必须触发 AbortSignal 中止在途请求');
  assert(Date.now() - timeoutStartedAt >= 30,
    '超时门禁必须真实等待到阈值再截断，不得提前放行');
  assert(['L2', 'L3'].includes(timedOut.source) && Array.isArray(timedOut.data)
    && timedOut.error.length > 0,
    '超时后必须级联降级到温备/冷备并携带错误上下文，绝不抛未捕获异常');

  const externalController = new AbortController();
  externalController.abort();
  const preAborted = await fetchBoardListWithFallback('weread', {
    storage,
    useProxy: false,
    signal: externalController.signal,
    fetcher: async () => ({ ok: true, json: async () => payload }),
  });
  assert(preAborted.source === 'L3' && preAborted.data.length > 0,
    '外部信号已中止时同样收敛为降级结果而非抛出异常');

  // —— 服务实例契约入口：与 UI「换一批」共用同一台状态机与内存 TTL ——
  const viaService = await service.fetchBoard('weread', { useProxy: false });
  assert(viaService.source === 'L3' && viaService.data[0] === BOARD_POOLS.weread[0]
    && viaService.boardType === 'weread',
    '服务实例 fetchBoard 断网时必须返回契约层级 L3 与静态冷备数据');
  assert(service.peek('weread').source === 'fallback'
    && service.peek('weread').items === viaService.data,
    '契约入口必须把降级结果回写实例内存池，供 UI 无缝续用');
  assert(service.readBoardCache('weread') === null && service.keys.length === 4,
    '服务实例必须暴露温备读取器与全部榜单键');

  return true;
}
