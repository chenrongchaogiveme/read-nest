/**
 * @module storage/r2-sync-driver
 * @description
 * 浏览器直连 Cloudflare R2（S3 兼容）同步驱动。
 * 复用 `r2-backup-service.js` 已封板的 SigV4 与配置规范化纯函数，
 * 不修改冷备服务，也不把 Secret Access Key 写入同步载荷或错误文案。
 */

import {
    buildR2ObjectUrl,
    normalizeR2Config,
    signAwsRequest,
} from '../services/r2-backup-service.js';
import {
    DEFAULT_SYNC_TIMEOUT_MS,
    MAX_SYNC_TRANSPORT_BYTES,
    STORAGE_DRIVER_ERRORS,
    createStorageDriver,
    createStorageDriverError,
    describeHttpFailure,
    fetchWithTimeout,
    mapHttpStatus,
    readResponseJson,
} from './storage-driver.js';

/** 驱动稳定 id。 */
export const R2_DRIVER_ID = 'r2';

/** 漫游快照默认对象键；与冷备对象键分离。 */
export const DEFAULT_R2_SYNC_OBJECT_KEY = 'weread/sync-v1.json';

/**
 * 规范化 R2 同步配置。
 *
 * @param {*} config 原始配置。
 * @returns {Readonly<Object>} 安全配置。
 * @throws {TypeError} 配置无效。
 */
export function normalizeR2SyncConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new TypeError('R2 配置必须是对象。');
    }
    const objectKey = String(config.objectKey ?? '').trim() || DEFAULT_R2_SYNC_OBJECT_KEY;
    return normalizeR2Config({ ...config, objectKey });
}

/**
 * 创建 R2 同步驱动。
 *
 * @param {{fetchImpl?: Function, timeoutMs?: number, maxBytes?: number, now?: Function}} [options] 依赖注入。
 * @returns {Readonly<Object>} 统一同步驱动。
 */
export function createR2SyncDriver(options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_SYNC_TIMEOUT_MS;
    const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : MAX_SYNC_TRANSPORT_BYTES;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();

    /**
     * 发起一次 SigV4 签名请求。
     *
     * @param {Object} config 原始配置。
     * @param {string} method HTTP 方法。
     * @param {string} [body] 请求体。
     * @param {string} action 动作名称。
     * @returns {Promise<Response>} 成功响应。
     */
    async function request(config, method, body, action) {
        const safe = normalizeR2SyncConfig(config);
        const url = buildR2ObjectUrl(safe, safe.objectKey);
        const baseHeaders = body === undefined ? {} : { 'content-type': 'application/json' };
        const signed = await signAwsRequest({
            method,
            url,
            headers: baseHeaders,
            body: body === undefined ? '' : body,
            region: safe.region,
            service: safe.service,
            accessKeyId: safe.accessKeyId,
            secretAccessKey: safe.secretAccessKey,
            now: now(),
            addContentSha256Header: true,
        });

        const response = await fetchWithTimeout(fetchImpl, url, {
            method,
            headers: { ...baseHeaders, ...signed.headers },
            body,
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
        }, timeoutMs);

        if (response.ok) return response;
        throw createStorageDriverError(
            mapHttpStatus(response.status),
            describeHttpFailure(response.status, action),
            { status: response.status },
        );
    }

    return createStorageDriver({
        id: R2_DRIVER_ID,

        async read(config) {
            const response = await request(config, 'GET', undefined, '读取 R2');
            return readResponseJson(response, maxBytes);
        },

        async write(config, payload) {
            const body = JSON.stringify(payload);
            if (new TextEncoder().encode(body).byteLength > maxBytes) {
                throw createStorageDriverError(
                    STORAGE_DRIVER_ERRORS.PAYLOAD_TOO_LARGE,
                    '待写入的同步对象超过大小上限。',
                );
            }
            const response = await request(config, 'PUT', body, '写入 R2');
            return { ok: true, status: response.status };
        },

        async testConnection(config) {
            try {
                await request(config, 'GET', undefined, '测试 R2');
                return { ok: true };
            } catch (error) {
                return {
                    ok: false,
                    code: error?.code || STORAGE_DRIVER_ERRORS.UNAVAILABLE,
                    message: String(error?.message || 'R2 连接测试失败。'),
                };
            }
        },

        isConfigured(config) {
            try {
                normalizeR2SyncConfig(config);
                return true;
            } catch {
                return false;
            }
        },
    });
}
