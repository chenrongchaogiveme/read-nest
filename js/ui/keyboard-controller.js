/**
 * @module ui/keyboard-controller
 * @description 全局键盘路由与输入焦点避让。
 */

const PREV_KEYS = new Set(['ArrowLeft', 'PageUp', 'h', 'k']);
const NEXT_KEYS = new Set(['ArrowRight', 'PageDown', ' ', 'Spacebar', 'l', 'j']);
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const TEXTBOX_SELECTOR = '[contenteditable="true"], [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

function keyOf(event) {
  return event?.key === 'Space' ? ' ' : String(event?.key || '');
}

function normalizeKey(event) {
  const key = keyOf(event);
  return key.length === 1 ? key.toLowerCase() : key;
}

function invoke(actions, name) {
  const action = actions?.[name];
  if (typeof action !== 'function') return false;
  try {
    const result = action();
    if (result && typeof result.catch === 'function') result.catch(() => {});
    return result !== false;
  } catch (error) {
    console.error(`[keyboard-controller] ${name} failed`, error);
    return false;
  }
}

/**
 * 输入控件、可编辑正文与文本框角色必须保留原生键盘行为。
 * @param {KeyboardEvent|Object} event
 * @returns {boolean}
 */
export function shouldIgnoreKeydown(event) {
  const target = event?.target;
  if (!target) return false;
  const tagName = String(target.tagName || '').toUpperCase();
  if (EDITABLE_TAGS.has(tagName) || target.isContentEditable === true) return true;
  const editable = target.getAttribute?.('contenteditable') ?? target.contentEditable ?? target.contenteditable;
  if (String(editable ?? '').toLowerCase() === 'true' || editable === '') return true;
  const role = String(target.getAttribute?.('role') || target.role || '').toLowerCase();
  if (role === 'textbox') return true;
  try {
    return Boolean(target.closest?.(TEXTBOX_SELECTOR));
  } catch {
    return false;
  }
}

function hasCommandModifier(event) {
  return Boolean(event?.ctrlKey || event?.metaKey);
}

function hasNavigationBlocker(event) {
  return Boolean(event?.ctrlKey || event?.metaKey || event?.altKey);
}

/**
 * 创建全局键盘控制器。
 *
 * @param {Object} context
 * @param {Object} context.state 全局响应式状态切片
 * @param {Object} [context.shelf] 书架动作接口
 * @param {Object} [context.reader] 阅读器动作接口
 * @param {Object} [context.modals] 弹窗与浮层接口
 * @param {Object} [context.windowObj] 宿主 window
 * @returns {{bind:Function,unbind:Function,handleGlobalKeydown:Function,shouldIgnoreKeydown:Function}}
 */
export function createKeyboardController(context = {}) {
  const state = context.state || {};
  const shelf = context.shelf || {};
  const reader = context.reader || {};
  const modals = context.modals || {};
  const windowObj = context.windowObj || globalThis.window || globalThis;
  let boundWindow = null;

  function markHandled(event) {
    if (typeof event?.preventDefault === 'function') event.preventDefault();
    return true;
  }

  function closeStateOverlay() {
    if (state.readerComment?.open) {
      if (!invoke(modals, 'closeReaderComment')) state.readerComment.open = false;
      return true;
    }
    if (state.settings?.open) { state.settings.open = false; return true; }
    if (state.dictSettingsOpen) { state.dictSettingsOpen = false; return true; }
    if (state.aiInputMentionOpen) { state.aiInputMentionOpen = false; return true; }
    if (state.skillManagerOpen) { state.skillManagerOpen = false; return true; }
    if (state.folderSheet?.open) {
      if (typeof shelf.closeMoveFolderModal === 'function') shelf.closeMoveFolderModal();
      else state.folderSheet.open = false;
      return true;
    }
    if (state.archiveOpen) { state.archiveOpen = false; return true; }
    if (state.detailBookId) { state.detailBookId = null; return true; }
    if (state.noteEditorBookId) { state.noteEditorBookId = null; return true; }
    if (state.tagEditorBookId) { state.tagEditorBookId = null; return true; }
    if (state.mountBookId) { state.mountBookId = null; state.mountDrag = false; return true; }
    if (state.showAllTagsDrawer) { state.showAllTagsDrawer = false; return true; }
    if (state.menu) { state.menu = null; return true; }
    return false;
  }

  function closeOverlay() {
    if (Object.prototype.hasOwnProperty.call(state, 'showSearchModal') && state.showSearchModal) {
      state.showSearchModal = false;
      return true;
    }
    // 弹层与 Popover 的优先级统一由 modal-controller 注册表决定；
    // 此处不再预调用 closeActivePopover，避免绕过 tier 造成同帧双关。
    // 宿主未装配 closeTopmost 时跳过该分支，继续处理非注册表浮层，杜绝 TypeError
    const closeTopmost = modals?.closeTopmost;
    if (typeof closeTopmost === 'function') {
      try {
        if (closeTopmost() === true) return true;
      } catch (error) {
        console.error('[keyboard-controller] closeTopmost failed', error);
        return true;
      }
    }
    if (closeStateOverlay()) return true;
    if (state.isBatchMode) {
      shelf.exitBatchMode?.();
      state.isBatchMode = false;
      return true;
    }
    return false;
  }

  function handleEscape(event) {
    if (closeOverlay()) return markHandled(event);
    if (state.view !== 'reader') return false;
    if (typeof reader.closeDrawer === 'function') {
      let closed = false;
      try {
        closed = reader.closeDrawer() === true;
      } catch (error) {
        console.error('[keyboard-controller] closeDrawer failed', error);
      }
      if (closed) return markHandled(event);
    }
    if (typeof reader.isFullscreen === 'function' && reader.isFullscreen()) {
      return invoke(reader, 'exitFullscreen') ? markHandled(event) : false;
    }
    return invoke(reader, 'closeReader') ? markHandled(event) : false;
  }

  function openSearch(event) {
    if (invoke(modals, 'openSearch')) return markHandled(event);
    if (Object.prototype.hasOwnProperty.call(state, 'showSearchModal')) {
      state.showSearchModal = true;
      return markHandled(event);
    }
    return false;
  }

  function handleGlobalKeydown(event) {
    if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
    if (shouldIgnoreKeydown(event)) return false;

    const key = normalizeKey(event);
    if (state.view === 'reader') invoke(reader, 'wake');
    if (key === 'Escape') return handleEscape(event);
    if (key === 'F11') {
      return state.view === 'reader' && invoke(reader, 'toggleFullscreen')
        ? markHandled(event)
        : false;
    }
    if (key === 'f' && hasCommandModifier(event)) return openSearch(event);
    if (hasNavigationBlocker(event)) return false;
    if (key === 'f') {
      return state.view === 'reader' && invoke(reader, 'toggleFullscreen')
        ? markHandled(event)
        : false;
    }
    if (state.view !== 'reader') return false;
    if (PREV_KEYS.has(key)) {
      return invoke(reader, 'prevPage') ? markHandled(event) : false;
    }
    if (NEXT_KEYS.has(key)) {
      return invoke(reader, 'nextPage') ? markHandled(event) : false;
    }
    if (key === '[') return invoke(reader, 'prevChapter') ? markHandled(event) : false;
    if (key === ']') return invoke(reader, 'nextChapter') ? markHandled(event) : false;
    return false;
  }

  function bind() {
    if (boundWindow || typeof windowObj?.addEventListener !== 'function') return false;
    windowObj.addEventListener('keydown', handleGlobalKeydown);
    boundWindow = windowObj;
    return true;
  }

  function unbind() {
    if (!boundWindow) return false;
    boundWindow.removeEventListener?.('keydown', handleGlobalKeydown);
    boundWindow = null;
    return true;
  }

  return {
    bind,
    unbind,
    handleGlobalKeydown,
    shouldIgnoreKeydown,
  };
}

/**
 * 纯内存键盘路由自测。
 * @returns {Promise<boolean>}
 */
export async function __testKeyboardControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[keyboard-controller] ${message}`);
  };
  const event = (key, target = { tagName: 'BODY' }, extra = {}) => ({
    key,
    target,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...extra,
  });

  assert(shouldIgnoreKeydown(event('a', { tagName: 'INPUT' })), 'input 必须避让');
  assert(shouldIgnoreKeydown(event('a', { tagName: 'TEXTAREA' })), 'textarea 必须避让');
  assert(shouldIgnoreKeydown(event('a', { tagName: 'SELECT' })), 'select 必须避让');
  assert(shouldIgnoreKeydown(event('a', { isContentEditable: true })), 'contenteditable 必须避让');
  assert(shouldIgnoreKeydown(event('a', { getAttribute: key => key === 'contenteditable' ? 'true' : null })),
    'contenteditable=true 必须避让');
  assert(shouldIgnoreKeydown(event('a', { role: 'textbox' })), 'role=textbox 必须避让');
  assert(shouldIgnoreKeydown(event('a', {
    tagName: 'SPAN',
    closest: selector => selector.includes('[contenteditable]') ? { isContentEditable: true } : null,
  })), 'contenteditable 祖先必须避让');
  assert(shouldIgnoreKeydown(event('a', {
    tagName: 'SPAN',
    closest: selector => selector.includes('[role="textbox"]') ? { role: 'textbox' } : null,
  })), 'role=textbox 祖先必须避让');
  assert(!shouldIgnoreKeydown(event('a')), '普通节点不应被误判为输入态');

  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const state = { view: 'reader', isBatchMode: false, showSearchModal: false };
  const calls = [];
  let fullscreenActive = false;
  let modalOpen = false;
  let drawerOpen = true;
  const stub = name => () => { calls.push(name); return true; };
  const controller = createKeyboardController({
    state,
    shelf: { exitBatchMode: stub('exitBatchMode') },
    reader: {
      wake: stub('wake'), prevPage: stub('prevPage'), nextPage: stub('nextPage'),
      prevChapter: stub('prevChapter'), nextChapter: stub('nextChapter'),
      toggleFullscreen: stub('toggleFullscreen'), isFullscreen: () => fullscreenActive,
      exitFullscreen: stub('exitFullscreen'), closeReader: stub('closeReader'),
      closeDrawer: () => {
        const wasOpen = drawerOpen;
        drawerOpen = false;
        calls.push('closeDrawer');
        return wasOpen;
      },
    },
    modals: {
      openSearch: stub('openSearch'),
      closeActivePopover: () => { calls.push('closeActivePopover'); return false; },
      closeTopmost: () => { calls.push('closeTopmost'); return modalOpen; },
    },
    windowObj: fakeWindow,
  });

  const next = event('ArrowRight');
  controller.handleGlobalKeydown(next);
  assert(calls.includes('wake') && calls.includes('nextPage') && next.defaultPrevented,
    '方向键应唤醒阅读器并翻页');
  controller.handleGlobalKeydown(event('['));
  controller.handleGlobalKeydown(event(']'));
  controller.handleGlobalKeydown(event('f', undefined, { ctrlKey: true }));
  assert(calls.includes('prevChapter') && calls.includes('nextChapter') && calls.includes('openSearch'),
    '章节键与检索快捷键应分发');
  const beforeSpace = calls.filter(name => name === 'nextPage').length;
  controller.handleGlobalKeydown(event('Space'));
  assert(calls.filter(name => name === 'nextPage').length === beforeSpace + 1, 'Space 应翻至下一页');
  const beforeF11 = calls.filter(name => name === 'toggleFullscreen').length;
  controller.handleGlobalKeydown(event('F11'));
  assert(calls.filter(name => name === 'toggleFullscreen').length === beforeF11 + 1, 'F11 应切换全屏');
  const inputNext = event('ArrowRight', { tagName: 'INPUT' });
  const beforeInput = calls.length;
  controller.handleGlobalKeydown(inputNext);
  assert(calls.length === beforeInput && !inputNext.defaultPrevented, '输入态不得翻页');
  const editableAncestorNext = event('Space', {
    tagName: 'SPAN',
    closest: selector => selector.includes('[contenteditable]') ? { isContentEditable: true } : null,
  });
  controller.handleGlobalKeydown(editableAncestorNext);
  assert(calls.length === beforeInput && !editableAncestorNext.defaultPrevented,
    '富文本祖先内不得触发翻页');
  const ariaAncestorNext = event('ArrowRight', {
    tagName: 'SPAN',
    closest: selector => selector.includes('[role="textbox"]') ? { role: 'textbox' } : null,
  });
  controller.handleGlobalKeydown(ariaAncestorNext);
  assert(calls.length === beforeInput && !ariaAncestorNext.defaultPrevented,
    'ARIA 文本框祖先内不得触发翻页');
  const inputEscape = event('Escape', { tagName: 'INPUT' });
  controller.handleGlobalKeydown(inputEscape);
  assert(!calls.includes('closeReader') && !inputEscape.defaultPrevented, '输入态 Escape 不得退出阅读器');

  state.showSearchModal = true;
  controller.handleGlobalKeydown(event('Escape'));
  assert(state.showSearchModal === false && !calls.includes('closeReader'), 'Escape 应优先关闭浮层');
  modalOpen = true;
  controller.handleGlobalKeydown(event('Escape'));
  assert(calls.includes('closeTopmost') && !calls.includes('closeReader'), 'Escape 应触发弹窗状态机梯次出栈');
  assert(!calls.includes('closeActivePopover'), 'Escape 不得绕过注册表预先调用 closeActivePopover');

  // 真实契约：closeTopmost 已消费 readerComment 时，不得继续击穿 settings 或退出阅读器
  {
    const integratedState = {
      view: 'reader', readerComment: { open: true }, settings: { open: true }, isBatchMode: false,
    };
    let readerClosed = 0;
    const integrated = createKeyboardController({
      state: integratedState,
      modals: {
        closeTopmost: () => { integratedState.readerComment.open = false; return true; },
        closeReaderComment: () => { integratedState.readerComment.open = false; },
      },
      reader: {
        closeReader: () => { readerClosed += 1; return true; },
        isFullscreen: () => false,
      },
      windowObj: {},
    });
    const integratedEscape = event('Escape');
    assert(integrated.handleGlobalKeydown(integratedEscape) && readerClosed === 0
      && integratedState.readerComment.open === false && integratedState.settings.open,
      'closeTopmost 消费 readerComment 后不得击穿 settings 或退出阅读器');
  }
  modalOpen = false;
  const readerClosesBeforeDrawer = calls.filter(name => name === 'closeReader').length;
  drawerOpen = true;
  controller.handleGlobalKeydown(event('Escape'));
  assert(calls.includes('closeDrawer')
    && calls.filter(name => name === 'closeReader').length === readerClosesBeforeDrawer,
    '移动抽屉展开时 Escape 应只关闭抽屉，不得退出阅读器');
  fullscreenActive = true;
  controller.handleGlobalKeydown(event('Escape'));
  assert(calls.includes('exitFullscreen') && !calls.includes('closeReader'), '全屏态 Escape 应先退出全屏');
  fullscreenActive = false;
  controller.handleGlobalKeydown(event('Escape'));
  assert(calls.includes('closeReader'), '阅读器内 Escape 应返回书架');
  state.view = 'shelf';
  state.isBatchMode = true;
  controller.handleGlobalKeydown(event('Escape'));
  assert(calls.includes('exitBatchMode') && state.isBatchMode === false, 'Escape 应退出批量模式');
  state.view = 'reader';

  assert(controller.bind(), 'bind 应注册 keydown');
  assert(listeners.has('keydown'), 'bind 后应存在 keydown 监听');
  const beforeWindowDispatch = calls.filter(name => name === 'nextPage').length;
  listeners.get('keydown')(event('PageDown'));
  const dispatched = calls.filter(name => name === 'nextPage').length;
  assert(dispatched === beforeWindowDispatch + 1, '绑定窗口事件应自动分发');
  assert(controller.unbind(), 'unbind 应注销监听');
  assert(!listeners.has('keydown'), 'unbind 后应移除 keydown');
  listeners.get('keydown')?.(event('PageDown'));
  assert(calls.filter(name => name === 'nextPage').length === dispatched,
    '解绑后窗口事件不再自动分发');
  return true;
}
