/**
 * @module services/ai-workspace
 * @description AI 伴读多模型、多会话与自定义 Skill 的纯数据模型。
 *
 * 本模块不访问 DOM、网络或 localStorage，负责把历史数据规范化为可持久化的
 * 稳定结构，并提供会话标题、选区快照与序列化辅助函数。应用层只需管理响应式
 * 状态和请求生命周期。
 */

import { DEFAULT_AI_SKILLS } from '../config/constants.js';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';

/** 模型 Profile 支持的思考强度档位。 */
export const REASONING_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high']);
export const DEFAULT_REASONING_EFFORT = 'medium';
export const REASONING_EFFORT_OPTIONS = Object.freeze([
    Object.freeze({ value: 'none', label: '关闭' }),
    Object.freeze({ value: 'low', label: '低' }),
    Object.freeze({ value: 'medium', label: '中' }),
    Object.freeze({ value: 'high', label: '高' }),
]);

/**
 * 将外部输入规范化为受支持的思考强度；旧数据与非法值统一回退 medium。
 *
 * @param {unknown} value 原始值。
 * @returns {'none'|'low'|'medium'|'high'} 规范化后的档位。
 */
export function normalizeReasoningEffort(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    return REASONING_EFFORTS.includes(normalized)
        ? normalized
        : DEFAULT_REASONING_EFFORT;
}

/**
 * 生成模型下拉与列表的唯一展示名称。
 * 显示名缺省时回退底层 model；两者相同则只展示一次，避免 “x · x” 复读。
 *
 * @param {{name?: string, model?: string}|null|undefined} profile 模型配置。
 * @returns {string} 可直接渲染的展示名称。
 */
export function formatAIModelLabel(profile) {
    const model = String(profile?.model ?? '').trim();
    const display = String(profile?.name ?? '').trim();
    if (!display || display === model) return model || display || '未命名模型';
    if (!model) return display;
    return `${display} · ${model}`;
}

/**
 * 生成低冲突本地 ID。
 *
 * @param {string} prefix ID 前缀。
 * @returns {string} 形如 `prefix_xxx_yyy` 的稳定字符串。
 */
export function makeId(prefix) {
    const random = globalThis.crypto?.randomUUID?.().replace(/-/gu, '').slice(0, 10)
        || Math.random().toString(36).slice(2, 12);
    return `${prefix}_${Date.now().toString(36)}_${random}`;
}

/**
 * 把外部输入规范化为不含 DOM Range 的选区快照。
 *
 * @param {Object|null} anchor 原始选区或笔记锚点。
 * @returns {Object|null} 可安全持久化的锚点。
 */
export function normalizeAnchor(anchor) {
    if (!anchor || typeof anchor !== 'object') return null;
    return {
        bookId: String(anchor.bookId ?? ''),
        text: String(anchor.text ?? ''),
        cfi: String(anchor.cfi ?? ''),
        pageNumber: Number.isSafeInteger(anchor.pageNumber) ? anchor.pageNumber : null,
        rect: anchor.rect && typeof anchor.rect === 'object' ? { ...anchor.rect } : null,
        rawData: anchor.rawData && typeof anchor.rawData === 'object' ? { ...anchor.rawData } : null,
    };
}

/**
 * 创建一条模型 Profile（不含默认态，由规范化函数统一维护唯一默认项）。
 *
 * @param {Object} [input] 可覆盖字段。
 * @returns {{id: string, name: string, baseUrl: string, apiKey: string, model: string, reasoningEffort: string, isDefault: boolean}}
 */
export function createAIProfile(input = {}) {
    const model = String(input.model ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    return {
        id: String(input.id ?? '').trim() || makeId('profile'),
        name: String(input.name ?? '').trim() || model,
        baseUrl: String(input.baseUrl ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL,
        apiKey: String(input.apiKey ?? '').trim(),
        model,
        reasoningEffort: normalizeReasoningEffort(input.reasoningEffort),
        isDefault: false,
    };
}

/**
 * 规范化模型池，并把旧版单配置迁移为第一个 Profile。
 *
 * @param {unknown} storedProfiles 新结构；`null` 表示键不存在。
 * @param {Object} [legacyConfig] 旧版单配置。
 * @param {string} [storedDefaultId] 已保存的默认 Profile ID。
 * @returns {{profiles: Array<Object>, defaultModelId: string}}
 */
export function normalizeAIProfiles(storedProfiles, legacyConfig = {}, storedDefaultId = '') {
    let source;
    if (Array.isArray(storedProfiles)) {
        source = storedProfiles;
    } else if (legacyConfig && typeof legacyConfig === 'object'
        && ['baseUrl', 'apiKey', 'model'].some(key => String(legacyConfig[key] ?? '').trim())) {
        source = [{
            id: 'legacy_default',
            name: legacyConfig.model || '迁移的模型',
            ...legacyConfig,
        }];
    } else {
        source = [createAIProfile()];
    }

    const usedIds = new Set();
    const profiles = source
        .filter(profile => profile && typeof profile === 'object')
        .map((profile, index) => {
            const normalized = createAIProfile({
                ...profile,
                name: String(profile.name ?? '').trim()
                    || String(profile.model ?? '').trim()
                    || `模型 ${index + 1}`,
            });
            if (usedIds.has(normalized.id)) normalized.id = makeId('profile');
            usedIds.add(normalized.id);
            normalized.isDefault = profile.isDefault === true;
            return normalized;
        });

    const requestedDefault = String(storedDefaultId ?? '').trim();
    const defaultProfile = profiles.find(profile => profile.id === requestedDefault)
        || profiles.find(profile => profile.isDefault)
        || profiles[0]
        || null;
    for (const profile of profiles) profile.isDefault = profile === defaultProfile;

    return { profiles, defaultModelId: defaultProfile?.id || '' };
}

/**
 * 规范化 Skill 列表。仅在键缺失时注入内置 Skills；显式空数组表示用户删光了技能。
 *
 * @param {unknown} storedSkills 本地保存值；`null` 表示键不存在。
 * @returns {Array<{id: string, name: string, prompt: string, usageCount: number}>}
 */
export function normalizeAISkills(storedSkills) {
    const source = Array.isArray(storedSkills)
        ? storedSkills
        : DEFAULT_AI_SKILLS.map(skill => ({ ...skill }));
    const usedIds = new Set();
    return source
        .filter(skill => skill && typeof skill === 'object')
        .map(skill => {
            let id = String(skill.id ?? '').trim() || makeId('skill');
            if (usedIds.has(id)) id = makeId('skill');
            usedIds.add(id);
            return {
                id,
                name: String(skill.name ?? '').trim(),
                prompt: String(skill.prompt ?? '').trim(),
                usageCount: Math.max(0, Math.floor(Number(skill.usageCount) || 0)),
            };
        })
        .filter(skill => skill.name && skill.prompt);
}

/**
 * 创建空白会话。
 *
 * @param {{modelId?: string, title?: string, index?: number, bookId?: string, bookTitle?: string, chapterTitle?: string}} [options]
 * @returns {Object} 可放入响应式会话数组的新会话。
 */
export function createChatSession(options = {}) {
    const now = Date.now();
    // A-14：bookId 强类型白名单。调用方误把 PointerEvent/MouseEvent 等 UI 事件对象透传时，
    // 严禁经 String() 变成 "[object PointerEvent]" 污染会话血统；仅接受非空字符串并 trim。
    const rawBookId = options?.bookId;
    const bookId = typeof rawBookId === 'string' && rawBookId.trim().length > 0
        ? rawBookId.trim()
        : null;
    return {
        id: makeId('session'),
        title: String(options.title ?? '').trim() || `新会话 ${Number(options.index) || 1}`,
        modelId: String(options.modelId ?? ''),
        messages: [],
        input: '',
        quote: '',
        selectedSkillId: '',
        bookId,
        bookTitle: String(options.bookTitle ?? '').trim() || null,
        chapterTitle: String(options.chapterTitle ?? '').trim() || null,
        anchor: bookId ? normalizeAnchor({ bookId }) : null,
        createdAt: now,
        updatedAt: now,
        busy: false,
        scrollTop: 0,
    };
}

/**
 * 规范化消息，确保刷新后不会留下“永久流式中”的历史项。
 *
 * @param {unknown} message 消息输入。
 * @returns {Object|null} 安全消息对象。
 */
function normalizeMessage(message) {
    if (!message || typeof message !== 'object') return null;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    return {
        role,
        content: String(message.content ?? ''),
        thinking: String(message.thinking ?? ''),
        error: String(message.error ?? ''),
        interrupted: message.interrupted === true,
        streaming: false,
        quote: String(message.quote ?? ''),
        anchor: normalizeAnchor(message.anchor),
        skillId: String(message.skillId ?? ''),
        skillName: String(message.skillName ?? ''),
        modelId: String(message.modelId ?? ''),
        modelName: String(message.modelName ?? ''),
        createdAt: Number(message.createdAt) || Date.now(),
    };
}

/**
 * 规范化多会话工作区。
 *
 * @param {unknown} stored 本地保存值，支持 `{sessions, activeSessionId}` 或纯数组。
 * @param {string} defaultModelId 默认模型 ID。
 * @returns {{sessions: Array<Object>, activeSessionId: string}}
 */
export function normalizeChatSessions(stored, defaultModelId = '') {
    const payload = stored && !Array.isArray(stored) && typeof stored === 'object' ? stored : null;
    const source = Array.isArray(stored) ? stored : Array.isArray(payload?.sessions) ? payload.sessions : [];
    const usedIds = new Set();
    const sessions = source
        .filter(session => session && typeof session === 'object')
        .map((session, index) => {
            let id = String(session.id ?? '').trim() || makeId('session');
            if (usedIds.has(id)) id = makeId('session');
            usedIds.add(id);
            return {
                id,
                title: String(session.title ?? '').trim() || `新会话 ${index + 1}`,
                modelId: String(session.modelId ?? '').trim() || defaultModelId,
                messages: Array.isArray(session.messages)
                    ? session.messages.map(normalizeMessage).filter(Boolean)
                    : [],
                input: String(session.input ?? ''),
                quote: String(session.quote ?? ''),
                selectedSkillId: String(session.selectedSkillId ?? ''),
                bookId: String(session.bookId ?? '').trim() || null,
                bookTitle: String(session.bookTitle ?? '').trim() || null,
                chapterTitle: String(session.chapterTitle ?? '').trim() || null,
                anchor: normalizeAnchor(session.anchor),
                createdAt: Number(session.createdAt) || Date.now(),
                updatedAt: Number(session.updatedAt) || Date.now(),
                busy: false,
                scrollTop: Number(session.scrollTop) || 0,
            };
        });

    if (!sessions.length) sessions.push(createChatSession({ modelId: defaultModelId, index: 1 }));
    const requestedActive = String(payload?.activeSessionId ?? '').trim();
    const activeSessionId = sessions.some(session => session.id === requestedActive)
        ? requestedActive
        : sessions[0].id;
    return { sessions, activeSessionId };
}

/**
 * 生成可写入 localStorage 的工作区快照，剥离 DOM Range 和请求期临时字段。
 *
 * @param {Array<Object>} sessions 响应式会话数组。
 * @param {string} activeSessionId 当前活动会话 ID。
 * @returns {{sessions: Array<Object>, activeSessionId: string}} 可序列化快照。
 */
export function serializeChatSessions(sessions, activeSessionId) {
    return {
        activeSessionId,
        sessions: (Array.isArray(sessions) ? sessions : []).map(session => ({
            id: session.id,
            title: session.title,
            modelId: session.modelId,
            messages: (session.messages || []).map(message => ({
                role: message.role,
                content: message.content,
                thinking: message.thinking,
                error: message.error,
                interrupted: message.interrupted === true,
                streaming: false,
                quote: message.quote,
                anchor: normalizeAnchor(message.anchor),
                skillId: message.skillId,
                skillName: message.skillName,
                modelId: message.modelId,
                modelName: message.modelName,
                createdAt: message.createdAt,
            })),
            input: session.input,
            quote: session.quote,
            selectedSkillId: String(session.selectedSkillId ?? ''),
            bookId: String(session.bookId ?? '').trim() || null,
            bookTitle: String(session.bookTitle ?? '').trim() || null,
            chapterTitle: String(session.chapterTitle ?? '').trim() || null,
            anchor: normalizeAnchor(session.anchor),
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            scrollTop: Number(session.scrollTop) || 0,
        })),
    };
}

/**
 * 根据技能与引文生成简短会话标题。
 *
 * @param {string} skillName 技能展示名。
 * @param {string} quote 原文引文。
 * @returns {string} 浏览器标签标题。
 */
export function buildSessionTitle(skillName, quote) {
    const clean = String(quote ?? '').replace(/\s+/gu, ' ').trim();
    const snippet = clean.length > 14 ? `${clean.slice(0, 14)}…` : clean;
    return `${String(skillName || 'AI').trim()} · ${snippet || '阅读对话'}`;
}

/**
 * 运行不依赖浏览器和网络的模型/会话规范化测试。
 *
 * @returns {Promise<boolean>} 通过时返回 true。
 */
export async function __testAIWorkspaceSuite() {
    const assert = (condition, message) => {
        if (!condition) throw new Error(`[ai-workspace] ${message}`);
    };

    const migrated = normalizeAIProfiles(null, {
        baseUrl: 'https://legacy.example/v1',
        apiKey: 'secret',
        model: 'legacy-model',
    });
    assert(migrated.profiles.length === 1, '旧配置迁移数量错误');
    assert(migrated.profiles[0].apiKey === 'secret', '旧配置 API Key 丢失');
    assert(migrated.profiles[0].reasoningEffort === 'medium', '旧配置应补齐默认思考强度');
    assert(migrated.profiles[0].isDefault && migrated.defaultModelId === migrated.profiles[0].id, '旧配置默认态错误');

    const customized = normalizeAIProfiles([{
        id: 'custom', model: 'reasoning-model', reasoningEffort: 'high',
    }], {}, 'custom');
    assert(customized.profiles[0].reasoningEffort === 'high', '思考强度应原样保留');
    assert(customized.profiles[0].name === 'reasoning-model', '空名称应回退底层模型名');
    assert(formatAIModelLabel({ name: '', model: 'gpt-6.1-sol' }) === 'gpt-6.1-sol',
        '未配置显示名时应只展示模型名');
    assert(formatAIModelLabel({ name: 'gpt-6.1-sol', model: 'gpt-6.1-sol' }) === 'gpt-6.1-sol',
        '显示名与模型名相同时不得重复拼接');
    assert(formatAIModelLabel({ name: '  gpt-6.1-sol  ', model: 'gpt-6.1-sol' }) === 'gpt-6.1-sol',
        '显示名两侧空白不应制造重复拼接');
    assert(formatAIModelLabel({ name: '写作模型', model: 'gpt-6.1-sol' }) === '写作模型 · gpt-6.1-sol',
        '显示名与模型名不同时应保留双段信息');
    assert(formatAIModelLabel(null) === '未命名模型', '空 Profile 应回退未命名模型');

    const invalidEffort = normalizeAIProfiles([{
        id: 'invalid', model: 'reasoning-model', reasoningEffort: 'extreme',
    }], {}, 'invalid');
    assert(invalidEffort.profiles[0].reasoningEffort === 'medium', '非法思考强度应回退 medium');

    const explicitEmpty = normalizeAIProfiles([], {}, 'stale');
    assert(explicitEmpty.profiles.length === 0 && explicitEmpty.defaultModelId === '', '显式空模型池被错误重建');

    const skills = normalizeAISkills([]);
    assert(skills.length === 0, '用户清空 Skills 后不应自动恢复内置项');
    const rankedSkills = normalizeAISkills([
        { id: 'low', name: '低', prompt: 'low', usageCount: 2 },
        { id: 'high', name: '高', prompt: 'high', usageCount: '9' },
        { id: 'bad', name: '坏', prompt: 'bad', usageCount: 'oops' },
    ]);
    assert(rankedSkills.find(skill => skill.id === 'high').usageCount === 9, '技能频次应保留数值');
    assert(rankedSkills.find(skill => skill.id === 'bad').usageCount === 0, '非法频次应回退 0');

    // A-14：bookId 强类型白名单——UI 事件对象/普通对象/数字/布尔/空白串一律归一为 null
    const dirtyBookIds = [
        typeof Event === 'function' ? new Event('click') : { type: 'click' },
        { bookId: 'nested' },
        12345,
        true,
        null,
        undefined,
        '',
        '   ',
        Symbol('bookId'),
        { toString: () => 'bk_hacked' },
    ];
    for (const dirty of dirtyBookIds) {
        const guarded = createChatSession({ bookId: dirty });
        const label = typeof dirty;
        assert(guarded.bookId === null, '非法 bookId（' + label + '）必须归一为 null');
        assert(guarded.anchor === null, '非法 bookId（' + label + '）不得派生 anchor');
    }
    const pointerSession = createChatSession({
        bookId: typeof PointerEvent === 'function' ? new PointerEvent('pointerdown') : { type: 'pointerdown' },
    });
    assert(pointerSession.bookId === null, 'PointerEvent 透传不得写成 [object PointerEvent]');
    const whitelisted = createChatSession({ bookId: '  valid-book-id  ' });
    assert(whitelisted.bookId === 'valid-book-id', '合法字符串 bookId 应去空白后保留');
    assert(whitelisted.anchor?.bookId === 'valid-book-id', '合法 bookId 应派生同值 anchor');

    const session = createChatSession({
        modelId: migrated.defaultModelId,
        index: 1,
        bookId: 'book',
        bookTitle: '测试书',
        chapterTitle: '第一章',
    });
    session.anchor = { bookId: 'book', text: '原文', range: { collapsed: false } };
    session.selectedSkillId = 'high';
    session.scrollTop = 128;
    session.messages.push({ role: 'assistant', content: '回答', streaming: true, interrupted: true, anchor: session.anchor });
    const serialized = serializeChatSessions([session], session.id);
    assert(!Object.hasOwn(serialized.sessions[0].anchor, 'range'), 'DOM Range 不应持久化');
    assert(serialized.sessions[0].messages[0].streaming === false, '流式临时态不应持久化');
    assert(serialized.sessions[0].messages[0].interrupted === true, '用户中断标记应持久化');
    assert(serialized.sessions[0].selectedSkillId === 'high', '当前技能选择应持久化');
    assert(serialized.sessions[0].bookId === 'book', '会话书籍指纹应持久化');
    assert(serialized.sessions[0].bookTitle === '测试书', '会话书名快照应持久化');
    assert(serialized.sessions[0].chapterTitle === '第一章', '会话章节快照应持久化');
    assert(serialized.sessions[0].scrollTop === 128, '会话滚动位置应持久化');

    const restored = normalizeChatSessions(serialized, migrated.defaultModelId);
    assert(restored.sessions[0].messages[0].content === '回答', '消息恢复失败');
    assert(restored.sessions[0].messages[0].interrupted === true, '用户中断标记应恢复');
    assert(restored.sessions[0].selectedSkillId === 'high', '当前技能选择应恢复');
    assert(restored.sessions[0].bookId === 'book' && restored.sessions[0].bookTitle === '测试书',
        '会话书籍血统应恢复');
    assert(restored.sessions[0].chapterTitle === '第一章', '会话章节快照应恢复');
    assert(restored.activeSessionId === session.id, '活动会话恢复失败');
    assert(restored.sessions[0].scrollTop === 128, '会话滚动位置恢复失败');

    const legacy = normalizeChatSessions([{ id: 'legacy', title: '旧会话', messages: [] }], 'p1');
    assert(legacy.sessions[0].bookId === null && legacy.sessions[0].bookTitle === null
        && legacy.sessions[0].chapterTitle === null, '旧会话缺失书籍血统应安全降级为 null');

    const closed = normalizeChatSessions({ sessions: [], activeSessionId: '' }, migrated.defaultModelId);
    assert(closed.sessions.length === 1 && closed.sessions[0].title === '新会话 1', '空工作区应自动创建新会话 1');
    return true;
}
