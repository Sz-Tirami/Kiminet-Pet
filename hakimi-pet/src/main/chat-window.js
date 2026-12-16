'use strict';

/**
 * Hakimi 桌宠 · 微信风多轮对话悬浮窗控制器（Task 2.2-polish 模块 B）
 *
 * 纯 Node 可单测（electron / BrowserWindow 工厂 / displays / ipcMain 均可注入）：
 * - 独立轻量悬浮窗（320×420，无边框、透明圆角、置顶、不占任务栏、不抢焦点 showInactive）
 * - 自动锚定在桌宠主窗左侧或右侧；贴近屏幕边缘放不下时自动翻转到另一侧，并夹紧在工作区内
 * - 鼠标悬停桌宠本体约 180ms 自动弹出；鼠标离开桌宠且离开对话窗超过约 500ms，
 *   且未钉住 / 未聚焦输入 / 未等待回复 / 未拖拽时自动收起
 * - 拖拽桌宠时立即暂隐（无逐帧操作，不拖慢 8ms 拖拽），松手后按新坐标重定位并恢复
 * - 对话窗自有 IPC（chat:*）仅允许对话窗主 frame 调用：
 *     chat:get-state / chat:send（统一走 dispatchChatMessage）/ chat:clear /
 *     chat:set-ui-state / chat:close
 * - 清空对话同时清空 chat-service 的多轮上下文历史。
 */

const path = require('path');
const { dispatchChatMessage } = require('./chat-dispatch.js');

const CHAT_WINDOW_URL = 'hakimi://pet/renderer/chat-window/index.html';
const CHAT_WINDOW_TITLE = '基米奈';
const CHAT_WINDOW_WIDTH = 320;
const CHAT_WINDOW_HEIGHT = 420;
const CHAT_WINDOW_MIN_WIDTH = 260;
const CHAT_WINDOW_MIN_HEIGHT = 300;
const CHAT_WINDOW_MAX_WIDTH = 760;
const CHAT_WINDOW_MAX_HEIGHT = 820;
const CHAT_WINDOW_GAP = 10;
const HOVER_OPEN_DELAY_MS = 180;
const AUTO_HIDE_DELAY_MS = 500;
const RESIZE_SAVE_DELAY_MS = 280;

const CHAT_IPC_CHANNELS = Object.freeze({
  getState: 'chat:get-state',
  send: 'chat:send',
  clear: 'chat:clear',
  setUiState: 'chat:set-ui-state',
  close: 'chat:close',
  // Task 3.3：对话窗顶部折叠式《今日学习打卡小清单》
  getStudyPlan: 'chat:get-study-plan',
  studyPlanAction: 'chat:study-plan-action',
  studyPlanEvent: 'chat:study-plan-event',
  // Task 5.1：自定义头像更新推送（主进程 → 对话窗）
  avatarChanged: 'chat:avatar-changed',
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return 'internal-error';
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 读取显示器工作区（优先 workArea，缺失回落 bounds，再回落常见桌面尺寸）。 */
function readWorkArea(display) {
  if (isPlainObject(display)) {
    const wa = isPlainObject(display.workArea) ? display.workArea : null;
    if (wa && Number(wa.width) > 0 && Number(wa.height) > 0) {
      return { x: Number(wa.x) || 0, y: Number(wa.y) || 0, width: Number(wa.width), height: Number(wa.height) };
    }
    const b = isPlainObject(display.bounds) ? display.bounds : null;
    if (b && Number(b.width) > 0 && Number(b.height) > 0) {
      return { x: Number(b.x) || 0, y: Number(b.y) || 0, width: Number(b.width), height: Number(b.height) };
    }
  }
  return { x: 0, y: 0, width: 1280, height: 720 };
}

/** 为桌宠锚点挑选所属显示器（落在显示器 bounds 内优先；否则取中心距离最近者）。 */
function pickDisplayForAnchor(anchor, displays) {
  const list = Array.isArray(displays) ? displays.filter((d) => isPlainObject(d)) : [];
  if (!list.length) return null;
  if (!isPlainObject(anchor)) return list[0];
  const ax = Number(anchor.x) || 0;
  const ay = Number(anchor.y) || 0;
  const aw = Number(anchor.width) || 0;
  const ah = Number(anchor.height) || 0;
  const cx = ax + aw / 2;
  const cy = ay + ah / 2;
  let best = null;
  let bestDist = Infinity;
  for (const d of list) {
    const b = isPlainObject(d.bounds) ? d.bounds : readWorkArea(d);
    const bx = Number(b.x) || 0;
    const by = Number(b.y) || 0;
    const bw = Number(b.width) || 0;
    const bh = Number(b.height) || 0;
    if (cx >= bx && cx <= bx + bw && cy >= by && cy <= by + bh) return d;
    const dx = cx - (bx + bw / 2);
    const dy = cy - (by + bh / 2);
    const dist = dx * dx + dy * dy;
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  return best || list[0];
}

/**
 * 计算对话窗位置（纯函数）：
 * - 默认贴在桌宠右侧（gap 间隔）；右侧放不下时翻转到左侧；两侧都放不下取空间较大的一侧并夹紧；
 * - 垂直方向以桌宠中线对齐对话窗中线，并夹紧在显示器工作区内；
 * - 锚点缺失时落到工作区右下角（留 16px 边距）。
 * @param {{x:number,y:number,width:number,height:number}|null} anchor
 * @param {{width:number,height:number}} chatSize
 * @param {{workArea?:object,bounds?:object}|null} display
 * @param {number} [gap]
 * @returns {{x:number,y:number,side:'left'|'right'}}
 */
function computeChatWindowPosition(anchor, chatSize, display, gap) {
  const gapPx = typeof gap === 'number' && Number.isFinite(gap) && gap >= 0 ? gap : CHAT_WINDOW_GAP;
  const size = isPlainObject(chatSize) ? chatSize : { width: CHAT_WINDOW_WIDTH, height: CHAT_WINDOW_HEIGHT };
  const cw = Math.max(1, Math.round(Number(size.width) || CHAT_WINDOW_WIDTH));
  const ch = Math.max(1, Math.round(Number(size.height) || CHAT_WINDOW_HEIGHT));
  const wa = readWorkArea(display);
  const maxX = wa.x + Math.max(0, wa.width - cw);
  const maxY = wa.y + Math.max(0, wa.height - ch);

  if (!isPlainObject(anchor)) {
    return {
      x: Math.round(Math.max(wa.x, wa.x + wa.width - cw - 16)),
      y: Math.round(Math.max(wa.y, wa.y + wa.height - ch - 16)),
      side: 'right',
    };
  }

  const ax = Number(anchor.x) || 0;
  const ay = Number(anchor.y) || 0;
  const aw = Math.max(0, Number(anchor.width) || 0);
  const ah = Math.max(0, Number(anchor.height) || 0);

  const rightX = ax + aw + gapPx;
  const leftX = ax - cw - gapPx;
  const fitsRight = rightX + cw <= wa.x + wa.width;
  const fitsLeft = leftX >= wa.x;

  let side = 'right';
  let x = rightX;
  if (!fitsRight) {
    if (fitsLeft) {
      side = 'left';
      x = leftX;
    } else {
      const spaceRight = wa.x + wa.width - (ax + aw);
      const spaceLeft = ax - wa.x;
      side = spaceLeft >= spaceRight ? 'left' : 'right';
      x = side === 'left' ? leftX : rightX;
    }
  }
  x = clampNumber(Math.round(x), wa.x, maxX, wa.x);
  let y = Math.round(ay + (ah - ch) / 2);
  y = clampNumber(y, wa.y, maxY, wa.y);
  return { x: Math.round(x), y, side };
}

/**
 * 归一化对话窗尺寸：缺省/非法回落默认 320×420，越界夹紧到 260~760 × 300~820。
 * @param {*} size
 * @returns {{width: number, height: number}}
 */
function normalizeChatWindowSize(size) {
  const src = isPlainObject(size) ? size : {};
  const clampDim = (value, min, max, fallback) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.round(Math.min(max, Math.max(min, value)));
  };
  return {
    width: clampDim(src.width, CHAT_WINDOW_MIN_WIDTH, CHAT_WINDOW_MAX_WIDTH, CHAT_WINDOW_WIDTH),
    height: clampDim(src.height, CHAT_WINDOW_MIN_HEIGHT, CHAT_WINDOW_MAX_HEIGHT, CHAT_WINDOW_HEIGHT),
  };
}

function buildChatWindowOptions(preloadPath, isDev, size) {
  const dims = normalizeChatWindowSize(size);
  return {
    width: dims.width,
    height: dims.height,
    minWidth: CHAT_WINDOW_MIN_WIDTH,
    minHeight: CHAT_WINDOW_MIN_HEIGHT,
    maxWidth: CHAT_WINDOW_MAX_WIDTH,
    maxHeight: CHAT_WINDOW_MAX_HEIGHT,
    title: CHAT_WINDOW_TITLE,
    icon: path.join(__dirname, 'assets', 'app-icon.png'),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    thickFrame: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    movable: process.platform === 'linux' && Boolean(process.env.WAYLAND_DISPLAY),
    focusable: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false,
      devTools: !!isDev,
    },
  };
}

/**
 * 创建微信风对话窗控制器。
 * @param {{
 *   electron?: object,
 *   ipcMain?: object,
 *   createBrowserWindow?: (options: object) => object,
 *   chatService?: object,
 *   screenCapture?: object,
 *   getAnchorBounds?: () => ({x:number,y:number,width:number,height:number}|null),
 *   getDisplays?: () => object[],
 *   settingsStore?: { getChatWindowSize?: Function, updateChatWindowSize?: Function },
 *   getChatSize?: () => ({width?:number,height?:number}|null),
 *   saveChatSize?: (size: {width:number,height:number}) => void,
 *   hoverOpenDelayMs?: number,
 *   autoHideDelayMs?: number,
 *   resizeSaveDelayMs?: number,
 *   isDev?: boolean,
 *   now?: () => Date
 * }} [options]
 */
function createChatWindowController(options) {
  const opts = isPlainObject(options) ? options : {};
  const chatService = opts.chatService || null;
  const screenCapture = opts.screenCapture || null;
  const alarmManager = opts.alarmManager || null;
  const alarmAiExtractor =
    typeof opts.alarmAiExtractor === 'function' ? opts.alarmAiExtractor : null;
  const studyPlan = opts.studyPlan || null;
  const studyFolder = opts.studyFolder || null;
  const customAssets = opts.customAssets || null;
  const settingsStore = opts.settingsStore || null;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  const hoverOpenDelayMs = clampNumber(opts.hoverOpenDelayMs, 0, 5000, HOVER_OPEN_DELAY_MS);
  const autoHideDelayMs = clampNumber(opts.autoHideDelayMs, 0, 5000, AUTO_HIDE_DELAY_MS);
  const resizeSaveDelayMs = clampNumber(opts.resizeSaveDelayMs, 0, 5000, RESIZE_SAVE_DELAY_MS);
  const isDev = !!opts.isDev;
  const getAnchorBounds =
    typeof opts.getAnchorBounds === 'function' ? opts.getAnchorBounds : () => null;
  const preloadPath = path.join(__dirname, '..', 'preload', 'chat-preload.js');

  function readSavedSize() {
    let saved = null;
    try {
      if (typeof opts.getChatSize === 'function') saved = opts.getChatSize();
      else if (settingsStore && typeof settingsStore.getChatWindowSize === 'function') {
        saved = settingsStore.getChatWindowSize();
      }
    } catch (err) {
      saved = null;
    }
    return normalizeChatWindowSize(saved);
  }

  let injectedElectron = isPlainObject(opts.electron) ? opts.electron : null;

  function resolveElectron() {
    if (injectedElectron) return injectedElectron;
    try {
      // eslint-disable-next-line global-require
      const electron = require('electron');
      if (electron && typeof electron === 'object' && typeof electron.BrowserWindow === 'function') {
        injectedElectron = electron;
        return electron;
      }
    } catch (err) {
      // 纯 Node 单测环境
    }
    return null;
  }

  function resolveIpcMain() {
    if (opts.ipcMain && typeof opts.ipcMain.handle === 'function') return opts.ipcMain;
    const electron = resolveElectron();
    return electron && electron.ipcMain ? electron.ipcMain : null;
  }

  function resolveDisplays() {
    if (typeof opts.getDisplays === 'function') {
      try {
        const list = opts.getDisplays();
        if (Array.isArray(list) && list.length) return list;
      } catch (err) {
        // fall through
      }
    }
    const electron = resolveElectron();
    try {
      if (electron && electron.screen && typeof electron.screen.getAllDisplays === 'function') {
        const list = electron.screen.getAllDisplays();
        if (Array.isArray(list) && list.length) return list;
      }
    } catch (err) {
      // ignore
    }
    return [];
  }

  // ------------------------------------------------------------------ 状态

  let winRef = null;
  let visible = false;
  let pinned = false;
  let dragging = false;
  let hiddenByDrag = false;
  let petHovering = false;
  let hoverOpenedAt = 0;
  let pointerInsideChat = false;
  let inputFocused = false;
  let waitingReply = false;
  let openTimer = null;
  let hideTimer = null;
  let lastPosition = null;
  let lastSide = 'right';
  let currentSize = readSavedSize();
  let resizing = false;
  let resizeSaveTimer = null;
  let pendingResizeBounds = null;
  let disposed = false;
  let handlersRegistered = false;
  let registeredIpcMain = null;

  function getWindow() {
    if (winRef && typeof winRef.isDestroyed === 'function' && winRef.isDestroyed()) {
      winRef = null;
      visible = false;
      return null;
    }
    return winRef;
  }

  function isVisible() {
    return !!visible && !!getWindow();
  }

  function clearOpenTimer() {
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = null;
    }
  }

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function clearResizeSaveTimer() {
    if (resizeSaveTimer) {
      clearTimeout(resizeSaveTimer);
      resizeSaveTimer = null;
    }
  }

  function resetTransientState() {
    pointerInsideChat = false;
    inputFocused = false;
  }

  function canAutoHide() {
    return (
      isVisible() &&
      !pinned &&
      !petHovering &&
      !pointerInsideChat &&
      !inputFocused &&
      !waitingReply &&
      !dragging &&
      !resizing
    );
  }

  function scheduleAutoHide() {
    if (hideTimer || !isVisible()) return;
    if (pinned || petHovering || pointerInsideChat || inputFocused || waitingReply || dragging || resizing) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (canAutoHide()) hide('auto');
    }, autoHideDelayMs);
  }

  function readCurrentBounds() {
    const w = getWindow();
    if (w) {
      try {
        if (typeof w.getBounds === 'function') {
          const b = w.getBounds();
          if (isPlainObject(b) && Number(b.width) > 0 && Number(b.height) > 0) return b;
        }
      } catch (err) {
        // ignore
      }
    }
    return { width: currentSize.width, height: currentSize.height };
  }

  function persistCurrentSize() {
    const size = { width: currentSize.width, height: currentSize.height };
    try {
      if (typeof opts.saveChatSize === 'function') {
        opts.saveChatSize(size);
      } else if (settingsStore && typeof settingsStore.updateChatWindowSize === 'function') {
        settingsStore.updateChatWindowSize(size);
      }
    } catch (err) {
      console.warn(`[Hakimi] 保存对话窗尺寸失败：${errorMessage(err)}`);
    }
    return size;
  }

  function flushResizeSave() {
    if (resizeSaveTimer) {
      clearResizeSaveTimer();
      persistCurrentSize();
    }
    resizing = false;
  }

  function handleResizeActivity(bounds) {
    if (disposed) return;
    const source = isPlainObject(bounds) ? bounds : readCurrentBounds();
    currentSize = normalizeChatWindowSize({
      width: Number(source.width) || currentSize.width,
      height: Number(source.height) || currentSize.height,
    });
    resizing = true;
    clearHideTimer();
    clearResizeSaveTimer();
    resizeSaveTimer = setTimeout(() => {
      resizeSaveTimer = null;
      resizing = false;
      persistCurrentSize();
      scheduleAutoHide();
    }, resizeSaveDelayMs);
  }

  function readAnchor() {
    try {
      const anchor = getAnchorBounds();
      if (isPlainObject(anchor)) return anchor;
    } catch (err) {
      // ignore
    }
    return null;
  }

  function positionWindow() {
    const w = getWindow();
    if (!w) return null;
    const anchor = readAnchor();
    const displays = resolveDisplays();
    const display = pickDisplayForAnchor(anchor, displays);
    const size = { width: currentSize.width, height: currentSize.height };
    const pos = computeChatWindowPosition(anchor, size, display, CHAT_WINDOW_GAP);
    lastPosition = { x: pos.x, y: pos.y };
    lastSide = pos.side;
    try {
      if (typeof w.setBounds === 'function') {
        w.setBounds({ x: pos.x, y: pos.y, width: size.width, height: size.height }, false);
      }
    } catch (err) {
      console.warn(`[Hakimi] 定位对话窗失败：${errorMessage(err)}`);
    }
    return pos;
  }

  // ------------------------------------------------------------------ 窗口生命周期

  function wireWindow(win) {
    try {
      if (typeof win.on === 'function') {
        win.on('closed', () => {
          if (winRef === win) {
            winRef = null;
            visible = false;
            resetTransientState();
          }
        });
        // 自由拖拽缩放（Task 2.2-polish2）：缩放期间禁止自动收起，松手后防抖持久化尺寸
        win.on('will-resize', (event, newBounds) => {
          pendingResizeBounds = isPlainObject(newBounds) ? newBounds : null;
          resizing = true;
          clearHideTimer();
          clearResizeSaveTimer();
        });
        win.on('resize', (event, bounds) => {
          const source = isPlainObject(bounds) ? bounds : pendingResizeBounds || readCurrentBounds();
          handleResizeActivity(source);
        });
        win.on('resized', () => {
          const source = pendingResizeBounds || readCurrentBounds();
          pendingResizeBounds = null;
          handleResizeActivity(source);
        });
      }
    } catch (err) {
      // ignore
    }
    try {
      const wc = win.webContents;
      if (wc && typeof wc.setWindowOpenHandler === 'function') {
        wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      }
      if (wc && typeof wc.on === 'function') {
        wc.on('will-navigate', (event, url) => {
          const target = String(url || '');
          if (target.indexOf('hakimi://pet/') !== 0) {
            try {
              if (event && typeof event.preventDefault === 'function') event.preventDefault();
            } catch (err) {
              // ignore
            }
          }
        });
      }
    } catch (err) {
      // ignore
    }
  }

  function createWindow() {
    const winOptions = buildChatWindowOptions(preloadPath, isDev, currentSize);
    let win = null;
    try {
      if (typeof opts.createBrowserWindow === 'function') {
        win = opts.createBrowserWindow(winOptions);
      } else {
        const electron = resolveElectron();
        if (!electron || typeof electron.BrowserWindow !== 'function') {
          console.warn('[Hakimi] 无法创建对话窗：BrowserWindow 不可用');
          return null;
        }
        win = new electron.BrowserWindow(winOptions);
      }
    } catch (err) {
      console.warn(`[Hakimi] 创建对话窗失败：${errorMessage(err)}`);
      return null;
    }
    if (!win) return null;
    winRef = win;
    try {
      if (typeof win.setAlwaysOnTop === 'function') win.setAlwaysOnTop(true, 'screen-saver');
    } catch (err) {
      // ignore
    }
    wireWindow(win);
    try {
      const loadResult = win.loadURL ? win.loadURL(CHAT_WINDOW_URL) : null;
      if (loadResult && typeof loadResult.catch === 'function') {
        loadResult.catch((err) => {
          const code = err && (err.code || err.errno);
          if (code === 'ERR_ABORTED' || code === -3) return;
          console.warn(`[Hakimi] 加载对话窗页面失败：${errorMessage(err)}`);
        });
      }
    } catch (err) {
      console.warn(`[Hakimi] 调用对话窗 loadURL 失败：${errorMessage(err)}`);
    }
    return win;
  }

  function show() {
    if (disposed) return false;
    clearHideTimer();
    clearOpenTimer();
    let w = getWindow();
    if (!w) {
      w = createWindow();
      if (!w) return false;
    }
    positionWindow();
    try {
      if (typeof w.showInactive === 'function') w.showInactive();
      else if (typeof w.show === 'function') w.show();
    } catch (err) {
      console.warn(`[Hakimi] 显示对话窗失败：${errorMessage(err)}`);
      return false;
    }
    visible = true;
    return true;
  }

  function hide(reason) {
    clearHideTimer();
    clearOpenTimer();
    const w = getWindow();
    const wasVisible = visible;
    visible = false;
    hoverOpenedAt = 0;
    resetTransientState();
    if (w) {
      try {
        if (typeof w.hide === 'function') w.hide();
      } catch (err) {
        // ignore
      }
    }
    return wasVisible;
  }

  function toggle() {
    if (isVisible()) {
      // 悬停刚自动弹出后紧接着的双击（落在双击判定窗口内）视为「保持打开」，不误关。
      if (hoverOpenedAt && Date.now() - hoverOpenedAt < 500) {
        hoverOpenedAt = 0;
        return { ok: true, visible: true };
      }
      hide('toggle');
      return { ok: true, visible: false };
    }
    hoverOpenedAt = 0;
    const opened = show();
    return { ok: opened, visible: opened };
  }

  // ------------------------------------------------------------------ 悬停 / 拖拽 / UI 状态

  function setPetHover(hovering) {
    // Task 5.2：取消「悬停自动弹出对话窗」——鼠标经过桌宠只记录悬停态（用于避免误自动收起），
    // 不再创建 openTimer 自动 show；弹出改由桌宠左键单击触发 toggle()。
    const next = !!hovering;
    petHovering = next;
    if (next) {
      clearHideTimer();
    } else {
      clearOpenTimer();
      scheduleAutoHide();
    }
    return { ok: true, hovering: petHovering, visible: isVisible() };
  }

  function setUiState(patch) {
    if (isPlainObject(patch)) {
      if (typeof patch.pointerInside === 'boolean') pointerInsideChat = patch.pointerInside;
      if (typeof patch.inputFocused === 'boolean') inputFocused = patch.inputFocused;
      if (typeof patch.pinned === 'boolean') pinned = patch.pinned;
    }
    if (pinned || petHovering || pointerInsideChat || inputFocused || waitingReply || dragging || resizing) {
      clearHideTimer();
    } else {
      scheduleAutoHide();
    }
    return { ok: true, pinned, visible: isVisible() };
  }

  function handleDragStart() {
    dragging = true;
    clearOpenTimer();
    clearHideTimer();
    if (isVisible()) {
      hiddenByDrag = true;
      hide('drag');
    } else {
      hiddenByDrag = false;
    }
    return { ok: true, visible: false };
  }

  function handleDragEnd() {
    dragging = false;
    const shouldRestore = hiddenByDrag;
    hiddenByDrag = false;
    if (shouldRestore) show();
    return { ok: true, visible: isVisible() };
  }

  function clearHistory() {
    if (chatService && typeof chatService.clearHistory === 'function') {
      try {
        chatService.clearHistory();
      } catch (err) {
        console.warn(`[Hakimi] 清空对话历史失败：${errorMessage(err)}`);
      }
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------ IPC

  function isAuthorized(event) {
    try {
      const w = getWindow();
      if (!w) return false;
      const wc = w.webContents;
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (!event || event.sender !== wc) return false;
      const senderFrame = event.senderFrame;
      const mainFrame = wc.mainFrame;
      if (senderFrame && mainFrame && senderFrame !== mainFrame) return false;
      return true;
    } catch (err) {
      return false;
    }
  }

  function readAvatarUrl() {
    if (!customAssets || typeof customAssets.getState !== 'function') return '';
    try {
      const st = customAssets.getState();
      const a = st && st.slots ? st.slots.avatar : null;
      return a && a.customized && typeof a.url === 'string' ? a.url : '';
    } catch (err) {
      return '';
    }
  }

  const rawHandlers = {
    [CHAT_IPC_CHANNELS.getState]: async () => {
      let history = [];
      if (chatService && typeof chatService.getHistory === 'function') {
        try {
          const list = chatService.getHistory();
          if (Array.isArray(list)) history = list.slice();
        } catch (err) {
          history = [];
        }
      }
      return { ok: true, history, pinned, visible: isVisible(), avatarUrl: readAvatarUrl() };
    },

    [CHAT_IPC_CHANNELS.send]: async (_event, payload) => {
      if (waitingReply) return { ok: false, error: 'busy' };
      if (!chatService) return { ok: false, error: 'unavailable' };
      const p = isPlainObject(payload) ? payload : {};
      const text = typeof p.text === 'string' ? p.text : '';
      const withScreen = p.withScreen === true;
      if (!text.trim()) return { ok: false, error: 'empty' };
      waitingReply = true;
      clearHideTimer();
      try {
        const result = await dispatchChatMessage(
          {
            chatService,
            screenCapture,
            alarmManager,
            alarmAiExtractor: alarmAiExtractor || undefined,
            studyPlan,
            studyFolder,
            now: nowFn,
          },
          { text, withScreen }
        );
        return result && typeof result === 'object' ? result : { ok: false, error: 'invalid-result' };
      } catch (err) {
        console.warn(`[Hakimi] 对话窗发送消息失败：${errorMessage(err)}`);
        return { ok: false, error: errorMessage(err) };
      } finally {
        waitingReply = false;
        scheduleAutoHide();
      }
    },

    [CHAT_IPC_CHANNELS.clear]: async () => clearHistory(),

    [CHAT_IPC_CHANNELS.setUiState]: async (_event, patch) => setUiState(patch),

    [CHAT_IPC_CHANNELS.getStudyPlan]: async () => {
      if (!studyPlan || typeof studyPlan.getState !== 'function') {
        return { ok: false, error: 'unavailable', tasks: [], counts: { total: 0, done: 0, pending: 0, reminded: 0, overdue: 0 } };
      }
      try {
        return studyPlan.getState();
      } catch (err) {
        return { ok: false, error: 'plan-unavailable', tasks: [] };
      }
    },

    [CHAT_IPC_CHANNELS.studyPlanAction]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.handleAction !== 'function') {
        return { ok: false, error: 'unavailable' };
      }
      try {
        const result = studyPlan.handleAction(payload);
        return result && typeof result === 'object' ? result : { ok: false, error: 'invalid-result' };
      } catch (err) {
        return { ok: false, error: 'action-failed' };
      }
    },

    [CHAT_IPC_CHANNELS.close]: async () => {
      hide('close');
      return { ok: true };
    },
  };

  function wrapHandler(channel, fn) {
    return async (event, ...args) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return await fn(event, ...args);
      } catch (err) {
        console.warn(`[Hakimi] 对话窗 IPC ${channel} 处理失败：${errorMessage(err)}`);
        return { ok: false, error: errorMessage(err) };
      }
    };
  }

  function registerHandlers() {
    if (handlersRegistered) return true;
    const ipcMain = resolveIpcMain();
    if (!ipcMain || typeof ipcMain.handle !== 'function') return false;
    for (const channel of Object.values(CHAT_IPC_CHANNELS)) {
      try {
        if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (err) {
        // ignore
      }
      try {
        ipcMain.handle(channel, wrapHandler(channel, rawHandlers[channel]));
      } catch (err) {
        console.warn(`[Hakimi] 注册对话窗 IPC ${channel} 失败：${errorMessage(err)}`);
      }
    }
    handlersRegistered = true;
    registeredIpcMain = ipcMain;
    return true;
  }

  function unregisterHandlers() {
    const ipcMain = registeredIpcMain || resolveIpcMain();
    if (ipcMain && typeof ipcMain.removeHandler === 'function') {
      for (const channel of Object.values(CHAT_IPC_CHANNELS)) {
        try {
          ipcMain.removeHandler(channel);
        } catch (err) {
          // ignore
        }
      }
    }
    handlersRegistered = false;
    registeredIpcMain = null;
  }

  /** 主进程自定义头像更新 → 推送对话窗即时刷新（窗口不存在时静默忽略）。 */
  function notifyAvatarChanged(avatarUrl) {
    try {
      const w = getWindow();
      if (!w) return false;
      const wc = w.webContents;
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.send === 'function') {
        const url = typeof avatarUrl === 'string'
          ? avatarUrl
          : readAvatarUrl();
        wc.send(CHAT_IPC_CHANNELS.avatarChanged, { avatarUrl: url });
        return true;
      }
    } catch (err) {
      // ignore
    }
    return false;
  }

  /** 主进程学习计划事件 → 推送给对话窗打卡清单（窗口不存在时静默忽略）。 */
  function notifyStudyPlan(payload) {
    try {
      const w = getWindow();
      if (!w) return false;
      const wc = w.webContents;
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.send === 'function') {
        wc.send(CHAT_IPC_CHANNELS.studyPlanEvent, payload && typeof payload === 'object' ? payload : {});
        return true;
      }
    } catch (err) {
      // ignore
    }
    return false;
  }

  function dispose() {
    if (disposed) return;
    flushResizeSave();
    disposed = true;
    clearOpenTimer();
    clearHideTimer();
    clearResizeSaveTimer();
    const w = getWindow();
    winRef = null;
    visible = false;
    if (w) {
      try {
        if (!(typeof w.isDestroyed === 'function' && w.isDestroyed())) {
          if (typeof w.close === 'function') w.close();
        }
      } catch (err) {
        try {
          if (typeof w.destroy === 'function') w.destroy();
        } catch (err2) {
          // ignore
        }
      }
    }
    unregisterHandlers();
  }

  function getDebugInfo() {
    const w = getWindow();
    let bounds = null;
    if (w) {
      try {
        if (typeof w.getBounds === 'function') bounds = w.getBounds();
      } catch (err) {
        bounds = null;
      }
    }
    return {
      open: isVisible(),
      windowCreated: !!w,
      bounds,
      position: lastPosition ? { ...lastPosition } : null,
      side: lastSide,
      size: { width: currentSize.width, height: currentSize.height },
      resizing,
      pinned,
      dragging,
      hiddenByDrag,
      petHovering,
      pointerInsideChat,
      inputFocused,
      waitingReply,
      ipcRegistered: handlersRegistered,
    };
  }

  registerHandlers();

  return {
    notifyAvatarChanged,
    notifyStudyPlan,
    show,
    hide,
    toggle,
    isVisible,
    setPetHover,
    setUiState,
    handleDragStart,
    handleDragEnd,
    clearHistory,
    getWindow,
    getDebugInfo,
    dispose,
    registerHandlers,
  };
}

module.exports = {
  createChatWindowController,
  computeChatWindowPosition,
  pickDisplayForAnchor,
  buildChatWindowOptions,
  normalizeChatWindowSize,
  CHAT_WINDOW_URL,
  CHAT_WINDOW_TITLE,
  CHAT_WINDOW_WIDTH,
  CHAT_WINDOW_HEIGHT,
  CHAT_WINDOW_MIN_WIDTH,
  CHAT_WINDOW_MIN_HEIGHT,
  CHAT_WINDOW_MAX_WIDTH,
  CHAT_WINDOW_MAX_HEIGHT,
  CHAT_WINDOW_GAP,
  HOVER_OPEN_DELAY_MS,
  AUTO_HIDE_DELAY_MS,
  RESIZE_SAVE_DELAY_MS,
  CHAT_IPC_CHANNELS,
};
