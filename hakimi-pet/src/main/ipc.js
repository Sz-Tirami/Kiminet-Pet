'use strict';

/**
 * Hakimi 桌宠 · IPC 处理器（主进程 invoke 通道，契约 §4）
 *
 * 所有 ipcMain.handle 均严格校验 event.sender 为桌宠窗口的 webContents（且为主 frame）；
 * 未授权 → { ok:false, error:'unauthorized' }；处理异常只告警并返回 { ok:false, error }，不让主进程崩溃。
 */

const { CHANNELS } = require('../shared/ipc.js');
const states = require('../shared/states.js');
const { createChatService } = require('./chat-service.js');
const { dispatchChatMessage } = require('./chat-dispatch.js');

const APP_FALLBACK_NAME = 'Kiminet Pet';

function roundPosition(pos) {
  const x = pos && Number.isFinite(Number(pos.x)) ? Math.round(Number(pos.x)) : 0;
  const y = pos && Number.isFinite(Number(pos.y)) ? Math.round(Number(pos.y)) : 0;
  return { x, y };
}

/**
 * 组装 pet:bootstrap 返回的 Bootstrap 对象（契约 §7）。
 */
function buildBootstrap(deps) {
  const { app, windowManager, settingsStore, skinLoader, isDev, isSelfTest } = deps;
  const settings = settingsStore.getSettings();
  const scan = skinLoader.loadSkins();
  // 学习监督模式持久化为开启时，重启后直接进入 focus 态；否则取默认状态。
  let studyMode = false;
  if (typeof settingsStore.getUserSettings === 'function') {
    try {
      const user = settingsStore.getUserSettings();
      studyMode = !!(user && user.studyMode === true);
    } catch (err) {
      studyMode = false;
    }
  }
  const state = studyMode ? 'focus' : states.normalizeState(settings.pet.defaultState);

  let appName = APP_FALLBACK_NAME;
  try {
    if (app && typeof app.getName === 'function') {
      const name = app.getName();
      if (typeof name === 'string' && name) appName = name;
    }
  } catch (err) {
    // 使用兜底名称
  }
  let version = '0.0.0';
  try {
    if (app && typeof app.getVersion === 'function') {
      const v = app.getVersion();
      if (typeof v === 'string' && v) version = v;
    }
  } catch (err) {
    // 使用兜底版本
  }

  const devFlag = isDev !== undefined ? !!isDev : !!(windowManager && windowManager.isDev);
  const selfTestFlag =
    isSelfTest !== undefined ? !!isSelfTest : !!(windowManager && windowManager.isSelfTest);

  return {
    app: {
      name: appName,
      version,
      platform: process.platform,
      isDev: devFlag,
      isSelfTest: selfTestFlag,
    },
    states: states.PET_STATES.slice(),
    labels: { ...states.STATE_LABELS },
    state,
    settings: {
      window: { ...settings.window },
      pet: { ...settings.pet },
      shortcuts: { ...settings.shortcuts },
    },
    skins: scan.skins,
    skinDir: skinLoader.getSkinDir(),
    dataDir: settingsStore.paths.dataDir,
  };
}

/**
 * 注册全部 ipcMain.handle 通道。
 * @param {{ipcMain: object, windowManager: object, settingsStore: object, skinLoader: object, app: object, isDev?: boolean, isSelfTest?: boolean}} deps
 * @returns {{channels: string[], dispose: Function}}
 */
function registerIpcHandlers(deps) {
  const options = deps && typeof deps === 'object' ? deps : {};
  const { ipcMain, windowManager, settingsStore, skinLoader, app } = options;
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new TypeError('registerIpcHandlers: ipcMain 必填');
  }
  if (!windowManager || !settingsStore || !skinLoader) {
    throw new TypeError('registerIpcHandlers: windowManager/settingsStore/skinLoader 必填');
  }

  const devFlag = options.isDev;
  const selfTestFlag = options.isSelfTest;
  const petControls = options.petControls || null;
  const screenCapture = options.screenCapture || null;
  const chatWindowController = options.chatWindowController || null;
  const alarmManager = options.alarmManager || null;
  const customAssets = options.customAssets || null;
  const alarmAiExtractor =
    typeof options.alarmAiExtractor === 'function' ? options.alarmAiExtractor : undefined;
  const openSettings = typeof options.openSettings === 'function' ? options.openSettings : null;
  const studyPlan = options.studyPlan || null;
  const studyFolder = options.studyFolder || null;
  const chatService =
    options.chatService && typeof options.chatService.sendMessage === 'function'
      ? options.chatService
      : createChatService();

  /** 读取用户基础开关（petControls 缺失时用默认配置兜底，保证单测环境安全）。 */
  function readUserSettings() {
    if (petControls && typeof petControls.getState === 'function') {
      try {
        const s = petControls.getState();
        return {
          alwaysOnTop: !!(s && s.alwaysOnTop),
          studyMode: !!(s && s.studyMode),
        };
      } catch (err) {
        // 回退到配置
      }
    }
    let alwaysOnTop = true;
    try {
      const s = settingsStore.getSettings();
      alwaysOnTop = !s || !s.window || s.window.alwaysOnTop !== false;
    } catch (err) {
      alwaysOnTop = true;
    }
    return { alwaysOnTop, studyMode: false };
  }

  /** 严格校验请求来源：必须是当前桌宠窗口的主 frame。 */
  function isAuthorized(event) {
    try {
      const win = windowManager.getWindow();
      if (!win || win.isDestroyed()) return false;
      const wc = win.webContents;
      if (!wc || wc.isDestroyed()) return false;
      if (!event || event.sender !== wc) return false;
      const senderFrame = event.senderFrame;
      const mainFrame = wc.mainFrame;
      if (senderFrame && mainFrame && senderFrame !== mainFrame) return false;
      return true;
    } catch (err) {
      return false;
    }
  }

  function unauthorized() {
    return { ok: false, error: 'unauthorized' };
  }

  const handlers = {
    [CHANNELS.bootstrap]: async () => {
      return buildBootstrap({
        app,
        windowManager,
        settingsStore,
        skinLoader,
        isDev: devFlag,
        isSelfTest: selfTestFlag,
      });
    },

    [CHANNELS.setIgnoreMouse]: async (_event, payload) => {
      // 契约：非布尔按 true 处理
      const desired = typeof payload === 'boolean' ? payload : true;
      const result = windowManager.setIgnoreMouse(desired);
      return {
        ok: true,
        ignore: !!(result && result.ignore),
        changed: !!(result && result.changed),
      };
    },

    [CHANNELS.dragBegin]: async () => {
      if (chatWindowController && typeof chatWindowController.handleDragStart === 'function') {
        try {
          chatWindowController.handleDragStart();
        } catch (err) {
          // ignore：暂隐对话窗失败不影响拖拽
        }
      }
      const pos = roundPosition(windowManager.startDrag());
      return { ok: true, position: pos };
    },

    [CHANNELS.dragEnd]: async () => {
      const pos = roundPosition(windowManager.endDrag());
      if (chatWindowController && typeof chatWindowController.handleDragEnd === 'function') {
        try {
          chatWindowController.handleDragEnd();
        } catch (err) {
          // ignore：拖拽结束后恢复对话窗失败不影响坐标保存
        }
      }
      return { ok: true, position: pos };
    },

    [CHANNELS.reportState]: async (_event, payload) => {
      const state = windowManager.reportState(payload);
      return { ok: true, state };
    },

    [CHANNELS.reloadSkins]: async () => {
      const scan = skinLoader.loadSkins();
      return {
        ok: true,
        skins: scan.skins,
        skinDir: skinLoader.getSkinDir(),
      };
    },

    [CHANNELS.quit]: async () => {
      // 先返回 { ok:true }，再异步保存坐标并退出（契约 §4 / §10）
      setImmediate(() => {
        try {
          windowManager.quitSafely();
        } catch (err) {
          console.warn(`[Hakimi] pet:quit 退出失败：${err && err.message ? err.message : err}`);
          try {
            if (app && typeof app.quit === 'function') app.quit();
          } catch (err2) {
            // ignore
          }
        }
      });
      return { ok: true };
    },

    [CHANNELS.getUserSettings]: async () => {
      return { ok: true, userSettings: readUserSettings() };
    },

    [CHANNELS.updateUserSettings]: async (_event, patch) => {
      if (!petControls) return { ok: false, error: 'unavailable' };
      const payload = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
      const rawScale =
        typeof payload.scale === 'number' && Number.isFinite(payload.scale)
          ? payload.scale
          : payload.window &&
              typeof payload.window.scale === 'number' &&
              Number.isFinite(payload.window.scale)
            ? payload.window.scale
            : null;
      if (rawScale !== null && typeof petControls.setScale === 'function') {
        const scaleResult = await petControls.setScale(rawScale);
        return scaleResult && typeof scaleResult === 'object'
          ? scaleResult
          : { ok: false, error: 'invalid-result' };
      }
      if (typeof petControls.updateUserSettings !== 'function') {
        return { ok: false, error: 'unavailable' };
      }
      const result = await petControls.updateUserSettings(patch);
      return result && typeof result === 'object' ? result : { ok: false, error: 'invalid-result' };
    },

    [CHANNELS.sendChat]: async (_event, payload) => {
      // 聊天接口：统一由 dispatchChatMessage 路由（口语闹钟 / 普通聊天 / 看屏幕识图 / 截屏失败友好提示），
      // 与微信风对话窗 chat:send 共用同一套逻辑。
      return dispatchChatMessage(
        { chatService, screenCapture, alarmManager, alarmAiExtractor, studyPlan, studyFolder },
        payload
      );
    },

    [CHANNELS.petHover]: async (_event, payload) => {
      if (chatWindowController && typeof chatWindowController.setPetHover === 'function') {
        return chatWindowController.setPetHover(payload === true);
      }
      return { ok: true, hovering: false };
    },

    [CHANNELS.toggleChatWindow]: async () => {
      if (chatWindowController && typeof chatWindowController.toggle === 'function') {
        return chatWindowController.toggle();
      }
      return { ok: false, error: 'unavailable' };
    },

    [CHANNELS.openSettings]: async () => {
      // Task 3.3：双击桌宠本体一键打开基础设置（与托盘菜单「基础设置」复用同一套 settingsWindowController.open 逻辑）
      if (!openSettings) return { ok: false, error: 'unavailable' };
      try {
        openSettings();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err && err.message ? String(err.message) : 'open-failed' };
      }
    },

    [CHANNELS.focusWindow]: async () => {
      let focused = false;
      if (windowManager && typeof windowManager.focusWindow === 'function') {
        focused = !!windowManager.focusWindow();
      }
      return { ok: true, focused };
    },
  };

  // Task 5.1：仅当注入自定义素材管理器时追加该可选通道（保持既有契约通道集合不变）
  if (customAssets && typeof customAssets.getState === 'function') {
    handlers['pet:get-custom-assets'] = async () => {
      try {
        const st = customAssets.getState();
        return Object.assign({ ok: true }, st && typeof st === 'object' ? st : { version: 1, slots: {} });
      } catch (err) {
        return { ok: false, error: err && err.message ? String(err.message) : 'internal-error' };
      }
    };
  }

  const registered = [];

  function wrap(channel, fn) {
    return async (event, ...args) => {
      if (!isAuthorized(event)) return unauthorized();
      try {
        return await fn(event, ...args);
      } catch (err) {
        console.warn(
          `[Hakimi] IPC ${channel} 处理失败：${err && err.message ? err.message : err}`
        );
        return { ok: false, error: err && err.message ? String(err.message) : 'internal-error' };
      }
    };
  }

  for (const channel of Object.keys(handlers)) {
    try {
      ipcMain.removeHandler(channel);
    } catch (err) {
      // ignore：尚未注册
    }
    ipcMain.handle(channel, wrap(channel, handlers[channel]));
    registered.push(channel);
  }

  return {
    channels: registered.slice(),
    dispose() {
      for (const channel of registered) {
        try {
          ipcMain.removeHandler(channel);
        } catch (err) {
          // ignore
        }
      }
    },
  };
}

module.exports = {
  registerIpcHandlers,
  buildBootstrap,
  APP_FALLBACK_NAME,
};
