/**
 * @module services/sync-crypto
 * @description
 * 多云同步的端到端密文信封：PBKDF2-SHA256 派生密钥，AES-GCM-256 加密。
 * 口令、派生密钥与云凭据只存在于本机调用栈；信封只携带算法参数、
 * 随机 salt / IV、密文与创建时间。明文 Gist v1 快照不经过本模块。
 */

import {
    STORAGE_DRIVER_ERRORS,
    createStorageDriverError,
} from '../storage/storage-driver.js';
import { canonicalSyncJson } from '../storage/sync-fingerprint.js';

/** 信封格式标识。 */
export const SYNC_ENVELOPE_FORMAT = 'weread-sync-envelope';

/** 信封协议版本。 */
export const SYNC_ENVELOPE_VERSION = 1;

/** 密钥派生迭代次数；写入信封以便未来升级。 */
export const PBKDF2_ITERATIONS = 210_000;

/** PBKDF2 允许的迭代范围，防止恶意信封拖垮浏览器。 */
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 2_000_000;

/** 算法常量。 */
const ALGORITHM = 'AES-GCM-256';
const KDF = 'PBKDF2-SHA256';
const SALT_BYTES = 16;
const IV_BYTES = 12;

/** 禁止进入同步载荷的凭据字段名。 */
const SENSITIVE_FIELD_NAMES = new Set([
    'apikey',
    'api_key',
    'password',
    'passphrase',
    'token',
    'secret',
    'secretaccesskey',
    'accesskeyid',
    'authorization',
]);

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;

function bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return btoa(binary);
}

function base64ToBytes(value, field) {
    const text = String(value ?? '');
    if (!text || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            `同步信封的 ${field} 不是有效 Base64。`,
        );
    }
    try {
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    } catch {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            `同步信封的 ${field} 无法解码。`,
        );
    }
}

function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

function envelopeAad(envelope) {
    return new TextEncoder().encode([
        envelope.format,
        envelope.version,
        envelope.algorithm,
        envelope.kdf,
        envelope.iterations,
        envelope.salt,
        envelope.iv,
    ].join('|'));
}

/**
 * 递归拒绝同步载荷中的凭据字段。
 *
 * @param {*} value 待检查载荷。
 * @param {number} [depth] 当前深度。
 * @returns {boolean} 无敏感字段时返回 true。
 * @throws {StorageDriverError} 发现敏感字段或嵌套过深。
 */
export function assertNoSensitiveSyncFields(value, depth = 0) {
    if (depth > 24) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '同步载荷嵌套过深，拒绝加密。',
        );
    }
    if (Array.isArray(value)) {
        for (const item of value) assertNoSensitiveSyncFields(item, depth + 1);
        return true;
    }
    if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            if (SENSITIVE_FIELD_NAMES.has(String(key).trim().toLowerCase())) {
                throw createStorageDriverError(
                    STORAGE_DRIVER_ERRORS.SENSITIVE_FIELD,
                    `同步载荷包含敏感字段 ${key}，拒绝写入云端。`,
                    { field: key },
                );
            }
            assertNoSensitiveSyncFields(item, depth + 1);
        }
    }
    return true;
}

/**
 * 校验密文信封结构。
 *
 * @param {*} envelope 待检查信封。
 * @returns {boolean} 合法时返回 true。
 * @throws {StorageDriverError} 结构或算法参数无效。
 */
export function validateSyncEnvelope(envelope) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封必须是对象。',
        );
    }
    if (envelope.format !== SYNC_ENVELOPE_FORMAT) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封格式标识无效。',
        );
    }
    if (envelope.version !== SYNC_ENVELOPE_VERSION) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            `不支持的同步信封版本：${String(envelope.version)}。`,
        );
    }
    if (envelope.algorithm !== ALGORITHM || envelope.kdf !== KDF) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封算法不受支持。',
        );
    }
    if (
        !Number.isSafeInteger(envelope.iterations)
        || envelope.iterations < MIN_ITERATIONS
        || envelope.iterations > MAX_ITERATIONS
    ) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封的密钥派生迭代次数无效。',
        );
    }
    const salt = base64ToBytes(envelope.salt, 'salt');
    const iv = base64ToBytes(envelope.iv, 'iv');
    const ciphertext = base64ToBytes(envelope.ciphertext, 'ciphertext');
    if (salt.length < 16 || salt.length > 64) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封的 salt 长度无效。',
        );
    }
    if (iv.length !== IV_BYTES) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封的 IV 长度无效。',
        );
    }
    if (ciphertext.length < 16) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '同步信封的密文过短。',
        );
    }
    return true;
}

/**
 * 判断对象是否为同步密文信封。
 *
 * @param {*} value 待检查值。
 * @returns {boolean} 是否为信封。
 */
export function isSyncEnvelope(value) {
    return Boolean(
        value
        && typeof value === 'object'
        && value.format === SYNC_ENVELOPE_FORMAT
        && value.version === SYNC_ENVELOPE_VERSION,
    );
}

/**
 * 派生 AES-GCM 密钥。
 *
 * @param {string} passphrase 用户口令。
 * @param {Uint8Array} salt 随机 salt。
 * @param {number} iterations PBKDF2 迭代次数。
 * @returns {Promise<CryptoKey>} 派生密钥。
 */
async function deriveKey(passphrase, salt, iterations) {
    if (typeof passphrase !== 'string' || !passphrase) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '同步口令不能为空。',
        );
    }
    const material = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(passphrase),
        'PBKDF2',
        false,
        ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
    );
}

/**
 * 加密同步载荷，生成可版本化信封。
 *
 * @param {Object} payload 已白名单投影的同步载荷。
 * @param {string} passphrase 用户口令。
 * @param {{salt?: Uint8Array, iv?: Uint8Array, iterations?: number, createdAt?: string}} [options]
 * @returns {Promise<Object>} 密文信封。
 */
export async function encryptSyncPayload(payload, passphrase, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '同步载荷必须是对象。',
        );
    }
    assertNoSensitiveSyncFields(payload);
    const iterations = Number.isSafeInteger(options.iterations)
        ? options.iterations
        : PBKDF2_ITERATIONS;
    if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            'PBKDF2 迭代次数超出允许范围。',
        );
    }

    const salt = options.salt instanceof Uint8Array ? options.salt : randomBytes(SALT_BYTES);
    const iv = options.iv instanceof Uint8Array ? options.iv : randomBytes(IV_BYTES);
    const header = {
        format: SYNC_ENVELOPE_FORMAT,
        version: SYNC_ENVELOPE_VERSION,
        algorithm: ALGORITHM,
        kdf: KDF,
        iterations,
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
    };
    const key = await deriveKey(passphrase, salt, iterations);
    const plaintext = new TextEncoder().encode(canonicalSyncJson(payload));
    const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: envelopeAad(header) },
        key,
        plaintext,
    );

    return Object.freeze({
        ...header,
        ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
        createdAt: String(options.createdAt || new Date().toISOString()),
    });
}

/**
 * 解密并校验同步信封。
 *
 * @param {Object} envelope 密文信封。
 * @param {string} passphrase 用户口令。
 * @returns {Promise<Object>} 原始同步载荷。
 * @throws {StorageDriverError} 信封非法、口令错误或密文被篡改。
 */
export async function decryptSyncPayload(envelope, passphrase) {
    validateSyncEnvelope(envelope);
    if (typeof passphrase !== 'string' || !passphrase) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '同步口令不能为空。',
        );
    }
    const salt = base64ToBytes(envelope.salt, 'salt');
    const iv = base64ToBytes(envelope.iv, 'iv');
    const ciphertext = base64ToBytes(envelope.ciphertext, 'ciphertext');
    const key = await deriveKey(passphrase, salt, envelope.iterations);

    let plaintext;
    try {
        plaintext = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv, additionalData: envelopeAad(envelope) },
            key,
            ciphertext,
        );
    } catch {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.CRYPTO_FAILED,
            '同步口令错误或密文已被篡改。',
        );
    }

    try {
        const payload = JSON.parse(new TextDecoder().decode(plaintext));
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new TypeError('根值必须是对象。');
        }
        return payload;
    } catch {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
            '解密后的同步载荷不是有效 JSON。',
        );
    }
}
