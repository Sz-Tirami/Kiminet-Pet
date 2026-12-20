'use strict';

/**
 * Hakimi 桌宠 · preload（sandbox:true）
 *
 * 约束（契约 §2.9 / §6）：
 * - 只 require('electron')；不 require 相对模块（sandbox 下不可用）。
 * - 通道名内联，必须与 src/shared/ipc.js 的 CHANNELS 保持一致。
 * - 只通过 contextBridge 暴露 window.hakimi；不暴露 Node / ipcRenderer 原语。
 */

const { contextBridge, ipcRenderer } = require('electron');

// 与 src/shared/ipc.js · CHANNELS 保持一致（sandbox 下不能 require 相对文件）
const CHANNELS = Object.freeze({
  bootstrap: 'pet:bootstrap',
  setIgnoreMouse: 'pet:set-ignore-mouse',
  dragBegin: 'pet:drag-begin',
  dragEnd: 'pet:drag-end',
  reportState: 'pet:report-state',
  reloadSkins: 'pet:reload-skins',
  quit: 'pet:quit',
  setState: 'pet:set-state',
  ping: 'pet:ping',
  getUserSettings: 'pet:get-user-settings',
  updateUserSettings: 'pet:update-user-settings',
  sendChat: 'pet:send-chat',
  focusWindow: 'pet:focus-window',
  petHover: 'pet:pet-hover',
  toggleChatWindow: 'pet:toggle-chat-window',
  openSettings: 'pet:open-settings',
  // Task 5.1：自定义素材更新通知 / 读取当前生效自定义素材 URL
  skinsUpdated: 'pet:skins-updated',
  getCustomAssets: 'pet:get-custom-assets',
  // Task 3.1：口语闹钟（渲染层常驻提醒气泡）
  alarmGetState: 'alarm:get-state',
  alarmAck: 'alarm:ack',
  alarmEvent: 'alarm:event',
  // Task 3.2：防摸鱼炸毛警告（渲染层常驻「我错了这就学」气泡）
  studyGuardGetState: 'study-guard:get-state',
  studyGuardApologize: 'study-guard:apologize',
  studyGuardEvent: 'study-guard:event',
  // Task 3.3：学习计划三段式桌面提醒（remind 傲娇催促气泡 / hiss 超时炸毛气泡与提示音 / UI 打卡夸夸气泡）
  studyPlanEvent: 'study-plan:event',
  // Task 5.2：免打扰模式（恢复后逐条提醒气泡；与 dnd-manager.js · DND_IPC_CHANNELS 一致）
  dndGetState: 'dnd:get-state',
  dndStart: 'dnd:start',
  dndStop: 'dnd:stop',
  dndAckNext: 'dnd:ack-next',
  dndEvent: 'dnd:event',
});

const fallbackPlatform =
  typeof process !== 'undefined' && process && typeof process.platform === 'string'
    ? process.platform
    : 'win32';

function normalizeStatePayload(payload, fallbackSource) {
  const source =
    payload && typeof payload.source === 'string' && payload.source
      ? payload.source
      : fallbackSource;
  const state = payload && typeof payload.state === 'string' ? payload.state : '';
  return { state, source };
}

function normalizePingPayload(payload) {
  const source =
    payload && typeof payload.source === 'string' && payload.source
      ? payload.source
      : 'second-instance';
  return { source };
}

function normalizeAlarmEvent(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const normalizeList = (list) =>
    Array.isArray(list)
      ? list
          .filter((a) => a && typeof a === 'object' && typeof a.id === 'string')
          .map((a) => ({
            id: a.id,
            title: typeof a.title === 'string' && a.title ? a.title : '时间到啦！',
            triggerAt: Number(a.triggerAt) || 0,
            status: typeof a.status === 'string' ? a.status : 'ringing',
          }))
      : [];
  return {
    type: typeof src.type === 'string' ? src.type : 'sync',
    alarms: normalizeList(src.alarms),
    newlyTriggered: normalizeList(src.newlyTriggered),
    alarmSound: src.alarmSound !== false,
  };
}

function normalizeStudyGuardFish(fish) {
  if (!fish || typeof fish !== 'object') return null;
  return {
    processName: typeof fish.processName === 'string' ? fish.processName : '',
    title: typeof fish.title === 'string' ? fish.title : '',
  };
}

function normalizeStudyGuardState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const levelNum = Number(raw.level);
  return {
    active: !!raw.active,
    status: typeof raw.status === 'string' ? raw.status : 'off',
    level: levelNum >= 2 ? 2 : levelNum === 1 ? 1 : 0,
    currentFish: normalizeStudyGuardFish(raw.currentFish),
    hissSound: raw.hissSound !== false,
    todayFishCount: Number(raw.todayFishCount) || 0,
    recheckSeconds: Number(raw.recheckSeconds) || 0,
    graceRemainingSeconds: Number(raw.graceRemainingSeconds) || 0,
  };
}

function normalizeStudyGuardEvent(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const state = normalizeStudyGuardState(src.state);
  const levelNum = Number(src.level);
  const level = levelNum >= 2 ? 2 : levelNum === 1 ? 1 : 0;
  const fish = normalizeStudyGuardFish(src.fish) || (state ? state.currentFish : null);
  return {
    type: typeof src.type === 'string' ? src.type : 'sync',
    level,
    fish,
    hissSound: src.hissSound !== false && (!state || state.hissSound !== false),
    recheckSeconds: Number(src.recheckSeconds) || (state ? state.recheckSeconds : 0),
    state,
  };
}

function normalizeDndReminder(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    source: raw.source === 'study-plan' ? 'study-plan' : 'alarm',
    title: typeof raw.title === 'string' && raw.title ? raw.title : '错过的提醒',
    message: typeof raw.message === 'string' ? raw.message : '',
    level: typeof raw.level === 'string' ? raw.level : 'remind',
    createdAt: Number(raw.createdAt) || 0,
  };
}

function normalizeDndState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    active: !!raw.active,
    startedAt: Number(raw.startedAt) || null,
    untilAt: Number(raw.untilAt) || null,
    remainingMs: Number(raw.remainingMs) || 0,
    remainingMinutes: Number(raw.remainingMinutes) || 0,
    queuedCount: Number(raw.queuedCount) || 0,
    replaying: !!raw.replaying,
    currentReminder: normalizeDndReminder(raw.currentReminder),
    progressText: typeof raw.progressText === 'string' ? raw.progressText : '',
  };
}

function normalizeDndEvent(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const state = normalizeDndState(src.state);
  const reminder =
    normalizeDndReminder(src.reminder) || normalizeDndReminder(src.item) || (state ? state.currentReminder : null);
  return {
    type: typeof src.type === 'string' ? src.type : 'sync',
    reminder,
    progressText:
      typeof src.progressText === 'string'
        ? src.progressText
        : state && state.progressText
          ? state.progressText
          : '',
    queuedCount: Number(src.queuedCount) || (state ? state.queuedCount : 0),
    state,
  };
}

/**
 * 订阅主进程 → 渲染层的 send 通道，返回取消订阅函数。
 * 回调异常被捕获并 warn，不让异常穿透 Electron 事件循环。
 */
function subscribe(channel, callback, buildPayload, fallbackSource) {
  if (typeof callback !== 'function') return function noop() {};
  const listener = (_event, payload) => {
    try {
      callback(buildPayload(payload));
    } catch (err) {
      console.warn(`[Hakimi] ${channel} 回调异常：${err && err.message ? err.message : err}`);
    }
  };
  ipcRenderer.on(channel, listener);
  let removed = false;
  return function unsubscribe() {
    if (removed) return;
    removed = true;
    try {
      ipcRenderer.removeListener(channel, listener);
    } catch (err) {
      // ignore
    }
  };
}

const bridge = {
  platform: fallbackPlatform,

  getBootstrap() {
    return ipcRenderer.invoke(CHANNELS.bootstrap);
  },

  setIgnoreMouseEvents(ignore) {
    // 非布尔按 true 处理（与主进程一致）
    return ipcRenderer.invoke(CHANNELS.setIgnoreMouse, typeof ignore === 'boolean' ? ignore : true);
  },

  dragBegin() {
    return ipcRenderer.invoke(CHANNELS.dragBegin);
  },

  dragEnd() {
    return ipcRenderer.invoke(CHANNELS.dragEnd);
  },

  reportState(state) {
    return ipcRenderer.invoke(CHANNELS.reportState, typeof state === 'string' ? state : '');
  },

  reloadSkins() {
    return ipcRenderer.invoke(CHANNELS.reloadSkins);
  },

  quit() {
    return ipcRenderer.invoke(CHANNELS.quit);
  },

  /** 读取持久化的基础开关（置顶 / 学习监督模式）。 */
  getUserSettings() {
    return ipcRenderer.invoke(CHANNELS.getUserSettings);
  },

  /** 更新基础开关并落盘到 data/settings.json。 */
  updateUserSettings(patch) {
    const safePatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    return ipcRenderer.invoke(CHANNELS.updateUserSettings, safePatch);
  },

  /**
   * 聊天发送接口：转发给主进程 chat-service（通用大模型）。
   * Task 2.2：第二个参数 `{ withScreen: true }` 表示点亮小眼睛，下一条自动截屏识图；
   * 不带参数仍发送纯字符串，保持向后兼容。
   */
  sendChat(text, options) {
    var safeText = typeof text === 'string' ? text : '';
    var withScreen = options === true || (options && typeof options === 'object' && options.withScreen === true);
    if (withScreen) return ipcRenderer.invoke(CHANNELS.sendChat, { text: safeText, withScreen: true });
    return ipcRenderer.invoke(CHANNELS.sendChat, safeText);
  },

  /** 让桌宠窗口获得键盘焦点（聊天输入框打开时使用）。 */
  focusWindow() {
    return ipcRenderer.invoke(CHANNELS.focusWindow);
  },

  /** 上报鼠标是否悬停在桌宠本体上（主进程据此约 180ms 后自动弹出微信风对话窗）。 */
  petHover(hovering) {
    return ipcRenderer.invoke(CHANNELS.petHover, hovering === true);
  },

  /** 双击桌宠或快捷操作：切换微信风对话窗显示 / 收起。 */
  toggleChatWindow() {
    return ipcRenderer.invoke(CHANNELS.toggleChatWindow);
  },

  /** Task 3.3：双击桌宠本体：通知主进程打开（或置前聚焦）基础设置面板。 */
  openSettings() {
    return ipcRenderer.invoke(CHANNELS.openSettings);
  },

  /** Task 3.1：读取当前正在响铃的闹钟与提示音开关（页面加载后恢复常驻气泡）。 */
  getAlarmState() {
    return ipcRenderer.invoke(CHANNELS.alarmGetState);
  },

  /** Task 3.1：点击「收到啦」确认某个响铃闹钟（主进程落盘并按需恢复桌宠状态）。 */
  acknowledgeAlarm(id) {
    return ipcRenderer.invoke(CHANNELS.alarmAck, typeof id === 'string' ? id : '');
  },

  /** Task 3.1：订阅主进程闹钟事件（ring 响铃公告 / sync 状态同步）。返回取消订阅函数。 */
  onAlarmEvent(callback) {
    return subscribe(
      CHANNELS.alarmEvent,
      callback,
      (payload) => normalizeAlarmEvent(payload),
      'sync'
    );
  },

  /** Task 3.2：读取防摸鱼巡逻当前状态（用于页面加载后恢复常驻炸毛警告）。 */
  getStudyGuardState() {
    return ipcRenderer.invoke(CHANNELS.studyGuardGetState);
  },

  /** Task 3.2：点击「我错了这就学」——通知主进程进入复查宽限态。 */
  studyGuardApologize() {
    return ipcRenderer.invoke(CHANNELS.studyGuardApologize);
  },

  /** Task 3.2：订阅主进程防摸鱼事件（hiss 炸毛 / grace 认错复查 / calm 消气 / off 关闭）。返回取消订阅函数。 */
  onStudyGuardEvent(callback) {
    return subscribe(
      CHANNELS.studyGuardEvent,
      callback,
      (payload) => normalizeStudyGuardEvent(payload),
      'sync'
    );
  },

  /** Task 3.3：订阅学习计划桌面反馈事件（remind / hiss / praise）。返回取消订阅函数。 */
  onStudyPlanEvent(callback) {
    return subscribe(
      CHANNELS.studyPlanEvent,
      callback,
      (payload) => {
        const src = payload && typeof payload === 'object' ? payload : {};
        return {
          type: typeof src.type === 'string' ? src.type : 'sync',
          bubbleText: typeof src.bubbleText === 'string' ? src.bubbleText : '',
          playSound: src.playSound === true,
          via: typeof src.via === 'string' ? src.via : '',
          allDone: !!src.allDone,
        };
      },
      'sync'
    );
  },

  /** Task 5.2：读取免打扰模式状态（是否开启 / 剩余时间 / 已拦截条数 / 当前回放提醒）。 */
  getDndState() {
    return ipcRenderer.invoke(CHANNELS.dndGetState);
  },

  /** Task 5.2：开启免打扰模式（0.1 ~ 24 小时）。 */
  startDnd(durationHours) {
    return ipcRenderer.invoke(CHANNELS.dndStart, { durationHours: Number(durationHours) });
  },

  /** Task 5.2：提前结束免打扰模式。 */
  stopDnd() {
    return ipcRenderer.invoke(CHANNELS.dndStop);
  },

  /** Task 5.2：点击「收到啦」确认当前免打扰期间错过的提醒，并弹出下一条。 */
  ackDndReminder() {
    return ipcRenderer.invoke(CHANNELS.dndAckNext);
  },

  /** Task 5.2：订阅免打扰事件（dnd-reminder / dnd-replay-done / dnd-started / dnd-stopped）。返回取消订阅函数。 */
  onDndEvent(callback) {
    return subscribe(
      CHANNELS.dndEvent,
      callback,
      (payload) => normalizeDndEvent(payload),
      'sync'
    );
  },

  /** Task 5.1：读取当前生效的自定义素材 URL（哈气/闹钟音效试听与播放用）。 */
  getCustomAssetsState() {
    return ipcRenderer.invoke(CHANNELS.getCustomAssets);
  },

  /** Task 5.1：订阅自定义素材更新（主进程刷新皮肤后通知渲染层重载立绘）。返回取消订阅函数。 */
  onSkinsUpdated(callback) {
    if (typeof callback !== 'function') return function noop() {};
    const listener = (_event, payload) => {
      try {
        callback(payload && typeof payload === 'object' ? payload : {});
      } catch (err) {
        console.warn('[Hakimi] 皮肤更新事件回调异常：' + (err && err.message ? err.message : err));
      }
    };
    ipcRenderer.on(CHANNELS.skinsUpdated, listener);
    return function unsubscribe() {
      try {
        ipcRenderer.removeListener(CHANNELS.skinsUpdated, listener);
      } catch (err) {
        /* ignore */
      }
    };
  },

  onSetState(callback) {
    return subscribe(
      CHANNELS.setState,
      callback,
      (payload) => normalizeStatePayload(payload, 'main'),
      'main'
    );
  },

  onPing(callback) {
    return subscribe(
      CHANNELS.ping,
      callback,
      (payload) => normalizePingPayload(payload),
      'second-instance'
    );
  },
};

if (typeof contextBridge !== 'undefined' && contextBridge && typeof contextBridge.exposeInMainWorld === 'function') {
  contextBridge.exposeInMainWorld('hakimi', bridge);
}
