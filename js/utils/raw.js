/**
 * @module utils/raw
 * @description 全局响应式对象脱敏工具。递归重建普通对象与数组，保留原生可克隆类型。
 */

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function isRef(value) {
    if (value === null || typeof value !== 'object') return false;
    if (globalThis.Vue?.isRef?.(value)) return true;
    return value.__v_isRef === true && Object.hasOwn(value, 'value');
}

function safeBigInt(value) {
    return value <= MAX_SAFE_BIGINT && value >= MIN_SAFE_BIGINT
        ? Number(value)
        : value.toString();
}

/**
 * 递归剥离 Vue reactive/ref 代理，返回可直接结构化克隆的数据。
 *
 * 函数与 Symbol 会被剔除；BigInt 在安全范围内转 Number，否则转字符串。
 * Date、RegExp、Blob、ArrayBuffer、TypedArray 保持原引用直传。
 *
 * @param {*} target 待处理数据。
 * @param {WeakMap<object, *>} [seen] 已创建的循环引用副本。
 * @returns {*} 脱敏快照。
 */
export function deepToRaw(target, seen = new WeakMap()) {
    const vueToRaw = globalThis.Vue?.toRaw;
    const value = typeof vueToRaw === 'function' ? vueToRaw(target) : target;

    if (value === null) return null;
    const type = typeof value;
    if (type === 'function' || type === 'symbol') return undefined;
    if (type === 'bigint') return safeBigInt(value);
    if (type !== 'object') return value;

    if (isRef(value)) {
        if (seen.has(value)) return seen.get(value);
        // ref 本体不参与落盘，只递归其当前 value。
        return value.value === value ? null : deepToRaw(value.value, seen);
    }

    if (
        value instanceof Date
        || value instanceof RegExp
        || (typeof Blob !== 'undefined' && value instanceof Blob)
        || value instanceof ArrayBuffer
        || ArrayBuffer.isView(value)
    ) {
        return value;
    }

    if (seen.has(value)) return seen.get(value);

    if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const item of value) copy.push(deepToRaw(item, seen));
        return copy;
    }

    if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [key, item] of value) {
            const safeKey = deepToRaw(key, seen);
            if (safeKey !== undefined) copy.set(safeKey, deepToRaw(item, seen));
        }
        return copy;
    }

    if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const item of value) {
            const safe = deepToRaw(item, seen);
            if (safe !== undefined) copy.add(safe);
        }
        return copy;
    }

    const copy = {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const safe = deepToRaw(value[key], seen);
        if (safe === undefined) continue;
        Object.defineProperty(copy, key, {
            value: safe,
            enumerable: true,
            configurable: true,
            writable: true,
        });
    }
    return copy;
}

/**
 * 纯内存自测；不会写入 localStorage、IndexedDB 或文件系统。
 *
 * @returns {boolean} 全部断言通过时为 true。
 */
export function __testRawUtilsSuite() {
    let passed = true;

    try {
        const target = { nested: { value: 7 }, date: new Date(0), regex: /raw/gi };
        const proxy = new Proxy(target, {});
        target.self = proxy;
        const bytes = new Uint8Array([1, 2, 3]);
        const buffer = new ArrayBuffer(4);
        const blob = typeof Blob === 'function' ? new Blob(['raw']) : null;
        target.bytes = bytes;
        target.buffer = buffer;
        target.blob = blob;
        target.fn = () => 'drop';
        target.symbol = Symbol('drop');
        target.big = 42n;

        const copy = deepToRaw(proxy);
        if (copy === target || copy.nested === target.nested) throw new Error('Proxy 未被递归剥离');
        if (copy.nested.value !== 7) throw new Error('普通字段丢失');
        if (copy.self !== copy) throw new Error('循环引用未复用副本');
        if (copy.date !== target.date) throw new Error('Date 未直传');
        if (copy.regex !== target.regex) throw new Error('RegExp 未直传');
        if (copy.bytes !== bytes || copy.buffer !== buffer) throw new Error('二进制类型未直传');
        if (blob && copy.blob !== blob) throw new Error('Blob 未直传');
        if (Object.hasOwn(copy, 'fn') || Object.hasOwn(copy, 'symbol')) throw new Error('Function/Symbol 未剔除');
        if (copy.big !== 42) throw new Error('安全 BigInt 未转换');

        const refCopy = deepToRaw({ __v_isRef: true, value: new Proxy({ text: 'unwrapped' }, {}) });
        if (refCopy.text !== 'unwrapped') throw new Error('ref.value 未解包');

        const cyclic = [];
        cyclic.push(cyclic);
        const cyclicCopy = deepToRaw(cyclic);
        if (cyclicCopy[0] !== cyclicCopy) throw new Error('数组循环引用处理失败');

        const selfRef = {};
        selfRef.self = selfRef;
        const selfRefCopy = deepToRaw(selfRef);
        if (selfRefCopy.self !== selfRefCopy) throw new Error('对象自指引用未熔断');

        // A-26 双向互指环（A→B→A）：WeakMap 防环必须平稳展开且引用闭环成立，零爆栈。
        const crossRefA = { name: 'a' };
        const crossRefB = { a: crossRefA };
        crossRefA.b = crossRefB;
        const copyA = deepToRaw(crossRefA);
        if (copyA === crossRefA || copyA.b === crossRefB) throw new Error('双向互指环未脱离原引用');
        if (copyA.b.a !== copyA) throw new Error('双向互指环引用未正确解构或防环失效');
        const copyB = deepToRaw(crossRefB);
        if (copyB.a.b !== copyB) throw new Error('自 B 端进入的双向互指环未闭环');
        if (copyB.a !== copyB.a.b.a) throw new Error('互指环多次展开后环身份被破坏');
    } catch (error) {
        passed = false;
        console.error('[utils/raw] 自测失败：', error);
    }

    return passed;
}
