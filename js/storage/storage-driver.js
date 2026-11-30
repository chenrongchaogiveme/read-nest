/**
 * @module storage/storage-driver
 * @description
 * 多云同步驱动的统一契约、稳定错误码与网络响应防护。
 *
 * 该模块只描述“读写一个同步对象”的最小能力，不保存任何凭据：
 * - `read(config)` 读取并返回解析后的远端 JSON；
 * - `write(config, payload)` 写入 JSON 并返回确认结果；
 * - `testConnection(config)` 只验证连接与鉴权；
 * - `isConfigured(config)` 判断本地配置是否足够发起请求。
 *
 * 404、401、429 等状态必须明确失败；调用方不得把失败降级成空快照。
 */

/** 驱动稳定错误码；UI 与测试均按 code 判定，不依赖错误文案。 */
export const STORAGE_DRIVER_ERRORS = Object.freeze({
    INVALID_INPUT: 'invalid-input',
    AUTH_REQUIRED: 'auth-required',
    FORBIDDEN: 'forbidden',
    NOT_FOUND: 'not-found',
    CONFLICT: 'conflict',
    RATE_LIMITED: 'rate-limited',
    SERVER_ERROR: 'server-error',
    REQUEST_FAILED: 'request-failed',
    TIMEOUT: 'timeout',
    INVALID_RESPONSE: 'invalid-response',
    PAYLOAD_TOO_LARGE: 'payload-too-large',
    INVALID_ENVELOPE: 'invalid-envelope',
    CRYPTO_FAILED: 'crypto-failed',
    SENSITIVE_FIELD: 'sensitive-field',
    UNAVAILABLE: 'unavailable',
    WRITE_FAILED: 'write-failed',
});

/** 单个同步对象的传输上限；密文信封 base64 膨胀后仍应低于该值。 */
export const MAX_SYNC_TRANSPORT_BYTES = 2 * 1024 * 1024;

/** 默认单请求超时。 */
export const DEFAULT_SYNC_TIMEOUT_MS = 15_000;

/**
 * 同步驱动错误。
 */
export class StorageDriverError extends Error {
    /**
     * @param {string} code 稳定错误码。
     * @param {string} message 可展示且不含凭据的错误文案。
     * @param {Object} [details] 附加诊断字段；不得包含凭据。
     */
    constructor(code, message, details = {}) {
        super(String(message || code));
        this.name = 'StorageDriverError';
        this.code = String(code || STORAGE_DRIVER_ERRORS.REQUEST_FAILED);
        Object.assign(this, details);
    }
}

/**
 * 创建同步驱动错误。
 *
 * @param {string} code 稳定错误码。
 * @param {string} message 可展示错误文案。
 * @param {Object} [details] 附加诊断字段。
 * @returns {StorageDriverError} 错误实例。
 */
export function createStorageDriverError(code, message, details = {}) {
    return new StorageDriverError(code, message, details);
}

/**
 * 把 HTTP 状态码映射为稳定错误码。
 *
 * @param {number} status HTTP 状态码。
 * @returns {string} 稳定错误码。
 */
export function mapHttpStatus(status) {
    const code = Number(status);
    if (code === 401) return STORAGE_DRIVER_ERRORS.AUTH_REQUIRED;
    if (code === 403) return STORAGE_DRIVER_ERRORS.FORBIDDEN;
    if (code === 404) return STORAGE_DRIVER_ERRORS.NOT_FOUND;
    if (code === 409 || code === 412) return STORAGE_DRIVER_ERRORS.CONFLICT;
    if (code === 413) return STORAGE_DRIVER_ERRORS.PAYLOAD_TOO_LARGE;
    if (code === 408) return STORAGE_DRIVER_ERRORS.TIMEOUT;
    if (code === 429) return STORAGE_DRIVER_ERRORS.RATE_LIMITED;
    if (code >= 500) return STORAGE_DRIVER_ERRORS.SERVER_ERROR;
    return STORAGE_DRIVER_ERRORS.REQUEST_FAILED;
}

/**
 * 生成不含具体凭据的 HTTP 失败文案。
 *
 * @param {number} status HTTP 状态码。
 * @param {string} action 动作名称。
 * @returns {string} 可展示文案。
 */
export function describeHttpFailure(status, action) {
    const code = mapHttpStatus(status);
    const suffix = `（HTTP ${status}）`;
    if (code === STORAGE_DRIVER_ERRORS.AUTH_REQUIRED) {
        return `${action}失败${suffix}：认证未被接受，请检查账号或口令。`;
    }
    if (code === STORAGE_DRIVER_ERRORS.FORBIDDEN) {
        return `${action}失败${suffix}：没有访问该对象的权限。`;
    }
    if (code === STORAGE_DRIVER_ERRORS.NOT_FOUND) {
        return `${action}失败${suffix}：对象不存在，请检查路径或对象键。`;
    }
    if (code === STORAGE_DRIVER_ERRORS.CONFLICT) {
        return `${action}失败${suffix}：远端对象已被其他设备修改。`;
    }
    if (code === STORAGE_DRIVER_ERRORS.PAYLOAD_TOO_LARGE) {
        return `${action}失败${suffix}：同步对象超过大小上限。`;
    }
    if (code === STORAGE_DRIVER_ERRORS.RATE_LIMITED) {
        return `${action}失败${suffix}：请求过于频繁，请稍后重试。`;
    }
    if (code === STORAGE_DRIVER_ERRORS.SERVER_ERROR) {
        return `${action}失败${suffix}：远端服务暂时不可用。`;
    }
    return `${action}失败${suffix}：请求未被远端接受。`;
}

/**
 * 归一化底层异常。
 *
 * @param {*} error 原始异常。
 * @param {string} [fallbackCode] 未知异常使用的错误码。
 * @returns {StorageDriverError} 驱动错误。
 */
export function normalizeDriverError(error, fallbackCode = STORAGE_DRIVER_ERRORS.UNAVAILABLE) {
    if (error instanceof StorageDriverError) return error;
    if (error?.name === 'AbortError') {
        return createStorageDriverError(STORAGE_DRIVER_ERRORS.TIMEOUT, '同步请求超时，已中断。');
    }
    if (error instanceof SyntaxError) {
        return createStorageDriverError(STORAGE_DRIVER_ERRORS.INVALID_RESPONSE, '远端返回的 JSON 无法解析。');
    }
    return createStorageDriverError(fallbackCode, String(error?.message || '同步请求失败。'));
}

/**
 * 校验驱动满足统一契约。
 *
 * @param {*} driver 待检查驱动。
 * @returns {boolean} 合法时返回 true。
 * @throws {StorageDriverError} 缺少必要方法或 id。
 */
export function assertStorageDriver(driver) {
    if (!driver || typeof driver !== 'object') {
        throw createStorageDriverError(STORAGE_DRIVER_ERRORS.INVALID_INPUT, '同步驱动必须是对象。');
    }
    if (typeof driver.id !== 'string' || !driver.id.trim()) {
        throw createStorageDriverError(STORAGE_DRIVER_ERRORS.INVALID_INPUT, '同步驱动缺少稳定 id。');
    }
    for (const method of ['read', 'write', 'testConnection']) {
        if (typeof driver[method] !== 'function') {
            throw createStorageDriverError(
                STORAGE_DRIVER_ERRORS.INVALID_INPUT,
                `同步驱动缺少 ${method}()。`,
            );
        }
    }
    if (driver.isConfigured !== undefined && typeof driver.isConfigured !== 'function') {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '同步驱动 isConfigured 必须是函数。',
        );
    }
    return true;
}

/**
 * 创建并冻结统一驱动。
 *
 * @param {{id: string, read: Function, write: Function, testConnection: Function, isConfigured?: Function}} spec
 * @returns {Readonly<Object>} 驱动实例。
 */
export function createStorageDriver(spec) {
    const driver = {
        id: spec?.id,
        read: spec?.read,
        write: spec?.write,
        testConnection: spec?.testConnection,
        ...(typeof spec?.isConfigured === 'function' ? { isConfigured: spec.isConfigured } : {}),
    };
    assertStorageDriver(driver);
    return Object.freeze(driver);
}

/**
 * 带超时执行 fetch；不自动重试写入。
 *
 * @param {Function} fetchImpl fetch 兼容函数。
 * @param {string} url 请求地址。
 * @param {Object} options fetch 选项。
 * @param {number} timeoutMs 超时毫秒数。
 * @returns {Promise<Response>} 原始响应。
 * @throws {StorageDriverError} 超时或网络失败。
 */
export async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
    if (typeof fetchImpl !== 'function') {
        throw createStorageDriverError(STORAGE_DRIVER_ERRORS.INVALID_INPUT, '缺少 fetch 实现。');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetchImpl(url, { ...options, signal: controller.signal });
    } catch (error) {
        if (controller.signal.aborted) {
            throw createStorageDriverError(
                STORAGE_DRIVER_ERRORS.TIMEOUT,
                '同步请求超时，已中断。',
            );
        }
        throw normalizeDriverError(error);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 读取并解析远端 JSON，带字节上限与空响应防护。
 *
 * @param {Response} response fetch 响应。
 * @param {number} [maxBytes] 响应体上限。
 * @returns {Promise<Object>} 解析后的 JSON 对象。
 * @throws {StorageDriverError} 超限、空响应或非法 JSON。
 */
export async function readResponseJson(response, maxBytes = MAX_SYNC_TRANSPORT_BYTES) {
    const declaredLength = Number(response?.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.PAYLOAD_TOO_LARGE,
            '远端同步对象超过大小上限。',
        );
    }
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.PAYLOAD_TOO_LARGE,
            '远端同步对象超过大小上限。',
        );
    }
    if (!text.trim()) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_RESPONSE,
            '远端同步对象为空，拒绝当作有效快照。',
        );
    }
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new TypeError('根值必须是对象。');
        }
        return parsed;
    } catch (error) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_RESPONSE,
            '远端同步对象不是有效 JSON。',
            { cause: error },
        );
    }
}
