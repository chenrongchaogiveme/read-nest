/**
 * @module storage/fs-handle-store
 * @description 使用独立的 IndexedDB 小仓库持久化 FileSystemDirectoryHandle。
 * 句柄与书籍正文、阅读日志分库保存，避免本适配器耦合主业务数据库升级。
 */

const DB_NAME = 'WeReadProVault';
const DB_VERSION = 1;
const HANDLE_STORE = 'handles';
const DIRECTORY_KEY = 'directory';

function requestResult(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('目录句柄读取失败。'));
    });
}

export class HandleStore {
    #connection = null;
    #opening = null;

    async #open() {
        if (this.#connection) return this.#connection;
        if (this.#opening) return this.#opening;

        const indexedDB = globalThis.indexedDB;
        if (!indexedDB) throw new Error('当前浏览器不支持 IndexedDB，无法持久化目录句柄。');

        this.#opening = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                if (!request.result.objectStoreNames.contains(HANDLE_STORE)) {
                    request.result.createObjectStore(HANDLE_STORE);
                }
            };
            request.onsuccess = () => {
                this.#connection = request.result;
                this.#connection.onversionchange = () => {
                    this.#connection?.close();
                    this.#connection = null;
                    this.#opening = null;
                };
                this.#opening = null;
                resolve(this.#connection);
            };
            request.onerror = () => {
                this.#opening = null;
                reject(request.error || new Error('目录句柄仓库打开失败。'));
            };
            request.onblocked = () => {
                this.#opening = null;
                reject(new Error('目录句柄仓库升级被其他页面阻塞。'));
            };
        });
        return this.#opening;
    }

    async get() {
        const db = await this.#open();
        const transaction = db.transaction(HANDLE_STORE, 'readonly');
        return requestResult(transaction.objectStore(HANDLE_STORE).get(DIRECTORY_KEY));
    }

    async put(handle) {
        const db = await this.#open();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction(HANDLE_STORE, 'readwrite');
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error || new Error('目录句柄保存失败。'));
            transaction.onabort = () => reject(transaction.error || new Error('目录句柄保存事务已中止。'));
            transaction.objectStore(HANDLE_STORE).put(handle, DIRECTORY_KEY);
        });
    }

    async delete() {
        const db = await this.#open();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction(HANDLE_STORE, 'readwrite');
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error || new Error('目录句柄删除失败。'));
            transaction.onabort = () => reject(transaction.error || new Error('目录句柄删除事务已中止。'));
            transaction.objectStore(HANDLE_STORE).delete(DIRECTORY_KEY);
        });
    }
}
