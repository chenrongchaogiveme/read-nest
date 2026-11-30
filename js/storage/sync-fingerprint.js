/**
 * @module storage/sync-fingerprint
 * @description
 * 同步快照的内容指纹、父哈希与分叉记录。
 *
 * 该模块只服务于同步协议的完整规范化内容，不复用、也不修改
 * `js/storage/fingerprint.js` 的书籍身份算法（`bk_st_*`）。
 *
 * 哈希排除传输元数据：
 * - `lastSyncedAt`：每次同步都会变化，不属于用户内容；
 * - `deviceId`：设备身份而非内容；
 * - `syncLineage` / `syncConflict`：谱系与分支记录本身不参与内容哈希。
 */

import {
    STORAGE_DRIVER_ERRORS,
    createStorageDriverError,
} from './storage-driver.js';

const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const TRANSPORT_FIELDS = new Set([
    'lastSyncedAt',
    'deviceId',
    'syncLineage',
    'syncConflict',
]);

function assertPlainObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            `${label}必须是普通对象。`,
        );
    }
}

function canonicalValue(value, stack) {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'string' || type === 'boolean') return JSON.stringify(value);
    if (type === 'number') {
        if (!Number.isFinite(value)) {
            throw createStorageDriverError(
                STORAGE_DRIVER_ERRORS.INVALID_INPUT,
                '同步内容包含非有限数值，无法计算哈希。',
            );
        }
        return Object.is(value, -0) ? '0' : String(value);
    }
    if (type === 'undefined') return 'null';
    if (type !== 'object') {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            `同步内容包含不支持的类型：${type}。`,
        );
    }
    if (stack.has(value)) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '同步内容存在循环引用，无法计算哈希。',
        );
    }
    stack.add(value);
    let serialized;
    if (Array.isArray(value)) {
        serialized = `[${value.map(item => canonicalValue(item, stack)).join(',')}]`;
    } else {
        const keys = Object.keys(value)
            .filter(key => value[key] !== undefined)
            .sort();
        serialized = `{${keys.map(key => `${JSON.stringify(key)}:${canonicalValue(value[key], stack)}`).join(',')}}`;
    }
    stack.delete(value);
    return serialized;
}

/**
 * 生成键顺序无关的规范化 JSON。
 *
 * @param {*} value 任意 JSON 兼容值。
 * @returns {string} 规范化 JSON 文本。
 */
export function canonicalSyncJson(value) {
    return canonicalValue(value, new Set());
}

/**
 * 提取参与内容哈希的同步内容，剔除传输元数据。
 *
 * @param {Object} payload 同步载荷。
 * @returns {Object} 不含传输元数据的浅层副本。
 */
export function projectSyncHashContent(payload) {
    assertPlainObject(payload, '同步载荷');
    const content = {};
    for (const [key, value] of Object.entries(payload)) {
        if (!TRANSPORT_FIELDS.has(key)) content[key] = value;
    }
    return content;
}

/**
 * 计算完整同步内容的 SHA-256 哈希。
 *
 * @param {Object} payload 同步载荷。
 * @returns {Promise<string>} 64 位小写十六进制哈希。
 */
export async function computeSyncContentHash(payload) {
    const text = canonicalSyncJson(projectSyncHashContent(payload));
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)]
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * 读取并校验谱系记录；缺失或格式非法时返回 null（按旧 v1 兼容读取）。
 *
 * @param {Object} payload 同步载荷。
 * @returns {{hash: string, parentHash: string|null, parents: string[]}|null} 谱系。
 */
export function readSyncLineage(payload) {
    const lineage = payload?.syncLineage;
    if (!lineage || typeof lineage !== 'object' || Array.isArray(lineage)) return null;
    if (!HASH_PATTERN.test(String(lineage.hash || ''))) return null;
    const parentHash = lineage.parentHash == null ? null : String(lineage.parentHash);
    if (parentHash !== null && !HASH_PATTERN.test(parentHash)) return null;
    const parents = Array.isArray(lineage.parents)
        ? [...new Set(lineage.parents.map(String).filter(value => HASH_PATTERN.test(value)))]
        : [];
    return {
        hash: String(lineage.hash),
        parentHash,
        parents,
    };
}

/**
 * 基于当前内容创建谱系记录。
 *
 * @param {Object} payload 同步载荷。
 * @param {{parentHash?: string|null, parents?: string[]}} [options] 父哈希。
 * @returns {Promise<{hash: string, parentHash: string|null, parents: string[]}>} 谱系。
 */
export async function createSyncLineage(payload, options = {}) {
    const hash = await computeSyncContentHash(payload);
    const parentHash = options.parentHash == null ? null : String(options.parentHash);
    if (parentHash !== null && !HASH_PATTERN.test(parentHash)) {
        throw createStorageDriverError(
            STORAGE_DRIVER_ERRORS.INVALID_INPUT,
            '父快照哈希格式无效。',
        );
    }
    const parents = Array.isArray(options.parents)
        ? [...new Set(options.parents.map(String).filter(value => HASH_PATTERN.test(value)))]
        : [];
    return Object.freeze({ hash, parentHash, parents });
}

/**
 * 给同步载荷附加谱系记录。
 *
 * @param {Object} payload 同步载荷。
 * @param {{parentHash?: string|null, parents?: string[]}} [options] 父哈希。
 * @returns {Promise<Object>} 新载荷。
 */
export async function attachSyncLineage(payload, options = {}) {
    return {
        ...payload,
        syncLineage: await createSyncLineage(payload, options),
    };
}

/**
 * 检测两个快照是否发生分叉。
 *
 * 判定顺序：
 * 1. 任一端缺少可信谱系 → 按旧 v1 兼容读取，不猜测分叉；
 * 2. 两端哈希相同 → 同一快照；
 * 3. 一端的父哈希等于另一端哈希 → 快进；
 * 4. 其余情况 → 分叉，保留双方完整分支。
 *
 * @param {Object} localPayload 本地快照。
 * @param {Object} remotePayload 远端快照。
 * @returns {Promise<Object>} 分叉检测结果。
 */
export async function detectSyncFork(localPayload, remotePayload) {
    const localLineage = readSyncLineage(localPayload);
    const remoteLineage = readSyncLineage(remotePayload);
    if (!localLineage || !remoteLineage) {
        return {
            detected: false,
            legacy: true,
            localHash: localLineage?.hash || null,
            remoteHash: remoteLineage?.hash || null,
            branches: [],
        };
    }

    const localHash = localLineage.hash;
    const remoteHash = remoteLineage.hash;
    const baseResult = { localHash, remoteHash };

    if (localHash === remoteHash) {
        return { ...baseResult, detected: false, same: true, branches: [] };
    }
    if (localLineage.parentHash === remoteHash) {
        return {
            ...baseResult,
            detected: false,
            relation: 'local-child',
            baseHash: remoteHash,
            branches: [],
        };
    }
    if (remoteLineage.parentHash === localHash) {
        return {
            ...baseResult,
            detected: false,
            relation: 'remote-child',
            baseHash: localHash,
            branches: [],
        };
    }

    const baseHash = localLineage.parentHash && localLineage.parentHash === remoteLineage.parentHash
        ? localLineage.parentHash
        : null;
    return {
        ...baseResult,
        detected: true,
        baseHash,
        branches: [
            { hash: localHash, lineage: localLineage, payload: localPayload },
            { hash: remoteHash, lineage: remoteLineage, payload: remotePayload },
        ],
    };
}

/**
 * 从一组修订中检测同一父快照产生的多个子分支。
 *
 * @param {Array<Object>} revisions 带 `syncLineage` 的快照数组。
 * @returns {{detected: boolean, parentHash: string|null, branches: Array<Object>}} 检测结果。
 */
export function detectMultiParentFork(revisions) {
    const groups = new Map();
    for (const revision of Array.isArray(revisions) ? revisions : []) {
        const lineage = readSyncLineage(revision);
        if (!lineage || !lineage.parentHash) continue;
        if (!groups.has(lineage.parentHash)) groups.set(lineage.parentHash, new Map());
        groups.get(lineage.parentHash).set(lineage.hash, revision);
    }

    for (const [parentHash, children] of groups) {
        if (children.size > 1) {
            return {
                detected: true,
                parentHash,
                branches: [...children.entries()].map(([hash, payload]) => ({ hash, payload })),
            };
        }
    }
    return { detected: false, parentHash: null, branches: [] };
}

/**
 * 创建本机谱系备忘，保存最近一次成功同步的谱系与作用域。
 *
 * 该记录只留在本机，不进入同步载荷；作用域不匹配或内容损坏时按缺失处理，
 * 让调用方退回旧 v1 兼容路径，而不是猜测分叉。
 *
 * @param {Storage|null|undefined} storage localStorage 兼容存储；不可用时静默降级。
 * @param {string} scope 提供方与目标对象的稳定标识。
 * @param {string} storageKey localStorage 键名。
 * @returns {{read: () => ({hash: string, parentHash: string|null, parents: string[]}|null), write: (lineage: Object) => boolean}}
 */
export function createSyncLineageMemo(storage, scope, storageKey) {
    const normalizedScope = String(scope || '');
    const key = String(storageKey || '');

    function read() {
        if (!key || !storage || typeof storage.getItem !== 'function') return null;
        try {
            const raw = storage.getItem(key);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || parsed.scope !== normalizedScope) {
                return null;
            }
            return readSyncLineage({ syncLineage: parsed.lineage });
        } catch {
            return null;
        }
    }

    function write(lineage) {
        if (!key || !storage || typeof storage.setItem !== 'function') return false;
        const valid = readSyncLineage({ syncLineage: lineage });
        if (!valid) return false;
        try {
            storage.setItem(key, JSON.stringify({
                scope: normalizedScope,
                lineage: valid,
            }));
            return true;
        } catch {
            return false;
        }
    }

    return Object.freeze({ read, write });
}
