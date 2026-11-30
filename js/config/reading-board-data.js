/**
 * @module config/reading-board-data
 * @description 「阅读风向标」静态数据（Cut 19 剥离自 app.js）：
 * 内置 4 份离线精选榜单池、50+ 本书的豆瓣条目映射与 4 条榜单元数据。
 *
 * 纯数据模块：零 DOM、零存储、零网络依赖，可被 Node 原生 import 直接驱动自测。
 * 注意：这是离线样例数据，并非实时榜单，「换一批」只在清单内按页取模轮换；
 * 接入真实榜单接口时只需替换本模块的数据源，模板与调用点零改动。
 */

/** 阅读风向标：每页展示条数；「换一批」按页取模轮换且页内名次连续 */
export const BOARD_PAGE_SIZE = 10;

/** 官方书目详情链接；绑定具体版本，避免将书名链接退化为榜单或搜索入口。 */
export const BOOK_SUBJECTS = Object.freeze({
  '置身事内': '35546622', '人类简史': '25985021', '三体': '2567698', '活着': '4913064',
  '额尔古纳河右岸': '26904361', '认知觉醒': '35193035', '我与地坛': '5910656', '百年孤独': '6082808',
  '被讨厌的勇气': '26369699', '明朝那些事儿': '1873231', '穷查理宝典': '26831789',
  '枪炮、病菌与钢铁': '1813841', '乌合之众': '1012611', '文城': '35335519',
  '自私的基因': '11445548', '苏菲的世界': '1045818', '平凡的世界': '1200840', '红楼梦': '1007305',
  '围城': '1008145', '小王子': '1084336', '月亮与六便士': '1858513', '局外人': '4908885',
  '挪威的森林': '1046265', '白夜行': '3259440', '解忧杂货店': '25862578',
  '霍乱时期的爱情': '10594787', '追风筝的人': '1770782', '万历十五年': '1041482',
  '许三观卖血记': '4760224', '呼啸山庄': '2035162', '傲慢与偏见': '1083428', '嫌疑人X的献身': '3211779',
  '卡拉马佐夫兄弟': '25887924', '1984': '4820710', '动物农场': '2035179',
  '纳瓦尔宝典': '35876121', '第一性原理': '34920758', '原则': '27608239',
  '思考，快与慢': '10785583', '精益创业': '10945606', '增长黑客': '26541801',
  '隐形冠军': '3017037', '跨越鸿沟': '25818844', '卓有成效的管理者': '1020832',
  '影响力': '1786387', '反脆弱': '25782902', '黑天鹅': '3025921',
  '指数型组织': '26698787', '竞争战略': '1157004', '高效能人士的七个习惯': '5325618', '金字塔原理': '1020644',
});

export const boardPool = (rows) => Object.freeze(rows.map(([title, author]) => Object.freeze({
  title, author, link: `https://book.douban.com/subject/${BOOK_SUBJECTS[title]}/`,
})));

/**
 * 阅读风向标的内置精选清单。注意：这是离线样例数据，并非实时榜单，
 * 「换一批」只是在清单内轮换；接入真实榜单接口时只需替换这里。
 */
export const BOARD_POOLS = Object.freeze({
  weread: boardPool([
    ['置身事内', '兰小欢'], ['人类简史', '尤瓦尔·赫拉利'], ['三体', '刘慈欣'], ['活着', '余华'],
    ['额尔古纳河右岸', '迟子建'], ['认知觉醒', '周岭'], ['我与地坛', '史铁生'], ['百年孤独', '加西亚·马尔克斯'],
    ['被讨厌的勇气', '岸见一郎 / 古贺史健'], ['明朝那些事儿', '当年明月'], ['穷查理宝典', '彼得·考夫曼'],
    ['枪炮、病菌与钢铁', '贾雷德·戴蒙德'], ['乌合之众', '古斯塔夫·勒庞'], ['文城', '余华'],
    ['自私的基因', '理查德·道金斯'], ['苏菲的世界', '乔斯坦·贾德'],
  ]),
  douban: boardPool([
    ['平凡的世界', '路遥'], ['红楼梦', '曹雪芹'], ['围城', '钱钟书'], ['小王子', '安托万·德·圣埃克苏佩里'],
    ['月亮与六便士', '毛姆'], ['局外人', '阿尔贝·加缪'], ['挪威的森林', '村上春树'], ['白夜行', '东野圭吾'],
    ['解忧杂货店', '东野圭吾'], ['霍乱时期的爱情', '加西亚·马尔克斯'], ['追风筝的人', '卡勒德·胡赛尼'],
    ['万历十五年', '黄仁宇'], ['许三观卖血记', '余华'], ['呼啸山庄', '艾米莉·勃朗特'],
    ['傲慢与偏见', '简·奥斯汀'], ['嫌疑人X的献身', '东野圭吾'],
  ]),
  world: boardPool([
    ['百年孤独', '加西亚·马尔克斯'], ['小王子', '圣埃克苏佩里'], ['人类简史', '尤瓦尔·赫拉利'], ['卡拉马佐夫兄弟', '陀思妥耶夫斯基'],
    ['1984', '乔治·奥威尔'], ['动物农场', '乔治·奥威尔'], ['追风筝的人', '卡勒德·胡赛尼'], ['傲慢与偏见', '简·奥斯汀'],
    ['活着', '余华'], ['三体', '刘慈欣'], ['局外人', '阿尔贝·加缪'], ['月亮与六便士', '毛姆'],
    ['红楼梦', '曹雪芹'], ['围城', '钱钟书'], ['苏菲的世界', '乔斯坦·贾德'], ['自私的基因', '理查德·道金斯'],
  ]),
  zhanlu: boardPool([
    ['纳瓦尔宝典', '埃里克·乔根森'], ['第一性原理', '李善友'], ['原则', '瑞·达利欧'],
    ['思考，快与慢', '丹尼尔·卡尼曼'], ['精益创业', '埃里克·莱斯'], ['增长黑客', '肖恩·埃利斯'],
    ['隐形冠军', '赫尔曼·西蒙'], ['跨越鸿沟', '杰弗里·摩尔'], ['卓有成效的管理者', '彼得·德鲁克'],
    ['影响力', '罗伯特·西奥迪尼'], ['反脆弱', '纳西姆·尼古拉斯·塔勒布'], ['黑天鹅', '纳西姆·尼古拉斯·塔勒布'],
    ['指数型组织', '萨利姆·伊斯梅尔'], ['竞争战略', '迈克尔·波特'], ['高效能人士的七个习惯', '史蒂芬·柯维'],
    ['金字塔原理', '芭芭拉·明托'],
  ]),
});

/** L3 冷启动保底池的显式契约别名：只读、零网络、可被 Node 自测直接引用。 */
export const READING_BOARD_FALLBACK_POOL = BOARD_POOLS;

/** L2 动态温备池的 localStorage 唯一存储键；服务层与公共门面共用此常量。 */
export const READING_BOARD_CACHE_KEY = 'weread:reading_board_dynamic_cache';

/** L2 温备结构版本号；读取时版本不符即整体作废并直接回退 L3 冷备池。 */
export const READING_BOARD_CACHE_VERSION = 1;

/** L1 实时层严格超时门禁（毫秒）；到点即中止请求并触发三级级联降级。 */
export const BOARD_FETCH_TIMEOUT_MS = 4000;

/**
 * 榜单条目字段投影白名单：L1 实时渲染与 L2 温备落盘共用同一份结构。
 * detailUrl 为规范外链字段，历史温备里的 link 会在读取时被投影进来。
 */
export const READING_BOARD_ITEM_FIELDS = Object.freeze([
  'id', 'title', 'author', 'desc', 'cover', 'rating', 'detailUrl',
]);

/** 文本字段截断上限（字符）；URL 与数值字段不受此表约束。 */
export const READING_BOARD_TEXT_LIMITS = Object.freeze({
  id: 180, title: 160, author: 160, desc: 360,
});

/**
 * 按白名单把任意来源的榜单条目投影为纯标量对象。
 *
 * 只读白名单字段，天然丢弃 DOM 引用、函数、Symbol 与未知脏属性；
 * 非 http(s) 链接一律投影为空串，杜绝 javascript: 之类协议注入。
 *
 * @param {Object} [raw] 远端响应条目或历史温备条目。
 * @returns {Object|null} 白名单纯对象；无有效标题时返回 null。
 */
export function projectBoardItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const limitOf = (field) => READING_BOARD_TEXT_LIMITS[field] ?? 200;
  const scalarText = (field, value, fallback = '') => {
    if (typeof value !== 'string' && typeof value !== 'number') return fallback;
    const normalized = String(value).trim().replace(/\s+/gu, ' ').slice(0, limitOf(field));
    return normalized || fallback;
  };
  const httpUrl = (value) => {
    try {
      const url = new URL(String(value ?? '').trim());
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch {
      return '';
    }
  };
  const title = scalarText('title', raw.title);
  if (!title) return null;
  const projected = {
    id: scalarText('id', raw.id, title),
    title,
    author: scalarText('author', raw.author, '未知作者'),
    desc: scalarText('desc', raw.desc),
    cover: httpUrl(raw.cover),
    detailUrl: httpUrl(raw.detailUrl) || httpUrl(raw.link),
  };
  const rating = raw.rating == null || raw.rating === '' ? NaN : Number(raw.rating);
  if (Number.isFinite(rating)) projected.rating = rating;
  return projected;
}

/** 榜单配置；书籍级外链由 BOOK_SUBJECTS 精确派生到豆瓣单书详情页。 */
export const BOARDS = Object.freeze([
  { key: 'weread', title: '🔥 微信读书近期热度飙升榜', url: 'https://weread.qq.com/web/category/rising', link: (t) => `https://weread.qq.com/web/search/books?keyword=${encodeURIComponent(t)}` },
  { key: 'douban', title: '⭐ 豆瓣年度口碑高分榜', url: 'https://book.douban.com/top250', link: (t) => `https://search.douban.com/book/subject_search?search_text=${encodeURIComponent(t)}` },
  { key: 'world', title: '🌍 世界畅销书排行榜', url: 'https://book.douban.com/top250', link: (t) => `https://search.douban.com/book/subject_search?search_text=${encodeURIComponent(t)}` },
  { key: 'zhanlu', title: '💡 湛卢前沿商业与好书推荐榜', url: 'https://www.zhanlu.com/', link: (t) => `https://search.douban.com/book/subject_search?search_text=${encodeURIComponent(t)}` },
]);

/**
 * 纯内存自测套件：静态榜单数据的完整性与派生正确性。
 *
 * @returns {Promise<boolean>} 全部断言通过时返回 true，任一失败抛出 Error
 */
export async function __testReadingBoardDataSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reading-board-data] ${message}`);
    return true;
  };

  assert(Number.isInteger(BOARD_PAGE_SIZE) && BOARD_PAGE_SIZE > 0, '榜单每页展示条数必须为正整数');

  assert(BOARDS.length === 4, '榜单元数据应固定为 4 份');
  assert(
    BOARDS.every((board) => typeof board.key === 'string' && board.key
      && typeof board.title === 'string' && board.title
      && typeof board.url === 'string' && board.url
      && typeof board.link === 'function'),
    '每条榜单元数据的 key/title/url/link 字段应齐全',
  );
  assert(
    new Set(BOARDS.map((board) => board.key)).size === BOARDS.length,
    '榜单 key 应互不重复',
  );

  const subjects = Object.entries(BOOK_SUBJECTS);
  assert(subjects.length === 51, '豆瓣条目映射应固定为 51 条');
  assert(
    subjects.every(([title, id]) => typeof title === 'string' && title.trim()
      && typeof id === 'string' && /^\d+$/.test(id)),
    '豆瓣条目的键名与数字 ID 应全部有效',
  );

  const poolKeys = Object.keys(BOARD_POOLS);
  assert(poolKeys.length === 4, '榜单池应固定为 4 份清单');
  assert(
    ['weread', 'douban', 'world', 'zhanlu'].every((key) => poolKeys.includes(key)),
    '榜单池应包含微信读书、豆瓣高分、世界畅销与好书推荐四份清单',
  );
  for (const [key, rows] of Object.entries(BOARD_POOLS)) {
    assert(Array.isArray(rows) && rows.length > BOARD_PAGE_SIZE,
      `${key} 清单应多于单页条数以支持轮换`);
    assert(
      rows.every((row) => row && typeof row.title === 'string'
        && typeof row.author === 'string'
        && row.link === `https://book.douban.com/subject/${BOOK_SUBJECTS[row.title]}/`),
      `${key} 清单条目的外链应由 BOOK_SUBJECTS 精确派生`,
    );
  }

  const sample = boardPool([['三体', '刘慈欣']]);
  assert(
    sample.length === 1
    && sample[0].title === '三体'
    && sample[0].author === '刘慈欣'
    && sample[0].link === 'https://book.douban.com/subject/2567698/',
    'boardPool 应按书名映射生成豆瓣详情外链',
  );

  assert(
    READING_BOARD_CACHE_KEY === 'weread:reading_board_dynamic_cache'
      && READING_BOARD_CACHE_VERSION === 1,
    'L2 温备存储键与结构版本必须锁定契约常量',
  );
  assert(
    Number.isInteger(BOARD_FETCH_TIMEOUT_MS) && BOARD_FETCH_TIMEOUT_MS === 4000,
    'L1 实时层超时门禁必须锁定 4000 毫秒整数',
  );
  assert(
    READING_BOARD_ITEM_FIELDS.includes('detailUrl')
      && READING_BOARD_ITEM_FIELDS.every((field) => typeof field === 'string' && field),
    '字段投影白名单必须包含 detailUrl 且全为非空字符串',
  );

  const dirtySource = {
    id: '  ol-1  ',
    title: '  三体  \n 全集 ',
    author: '刘慈欣',
    desc: '地球往事三部曲',
    cover: 'https://covers.openlibrary.org/b/id/1-M.jpg',
    rating: '4.5',
    link: 'https://openlibrary.org/works/OL1W',
    detailUrl: 'https://book.douban.com/subject/2567698/',
    evil: '<img src=x onerror=alert(1)>',
    dom: { nodeType: 1, ownerDocument: {} },
    fn: () => 'x',
    sym: Symbol('dirty'),
  };
  const projected = projectBoardItem(dirtySource);
  assert(
    projected
      && Object.keys(projected).every((field) => READING_BOARD_ITEM_FIELDS.includes(field)),
    '投影结果必须只含白名单字段（DOM 引用/函数/Symbol/脏属性一律剔除）',
  );
  assert(
    projected.title === '三体 全集' && projected.author === '刘慈欣'
      && projected.desc === '地球往事三部曲' && projected.rating === 4.5
      && projected.detailUrl === 'https://book.douban.com/subject/2567698/',
    '投影必须压缩空白、数字化评分并优先采用 detailUrl',
  );
  assert(
    projectBoardItem({ title: 'a'.repeat(400) }).title.length === READING_BOARD_TEXT_LIMITS.title,
    '超长标题必须按白名单上限截断',
  );

  const legacy = projectBoardItem({ title: '活着', link: 'https://book.douban.com/subject/4913064/' });
  assert(
    legacy.detailUrl === 'https://book.douban.com/subject/4913064/'
      && legacy.id === '活着' && legacy.author === '未知作者' && legacy.rating === undefined,
    '历史温备的 link 必须被投影为 detailUrl 并补齐缺省字段',
  );
  assert(
    projectBoardItem({ title: '   ' }) === null && projectBoardItem(null) === null
      && projectBoardItem('三体') === null,
    '无有效标题或非法输入必须投影为 null',
  );
  assert(
    projectBoardItem({ title: 'x', cover: 'javascript:alert(1)', detailUrl: 'ftp://a/b' }).cover === ''
      && projectBoardItem({ title: 'x', link: 'javascript:alert(1)' }).detailUrl === '',
    '非 http(s) 链接必须投影为空串，杜绝脚本协议注入',
  );

  return true;
}
