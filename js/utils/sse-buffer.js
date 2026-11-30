/**
 * @module utils/sse-buffer
 * @description 定长 SSE 行缓冲：64 KiB 块、扫描偏移与半块压实。
 *
 * 行为与逐块字符串追加 + 反复 `slice` 的旧实现保持等价：支持 CRLF 跨块、
 * 单独 CR/LF、UTF-8 多字节跨块、EOF 半行与空行。已消费前缀只在达到半块
 * 阈值或整块耗尽时压实，长流不会永久保留整段历史。
 */

/** 默认压实块长：64 KiB。 */
export const SSE_BUFFER_CHUNK_SIZE = 64 * 1024;

/**
 * 定长 SSE 行缓冲。
 *
 * `push()` 只做增量解码与行提取，不处理 SSE 语义；调用方按空行分派事件。
 * `finish()` 冲刷 TextDecoder 与 EOF 半行，且只允许调用一次。
 */
export class SseLineBuffer {
    #buffer;
    #blocks = [];
    #used = 0;
    #start = 0;
    #pendingLength = 0;
    #skipLF = false;
    #pendingCR = false;
    #compactions = 0;
    #finished = false;
    #decoder;
    #chunkSize;

    /**
     * @param {Object} [options] 缓冲配置。
     * @param {number} [options.chunkSize=65536] UTF-16 物理块字节数，最小 2 字节。
     * @param {TextDecoder} [options.decoder] 文本解码器。
     */
    constructor(options = {}) {
        const byteSize = Number.isSafeInteger(options.chunkSize) && options.chunkSize >= 2
            ? options.chunkSize
            : SSE_BUFFER_CHUNK_SIZE;
        this.#chunkSize = Math.floor(byteSize / 2);
        this.#decoder = options.decoder instanceof TextDecoder
            ? options.decoder
            : new TextDecoder();
        this.#buffer = new Uint16Array(this.#chunkSize);
    }

    /** 当前物理缓冲字符数，包含尚未压实的已消费前缀。 */
    get size() {
        return this.#blocks.length * this.#chunkSize + this.#used;
    }

    /** 尚未消费的字符数。 */
    get pendingSize() {
        return this.#pendingLength + (this.#pendingCR ? 1 : 0);
    }

    /** 下一次扫描的起始偏移。 */
    get scanOffset() {
        return this.#used;
    }

    /** 已执行压实的次数。 */
    get compactionCount() {
        return this.#compactions;
    }

    /**
     * 追加一个字节块并返回本次可交付的完整行。
     *
     * 末尾单独 `\r` 会保留到下一块，以等待可能的 `\n` 组成 CRLF。
     *
     * @param {Uint8Array|ArrayBuffer|string} chunk 网络块或测试字符串。
     * @returns {string[]} 完整行（不含行结束符）。
     */
    push(chunk) {
        if (this.#finished) return [];
        const text = typeof chunk === 'string'
            ? chunk
            : this.#decoder.decode(chunk, { stream: true });
        return this.#extract(text, false);
    }

    /**
     * 冲刷解码器并返回 EOF 前的最后一行。
     *
     * @returns {string[]} 剩余完整行或 EOF 半行。
     */
    finish() {
        if (this.#finished) return [];
        const tail = this.#decoder.decode();
        const lines = this.#extract(tail, true);
        this.#finished = true;
        return lines;
    }

    /**
     * 从扫描偏移提取行，并按块长压实已消费前缀。
     *
     * @param {string} text 新解码文本。
     * @param {boolean} final 是否 EOF 冲刷。
     * @returns {string[]} 完整行。
     */
    #extract(text, final) {
        const lines = [];
        const emit = () => {
            const parts = this.#blocks.map(block => this.#decodeUnits(block));
            parts.push(this.#decodeUnits(this.#buffer.subarray(this.#start, this.#used)));
            lines.push(parts.join(''));
            this.#blocks = [];
            this.#pendingLength = 0;
            this.#start = this.#used;
            if (this.#start >= this.#chunkSize / 2) {
                this.#used = 0;
                this.#start = 0;
                this.#compactions += 1;
            }
        };
        for (let offset = 0; offset < text.length; offset += 1) {
            const unit = text.charCodeAt(offset);
            if (this.#pendingCR) {
                emit();
                this.#pendingCR = false;
                if (unit === 10) continue;
            }
            if (this.#skipLF) {
                this.#skipLF = false;
                if (unit === 10) continue;
            }
            if (unit === 13) {
                if (!final && offset === text.length - 1) this.#pendingCR = true;
                else {
                    emit();
                    this.#skipLF = true;
                }
            } else if (unit === 10) {
                emit();
            } else {
                if (this.#used === this.#chunkSize) {
                    if (this.#start > 0) {
                        this.#buffer.copyWithin(0, this.#start, this.#used);
                        this.#used -= this.#start;
                        this.#start = 0;
                        this.#compactions += 1;
                    } else {
                        this.#blocks.push(this.#buffer);
                        this.#buffer = new Uint16Array(this.#chunkSize);
                        this.#used = 0;
                    }
                }
                this.#buffer[this.#used++] = unit;
                this.#pendingLength += 1;
            }
        }
        if (final) {
            if (this.#pendingCR || this.#pendingLength > 0) emit();
            this.#pendingCR = false;
            this.#blocks = [];
            this.#used = 0;
            this.#start = 0;
        }
        return lines;
    }

    /**
     * 转换已消费的 UTF-16 块；每次只展开 4096 个码元，避免参数栈溢出。
     *
     * @param {Uint16Array} units 一段原始 UTF-16 码元。
     * @returns {string} 原样文本，保留代理对与独立代理码元。
     */
    #decodeUnits(units) {
        const parts = [];
        for (let offset = 0; offset < units.length; offset += 4096) {
            parts.push(String.fromCharCode(...units.subarray(offset, offset + 4096)));
        }
        return parts.join('');
    }
}
