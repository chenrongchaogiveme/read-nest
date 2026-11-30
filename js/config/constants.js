/**
 * @module config/constants
 * @description 全局常量池：本地存储键名、界面物理阈值、业务缺省值。
 *
 * 核心职责：
 *   - STORAGE_KEYS：集中管理 localStorage 键名，避免魔法字符串散落、键名冲突；
 *   - UI_BREAKPOINTS：三栏布局拖拽极限与吸附折叠阈值，以及抽屉面板尺寸；
 *   - DEFAULT_CONFIG：首次使用（本地无存储）时的缺省值。
 *
 * 设计思想：
 *   所有「数字 + 字符串」形式的约定值统一在此定义并冻结（Object.freeze），
 *   业务代码只引用常量名，调整交互手感时只需改动本文件。
 *
 * 关联模块：js/config/themes.js（DEFAULT_CONFIG.theme 取值须为 READER_THEMES 的键）。
 */

/**
 * 本地存储键名。统一带 "weread:" 命名空间前缀，避免与同源其他应用冲突。
 * 注意：键名一经发布即为用户数据契约，修改会导致老用户数据丢失。
 *
 * @readonly
 * @enum {string}
 */
export const STORAGE_KEYS = Object.freeze({
  /** GitHub Gist 同步所用的 Personal Access Token（仅存本地，绝不上传） */
  GIST_TOKEN: 'weread:gist:token',
  /** 同步目标 Gist 的 ID */
  GIST_ID: 'weread:gist:id',
  /** 书架偏好（排序方式、视图模式、浅/深色等） */
  SHELF_PREFS: 'weread:shelf:prefs',
  /** 阅读字号 */
  READER_FONT_SIZE: 'weread:reader:font-size',
  /** 排版布局（字体、行距、页宽、纸色主题等） */
  READER_LAYOUT: 'weread:reader:layout',
  /** 旧版单一 AI 配置键，仅用于向多模型 Profile 数据迁移 */
  AI_CONFIG: 'weread:ai:config',
  /** 多模型配置池（数组，每项包含连接信息与展示名称） */
  AI_PROFILES: 'weread:ai:profiles',
  /** 默认模型 Profile 的稳定 ID */
  AI_DEFAULT_MODEL_ID: 'weread:ai:default-model-id',
  /** 用户可编辑的伴读 Skills */
  AI_SKILLS: 'weread:ai:skills',
  /** 多会话工作区（会话数组、活动会话 ID 与各自消息/选区/草稿） */
  AI_CHAT_SESSIONS: 'weread:ai:chat-sessions',
  /** 划词高亮偏好设置（上次使用的颜色与样式） */
  HIGHLIGHT_PREFS: 'weread:reader:highlight-prefs',
  /** 阅读器三栏布局尺寸与折叠状态记忆 */
  PANE_LAYOUT: 'weread:reader:pane-layout',
  /** 查词通道与 AI 上下文发送偏好 */
  DICT_CONFIG: 'weread:dict-config',
  /** 用户追加的查词目标语言；内置语言不写入此键 */
  DICT_CUSTOM_LANGS: 'weread:dict:custom_langs',
  /** 多云同步驱动与云端凭据；仅存本机，不进入同步载荷或普通设置备份 */
  CLOUD_SYNC_CONFIG: 'weread:sync:cloud',
  /** 多云同步口令；仅存本机，不进入同步载荷、日志或普通设置备份 */
  SYNC_PASSPHRASE: 'weread:sync:passphrase',
  /** 多云同步最近一次成功写回的谱系备忘；仅存本机，不进入同步载荷 */
  SYNC_LINEAGE: 'weread:sync:lineage',
  /** 旧版查词配置键，仅用于一次性迁移；新代码不再写入 */
  DICT_CONFIG_LEGACY: 'weread_dict_config',
});

/**
 * 界面物理阈值：抽屉尺寸与三栏拖拽/吸附参数，单位均为 px。
 *
 * 交互设计意图：
 *   - 拖拽极限（MIN/MAX）保证任一侧栏既不会窄到内容挤压换行，也不会宽到吞噬正文区；
 *   - 吸附阈值（SNAP）小于拖拽下限，形成「死区」：用户把栏拖过下限继续往里拖，
 *     宽度先停在下限（阻尼感），直到低于吸附阈值才判定为「想收起」并自动折叠，
 *     避免误触，也让折叠操作有明确的手势反馈。
 *
 * @readonly
 */
export const UI_BREAKPOINTS = Object.freeze({
  /** 抽屉面板（移动端 / 窄屏下的目录、笔记侧滑面板）尺寸 */
  DRAWER: Object.freeze({
    /** 抽屉宽度：320px 可完整显示目录条目的单行标题，同时在 375px 手机上保留约 55px 遮罩可点击关闭 */
    WIDTH: 320,
    /** 抽屉宽度占视口比例上限：超小屏下避免抽屉铺满导致无法点击遮罩关闭 */
    MAX_WIDTH_RATIO: 0.88,
  }),

  /** 左栏（目录 / 书架导航） */
  LEFT_PANE: Object.freeze({
    /** 拖拽下限：240px 是目录两级标题 + 缩进不发生截断的最小宽度 */
    MIN: 240,
    /** 拖拽上限：480px，再宽会让正文区在 1280px 屏幕上低于舒适行宽 */
    MAX: 480,
    /** 吸附折叠阈值：拖拽宽度 < 160px（约为下限的 2/3）时松手自动折叠 */
    SNAP_COLLAPSE: 160,
  }),

  /** 右栏（笔记 / AI 助手） */
  RIGHT_PANE: Object.freeze({
    /** 拖拽下限：300px，保证笔记卡片和 AI 对话气泡每行至少约 18 个汉字 */
    MIN: 300,
    /** 拖拽上限：560px，超出后 AI 长回复可读性无明显提升，反而挤压正文 */
    MAX: 560,
    /** 吸附折叠阈值：拖拽宽度 < 200px（约为下限的 2/3）时松手自动折叠 */
    SNAP_COLLAPSE: 200,
  }),
});

/**
 * 查词互译的内置目标语言。运行时状态会合并本地自定义语言，
 * Prompt 名称由该列表的元数据驱动，避免在查词流程中硬编码单一语言。
 *
 * @readonly
 * @type {ReadonlyArray<Readonly<{code: string, label: string, promptName: string}>>}
 */
export const DEFAULT_TRANSLATE_TARGET_LANGS = Object.freeze([
  Object.freeze({
    code: 'en',
    label: '英文 (en)',
    promptName: '地道英语',
  }),
  Object.freeze({
    code: 'ko',
    label: '韩语 (ko)',
    promptName: '地道韩语',
  }),
  Object.freeze({
    code: 'ja',
    label: '日语 (ja)',
    promptName: '地道日语',
  }),
  Object.freeze({
    code: 'de',
    label: '德语 (de)',
    promptName: '地道德语',
  }),
  Object.freeze({
    code: 'fr',
    label: '法语 (fr)',
    promptName: '地道法语',
  }),
  Object.freeze({
    code: 'es',
    label: '西班牙语 (es)',
    promptName: '地道西班牙语',
  }),
]);

/**
 * 业务缺省值：用户本地无存储记录时使用。
 *
 * @readonly
 */
export const DEFAULT_CONFIG = Object.freeze({
  /** 默认阅读字号（px）：19px 在 1080p 桌面显示器上对中文长文阅读最为舒适，略大于浏览器默认 16px */
  FONT_SIZE: 19,
  /** 默认纸色主题 ID，须为 READER_THEMES 的键 */
  THEME: 'ivory',
  /** 书架默认配色：与阅读器纸色独立，对应 css/themes.css 中的 .theme-shelf-* 类名 */
  SHELF_THEME: 'theme-shelf-light',
  /**
   * 自动保存 / 同步的防抖延迟（毫秒）。
   * 取 2500ms：略长于普通人连续输入笔记时的停顿间隔（约 1~2s），
   * 既避免每次按键都触发写入与 Gist 网络请求，又保证停手后数秒内数据已落盘。
   */
  DEBOUNCE_MS: 2500,
});

/**
 * 内置伴读 Skills。首次使用时复制为可编辑数据；用户之后的改名、改写或删除
 * 不会被应用启动流程覆盖。
 *
 * @readonly
 * @type {ReadonlyArray<Readonly<{id: string, name: string, prompt: string}>>}
 */
export const DEFAULT_AI_SKILLS = Object.freeze([
  Object.freeze({
    id: 'explain',
    name: '解析',
    prompt: '深入解析概念：先用通俗语言解释，再说明学术背景、关键机制与具体例子。',
  }),
  Object.freeze({
    id: 'summarize',
    name: '总结',
    prompt: '提炼核心论点、论证结构与值得记忆的金句。严格区分原文引用与自己的概括。',
  }),
  Object.freeze({
    id: 'criticize',
    name: '批判',
    prompt: '进行批判性分析：指出前提、证据局限、可能的逻辑漏洞及不同学派的观点。',
  }),
  Object.freeze({
    id: 'translate',
    name: '翻译',
    prompt: '结合上下文进行准确、自然的翻译。中文译为英文，其他语言译为简体中文，保留段落结构。',
  }),
]);
