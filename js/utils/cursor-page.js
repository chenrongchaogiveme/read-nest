/**
 * @module utils/cursor-page
 * @description IDBCursor 分页驱动器：原生 advance() 物理跳页 + 限长收集。
 *
 * 设计动机：
 *   以往分页把整表 `getAll()` 拉进内存后再 `slice()`，跳过的记录同样
 *   付出结构化反序列化成本。把「跳页 → 收集 → 停表」的编排放进本模块后，
 *   生产代码只依赖 IDBCursor 的最小接口（value / advance / continue），
 *   因此可以在无 IndexedDB 的 Node 环境用测试替身精确断言推进次数、
 *   读取次数与边界行为。
 *
 * 契约：
 *   1. `offset <= 0` 或非法值一律回落 0，绝不调用 `advance(0)`
 *      （W3C 规定 advance 参数必须是正整数，否则抛 TypeError）；
 *   2. `offset` 超出剩余记录时，游标推进后回调收到 `null`，返回空数组；
 *   3. `limit <= 0` 时不推进游标，直接以空数组结束。
 */

/** IDBCursor.advance([EnforceRange] unsigned long count) 的取值上限。 */
const MAX_CURSOR_ADVANCE = 0xFFFFFFFF;

/**
 * 归一化物理跳页偏移量。
 *
 * 非法值（负数、小数、字符串、NaN）一律回落 0，绝不触发 advance(0)；
 * 超大偏移钳制到 unsigned long 上限，避免 WebIDL EnforceRange 抛 TypeError，
 * 同时仍能越过全部记录并安全拿到 null 游标。
 *
 * @param {*} offset 调用方传入的偏移量。
 * @returns {number} 1..0xFFFFFFFF 的安全整数；非法值回落 0。
 */
export function normalizeCursorOffset(offset) {
    if (!Number.isSafeInteger(offset) || offset <= 0) return 0;
    return Math.min(offset, MAX_CURSOR_ADVANCE);
}

/**
 * 创建游标分页收集器。
 *
 * 返回的函数需绑定为 `IDBRequest.onsuccess` 的处理体，并接收
 * `request.result`（`IDBCursor | null`）；每次 `advance()` / `continue()`
 * 都会重新进入同一处理体，直到收满 `limit` 条或游标耗尽。
 *
 * @param {Object} [options]
 * @param {number} [options.offset=0] 物理跳过的索引记录数。
 * @param {number} [options.limit=0] 本页最多收集条数。
 * @param {(record: *) => boolean} [options.accept] 记录过滤器（键集续页等）。
 * @param {(records: Array<*>) => void} [options.done] 收集完成回调。
 * @returns {(cursor: {value: *, advance: Function, continue: Function}|null) => void} 游标处理体。
 */
export function createCursorPageCollector(options = {}) {
    const limit = Number.isSafeInteger(options.limit) ? options.limit : 0;
    const offset = normalizeCursorOffset(options.offset);
    const accept = typeof options.accept === 'function' ? options.accept : () => true;
    const done = typeof options.done === 'function' ? options.done : () => {};
    const records = [];
    let positioned = false;

    return function onCursor(cursor) {
        if (limit <= 0) {
            done([]);
            return;
        }
        if (!cursor) {
            done(records);
            return;
        }
        // 只在首个成功回调里跳页一次；advance() 后的回调不再重复跳页。
        if (!positioned) {
            positioned = true;
            if (offset > 0) {
                cursor.advance(offset);
                return;
            }
        }

        let record;
        try {
            record = cursor.value;
        } catch {
            // 记录已被并发删除时 value 会抛错；按跳过处理，继续推进。
            record = undefined;
        }
        if (record !== undefined && record !== null && accept(record)) {
            records.push(record);
        }
        if (records.length >= limit) {
            done(records);
            return;
        }
        cursor.continue();
    };
}

/**
 * 纯内存自测：用同步重入的游标替身覆盖 advance 跳页与全部边界。
 *
 * @returns {boolean} 全部断言通过时为 true。
 */
export function __testCursorPageSuite() {
    function assert(condition, message) {
        if (!condition) throw new Error(message);
    }

    /**
     * 构建与 IDBCursor 语义一致的测试替身：advance/continue 同步重入处理体，
     * 越界时回调 null，并统计 value 读取次数（反序列化成本的代理指标）。
     */
    function createFakeCursorDriver(records) {
        const log = { advances: [], continues: 0, reads: 0 };
        let index = 0;
        let handler = null;

        const deliver = () => {
            if (index >= records.length) {
                handler(null);
                return;
            }
            handler({
                get value() {
                    log.reads += 1;
                    return records[index];
                },
                advance(count) {
                    log.advances.push(count);
                    index += count;
                    deliver();
                },
                continue() {
                    log.continues += 1;
                    index += 1;
                    deliver();
                },
            });
        };

        return {
            log,
            start(fn) {
                handler = fn;
                deliver();
            },
        };
    }

    function run(records, options) {
        const driver = createFakeCursorDriver(records);
        let result = null;
        driver.start(createCursorPageCollector({
            ...options,
            done: (page) => { result = page; },
        }));
        return { result, log: driver.log };
    }

    const records = Array.from({ length: 23 }, (_, index) => ({
        id: `r${String(index).padStart(2, '0')}`,
        createdAt: 2000 - index,
    }));
    const ids = page => page.map(record => record.id).join(',');

    try {
        const firstPage = run(records, { offset: 0, limit: 5 });
        assert(ids(firstPage.result) === 'r00,r01,r02,r03,r04', 'offset=0 应读取首 5 条');
        assert(firstPage.log.advances.length === 0, 'offset=0 严禁调用 advance(0)');
        assert(firstPage.log.reads === 5, 'offset=0 只应反序列化 5 条记录');

        const middlePage = run(records, { offset: 5, limit: 5 });
        assert(ids(middlePage.result) === 'r05,r06,r07,r08,r09', 'offset=5 应跳过前 5 条');
        assert(middlePage.log.advances.length === 1 && middlePage.log.advances[0] === 5,
            '中间页必须且只能调用一次 advance(5)');
        assert(middlePage.log.reads === 5, '跳页不得反序列化被跳过的记录');

        const beyondPage = run(records, { offset: 9999, limit: 5 });
        assert(Array.isArray(beyondPage.result) && beyondPage.result.length === 0,
            '越界 offset 必须安全返回空数组');
        assert(beyondPage.log.advances[0] === 9999, '越界页仍应发起 advance 推进');

        const negativeOffset = run(records, { offset: -1, limit: 5 });
        assert(ids(negativeOffset.result) === 'r00,r01,r02,r03,r04', '负 offset 应回落为 0');
        assert(negativeOffset.log.advances.length === 0, '负 offset 不得触发 advance');

        const zeroLimit = run(records, { offset: 4, limit: 0 });
        assert(Array.isArray(zeroLimit.result) && zeroLimit.result.length === 0, 'limit=0 应返回空数组');
        assert(zeroLimit.log.advances.length === 0 && zeroLimit.log.continues === 0,
            'limit=0 不得推进游标');

        const filtered = run(records, {
            offset: 0,
            limit: 3,
            accept: record => record.createdAt <= 1997,
        });
        assert(ids(filtered.result) === 'r03,r04,r05', '过滤器应跳过不匹配记录后继续收集');

        const tailPage = run(records, { offset: 20, limit: 10 });
        assert(ids(tailPage.result) === 'r20,r21,r22', '末页不足 limit 时应返回剩余记录');

        assert(normalizeCursorOffset(3) === 3 && normalizeCursorOffset(-9) === 0
            && normalizeCursorOffset('5') === 0 && normalizeCursorOffset(2.5) === 0
            && normalizeCursorOffset(Number.NaN) === 0, '偏移量归一化必须只接受正整数');
        assert(normalizeCursorOffset(Number.MAX_SAFE_INTEGER) === 0xFFFFFFFF,
            '超大偏移必须钳制到 unsigned long 上限而不是抛错');
        const hugeOffset = run(records, { offset: Number.MAX_SAFE_INTEGER, limit: 5 });
        assert(Array.isArray(hugeOffset.result) && hugeOffset.result.length === 0,
            '超大偏移必须安全返回空数组');
    } catch (error) {
        console.error('[utils/cursor-page] 自测失败：', error);
        return false;
    }
    return true;
}
