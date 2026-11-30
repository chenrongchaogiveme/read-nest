/**
 * @module ui/reader-interaction-controller
 * @description Reader keyboard, fullscreen, auto-hide and viewport interaction lifecycle.
 */

const DEFAULT_AUTO_HIDE_DELAY = 2400;
const CHROME_SELECTOR = '[data-reader-chrome]';
const HIDDEN_CHROME_CLASS = 'is-auto-hidden';
const POINTER_EVENTS = Object.freeze(['pointermove', 'pointerdown', 'wheel', 'focusin']);

const PREV_KEYS = new Set(['ArrowLeft', 'PageUp', 'h', 'k']);
const NEXT_KEYS = new Set(['ArrowRight', 'PageDown', ' ', 'Spacebar', 'l', 'j']);
const FULLSCREEN_EVENTS = Object.freeze([
  'fullscreenchange',
  'webkitfullscreenchange',
  'mozfullscreenchange',
  'MSFullscreenChange',
]);

function isEditableTarget(target) {
  if (!target) return false;
  const tagName = String(target.tagName || '').toUpperCase();
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') return true;
  if (target.isContentEditable === true) return true;
  try {
    return Boolean(
      target.closest?.('[contenteditable]:not([contenteditable="false"])')
      || target.closest?.('[role="separator"]'),
    );
  } catch {
    return false;
  }
}

function invokeAction(actions, name) {
  const action = actions?.[name];
  if (typeof action !== 'function') return false;
  try {
    const result = action();
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (error) {
    console.error(`[reader-interaction] ${name} failed`, error);
  }
  return true;
}

/**
 * Map reader keys to injected actions. Editable controls always retain native keyboard behavior.
 *
 * @param {KeyboardEvent} event
 * @param {Object} actions
 * @returns {boolean} Whether a reader shortcut was handled.
 */
export function handleReaderKeydown(event, actions = {}) {
  if (!event || event.defaultPrevented || isEditableTarget(event.target)) return false;
  if (typeof actions.isActive === 'function' && !actions.isActive()) return false;
  if (event.altKey || event.ctrlKey || event.metaKey) return false;

  const key = event.key === 'Space' ? ' ' : String(event.key || '');
  const normalizedKey = key.length === 1 ? key.toLowerCase() : key;
  let actionName = '';

  if (PREV_KEYS.has(normalizedKey)) actionName = 'onPrev';
  else if (NEXT_KEYS.has(normalizedKey)) actionName = 'onNext';
  else if (normalizedKey === 'Escape') actionName = 'onClose';
  else if (normalizedKey === 'f') actionName = 'onToggleFullscreen';

  if (!actionName || typeof actions[actionName] !== 'function') return false;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  invokeAction(actions, actionName);
  return true;
}

function fullscreenMethods(doc) {
  const root = doc?.documentElement || {};
  return {
    element: () => doc?.fullscreenElement
      || doc?.webkitFullscreenElement
      || doc?.webkitCurrentFullScreenElement
      || doc?.mozFullScreenElement
      || doc?.msFullscreenElement
      || null,
    request: target => target?.requestFullscreen
      || target?.webkitRequestFullscreen
      || target?.webkitRequestFullScreen
      || target?.mozRequestFullScreen
      || target?.msRequestFullscreen
      || root?.requestFullscreen
      || root?.webkitRequestFullscreen
      || null,
    exit: () => doc?.exitFullscreen
      || doc?.webkitExitFullscreen
      || doc?.webkitCancelFullScreen
      || doc?.mozCancelFullScreen
      || doc?.msExitFullscreen
      || null,
    enabled: doc?.fullscreenEnabled
      ?? doc?.webkitFullscreenEnabled
      ?? doc?.mozFullScreenEnabled
      ?? doc?.msFullscreenEnabled,
  };
}

/**
 * Create a fullscreen lifecycle manager with standard and vendor-prefixed API support.
 *
 * @param {Object} [options]
 * @param {(active:boolean)=>void} [options.onChange]
 * @param {Document} [options.document]
 * @returns {{toggleFullscreen:Function,exitFullscreen:Function,isFullscreen:Function,isSupported:Function,cleanup:Function}}
 */
export function createFullscreenManager(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  const onChanged = typeof options.onChange === 'function' ? options.onChange : () => {};
  const methods = fullscreenMethods(doc);
  const boundEvents = [];
  let lastState = Boolean(methods.element());
  let disposed = false;

  function isFullscreen() {
    return Boolean(methods.element());
  }

  function isSupported() {
    return methods.enabled !== false && Boolean(methods.request() || methods.exit());
  }

  function notifyIfChanged() {
    const active = isFullscreen();
    if (active === lastState) return;
    lastState = active;
    onChanged(active);
  }

  if (doc?.addEventListener) {
    for (const eventName of FULLSCREEN_EVENTS) {
      doc.addEventListener(eventName, notifyIfChanged);
      boundEvents.push(eventName);
    }
  }

  async function toggleFullscreen(targetElement) {
    if (disposed) return false;
    try {
      if (isFullscreen()) return await exitFullscreen();
      const request = methods.request(targetElement);
      if (typeof request !== 'function') return false;
      await request.call(targetElement || doc?.documentElement);
      return true;
    } catch (error) {
      console.warn('[reader-interaction] fullscreen request failed', error);
      return false;
    }
  }

  async function exitFullscreen() {
    if (disposed) return false;
    try {
      const exit = methods.exit();
      if (typeof exit !== 'function') return false;
      await exit.call(doc);
      return false;
    } catch (error) {
      console.warn('[reader-interaction] fullscreen exit failed', error);
      return isFullscreen();
    }
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    if (doc?.removeEventListener) {
      for (const eventName of boundEvents) doc.removeEventListener(eventName, notifyIfChanged);
    }
    boundEvents.length = 0;
  }

  return { toggleFullscreen, exitFullscreen, isFullscreen, isSupported, cleanup };
}

function chromeNodes(root) {
  if (!root) return [];
  const nodes = [...(root.querySelectorAll?.(CHROME_SELECTOR) || [])];
  if (root.matches?.(CHROME_SELECTOR)) nodes.unshift(root);
  return nodes;
}

function rootIframes(root) {
  const frames = [];
  const visit = (node) => {
    if (!node) return;
    if (String(node.tagName || '').toUpperCase() === 'IFRAME') frames.push(node);
    for (const child of node.querySelectorAll?.('*') || []) {
      if (String(child.tagName || '').toUpperCase() === 'IFRAME') frames.push(child);
      if (child.shadowRoot) visit(child.shadowRoot);
    }
  };
  visit(root);
  return [...new Set(frames)];
}

/**
 * Auto-hide reader chrome after pointer inactivity while preserving interactive surfaces.
 *
 * @param {Object} options
 * @param {Function} [options.onHide]
 * @param {Function} [options.onShow]
 * @param {number} [options.delay]
 * @param {()=>boolean} [options.isSuspended]
 * @param {(size:{width:number,height:number})=>void} [options.onResize]
 * @param {Document} [options.document]
 * @param {Window} [options.window]
 * @param {Function} [options.setTimeoutFn]
 * @param {Function} [options.clearTimeoutFn]
 */
export function createAutoHideController(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  const view = options.window || doc?.defaultView || null;
  const onHide = typeof options.onHide === 'function' ? options.onHide : () => {};
  const onShow = typeof options.onShow === 'function' ? options.onShow : () => {};
  const onResize = typeof options.onResize === 'function' ? options.onResize : () => {};
  const isExternallySuspended = typeof options.isSuspended === 'function'
    ? options.isSuspended
    : () => false;
  const setTimer = options.setTimeoutFn || globalThis.setTimeout;
  const clearTimerFn = options.clearTimeoutFn || globalThis.clearTimeout;
  const delay = Number.isFinite(Number(options.delay))
    ? Math.max(0, Number(options.delay))
    : DEFAULT_AUTO_HIDE_DELAY;

  let root = null;
  let timer = 0;
  let hidden = false;
  let manuallySuspended = false;
  let disposed = false;
  let boundDoc = null;
  let boundView = null;
  let frameObserver = null;
  const frameBindings = new Map();

  function isSuspended() {
    if (manuallySuspended || isExternallySuspended()) return true;
    const active = doc?.activeElement;
    return Boolean(active && root?.contains?.(active) && active.closest?.(CHROME_SELECTOR));
  }

  function clearHideTimer() {
    if (!timer) return;
    clearTimerFn(timer);
    timer = 0;
  }

  function applyChromeState() {
    for (const node of chromeNodes(root)) {
      node.classList?.toggle(HIDDEN_CHROME_CLASS, hidden);
      node.setAttribute?.('aria-hidden', hidden ? 'true' : 'false');
      if ('inert' in node) node.inert = hidden;
    }
    root?.setAttribute?.('data-reader-chrome-hidden', hidden ? 'true' : 'false');
  }

  function show() {
    if (disposed) return;
    clearHideTimer();
    const changed = hidden;
    hidden = false;
    applyChromeState();
    if (changed) onShow();
  }

  function hide() {
    timer = 0;
    if (disposed || hidden || isSuspended()) return;
    hidden = true;
    applyChromeState();
    onHide();
  }

  function scheduleHide() {
    clearHideTimer();
    if (disposed || !root || isSuspended()) return;
    timer = setTimer(hide, delay);
  }

  function wake() {
    if (disposed || !root) return;
    show();
    scheduleHide();
  }

  function setSuspended(value) {
    manuallySuspended = Boolean(value);
    if (manuallySuspended) {
      clearHideTimer();
      show();
    } else {
      wake();
    }
  }

  function syncSuspension() {
    if (isSuspended()) {
      clearHideTimer();
      show();
    } else {
      wake();
    }
  }

  function unbindEvents() {
    frameObserver?.disconnect();
    frameObserver = null;
    for (const [frame, binding] of frameBindings) {
      frame.removeEventListener?.('load', binding.onLoad);
      unbindFrameDocument(binding);
    }
    frameBindings.clear();
    if (boundDoc) {
      boundDoc.removeEventListener('pointermove', wake);
      boundDoc.removeEventListener('pointerdown', wake);
      boundDoc.removeEventListener('wheel', wake);
      boundDoc.removeEventListener('focusin', wake);
    }
    if (boundView) boundView.removeEventListener('resize', handleResize);
    boundDoc = null;
    boundView = null;
  }

  function unbindFrameDocument(binding) {
    if (!binding?.doc) return;
    for (const eventName of POINTER_EVENTS) {
      binding.doc.removeEventListener?.(eventName, wake);
    }
    binding.doc = null;
  }

  function bindFrameDocument(frame, binding) {
    let frameDoc = null;
    try {
      frameDoc = frame.contentDocument || frame.contentWindow?.document || null;
    } catch {
      return;
    }
    if (!frameDoc || binding.doc === frameDoc) return;
    unbindFrameDocument(binding);
    binding.doc = frameDoc;
    for (const eventName of POINTER_EVENTS) {
      frameDoc.addEventListener?.(eventName, wake, { passive: true });
    }
  }

  function syncFrameBindings() {
    if (!root) return;
    const frames = rootIframes(root);
    const activeFrames = new Set(frames);
    for (const [frame, binding] of frameBindings) {
      if (activeFrames.has(frame)) continue;
      frame.removeEventListener?.('load', binding.onLoad);
      unbindFrameDocument(binding);
      frameBindings.delete(frame);
    }
    for (const frame of frames) {
      let binding = frameBindings.get(frame);
      if (!binding) {
        binding = { doc: null, onLoad: () => bindFrameDocument(frame, binding) };
        frame.addEventListener?.('load', binding.onLoad);
        frameBindings.set(frame, binding);
      }
      bindFrameDocument(frame, binding);
    }
  }

  function observeFrameMutations() {
    const Observer = view?.MutationObserver || globalThis.MutationObserver;
    if (!Observer || !root) return;
    // 生产根节点可能是 Document，也可能是 Element；测试桩/卸载竞态下则不是 Node。
    // 浏览器 MutationObserver 对非 Node 会同步抛错，必须在构造监听前收口。
    const isDocument = root.nodeType === 9 && typeof root.documentElement?.querySelectorAll === 'function';
    const observeTarget = isDocument ? root.documentElement : root;
    if (!observeTarget || observeTarget.nodeType !== 1) return;
    frameObserver = new Observer(syncFrameBindings);
    frameObserver.observe(observeTarget, { childList: true, subtree: true });
  }

  function handleResize(event = {}) {
    wake();
    onResize({
      width: Number(event.width) || Number(view?.innerWidth) || 0,
      height: Number(event.height) || Number(view?.innerHeight) || 0,
    });
  }

  function bind(nextRoot) {
    clearHideTimer();
    unbindEvents();
    root = nextRoot || null;
    hidden = false;
    applyChromeState();
    if (!root) return;

    boundDoc = doc;
    boundView = view;
    boundDoc?.addEventListener?.('pointermove', wake, { passive: true });
    boundDoc?.addEventListener?.('pointerdown', wake, { passive: true });
    boundDoc?.addEventListener?.('wheel', wake, { passive: true });
    boundDoc?.addEventListener?.('focusin', wake, { passive: true });
    boundView?.addEventListener?.('resize', handleResize, { passive: true });
    syncFrameBindings();
    observeFrameMutations();
    wake();
  }

  function cleanup() {
    if (disposed) return;
    clearHideTimer();
    unbindEvents();
    for (const node of chromeNodes(root)) {
      node.classList?.remove(HIDDEN_CHROME_CLASS);
      node.setAttribute?.('aria-hidden', 'false');
      if ('inert' in node) node.inert = false;
    }
    root?.removeAttribute?.('data-reader-chrome-hidden');
    hidden = false;
    root = null;
    disposed = true;
  }

  return { bind, wake, setSuspended, syncSuspension, isHidden: () => hidden, cleanup };
}

/**
 * Pure in-memory regression checks for keyboard, fullscreen and auto-hide behavior.
 *
 * @returns {Promise<boolean>}
 */
export async function __testReaderInteractionSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reader-interaction] ${message}`);
  };

  let prevCount = 0;
  let prevented = 0;
  const inputEvent = {
    key: 'ArrowLeft',
    target: { tagName: 'INPUT' },
    preventDefault: () => { prevented += 1; },
  };
  assert(!handleReaderKeydown(inputEvent, { onPrev: () => { prevCount += 1; } }),
    'input controls must bypass reader shortcuts');
  assert(prevCount === 0 && prevented === 0, 'input controls must retain native behavior');

  const editableEvent = {
    key: 'ArrowRight',
    target: { isContentEditable: true },
    preventDefault: () => { prevented += 1; },
  };
  assert(!handleReaderKeydown(editableEvent, { onNext: () => {} }),
    'contenteditable nodes must bypass reader shortcuts');

  const separatorEvent = {
    key: 'ArrowRight',
    target: { tagName: 'DIV', closest: () => ({}) },
    preventDefault: () => { prevented += 1; },
  };
  assert(!handleReaderKeydown(separatorEvent, { onNext: () => {} }),
    'split separators must retain their local arrow-key behavior');

  const pageEvent = {
    key: 'PageUp',
    target: { tagName: 'BODY' },
    preventDefault: () => { prevented += 1; },
  };
  assert(handleReaderKeydown(pageEvent, { onPrev: () => { prevCount += 1; } }),
    'reader page keys must be handled');
  assert(prevCount === 1 && prevented === 1, 'handled reader keys must invoke once and prevent default');

  const listeners = new Map();
  let exits = 0;
  const fakeDocument = {
    documentElement: {},
    fullscreenElement: null,
    webkitFullscreenElement: null,
    webkitFullscreenEnabled: true,
    exitFullscreen() { exits += 1; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const fakeElement = {
    requestFullscreen() {
      fakeDocument.fullscreenElement = fakeElement;
    },
  };
  const changes = [];
  const fullscreen = createFullscreenManager({
    document: fakeDocument,
    onChange: active => changes.push(active),
  });
  assert(fullscreen.isSupported(), 'standard fullscreen API must be detected');
  assert(['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']
    .every(type => listeners.has(type)), 'all standard and vendor fullscreen events must be bound');
  assert(await fullscreen.toggleFullscreen(fakeElement), 'fullscreen request should resolve true');
  listeners.get('fullscreenchange')?.();
  assert(fullscreen.isFullscreen() && changes.at(-1) === true, 'fullscreen change must notify once');
  assert((await fullscreen.exitFullscreen()) === false && exits === 1, 'fullscreen exit API must be used');
  fullscreen.cleanup();
  assert(listeners.size === 0, 'fullscreen listeners must be removable');

  const vendorDocument = {
    documentElement: { webkitRequestFullscreen() {} },
    webkitFullscreenElement: null,
    webkitFullscreenEnabled: true,
    webkitExitFullscreen() {},
    addEventListener() {},
    removeEventListener() {},
  };
  const vendorFullscreen = createFullscreenManager({ document: vendorDocument });
  assert(vendorFullscreen.isSupported(), 'vendor-prefixed fullscreen API must be detected');
  vendorFullscreen.cleanup();

  let nextTimer = 1;
  let suspended = true;
  const timers = new Map();
  const fakeTimers = {
    set(fn) {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clear(id) { timers.delete(id); },
  };
  const chrome = {
    classList: {
      values: new Set(),
      toggle(name, active) { active ? this.values.add(name) : this.values.delete(name); },
      remove(name) { this.values.delete(name); },
    },
    setAttribute() {},
    removeAttribute() {},
    inert: false,
  };
  let framePointerListeners = 0;
  const frameDocument = {
    addEventListener(type) {
      if (POINTER_EVENTS.includes(type)) framePointerListeners += 1;
    },
    removeEventListener(type) {
      if (POINTER_EVENTS.includes(type)) framePointerListeners -= 1;
    },
  };
  const frame = {
    tagName: 'IFRAME',
    contentDocument: frameDocument,
    addEventListener() {},
    removeEventListener() {},
  };
  const autoRoot = {
    querySelectorAll: selector => selector === '*' ? [frame] : [chrome],
    contains: () => false,
    setAttribute() {},
    removeAttribute() {},
  };
  const autoDoc = {
    activeElement: null,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const autoHide = createAutoHideController({
    document: autoDoc,
    window: autoDoc,
    isSuspended: () => suspended,
    setTimeoutFn: fakeTimers.set,
    clearTimeoutFn: fakeTimers.clear,
  });
  autoHide.bind(autoRoot);
  assert(framePointerListeners === POINTER_EVENTS.length,
    'same-origin content frames must wake reader auto-hide');
  autoHide.wake();
  assert(timers.size === 0, 'suspended auto-hide must not schedule a timer');
  suspended = false;
  autoHide.wake();
  autoHide.wake();
  assert(timers.size === 1, 'auto-hide wake calls must debounce to one timer');
  suspended = true;
  autoHide.syncSuspension();
  assert(timers.size === 0 && !autoHide.isHidden(), 'suspension must cancel the pending hide');
  suspended = false;
  autoHide.syncSuspension();
  const [timerId, hide] = timers.entries().next().value;
  timers.delete(timerId);
  hide();
  assert(autoHide.isHidden() && chrome.classList.values.has(HIDDEN_CHROME_CLASS),
    'inactive reader chrome must enter the hidden state');
  autoHide.cleanup();
  assert(!chrome.classList.values.has(HIDDEN_CHROME_CLASS), 'cleanup must restore chrome state');
  assert(framePointerListeners === 0, 'cleanup must unbind content-frame interactions');

  return true;
}
