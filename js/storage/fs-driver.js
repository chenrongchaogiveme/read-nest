/**
 * @module storage/fs-driver
 * @description File System Access 底层驱动：目录授权、句柄持久化、路径读写。
 * 本模块不负责业务数据投影、防抖或 GUI 通知。
 */

import { HandleStore } from './fs-handle-store.js';

const RESERVED_WINDOWS_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const ILLEGAL_SEGMENT = /[\/\\\u0000-\u001f<>:"|?*]/;

function namedError(name, message) {
    if (typeof DOMException === 'function') return new DOMException(message, name);
    const error = new Error(message);
    error.name = name;
    return error;
}

function isNotFound(error) {
    return error?.name === 'NotFoundError';
}

/** Blob / File 鸭子类型嗅探：不依赖 instanceof，兼容跨 realm 与纯内存 Mock。 */
function isBlobLike(value) {
    return Boolean(value) && typeof value === 'object'
        && (typeof value.arrayBuffer === 'function'
            || typeof value.stream === 'function'
            || typeof value.slice === 'function');
}

function assertPathSegments(pathSegments) {
    if (!Array.isArray(pathSegments) || pathSegments.length === 0) {
        throw new TypeError('pathSegments 必须是非空字符串数组。');
    }

    return pathSegments.map((segment) => {
        if (typeof segment !== 'string' || segment === '' || segment === '.' || segment === '..') {
            throw new TypeError('路径段不能为空、`.` 或 `..`。');
        }
        if (segment !== segment.trim() || segment.endsWith('.') || ILLEGAL_SEGMENT.test(segment)) {
            throw new TypeError(`不安全的文件路径段：${segment}`);
        }
        if (RESERVED_WINDOWS_NAME.test(segment.split('.')[0])) {
            throw new TypeError(`文件名使用了系统保留名称：${segment}`);
        }
        return segment;
    });
}

export class VaultDriver {
    #scope;
    #handleStore;
    #handle = null;

    constructor({ handleStore = new HandleStore(), scope = globalThis } = {}) {
        this.#handleStore = handleStore;
        this.#scope = scope;
    }

    isSupported() {
        return typeof this.#scope?.showDirectoryPicker === 'function';
    }

    async bindDirectory() {
        if (!this.isSupported()) return false;

        try {
            const handle = await this.#scope.showDirectoryPicker({
                id: 'weread-pro-vault',
                mode: 'readwrite',
            });
            if (!handle || handle.kind !== 'directory') return false;
            if (!await this.verifyPermission(handle, true)) return false;

            await this.#handleStore.put(handle);
            this.#handle = handle;
            return true;
        } catch (error) {
            if (['AbortError', 'NotAllowedError', 'SecurityError'].includes(error?.name)) return false;
            throw error;
        }
    }

    async getStoredHandle() {
        if (this.#handle) return this.#handle;
        try {
            this.#handle = await this.#handleStore.get() || null;
        } catch {
            this.#handle = null;
        }
        return this.#handle;
    }

    async verifyPermission(handle, readWrite = true) {
        if (!handle) return false;
        const options = { mode: readWrite ? 'readwrite' : 'read' };
        try {
            const current = await handle.queryPermission?.(options);
            if (current === 'granted') return true;
            const requested = await handle.requestPermission?.(options);
            return requested === 'granted';
        } catch {
            return false;
        }
    }

    async unbindDirectory() {
        this.#handle = null;
        await this.#handleStore.delete();
    }

    async writeFile(pathSegments, content) {
        const segments = assertPathSegments(pathSegments);
        if (typeof content !== 'string') throw new TypeError('writeFile 仅接受字符串内容。');

        const root = await this.#requireDirectory(true);
        const directory = await this.#walkDirectory(root, segments.slice(0, -1), true);
        const fileHandle = await directory.getFileHandle(segments[segments.length - 1], { create: true });
        let writable = null;

        try {
            writable = await fileHandle.createWritable();
            await writable.write(content);
            await writable.close();
            return true;
        } catch (error) {
            try {
                await writable?.abort?.();
            } catch {
                // 主错误优先，避免 abort 异常覆盖真实失败原因。
            }
            throw error;
        }
    }

    async readFile(pathSegments) {
        const segments = assertPathSegments(pathSegments);
        const root = await this.#requireDirectory(false);
        if (!root) return null;

        try {
            const directory = await this.#walkDirectory(root, segments.slice(0, -1), false);
            if (!directory) return null;
            const fileHandle = await directory.getFileHandle(segments[segments.length - 1], { create: false });
            return await fileHandle.text();
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    /**
     * 二进制流式写入：优先 Blob.stream().pipeTo(writable)，降级 writable.write(blob)。
     *
     * @param {string[]} pathSegments 目标路径段。
     * @param {Blob|File} blob 原书二进制。
     * @returns {Promise<boolean>} 落盘成功返回 true。
     */
    async writeBinaryFile(pathSegments, blob) {
        const segments = assertPathSegments(pathSegments);
        if (!isBlobLike(blob)) throw new TypeError('writeBinaryFile 仅接受 Blob/File 二进制内容。');

        const root = await this.#requireDirectory(true);
        const directory = await this.#walkDirectory(root, segments.slice(0, -1), true);
        const fileHandle = await directory.getFileHandle(segments[segments.length - 1], { create: true });
        let writable = null;

        try {
            writable = await fileHandle.createWritable();
            const stream = typeof blob.stream === 'function' ? blob.stream() : null;
            if (stream && typeof stream.pipeTo === 'function' && typeof writable.getWriter === 'function') {
                // pipeTo 成功后由规范负责关闭目标流，无需再显式 close。
                await stream.pipeTo(writable);
                return true;
            }
            await writable.write(blob);
            await writable.close();
            return true;
        } catch (error) {
            try {
                await writable?.abort?.();
            } catch {
                // 主错误优先，避免 abort 异常覆盖真实失败原因。
            }
            throw error;
        }
    }

    /**
     * 读取二进制原文件；目录未绑定或文件缺失一律返回 null，绝不抛未捕获异常。
     *
     * @param {string[]} pathSegments 目标路径段。
     * @returns {Promise<File|Blob|null>} 原始 File/Blob 或 null。
     */
    async readBinaryFile(pathSegments) {
        const segments = assertPathSegments(pathSegments);
        const root = await this.#requireDirectory(false);
        if (!root) return null;

        try {
            const directory = await this.#walkDirectory(root, segments.slice(0, -1), false);
            if (!directory) return null;
            const fileHandle = await directory.getFileHandle(segments[segments.length - 1], { create: false });
            if (typeof fileHandle.getFile === 'function') return await fileHandle.getFile();
            return null;
        } catch (error) {
            if (isNotFound(error)) return null;
            throw error;
        }
    }

    /**
     * 枚举目录下的文件条目（含句柄），供上层构建 O(1) 索引表。
     *
     * @param {string[]} pathSegments 目录路径段。
     * @returns {Promise<Array<{name:string, handle:Object}>>} 文件名与句柄列表。
     */
    async listFileEntries(pathSegments) {
        const segments = assertPathSegments(pathSegments);
        const root = await this.#requireDirectory(false);
        if (!root) return [];

        const directory = await this.#walkDirectory(root, segments, false);
        if (!directory) return [];

        const entries = [];
        for await (const [name, entry] of directory.entries()) {
            if (entry.kind === 'file') entries.push({ name, handle: entry });
        }
        return entries.sort((left, right) => left.name.localeCompare(right.name));
    }

    async listFiles(pathSegments) {
        const segments = assertPathSegments(pathSegments);
        const root = await this.#requireDirectory(false);
        if (!root) return [];

        const directory = await this.#walkDirectory(root, segments, false);
        if (!directory) return [];

        const names = [];
        for await (const [name, entry] of directory.entries()) {
            if (entry.kind === 'file') names.push(name);
        }
        return names.sort((left, right) => left.localeCompare(right));
    }

    /**
     * 删除金库内既有文件；文件本就不存在时返回 false（幂等清理），其余失败照常抛出。
     *
     * @param {string[]} pathSegments 目标路径段。
     * @returns {Promise<boolean>} 实际删除返回 true，未找到返回 false。
     */
    async removeFile(pathSegments) {
        const segments = assertPathSegments(pathSegments);
        const root = await this.#requireDirectory(true);
        const directory = await this.#walkDirectory(root, segments.slice(0, -1), false);
        if (!directory) return false;

        try {
            await directory.removeEntry(segments[segments.length - 1]);
            return true;
        } catch (error) {
            if (isNotFound(error)) return false;
            throw error;
        }
    }

    async #requireDirectory(write) {
        const handle = await this.getStoredHandle();
        if (!handle || !await this.verifyPermission(handle, write)) {
            throw namedError('NotAllowedError', '尚未绑定可写入的金库目录。');
        }
        return handle;
    }

    async #walkDirectory(root, segments, create) {
        let directory = root;
        for (const segment of segments) {
            try {
                directory = await directory.getDirectoryHandle(segment, { create });
            } catch (error) {
                if (!create && isNotFound(error)) return null;
                throw error;
            }
        }
        return directory;
    }
}
