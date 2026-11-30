/**
 * @module services/network-proxy
 * @description 通用 CORS 代理 URL 组装与纯内存自测。
 *
 * 代理前缀支持三类写法：
 *  1. 省略：使用内置公开 CORS 代理；
 *  2. 包含 `{url}` 占位符：仅替换占位符；
 *  3. 普通前缀：在末尾追加 `encodeURIComponent(targetUrl)`。
 *
 * 本模块只做纯 URL 组装，不发起请求；调用方可显式关闭代理直连目标端点。
 */

/** 缺省公开 CORS 代理：`?url=` 前缀接收完整目标 URL。 */
export const DEFAULT_CORS_PROXY_PREFIX = 'https://api.allorigins.win/raw?url=';

const DIRECT_PROXY_ALIASES = new Set(['direct', 'none', 'off', 'false']);

function normalizeHttpUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.href;
  } catch {
    return '';
  }
}

/**
 * 将目标 URL 包裹为经 CORS 代理访问的 URL。
 *
 * @param {string} targetUrl 原始 http(s) 目标地址。
 * @param {string|false} [customProxy=''] 自定义代理前缀、`{url}` 模板或关闭别名。
 * @param {{enabled?: boolean, defaultProxy?: string}} [options] 显式开关与缺省代理。
 * @returns {string} 可直接交给 fetch 的 URL。
 */
export function wrapWithCorsProxy(targetUrl, customProxy = '', options = {}) {
  const target = normalizeHttpUrl(targetUrl);
  if (!target) throw new TypeError('CORS 代理目标必须是合法的 http(s) URL');

  const rawProxy = customProxy === false ? 'direct' : String(customProxy ?? '').trim();
  const alias = rawProxy.toLowerCase();
  const enabled = options.enabled !== false && !DIRECT_PROXY_ALIASES.has(alias);
  if (!enabled) return target;

  if (rawProxy.includes('{url}')) {
    return rawProxy.replaceAll('{url}', encodeURIComponent(target));
  }

  const defaultProxy = normalizeHttpUrl(options.defaultProxy || DEFAULT_CORS_PROXY_PREFIX)
    || DEFAULT_CORS_PROXY_PREFIX;
  const proxyPrefix = normalizeHttpUrl(rawProxy) || defaultProxy;
  return `${proxyPrefix}${encodeURIComponent(target)}`;
}

/**
 * 从设置项提取统一的 CORS 代理配置（DeepL 与阅读风向标共用同一组设置）。
 *
 * 兼容历史字段：corsProxy 与嵌套 customApi.corsProxy* 都会被迁移为通用端点；
 * 未显式关闭时默认启用代理，端点为空则由 wrapWithCorsProxy 落到内置公开代理。
 *
 * @param {Object} [config] 词典/网络设置对象。
 * @returns {{customProxy:string, enabled:boolean}} 规范化代理配置。
 */
export function resolveCorsProxyConfig(config) {
  const source = config && typeof config === 'object' ? config : {};
  const nested = source.customApi && typeof source.customApi === 'object' ? source.customApi : {};
  const pick = (field) => {
    for (const holder of [source, nested]) {
      const value = holder[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  const flag = source.corsProxyEnabled ?? nested.corsProxyEnabled;
  return {
    customProxy: pick('corsProxyUrl') || pick('corsProxy'),
    enabled: flag !== false && flag !== 'false',
  };
}

/** 纯内存自测：缺省/自定义/模板/直连、非法输入与代理配置规范化提取。 */
export async function __testNetworkProxySuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[network-proxy] ${message}`);
  };
  const target = 'https://api-free.deepl.com/v2/translate?sample=中文';
  const normalizedTarget = new URL(target).href;

  const defaultWrapped = wrapWithCorsProxy(target);
  assert(
    defaultWrapped.startsWith(DEFAULT_CORS_PROXY_PREFIX)
      && decodeURIComponent(defaultWrapped.slice(DEFAULT_CORS_PROXY_PREFIX.length)) === normalizedTarget,
    '缺省代理必须编码完整目标 URL',
  );

  const customPrefix = 'https://worker.example/proxy?url=';
  const customWrapped = wrapWithCorsProxy(target, customPrefix);
  assert(
    customWrapped === `${customPrefix}${encodeURIComponent(normalizedTarget)}`,
    '自定义代理前缀必须优先于缺省代理',
  );

  const templateWrapped = wrapWithCorsProxy(target, 'https://worker.example/?target={url}&format=json');
  assert(
    templateWrapped === `https://worker.example/?target=${encodeURIComponent(normalizedTarget)}&format=json`,
    '`{url}` 模板必须只替换占位符',
  );

  assert(wrapWithCorsProxy(target, '', { enabled: false }) === normalizedTarget,
    '显式关闭代理时必须直连目标端点');
  assert(wrapWithCorsProxy(target, 'direct') === normalizedTarget,
    'direct/none 别名必须直连目标端点');

  const invalidCustom = wrapWithCorsProxy(target, 'javascript:alert(1)');
  assert(invalidCustom.startsWith(DEFAULT_CORS_PROXY_PREFIX),
    '非法自定义代理必须回退到缺省代理');

  let rejected = false;
  try {
    wrapWithCorsProxy('javascript:alert(1)');
  } catch (error) {
    rejected = error instanceof TypeError;
  }
  assert(rejected, '非 http(s) 目标必须拒绝组装');

  const toggledProxy = resolveCorsProxyConfig({
    corsProxyEnabled: false,
    corsProxyUrl: ' https://worker.example/?url= ',
  });
  assert(toggledProxy.enabled === false
    && toggledProxy.customProxy === 'https://worker.example/?url=',
    '代理配置提取必须裁剪空白并尊重显式关闭开关');

  const legacyProxy = resolveCorsProxyConfig({ customApi: { corsProxy: 'https://legacy.example/?url=' } });
  assert(legacyProxy.enabled === true
    && legacyProxy.customProxy === 'https://legacy.example/?url=',
    '历史 customApi.corsProxy 必须迁移为通用代理端点且默认启用');

  const emptyProxy = resolveCorsProxyConfig(null);
  assert(emptyProxy.enabled === true && emptyProxy.customProxy === '',
    '缺省配置必须启用代理并以空端点交由内置公开代理兜底');

  assert(
    wrapWithCorsProxy(target, toggledProxy.customProxy, { enabled: toggledProxy.enabled })
      === normalizedTarget
      && wrapWithCorsProxy(target, legacyProxy.customProxy, { enabled: legacyProxy.enabled })
        === 'https://legacy.example/?url=' + encodeURIComponent(normalizedTarget),
    '规范化代理配置必须可直接驱动 wrapWithCorsProxy 组装请求',
  );

  return true;
}
