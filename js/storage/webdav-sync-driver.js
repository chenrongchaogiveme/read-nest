/**
 * @module storage/webdav-sync-driver
 * @description
 * 浏览器直连 WebDAV 同步驱动。用户名与口令只作为调用参数存在，
 * 不写入同步载荷、日志或错误文案。真实 WebDAV 服务需自行配置 CORS。
 */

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
export const WEBDAV_DRIVER_ID = 'webdav';

/**
 * 将 UTF-8 文本编码为 Base64。
 *
 * @param {string} text 原文。
 * @returns {string} Base64。
 */
function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return btoa(binary);
}

/**
 * 生成 Basic 认证头值。
 *
 * @param {string} username 用户名。
 * @param {string} password 口令或应用密码。
 * @returns {string} `Basic ...` 头值。
 */
export function encodeBasicAuth(username, password) {
    return `Basic ${utf8ToBase64(`${username}:${password}`)}`;
}

/**
 * 校验并补全 WebDAV 配置。
 *
 * @param {*} config 原始配置。
 * @returns {Readonly<{url: string, username: string, password: string}>} 安全配置。
 * @throws {TypeError} 地址或凭据无效。
 */
export function normalizeWebDavConfig(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new TypeError('WebDAV 配置必须是对象。');
    }
    const rawUrl = String(config.url ?? '').trim();
    if (!rawUrl) throw new TypeError('请填写 WebDAV 对象地址。');

    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new TypeError('WebDAV 对象地址不是合法网址。');
    }
    if (!['https:', 'http:'].includes(url.protocol)) {
        throw new TypeError('WebDAV 地址必须使用 http 或 https。');
    }
    if (url.username || url.password) {
        throw new TypeError('WebDAV 地址不得内嵌用户名或口令，请使用独立凭据字段。');
    }
    if (url.hash) url.hash = '';

    const username = String(config.username ?? '').trim();
    const password = String(config.password ?? '');
    if (!username || !password) {
        throw new TypeError('请填写 WebDAV 用户名与应用密码。');
    }

    return Object.freeze({
        url: url.href,
        username,
        password,
    });
}

/**
 * 创建 WebDAV 同步驱动。
 *
 * @param {{fetchImpl?: Function, timeoutMs?: number, maxBytes?: number}} [options] 依赖注入。
 * @returns {Readonly<Object>} 统一同步驱动。
 */
export function createWebDavSyncDriver(options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_SYNC_TIMEOUT_MS;
    const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? options.maxBytes
        : MAX_SYNC_TRANSPORT_BYTES;

    /**
     * 发起一次带认证的请求。
     *
     * @param {Object} config 已校验配置。
     * @param {Object} request 请求参数。
     * @returns {Promise<Response>} 成功响应。
     */
    async function request(config, request) {
        const safe = normalizeWebDavConfig(config);
        const response = await fetchWithTimeout(fetchImpl, safe.url, {
            method: request.method,
            headers: {
                Accept: 'application/json',
                Authorization: encodeBasicAuth(safe.username, safe.password),
                ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            body: request.body,
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
        }, timeoutMs);

        if (response.ok) return response;
        throw createStorageDriverError(
            mapHttpStatus(response.status),
            describeHttpFailure(response.status, request.action),
            { status: response.status },
        );
    }

    return createStorageDriver({
        id: WEBDAV_DRIVER_ID,

        async read(config) {
            const response = await request(config, { method: 'GET', action: '读取 WebDAV' });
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
            const response = await request(config, {
                method: 'PUT',
                action: '写入 WebDAV',
                body,
            });
            return { ok: true, status: response.status };
        },

        async testConnection(config) {
            try {
                await request(config, { method: 'GET', action: '测试 WebDAV' });
                return { ok: true };
            } catch (error) {
                return {
                    ok: false,
                    code: error?.code || STORAGE_DRIVER_ERRORS.UNAVAILABLE,
                    message: String(error?.message || 'WebDAV 连接测试失败。'),
                };
            }
        },

        isConfigured(config) {
            try {
                normalizeWebDavConfig(config);
                return true;
            } catch {
                return false;
            }
        },
    });
}
