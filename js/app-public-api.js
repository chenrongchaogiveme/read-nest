/**
 * @module app-public-api
 * @description app.js 的公共 API 门面。集中维护跨模块 re-export，
 * 让主干 app.js 保持纯挂载与装配职责，避免导出样板持续膨胀。
 */

export {
  READER_LAYOUT_VERSION,
  normalizeDictConfig,
  mergeTranslateTargetLangs,
  normalizeAIEndpoint as aiEndpoint,
} from './ui/settings-controller.js';
export { filterTocTree, flattenTocTree as flattenToc } from './ui/reader-drawer-controller.js';
export {
  BOARD_FETCH_TIMEOUT_MS,
  BOARD_PAGE_SIZE,
  BOARD_POOLS,
  READING_BOARD_FALLBACK_POOL,
  READING_BOARD_TEXT_LIMITS,
  projectBoardItem,
} from './config/reading-board-data.js';
export {
  DEFAULT_CORS_PROXY_PREFIX,
  resolveCorsProxyConfig,
  wrapWithCorsProxy,
} from './services/network-proxy.js';
export {
  READING_BOARD_CACHE_KEY,
  READING_BOARD_CACHE_VERSION,
  READING_BOARD_FETCH_TIMEOUT_MS,
  READING_BOARD_ITEM_FIELDS,
  READING_BOARD_LIVE_SOURCES,
  READING_BOARD_REFRESH_TTL_MS,
  READING_BOARD_SOURCE_LEVELS,
  createReadingBoardService,
  fetchBoardListWithFallback,
  getFallbackBoardData,
  loadBoardData,
  normalizeReadingBoardItem,
  parseOpenLibraryBoard,
  readDynamicBoardCache,
  readDynamicReadingBoardCache,
  resolveReadingBoardPool,
  saveDynamicBoardCache,
  toBoardSourceLevel,
  writeDynamicReadingBoardCache,
} from './services/reading-board-service.js';
export {
  DICT_VIEW_MODES,
  DICT_TRANSLATE_DIRECTIONS,
  normalizeDictViewMode,
  resolveDictTranslateDirection,
} from './ui/dict-controller.js';
export {
  LOCATION_VALIDATION_API,
  setLocationValidationAdapter,
  clearLocationValidationAdapter,
  getActiveLocationValidationAdapter,
  hasActiveLocationValidationAdapter,
  setLocationValidationMode,
  getLocationValidationMode,
  getLocationValidationReport,
  sanitizeLocationValidationReport,
  buildLocationValidationReportDownload,
  downloadLocationValidationReport,
  clearLocationValidationReport,
} from './core/location-validation-bridge.js';
export {
  escapeHtml,
  renderSnippet,
  formatMinutes,
  formatReadingDuration,
  formatNoteTimestamp,
  calendarDate,
  readingPeriodRange,
} from './core/format-utils.js';
export {
  bookAddedAt,
  bookAddedDays,
  bookAddedInfo,
  bookAddedLabel,
  bookAddedTooltip,
  coverHue,
  coverStyle,
  medalClass,
  chapterLabel,
  bookshelfTagDistribution,
  isWish,
  liveNotes,
  noteCount,
} from './ui/bookshelf-view.js';
export {
  normalizeReaderColumnPreference,
  readerLayoutConfigForColumns,
} from './ui/reader-layout-controller.js';
export { parseDeepLink } from './services/export-service.js';
