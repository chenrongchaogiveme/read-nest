/**
 * @module utils/network-retry
 * @description 纯函数有界网络重试策略。
 *
 * fetch 包装处理网络异常与可重试 HTTP 状态；异步流包装只在首次输出前
 * 重新创建流。AI 首输出后的流错误、Gist 写入请求均不得自动重放。
 * 时钟、随机数、等待函数与 fetch 实现均可注入，便于确定性测试。
 */

/** 默认可重试 HTTP 状态：请求超时、限流与服务器错误。 */
const RETRYABLE_STATUS_CODES = Object.freeze(new Set([408, 429]));

/** 默认重试策略：最多 3 次尝试、300ms 基数、2 倍退避、5 秒上限。 */
export const DEFAULT_NETWORK_RETRY_POLICY = Object.freeze({
    maxAttempts: 3,
    baseDelayMs: 300,
    backoffFactor: 2,
    maxDelayMs: 5000,
});

/**
 * 判断 HTTP 状态是否允许自动重试。
 *
 * @param {number} status HTTP 状态码。
 * @returns {boolean} 408、429 或 5xx 时为 true。
 */
export function isRetryableHttpStatus(status) {
    return RETRYABLE_STATUS_CODES.has(status) || (status >= 500 && status <= 599);
}

/**
 * 创建与浏览器 AbortError 同名的错误，避免调用方按名称判断时失真。
 *
 * @param {string} [message='请求已中断'] 错误信息。
 * @returns {Error} AbortError。
 */
function createAbortError(message = '请求已中断') {
    if (typeof DOMException === 'function') {
        return new DOMException(message, 'AbortError');
    }
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

/**
 * 解析 Retry-After 响应头。
 *
 * 支持秒数与 HTTP-date 两种格式；非法值返回 null，过去时间回落 0。
 *
 * @param {string|null|undefined} value 响应头原始值。
 * @param {number} [now=Date.now()] 当前毫秒时间戳。
 * @returns {number|null} 等待毫秒数；无法解析时为 null。
 */
export function parseRetryAfterHeader(value, now = Date.now()) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/u.test(text)) {
        return Math.max(0, Math.ceil(Number(text) * 1000));
    }
    const timestamp = Date.parse(text);
    if (!Number.isFinite(timestamp)) return null;
    return Math.max(0, timestamp - now);
}

/**
 * 计算一次重试前的等待毫秒数。
 *
 * 指数退避结果先按 `maxDelayMs` 截断，再施加 0.5～1 倍的抖动；若服务端给出
 * Retry-After，则直接采用其值并同样受上限约束。`attempt` 从 0 开始。
 *
 * @param {number} attempt 已失败尝试的序号（0 起）。
 * @param {Object} [options] 策略覆盖。
 * @param {number} [options.baseDelayMs=300] 基数毫秒。
 * @param {number} [options.backoffFactor=2] 退避倍数。
 * @param {number} [options.maxDelayMs=5000] 单次等待上限。
 * @param {number|null} [options.retryAfterMs=null] 服务端建议等待毫秒数。
 * @param {() => number} [options.random=Math.random] 随机数源。
 * @returns {number} 非负整数毫秒。
 */
export function computeRetryDelayMs(attempt, options = {}) {
    const baseDelayMs = Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
        ? options.baseDelayMs
        : DEFAULT_NETWORK_RETRY_POLICY.baseDelayMs;
    const backoffFactor = Number.isFinite(options.backoffFactor) && options.backoffFactor >= 1
        ? options.backoffFactor
        : DEFAULT_NETWORK_RETRY_POLICY.backoffFactor;
    const maxDelayMs = Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0
        ? options.maxDelayMs
        : DEFAULT_NETWORK_RETRY_POLICY.maxDelayMs;
    const retryAfterMs = Number.isFinite(options.retryAfterMs) && options.retryAfterMs >= 0
        ? options.retryAfterMs
        : null;

    if (retryAfterMs !== null) return Math.min(maxDelayMs, Math.ceil(retryAfterMs));

    const exponent = Math.max(0, Number.isSafeInteger(attempt) ? attempt : 0);
    const raw = baseDelayMs * (backoffFactor ** exponent);
    const bounded = Math.min(maxDelayMs, raw);
    const random = typeof options.random === 'function' ? options.random : Math.random;
    const unit = Number(random());
    const normalizedUnit = Number.isFinite(unit) ? Math.min(1, Math.max(0, unit)) : 0.5;
    return Math.max(0, Math.round(bounded * (0.5 + 0.5 * normalizedUnit)));
}

/**
 * 可中断等待；外部 abort 时立即拒绝并清理定时器。
 *
 * @param {number} milliseconds 等待毫秒数。
 * @param {AbortSignal} [signal] 中断信号。
 * @returns {Promise<void>} 等待完成。
 */
export function sleepWithSignal(milliseconds, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(createAbortError());
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, Math.max(0, milliseconds));
        const onAbort = () => {
            clearTimeout(timer);
            reject(createAbortError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * 规范重试参数，确保尝试次数与单次延迟均有界。
 *
 * @param {Object} options 调用方覆盖项。
 * @returns {Object} 完整策略。
 */
function normalizeRetryOptions(options = {}) {
    const maxAttempts = Number.isSafeInteger(options.maxAttempts) && options.maxAttempts > 0
        ? Math.min(options.maxAttempts, 10)
        : DEFAULT_NETWORK_RETRY_POLICY.maxAttempts;
    return {
        maxAttempts,
        baseDelayMs: Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
            ? options.baseDelayMs
            : DEFAULT_NETWORK_RETRY_POLICY.baseDelayMs,
        backoffFactor: Number.isFinite(options.backoffFactor) && options.backoffFactor >= 1
            ? options.backoffFactor
            : DEFAULT_NETWORK_RETRY_POLICY.backoffFactor,
        maxDelayMs: Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0
            ? options.maxDelayMs
            : DEFAULT_NETWORK_RETRY_POLICY.maxDelayMs,
        random: typeof options.random === 'function' ? options.random : Math.random,
        now: typeof options.now === 'function' ? options.now : Date.now,
        sleep: typeof options.sleep === 'function' ? options.sleep : sleepWithSignal,
        signal: options.signal,
        isRetryableStatus: typeof options.isRetryableStatus === 'function'
            ? options.isRetryableStatus
            : isRetryableHttpStatus,
        shouldRetryError: typeof options.shouldRetryError === 'function'
            ? options.shouldRetryError
            : () => true,
    };
}

/**
 * 判断错误是否由外部中断引起。
 *
 * @param {*} error 捕获的错误。
 * @param {AbortSignal} [signal] 外部信号。
 * @returns {boolean} 中断或超时为 true。
 */
function isAbortFailure(error, signal) {
    return Boolean(signal?.aborted)
        || error?.name === 'AbortError'
        || error?.name === 'TimeoutError';
}

/**
 * 丢弃可重试响应的正文，避免连接长期悬挂。
 *
 * @param {Response} response 待丢弃响应。
 * @returns {Promise<void>} 丢弃结束。
 */
async function discardResponseBody(response) {
    try {
        await response?.body?.cancel?.();
    } catch {
        // 响应体可能已关闭或不可取消，不影响重试决策。
    }
}

/**
 * 带共享有界策略的 fetch 包装。
 *
 * 仅重试 fetch 阶段抛出的网络异常与可重试 HTTP 状态。调用方拿到最终响应后
 * 自行解析正文；若响应体读取失败，本函数不会重放请求。
 *
 * @param {typeof fetch} fetcher fetch 实现。
 * @param {string|URL} url 请求地址。
 * @param {RequestInit} [init] 请求参数。
 * @param {Object} [options] 重试策略与注入项。
 * @returns {Promise<Response>} 最终响应。
 * @throws {Error} 最终网络异常或外部中断。
 */
export async function fetchWithRetry(fetcher, url, init = {}, options = {}) {
    if (typeof fetcher !== 'function') throw new TypeError('当前环境不支持 fetch');
    const policy = normalizeRetryOptions({ ...options, signal: options.signal ?? init.signal });

    for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
        if (policy.signal?.aborted) throw createAbortError();

        let response;
        let retryAfterMs = null;
        try {
            response = await fetcher(url, { ...init, signal: policy.signal });
        } catch (error) {
            if (isAbortFailure(error, policy.signal) || attempt >= policy.maxAttempts - 1) {
                throw error;
            }
            if (!policy.shouldRetryError(error, attempt)) throw error;
            if (policy.signal?.aborted) throw createAbortError();
            await policy.sleep(computeRetryDelayMs(attempt, policy), policy.signal);
            continue;
        }
        if (policy.signal?.aborted) {
            await discardResponseBody(response);
            throw createAbortError();
        }
        if (!policy.isRetryableStatus(response?.status) || attempt >= policy.maxAttempts - 1) {
            return response;
        }
        retryAfterMs = parseRetryAfterHeader(
            response?.headers?.get?.('retry-after'),
            policy.now(),
        );
        if (retryAfterMs > policy.maxDelayMs) return response;
        await discardResponseBody(response);
        await policy.sleep(computeRetryDelayMs(attempt, {
            ...policy,
            retryAfterMs,
        }), policy.signal);
    }
}

/**
 * 在首次产出前重试整个异步流；任意正文或 reasoning 交付后禁止重放。
 *
 * @param {() => AsyncIterable<*>} factory 每次创建独立流及解析状态。
 * @param {Object} [options] 有界策略；shouldRetryError 必须限定可重试业务错误。
 * @returns {AsyncGenerator<*, void, void>} 原样转发输出，失败保留原始错误。
 */
export async function* streamWithRetry(factory, options = {}) {
    const policy = normalizeRetryOptions(options);
    let emitted = false;
    for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
        if (policy.signal?.aborted) throw createAbortError();
        try {
            for await (const chunk of factory()) {
                if (policy.signal?.aborted) throw createAbortError();
                emitted = true;
                yield chunk;
            }
            return;
        } catch (error) {
            if (emitted || isAbortFailure(error, policy.signal)
                || attempt >= policy.maxAttempts - 1
                || !policy.shouldRetryError(error, attempt)) throw error;
            const retryAfterMs = parseRetryAfterHeader(error.retryAfter, policy.now());
            if (retryAfterMs > policy.maxDelayMs) throw error;
            await policy.sleep(computeRetryDelayMs(attempt, {
                ...policy,
                retryAfterMs,
            }), policy.signal);
        }
    }
}
