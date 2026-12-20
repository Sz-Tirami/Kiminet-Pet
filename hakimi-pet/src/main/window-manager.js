'use strict';

/**
 * Hakimi 桌宠 · 窗口管理器
 *
 * 负责：无边框全透明置顶窗口、坐标恢复与多屏回正、显示器变化回正、
 * 鼠标穿透状态去重、主进程光标轮询拖拽（drag-controller）、第二实例置前+ping、
 * 状态请求/上报、快捷键退出、坐标保存、自检调试信息。
 *
 * 注意：本模块绝不调用窗口最大化；窗口以 320x380 固定透明尺寸显示。
 */

const path = require('path');
const { BrowserWindow, screen, app } = require('electron');

const { CHANNELS } = require('../shared/ipc.js');
const states = require('../shared/states.js');
const geometry = require('../shared/geometry.js');
const { createDragController } = require('./drag-controller.js');
const shortcuts = require('./shortcuts.js');

const RENDERER_URL = 'hakimi://pet/renderer/index.html';
const WINDOW_TITLE = 'Kiminet Pet';
const READY_TIMEOUT_MS = 10000;
const FALLBACK_SHOW_DELAY_MS = 1200;
const PENDING_PING_DELAY_MS = 120;

const DISPLAY_EVENTS = ['display-removed', 'display-added', 'display-metrics-changed'];
const SCALE_MIN = 0.5;
const SCALE_MAX = 1.5;
const SCALE_DEFAULT = 0.75;

/** 归一化缩放比例（0.5~1.5，两位小数）；非法返回 null。 */
function normalizeWindowScale(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const clamped = Math.min(SCALE_MAX, Math.max(SCALE_MIN, value));
  return Math.round(clamped * 100) / 100;
}

/** 以默认 320x380 为 100%，按比例计算实际窗口尺寸（四舍五入到整数像素）。 */
function computeScaledSize(base, scale) {
  const w = Math.max(1, Math.round(base.width * scale));
  const h = Math.max(1, Math.round(base.height * scale));
  return { width: w, height: h };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {{app?: object, settingsStore: object, skinLoader?: object, isDev?: boolean, isSelfTest?: boolean}} options
 */
function createWindowManager(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const appRef = opts.app || app;
  const settingsStore = opts.settingsStore;
  const skinLoader = opts.skinLoader || null;
  const isDev = !!opts.isDev;
  const isSelfTest = !!opts.isSelfTest;
  const isolateMouse = !!opts.isolateMouse;
  const isLinuxWayland =
    typeof opts.isLinuxWayland === 'boolean'
      ? opts.isLinuxWayland
      : process.platform === 'linux' && Boolean(process.env.WAYLAND_DISPLAY);
  const compactWindow =
    typeof opts.compactWindow === 'boolean' ? opts.compactWindow : isLinuxWayland && !isSelfTest;

  if (!settingsStore) throw new TypeError('createWindowManager: settingsStore 必填');

  /** 构造窗口时传入的 webPreferences（用于 getDebugInfo 回退） */
  const preloadPath = path.join(__dirname, '..', 'preload', 'preload.js');
  const baseWebPreferences = {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    spellcheck: false,
    backgroundThrottling: false,
  };

  let win = null;
  let shown = false;
  let dragging = false;
  let dragController = null;
  let ignoreMouse = true;
  let ignoreSetCalls = 0;
  let clickThroughMode = false;
  let frozenCursor = null;
  let secondInstanceCount = 0;
  let pendingPing = false;
  let pendingPingTimer = null;
  let currentState = states.DEFAULT_STATE;
  let lastWindowPosition = null;
  let lastSavedPosition = null;
  /** 固定窗口尺寸（配置基准尺寸 × 当前缩放）；移动窗口时始终以它 setBounds，避免 150% DPI 下 setPosition 让窗口越拖越大 */
  let windowSize = null;
  /** 当前缩放比例（0.5~1.5，默认 1.0） */
  let currentScale = SCALE_DEFAULT;

  let readyResolve = null;
  let readyPromise = null;
  let readyTimeoutTimer = null;
  let fallbackShowTimer = null;
  let loadFailureHandled = false;
  let cursorWatchTimer = null;
  let lastCursorProbe = null;

  let displayListenersAttached = false;
  let displayHandlers = [];
  let disposed = false;

  // ---------------------------------------------------------------- 基础工具

  function getWindow() {
    if (win && !win.isDestroyed()) return win;
    return null;
  }

  // ------------------------------------------------------------ 显隐 / 置顶 / 聚焦

  /** 当前配置是否要求窗口置顶（用户可在托盘点选，持久化到 data/settings.json）。 */
  function isAlwaysOnTopEnabled() {
    try {
      const s = settingsStore.getSettings();
      return !s || !s.window || s.window.alwaysOnTop !== false;
    } catch (err) {
      return true;
    }
  }

  /** 将置顶偏好应用到窗口（true → screen-saver 级置顶；false → 取消置顶）。 */
  function applyAlwaysOnTop(enabled) {
    const on = enabled !== false;
    const w = getWindow();
    if (!w) return on;
    try {
      if (on) {
        w.setAlwaysOnTop(true, 'screen-saver');
      } else {
        w.setAlwaysOnTop(false);
      }
    } catch (err) {
      console.warn(`[Hakimi] 设置窗口置顶失败：${err && err.message ? err.message : err}`);
    }
    return on;
  }

  /**
   * 切换窗口置顶并立即生效（持久化由调用方 / settingsStore 完成）。
   * @param {boolean} [enabled] 缺省时读取当前配置
   */
  function setAlwaysOnTop(enabled) {
    const on = typeof enabled === 'boolean' ? enabled : isAlwaysOnTopEnabled();
    const applied = applyAlwaysOnTop(on);
    return { alwaysOnTop: on, applied };
  }

  function isPetVisible() {
    const w = getWindow();
    if (!w) return false;
    try {
      return !!w.isVisible();
    } catch (err) {
      return false;
    }
  }

  /** 隐藏桌宠（托盘“隐藏桌宠” / 免打扰隐身）：仅隐藏窗口，不销毁，不退出；若尚未首次显示则抑制自动弹出。 */
  let suppressAutoShow = false;

  function hidePet() {
    suppressAutoShow = true;
    const w = getWindow();
    if (!w) return { visible: false, changed: false };
    let changed = false;
    try {
      if (w.isVisible()) {
        w.hide();
        changed = true;
      }
      stopCursorWatch();
    } catch (err) {
      console.warn(`[Hakimi] 隐藏桌宠失败：${err && err.message ? err.message : err}`);
    }
    return { visible: false, changed };
  }

  /** 显示桌宠并置前（不抢键盘焦点）。 */
  function showPet() {
    suppressAutoShow = false;
    const w = getWindow();
    if (!w) return { visible: false, changed: false };
    if (!shown) {
      // 尚未完成首次 ready-to-show：解除抑制后等 showWindow 正常走首次显示
      return { visible: false, changed: false };
    }
    let changed = false;
    try {
      if (!w.isVisible()) {
        w.showInactive();
        changed = true;
      }
      applyAlwaysOnTop(isAlwaysOnTopEnabled());
      if (typeof w.moveTop === 'function') w.moveTop();
      applyIgnoreToWindow(ignoreMouse, false);
      startCursorWatch();
    } catch (err) {
      console.warn(`[Hakimi] 显示桌宠失败：${err && err.message ? err.message : err}`);
    }
    return { visible: isPetVisible(), changed };
  }

  /** 显示 / 隐藏切换（托盘菜单项）。 */
  function togglePetVisibility() {
    if (isPetVisible()) return hidePet();
    return showPet();
  }

  /** 快速显示并置前（托盘左键单击/双击）。 */
  function bringToFront() {
    const w = getWindow();
    if (!w) return false;
    if (!shown) return false;
    try {
      showPet();
      if (typeof w.moveTop === 'function') w.moveTop();
      return true;
    } catch (err) {
      console.warn(`[Hakimi] 置前桌宠失败：${err && err.message ? err.message : err}`);
      return false;
    }
  }

  /** 让桌宠窗口获得键盘焦点（聊天输入框打开时调用，保证可直接打字）。 */
  function focusWindow() {
    const w = getWindow();
    if (!w) return false;
    if (!shown) return false;
    try {
      if (!w.isVisible()) showPet();
      w.show();
      w.focus();
      return true;
    } catch (err) {
      console.warn(`[Hakimi] 聚焦桌宠窗口失败：${err && err.message ? err.message : err}`);
      return false;
    }
  }

  /** 配置基准尺寸（320x380，未缩放）。 */
  function baseWindowSize() {
    try {
      const s = settingsStore.getSettings();
      if (s && s.window && Number(s.window.width) > 0 && Number(s.window.height) > 0) {
        return { width: Number(s.window.width), height: Number(s.window.height) };
      }
    } catch (err) {
      // 使用兜底
    }
    return { width: 320, height: 380 };
  }

  function readStoredScale() {
    if (typeof settingsStore.getScale === 'function') {
      try {
        const v = normalizeWindowScale(settingsStore.getScale());
        if (v !== null) return v;
      } catch (err) {
        // 兜底
      }
    }
    return SCALE_DEFAULT;
  }

  function computeTargetSize(base, scale) {
    const scaled = computeScaledSize(base, scale);
    if (!compactWindow) return scaled;
    return {
      width: Math.max(160, Math.round(scaled.width * 0.85)),
      height: Math.max(190, Math.round(scaled.height * 0.84)),
    };
  }

  /** 当前窗口应保持的尺寸（已含缩放；窗口未创建时回落配置 × 缩放）。 */
  function targetWindowSize() {
    if (windowSize) return { width: windowSize.width, height: windowSize.height };
    const w = getWindow();
    if (w) {
      try {
        const [width, height] = w.getSize();
        if (width > 0 && height > 0) return { width, height };
      } catch (err) {
        // fall through
      }
    }
    const base = baseWindowSize();
    return computeTargetSize(base, currentScale);
  }

  /** 当前缩放比例。 */
  function getScale() {
    return currentScale;
  }

  /**
   * 应用桌宠缩放比例（0.5~1.5）：同步更新 windowSize → 按固定尺寸 setBounds 并夹紧到可见工作区，
   * 避免拖拽时尺寸回弹，也保证放大后窗口不跑出屏幕工作区。持久化由调用方（petControls）负责。
   * @param {number} scale
   */
  function setScale(scale) {
    const normalized = normalizeWindowScale(scale);
    if (normalized === null) {
      return { ok: false, error: 'invalid-scale', scale: currentScale };
    }
    currentScale = normalized;
    const base = baseWindowSize();
    const newSize = computeTargetSize(base, normalized);
    windowSize = { width: newSize.width, height: newSize.height };
    const w = getWindow();
    if (!w) {
      return { ok: true, scale: normalized, size: newSize, x: null, y: null };
    }
    try {
      const rawPos = getWindowPosition() || lastWindowPosition || { x: 0, y: 0 };
      const displays = screen.getAllDisplays();
      const ensured = geometry.ensureWindowVisible(rawPos, newSize, displays);
      w.setBounds(
        { x: ensured.x, y: ensured.y, width: newSize.width, height: newSize.height },
        false
      );
      lastWindowPosition = { x: ensured.x, y: ensured.y };
      if (ensured.x !== rawPos.x || ensured.y !== rawPos.y) {
        const saved = settingsStore.saveWindowPosition({ x: ensured.x, y: ensured.y });
        if (saved) lastSavedPosition = saved;
      }
      if (dragController) {
        try {
          if (typeof dragController.refreshCache === 'function') dragController.refreshCache();
        } catch (err) {
          // ignore
        }
      }
      return { ok: true, scale: normalized, size: newSize, x: ensured.x, y: ensured.y };
    } catch (err) {
      console.warn(`[Hakimi] 应用桌宠大小失败：${err && err.message ? err.message : err}`);
      return { ok: false, error: err && err.message ? err.message : 'scale-failed', scale: normalized, size: newSize };
    }
  }

  /**
   * 移动窗口到 (x,y)。
   * Windows 150% DPI 下 `setPosition` 会让透明窗尺寸在多次调用后逐渐膨胀（320x380 → 380x440 …），
   * 因此统一用「固定尺寸 setBounds」移动，保证内容区始终等于配置尺寸。
   */
  function moveWindowTo(x, y) {
    const nx = Math.round(Number(x) || 0);
    const ny = Math.round(Number(y) || 0);
    const w = getWindow();
    lastWindowPosition = { x: nx, y: ny };
    if (!w) return { x: nx, y: ny };
    const size = targetWindowSize();
    w.setBounds({ x: nx, y: ny, width: size.width, height: size.height }, false);
    return { x: nx, y: ny };
  }

  function getWindowPosition() {
    const w = getWindow();
    if (w) {
      try {
        const [x, y] = w.getPosition();
        return { x: Math.round(x), y: Math.round(y) };
      } catch (err) {
        // 回退到最后已知位置
      }
    }
    return lastWindowPosition ? { x: lastWindowPosition.x, y: lastWindowPosition.y } : null;
  }

  function resolveReady(value) {
    if (readyTimeoutTimer) {
      clearTimeout(readyTimeoutTimer);
      readyTimeoutTimer = null;
    }
    if (readyResolve) {
      const resolve = readyResolve;
      readyResolve = null;
      resolve(value);
    }
  }

  function isReady() {
    return shown && !!getWindow();
  }

  function whenReady() {
    if (readyPromise) return readyPromise;
    return Promise.resolve(isReady());
  }

  function clearTimers() {
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
    if (pendingPingTimer) {
      clearTimeout(pendingPingTimer);
      pendingPingTimer = null;
    }
    stopCursorWatch();
  }

  // ------------------------------------------------- 真实光标探测（穿透态下恢复悬停响应）

  /**
   * Windows 上 setIgnoreMouseEvents(true,{forward:true}) 的转发在部分环境/Electron 版本下不可靠
   * （实测真实鼠标移入穿透窗时渲染层收不到 forwarded mousemove）。这里在主进程用
   * screen.getCursorScreenPoint() 低频轮询光标；当窗口处于穿透态（ignoreMouse=true）且光标位于
   * 窗口内容区内时，用 webContents.sendInputEvent 把光标坐标作为 mouseMove 投递给渲染层，
   * 渲染层据此做命中测试并决定是否 setIgnoreMouseEvents(false)。这样「移入本体恢复响应」不依赖
   * OS 转发；forward:true 仍保留，作为额外通道。隔离测试模式下禁用本探测，避免真实光标干扰合成输入。
   */
  function stopCursorWatch() {
    if (cursorWatchTimer) {
      clearInterval(cursorWatchTimer);
      cursorWatchTimer = null;
    }
    lastCursorProbe = null;
  }

  function cursorWatchTick() {
    if (disposed || isolateMouse || dragging || !shown || ignoreMouse === false) return;
    const w = getWindow();
    if (!w || !w.webContents || w.webContents.isDestroyed()) return;
    let cursor;
    let content;
    try {
      cursor = screen.getCursorScreenPoint();
      content = w.getContentBounds();
    } catch (err) {
      return;
    }
    const x = cursor.x - content.x;
    const y = cursor.y - content.y;
    if (x < 0 || y < 0 || x >= content.width || y >= content.height) {
      lastCursorProbe = null;
      return;
    }
    const now = Date.now();
    if (lastCursorProbe && lastCursorProbe.x === x && lastCursorProbe.y === y && now - lastCursorProbe.at < 250) {
      return;
    }
    lastCursorProbe = { x, y, at: now };
    try {
      w.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
    } catch (err) {
      // ignore
    }
  }

  function startCursorWatch() {
    if (isolateMouse || isLinuxWayland || cursorWatchTimer) return;
    cursorWatchTimer = setInterval(cursorWatchTick, 33);
    if (cursorWatchTimer && typeof cursorWatchTimer.unref === 'function') cursorWatchTimer.unref();
  }

  // -------------------------------------------------------- 鼠标穿透（去重计数）

  function applyIgnoreToWindow(ignore, countCall) {
    const w = getWindow();
    if (!w) return false;
    if (isolateMouse) {
      // 合成输入自检模式：只维护主进程状态与调用计数，不真实切换 OS 穿透（避免真实光标事件干扰断言）
      if (countCall) ignoreSetCalls += 1;
      return true;
    }
    try {
      if (isLinuxWayland) {
        if (clickThroughMode) w.setIgnoreMouseEvents(true, { forward: false });
        else w.setIgnoreMouseEvents(false);
      } else {
        if (ignore) w.setIgnoreMouseEvents(true, { forward: true });
        else w.setIgnoreMouseEvents(false);
      }
      if (countCall) ignoreSetCalls += 1;
      return true;
    } catch (err) {
      console.warn(`[Hakimi] 设置鼠标穿透失败：${err && err.message ? err.message : err}`);
      return false;
    }
  }

  /**
   * 设置鼠标穿透：类型校验（非布尔按 true）→ 与当前状态去重 → 仅在变化时真正调用。
   * @param {boolean} ignore
   * @returns {{ignore: boolean, changed: boolean}}
   */
  function setIgnoreMouse(ignore) {
    const desired = typeof ignore === 'boolean' ? ignore : true;
    if (desired === ignoreMouse) {
      return { ignore: ignoreMouse, changed: false };
    }
    if (isLinuxWayland && !isolateMouse) {
      // Wayland 下不支持 forward:true，普通悬停不切换 OS 穿透，避免窗口被锁死在 1x1 区域
      const targetIgnore = clickThroughMode;
      if (targetIgnore === ignoreMouse) {
        return { ignore: ignoreMouse, changed: false };
      }
      ignoreMouse = targetIgnore;
      applyIgnoreToWindow(targetIgnore, true);
      return { ignore: ignoreMouse, changed: true };
    }
    ignoreMouse = desired;
    applyIgnoreToWindow(desired, true);
    return { ignore: ignoreMouse, changed: true };
  }

  /** 切换显式鼠标穿透模式（主要供 Linux Wayland 托盘 / SIGUSR1 使用）。 */
  function setClickThrough(enabled) {
    const next = typeof enabled === 'boolean' ? enabled : !clickThroughMode;
    const changed = next !== clickThroughMode;
    clickThroughMode = next;
    ignoreMouse = isLinuxWayland ? next : ignoreMouse;
    if (!isolateMouse) {
      const w = getWindow();
      if (w) {
        try {
          if (next) w.setIgnoreMouseEvents(true, { forward: false });
          else w.setIgnoreMouseEvents(false);
          ignoreSetCalls += 1;
        } catch (err) {
          console.warn(`[Hakimi] 切换穿透模式失败：${err && err.message ? err.message : err}`);
        }
      }
    }
    return { ok: true, clickThrough: clickThroughMode, changed };
  }

  function isClickThrough() {
    return !!clickThroughMode;
  }

  // ------------------------------------------------------ 坐标夹紧 / 显示器回正

  /**
   * 将当前窗口夹紧回可见工作区（不改拖拽状态）；可选保存。
   * @param {{save?: boolean}} [options]
   */
  function reclampWindow(options) {
    const o = options || {};
    const w = getWindow();
    if (!w) return null;
    try {
      const displays = screen.getAllDisplays();
      const [width, height] = w.getSize();
      const [x, y] = w.getPosition();
      const ensured = geometry.ensureWindowVisible({ x, y }, { width, height }, displays);
      let moved = false;
      if (ensured.x !== x || ensured.y !== y) {
        moveWindowTo(ensured.x, ensured.y);
        moved = true;
      }
      lastWindowPosition = { x: ensured.x, y: ensured.y };
      if (o.save) {
        const saved = settingsStore.saveWindowPosition({ x: ensured.x, y: ensured.y });
        if (saved) lastSavedPosition = saved;
      }
      return { x: ensured.x, y: ensured.y, displayId: ensured.displayId, moved };
    } catch (err) {
      console.warn(`[Hakimi] 窗口回正失败：${err && err.message ? err.message : err}`);
      return null;
    }
  }

  function handleDisplayChange() {
    if (disposed) return;
    const w = getWindow();
    if (!w) return;
    if (dragging) {
      // 拖拽中由 drag-controller 按光标所在显示器夹紧；显示器拓扑变化只刷新其缓存（不逐帧枚举显示器）
      if (dragController && typeof dragController.refreshCache === 'function') {
        try {
          dragController.refreshCache();
        } catch (err) {
          // ignore
        }
      }
      return;
    }
    const result = reclampWindow({ save: true });
    if (result && result.moved) {
      console.log(`[Hakimi] 显示器变化：窗口已回正到 (${result.x}, ${result.y})`);
    }
  }

  function attachDisplayListeners() {
    if (displayListenersAttached) return;
    displayListenersAttached = true;
    for (const eventName of DISPLAY_EVENTS) {
      const handler = () => handleDisplayChange();
      displayHandlers.push({ eventName, handler });
      try {
        screen.on(eventName, handler);
      } catch (err) {
        // ignore
      }
    }
  }

  function detachDisplayListeners() {
    if (!displayListenersAttached) return;
    displayListenersAttached = false;
    for (const { eventName, handler } of displayHandlers) {
      try {
        screen.removeListener(eventName, handler);
      } catch (err) {
        // ignore
      }
    }
    displayHandlers = [];
  }

  // ---------------------------------------------------------------- 第二实例

  function sendPingNow() {
    const w = getWindow();
    if (!w || !w.webContents || w.webContents.isDestroyed()) {
      pendingPing = true;
      return false;
    }
    try {
      w.webContents.send(CHANNELS.ping, { source: 'second-instance' });
      return true;
    } catch (err) {
      pendingPing = true;
      return false;
    }
  }

  function schedulePendingPing() {
    if (!pendingPing || pendingPingTimer) return;
    pendingPingTimer = setTimeout(() => {
      pendingPingTimer = null;
      if (!pendingPing) return;
      const w = getWindow();
      if (!w || !w.webContents || w.webContents.isDestroyed() || w.webContents.isLoading()) {
        // 仍在加载：等 did-finish-load 再次调度
        return;
      }
      pendingPing = false;
      sendPingNow();
    }, PENDING_PING_DELAY_MS);
  }

  /**
   * 第二实例：置前 + 发送 pet:ping；绝不创建第二个窗口。
   */
  function handleSecondInstance() {
    secondInstanceCount += 1;
    const w = getWindow();
    if (!w) {
      pendingPing = true;
      return { handled: false, secondInstanceCount };
    }
    try {
      if (shown) {
        showPet();
        if (typeof w.showInactive === 'function') w.showInactive();
        if (typeof w.moveTop === 'function') w.moveTop();
      } else {
        pendingPing = true;
      }
    } catch (err) {
      console.warn(`[Hakimi] 第二实例置前失败：${err && err.message ? err.message : err}`);
    }
    let sentNow = false;
    if (w.webContents && !w.webContents.isDestroyed() && !w.webContents.isLoading()) {
      sentNow = sendPingNow();
    }
    if (!sentNow) {
      pendingPing = true;
      schedulePendingPing();
    }
    return { handled: true, secondInstanceCount };
  }

  // ---------------------------------------------------------------- 拖拽

  function stopDragTracking() {
    if (dragController) {
      try {
        dragController.stop();
      } catch (err) {
        // ignore
      }
      dragController = null;
    }
    dragging = false;
  }

  /**
   * 开始拖拽（幂等）：记录光标-窗口偏移并启动 16ms 光标轮询；返回当前窗口位置。
   * @returns {{x: number, y: number}}
   */
  function startDrag() {
    const w = getWindow();
    if (!w) return getWindowPosition() || { x: 0, y: 0 };
    if (isLinuxWayland && !isolateMouse) {
      // Wayland 客户端无法读取全局光标坐标或通过 setBounds 移动窗口；请使用合成器快捷键拖动（如 niri Mod+左键）
      return getWindowPosition() || { x: 0, y: 0 };
    }
    if (dragging && dragController && dragController.isActive()) {
      return dragController.getLastPosition() || getWindowPosition() || { x: 0, y: 0 };
    }
    const settings = settingsStore.getSettings();
    dragging = true;
    if (isolateMouse) {
      // 冻结拖拽光标：真实光标移动不会带动窗口，保证自检中拖拽阈值/保存断言稳定
      try {
        frozenCursor = screen.getCursorScreenPoint();
      } catch (err) {
        frozenCursor = { x: 0, y: 0 };
      }
    }
    const controller = createDragController({
      getCursor: () => (isolateMouse && frozenCursor ? frozenCursor : screen.getCursorScreenPoint()),
      getPosition: () => {
        const cur = getWindow();
        if (!cur) return lastWindowPosition || { x: 0, y: 0 };
        const [x, y] = cur.getPosition();
        return { x, y };
      },
      setPosition: (pos) => {
        const cur = getWindow();
        if (!cur) throw new Error('window-unavailable');
        moveWindowTo(pos.x, pos.y);
      },
      getDisplays: () => screen.getAllDisplays(),
      getSize: () => {
        return targetWindowSize();
      },
      intervalMs: settings.window.dragIntervalMs,
    });
    dragController = controller;
    const started = controller.start();
    return started || getWindowPosition() || { x: 0, y: 0 };
  }

  /**
   * 结束拖拽（幂等）：停止轮询 → 最终位置夹紧 → 保存坐标 → 返回最终位置。
   * @returns {{x: number, y: number}}
   */
  function endDrag() {
    const w = getWindow();
    let finalPos = null;
    if (dragController) {
      let stopped = null;
      try {
        stopped = dragController.stop();
      } catch (err) {
        stopped = null;
      }
      dragController = null;
      if (stopped) finalPos = { x: Math.round(stopped.x), y: Math.round(stopped.y) };
    }
    dragging = false;

    if (!w) {
      const pos = finalPos || getWindowPosition();
      if (pos) {
        const saved = settingsStore.saveWindowPosition(pos);
        if (saved) lastSavedPosition = saved;
        return { x: pos.x, y: pos.y };
      }
      return { x: 0, y: 0 };
    }

    try {
      if (!finalPos) {
        const [x, y] = w.getPosition();
        finalPos = { x: Math.round(x), y: Math.round(y) };
      }
      const [width, height] = w.getSize();
      const displays = screen.getAllDisplays();
      const ensured = geometry.ensureWindowVisible(finalPos, { width, height }, displays);
      if (ensured.x !== finalPos.x || ensured.y !== finalPos.y) {
        moveWindowTo(ensured.x, ensured.y);
        finalPos = { x: ensured.x, y: ensured.y };
      }
      lastWindowPosition = { x: finalPos.x, y: finalPos.y };
      const saved = settingsStore.saveWindowPosition(finalPos);
      if (saved) lastSavedPosition = saved;
      return { x: finalPos.x, y: finalPos.y };
    } catch (err) {
      console.warn(`[Hakimi] 结束拖拽失败：${err && err.message ? err.message : err}`);
      if (finalPos) {
        const saved = settingsStore.saveWindowPosition(finalPos);
        if (saved) lastSavedPosition = saved;
      }
      return finalPos || { x: 0, y: 0 };
    }
  }

  // ------------------------------------------------------------ 状态 / 保存 / 退出

  /**
   * 请求渲染层切换到指定状态（主进程 → 渲染层 pet:set-state）。
   * @returns {string} 归一化后的状态
   */
  function requestState(state) {
    const normalized = states.normalizeState(state);
    currentState = normalized;
    const w = getWindow();
    if (w && w.webContents && !w.webContents.isDestroyed()) {
      try {
        w.webContents.send(CHANNELS.setState, { state: normalized, source: 'main' });
      } catch (err) {
        console.warn(`[Hakimi] 发送状态切换失败：${err && err.message ? err.message : err}`);
      }
    }
    return normalized;
  }

  /**
   * 记录渲染层上报的状态（pet:report-state）；非法状态归一化为 idle。
   * @returns {string} 归一化后的状态
   */
  function reportState(state) {
    const normalized = states.normalizeState(state);
    currentState = normalized;
    return normalized;
  }

  function getCurrentState() {
    return currentState;
  }

  /**
   * 保存当前窗口坐标到 data/window-state.json。
   * 窗口已销毁时不再写盘（由 close / dragEnd / 显示器回正时已保存），返回最近一次保存结果。
   */
  function saveCurrentPosition() {
    const w = getWindow();
    if (!w) return lastSavedPosition;
    try {
      const [x, y] = w.getPosition();
      const pos = { x: Math.round(x), y: Math.round(y) };
      lastWindowPosition = pos;
      const saved = settingsStore.saveWindowPosition(pos);
      if (saved) lastSavedPosition = saved;
      return saved;
    } catch (err) {
      console.warn(`[Hakimi] 保存当前位置失败：${err && err.message ? err.message : err}`);
      return null;
    }
  }

  /** pet:quit 使用：保存坐标后正常退出（触发 before-quit / will-quit 清理）。 */
  function quitSafely() {
    stopDragTracking();
    try {
      saveCurrentPosition();
    } catch (err) {
      // ignore
    }
    try {
      appRef.quit();
    } catch (err) {
      try {
        appRef.exit(0);
      } catch (err2) {
        process.exit(0);
      }
    }
  }

  /**
   * 退出快捷键处理：保存坐标 → 注销快捷键/清理 → app.exit(0) 立即退出。
   * （app.exit 不触发 before-quit / will-quit，因此此处必须自行清理。）
   */
  function handlePanicQuit() {
    stopDragTracking();
    try {
      saveCurrentPosition();
    } catch (err) {
      console.warn(`[Hakimi] 快捷键退出时保存坐标失败：${err && err.message ? err.message : err}`);
    }
    clearTimers();
    try {
      shortcuts.unregisterAllShortcuts();
    } catch (err) {
      // ignore
    }
    try {
      console.log('[Hakimi] 退出快捷键触发：已保存坐标并退出');
    } catch (err) {
      // ignore
    }
    try {
      appRef.exit(0);
    } catch (err) {
      process.exit(0);
    }
  }

  /** 清理资源（will-quit；可重复调用）。 */
  function cleanup() {
    clearTimers();
    stopDragTracking();
    detachDisplayListeners();
    try {
      saveCurrentPosition();
    } catch (err) {
      // ignore
    }
    if (readyTimeoutTimer) {
      clearTimeout(readyTimeoutTimer);
      readyTimeoutTimer = null;
    }
    disposed = true;
  }

  // ---------------------------------------------------------------- 窗口创建

  function showWindow() {
    const w = getWindow();
    if (!w || shown) return;
    shown = true;
    if (fallbackShowTimer) {
      clearTimeout(fallbackShowTimer);
      fallbackShowTimer = null;
    }
    try {
      // 显示前再兜底回正一次（防止创建后显示器拓扑变化）
      const reclamped = reclampWindow({ save: false });
      if (reclamped && reclamped.moved) {
        const saved = settingsStore.saveWindowPosition({ x: reclamped.x, y: reclamped.y });
        if (saved) lastSavedPosition = saved;
      }
      if (w.isDestroyed()) return;
      if (suppressAutoShow) {
        // 启动期处于免打扰隐身态：标记就绪但不亮出窗口、不拉起光标轮询
        resolveReady(true);
        return;
      }
      applyAlwaysOnTop(isAlwaysOnTopEnabled());
      w.showInactive();
      applyAlwaysOnTop(isAlwaysOnTopEnabled());
      // 显示后再次应用初始穿透状态（确保 OS 层生效）
      applyIgnoreToWindow(ignoreMouse, true);
      // 显示后按真实窗口尺寸再回正一次：高 DPI 下系统可能把窗口尺寸多取整 1~3 DIP，
      // 靠近屏幕右/下边缘时需按实际 getSize() 重新夹紧，保证整窗落在工作区内。
      const afterShow = reclampWindow({ save: false });
      if (afterShow && afterShow.moved) {
        const saved = settingsStore.saveWindowPosition({ x: afterShow.x, y: afterShow.y });
        if (saved) lastSavedPosition = saved;
      }
      // 开启真实光标探测：穿透态下光标移入本体时可恢复响应（不依赖 OS 转发是否可靠）
      startCursorWatch();
      if (isDev && w.webContents && !w.webContents.isDestroyed()) {
        try {
          w.webContents.openDevTools({ mode: 'detach' });
          console.log('[Hakimi] 开发模式：已打开 DevTools');
        } catch (err) {
          console.warn(`[Hakimi] 打开 DevTools 失败：${err && err.message ? err.message : err}`);
        }
      }
      const bounds = w.getBounds();
      // 固定就绪标记：供 OS 级测试判定窗口已就绪并定位窗口（仅 info，一行）
      console.log(
        `[hakimi] ready windowId=${w.id} bounds=${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
      );
    } catch (err) {
      console.warn(`[Hakimi] 显示窗口失败：${err && err.message ? err.message : err}`);
    }
    resolveReady(true);
    schedulePendingPing();
  }

  function handleDidFinishLoad() {
    const w = getWindow();
    if (!w) return;
    if (compactWindow && w.webContents && !w.webContents.isDestroyed()) {
      try {
        w.webContents.executeJavaScript(
          "try{document.body&&document.body.classList.add('platform-linux-compact')}catch(e){}",
          true
        ).catch(() => {});
      } catch (_) {
        // ignore
      }
    }
    if (!shown) {
      if (fallbackShowTimer) clearTimeout(fallbackShowTimer);
      fallbackShowTimer = setTimeout(() => {
        fallbackShowTimer = null;
        if (!shown) showWindow();
      }, FALLBACK_SHOW_DELAY_MS);
    }
    schedulePendingPing();
  }

  /**
   * 创建桌宠窗口（幂等：已存在则直接返回）。透明/无边框/置顶/不抢焦点/不占任务栏。
   * @returns {BrowserWindow|null}
   */
  function createWindow() {
    if (disposed) return null;
    const existing = getWindow();
    if (existing) return existing;

    shown = false;
    suppressAutoShow = false;
    dragging = false;
    dragController = null;
    ignoreMouse = true;
    ignoreSetCalls = 0;
    pendingPing = false;
    loadFailureHandled = false;
    clearTimers();

    readyPromise = new Promise((resolve) => {
      readyResolve = resolve;
    });
    readyTimeoutTimer = setTimeout(() => {
      readyTimeoutTimer = null;
      if (!shown) {
        console.warn('[Hakimi] 窗口就绪超时，继续等待');
        resolveReady(false);
      }
    }, READY_TIMEOUT_MS);

    const settings = settingsStore.getSettings();
    currentScale = readStoredScale();
    const baseSize = { width: settings.window.width, height: settings.window.height };
    const size = computeTargetSize(baseSize, currentScale);
    windowSize = { width: size.width, height: size.height };
    const displays = screen.getAllDisplays();
    const saved = settingsStore.getWindowState();

    let pos;
    let clampedFromSaved = false;
    if (saved) {
      const ensured = geometry.ensureWindowVisible(saved, size, displays);
      pos = { x: ensured.x, y: ensured.y };
      clampedFromSaved = !!ensured.clamped;
    } else {
      const defaults = geometry.defaultWindowPosition(size, displays, settings.window.defaultMargin);
      pos = { x: defaults.x, y: defaults.y };
    }

    currentState = states.normalizeState(settings.pet.defaultState);

    try {
      // 注意：不要在构造参数里直接传 x/y。Windows 150% DPI 下「带坐标创建」会让透明窗的
      // 内容区被多撑出约 2 DIP（320x380 → 322x382）；先按默认位置创建，再 setBounds 精确定位，
      // 可保持内容区严格为配置的 320x380（见 docs/INTERFACES.md §2.2）。
      win = new BrowserWindow({
        width: size.width,
        height: size.height,
        title: WINDOW_TITLE,
        icon: path.join(__dirname, 'assets', 'app-icon.png'),
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        alwaysOnTop: settings.window.alwaysOnTop !== false,
        skipTaskbar: true,
        resizable: false,
        // 去掉 WS_THICKFRAME：无边框透明窗不需要系统边框/阴影；同时避免系统 Snap/拖拽缩放
        thickFrame: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        hasShadow: false,
        show: false,
        movable: true,
        focusable: true,
        autoHideMenuBar: true,
        webPreferences: { ...baseWebPreferences },
      });
      // 创建后精确定位到恢复/默认坐标（同时兜住 DPI 取整与显示器回正结果）
      win.setBounds({ x: pos.x, y: pos.y, width: size.width, height: size.height }, false);
    } catch (err) {
      win = null;
      console.warn(`[Hakimi] 创建窗口失败：${err && err.message ? err.message : err}`);
      resolveReady(false);
      return null;
    }

    lastWindowPosition = { x: pos.x, y: pos.y };
    if (saved && clampedFromSaved) {
      const corrected = settingsStore.saveWindowPosition(pos);
      if (corrected) lastSavedPosition = corrected;
    }

    // 初始：Windows/X11 为鼠标穿透（forward）；Linux Wayland 下由于不支持 forward:true，默认可点击交互（可通过托盘切换穿透模式）
    if (isLinuxWayland && !isolateMouse) {
      ignoreMouse = !!clickThroughMode;
      applyIgnoreToWindow(ignoreMouse, true);
    } else {
      ignoreMouse = true;
      applyIgnoreToWindow(true, true);
    }
    if (isolateMouse) {
      // OS 层保持「完全穿透 + 不转发」：真实鼠标不会进入渲染层，合成事件仍由 sendInputEvent 直接投递
      try {
        win.setIgnoreMouseEvents(true, { forward: false });
      } catch (err) {
        // ignore
      }
    }

    // 窗口事件
    win.once('ready-to-show', showWindow);
    win.webContents.once('did-finish-load', handleDidFinishLoad);
    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame === false) return;
      if (errorCode === -3) return; // ERR_ABORTED：正常取消/替换加载
      loadFailureHandled = true;
      console.warn(
        `[Hakimi] 页面加载失败（${errorCode} ${errorDescription || ''}）：${validatedURL || RENDERER_URL}`
      );
      if (!shown) {
        if (fallbackShowTimer) clearTimeout(fallbackShowTimer);
        fallbackShowTimer = setTimeout(() => {
          fallbackShowTimer = null;
          if (!shown) showWindow();
        }, 300);
      }
    });
    win.on('close', () => {
      stopCursorWatch();
      try {
        stopDragTracking();
      } catch (err) {
        // ignore
      }
      try {
        saveCurrentPosition();
      } catch (err) {
        // ignore
      }
    });
    win.on('closed', () => {
      clearTimers();
      if (dragController) {
        try {
          dragController.stop();
        } catch (err) {
          // ignore
        }
        dragController = null;
      }
      dragging = false;
      detachDisplayListeners();
      win = null;
      shown = false;
      resolveReady(false);
    });

    // 安全加固：禁止新窗口与离开本地协议
    try {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event, url) => {
        const target = String(url || '');
        if (target.indexOf('hakimi://pet/') !== 0) {
          event.preventDefault();
        }
      });
    } catch (err) {
      // ignore
    }

    attachDisplayListeners();

    // 加载页面（失败由 did-fail-load 统一告警；避免未处理的 Promise 拒绝）
    try {
      const loadResult = win.loadURL(RENDERER_URL);
      if (loadResult && typeof loadResult.catch === 'function') {
        loadResult.catch((err) => {
          if (loadFailureHandled) return;
          const code = err && (err.code || err.errno);
          if (code === 'ERR_ABORTED' || code === -3) return;
          loadFailureHandled = true;
          console.warn(
            `[Hakimi] 加载页面失败：${err && err.message ? err.message : err}`
          );
          if (!shown) {
            if (fallbackShowTimer) clearTimeout(fallbackShowTimer);
            fallbackShowTimer = setTimeout(() => {
              fallbackShowTimer = null;
              if (!shown) showWindow();
            }, 300);
          }
        });
      }
    } catch (err) {
      console.warn(`[Hakimi] 调用 loadURL 失败：${err && err.message ? err.message : err}`);
    }

    return win;
  }

  // ---------------------------------------------------------------- 调试信息

  function getDebugInfo() {
    const w = getWindow();
    let windowId = null;
    let bounds = null;
    let contentBounds = null;
    let visible = false;
    let alwaysOnTop = false;
    let isMaximized = false;
    let isFullScreen = false;
    let webPreferences = {
      contextIsolation: baseWebPreferences.contextIsolation,
      nodeIntegration: baseWebPreferences.nodeIntegration,
      sandbox: baseWebPreferences.sandbox,
    };
    let webPreferencesSource = 'options';

    if (w) {
      try {
        windowId = w.id;
        bounds = w.getBounds();
        contentBounds = w.getContentBounds();
        visible = w.isVisible();
        alwaysOnTop = w.isAlwaysOnTop();
        isMaximized = w.isMaximized();
        isFullScreen = w.isFullScreen();
        let lastPrefs = null;
        try {
          if (w.webContents && typeof w.webContents.getLastWebPreferences === 'function') {
            lastPrefs = w.webContents.getLastWebPreferences();
          }
        } catch (err) {
          lastPrefs = null;
        }
        if (lastPrefs && typeof lastPrefs === 'object') {
          webPreferences = {
            contextIsolation: lastPrefs.contextIsolation !== false,
            nodeIntegration: lastPrefs.nodeIntegration === true,
            sandbox: lastPrefs.sandbox !== false,
          };
          webPreferencesSource = 'webContents';
        }
      } catch (err) {
        // 窗口销毁竞态：保留已采集字段
      }
    }

    let savedPosition = null;
    try {
      savedPosition = settingsStore.getWindowState();
    } catch (err) {
      savedPosition = lastSavedPosition;
    }

    let displayCount = 0;
    try {
      displayCount = screen.getAllDisplays().length;
    } catch (err) {
      displayCount = 0;
    }

    const panic = shortcuts.getPanicShortcut();
    let windowCount = 0;
    try {
      windowCount = getWindowCount();
    } catch (err) {
      windowCount = 0;
    }

    return {
      windowId,
      bounds,
      contentBounds,
      visible,
      alwaysOnTop,
      isMaximized,
      isFullScreen,
      ignoreMouse,
      ignoreSetCalls,
      currentState,
      dragActive: dragging || !!(dragController && dragController.isActive()),
      scale: currentScale,
      windowSize: windowSize ? { width: windowSize.width, height: windowSize.height } : null,
      secondInstanceCount,
      savedPosition,
      displayCount,
      webPreferences,
      // 额外调试字段（契约之外，便于自检/排查）
      windowCount,
      isReady: isReady(),
      petVisible: isPetVisible(),
      panicShortcut: { accelerator: panic.accelerator, registered: panic.registered },
      isolateMouse,
      skinDir: skinLoader ? skinLoader.getSkinDir() : null,
      dataDir: settingsStore.paths ? settingsStore.paths.dataDir : null,
      webPreferencesSource,
    };
  }

  function getWindowCount() {
    return getWindow() ? 1 : 0;
  }

  function getSecondInstanceCount() {
    return secondInstanceCount;
  }

  return {
    RENDERER_URL,
    createWindow,
    getWindow,
    getWindowPosition,
    getWindowCount,
    isReady,
    whenReady,
    handleSecondInstance,
    getSecondInstanceCount,
    setIgnoreMouse,
    setClickThrough,
    isClickThrough,
    isLinuxWayland,
    compactWindow,
    setAlwaysOnTop,
    applyAlwaysOnTop,
    isPetVisible,
    hidePet,
    showPet,
    togglePetVisibility,
    bringToFront,
    focusWindow,
    startDrag,
    endDrag,
    setScale,
    getScale,
    baseWindowSize,
    requestState,
    reportState,
    getCurrentState,
    handlePanicQuit,
    saveCurrentPosition,
    quitSafely,
    getDebugInfo,
    cleanup,
    reclampWindow,
    // 只读标记（供 ipc 组装 bootstrap）
    get isDev() {
      return isDev;
    },
    get isSelfTest() {
      return isSelfTest;
    },
  };
}

module.exports = {
  createWindowManager,
  RENDERER_URL,
  WINDOW_TITLE,
  READY_TIMEOUT_MS,
  SCALE_MIN,
  SCALE_MAX,
  SCALE_DEFAULT,
  normalizeWindowScale,
  computeScaledSize,
  registerPanicShortcut: shortcuts.registerPanicShortcut,
  unregisterPanicShortcut: shortcuts.unregisterPanicShortcut,
  isPanicShortcutRegistered: shortcuts.isPanicShortcutRegistered,
  getPanicShortcut: shortcuts.getPanicShortcut,
  unregisterAllShortcuts: shortcuts.unregisterAllShortcuts,
};
