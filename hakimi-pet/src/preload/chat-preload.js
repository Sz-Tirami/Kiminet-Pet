'use strict';

/**
 * Hakimi 桌宠 · 微信风对话窗 preload（sandbox:true）
 *
 * 约束：
 * - 只 require('electron')；不 require 相对模块（sandbox 下不可用）。
 * - 通道名内联，与 src/main/chat-window.js 的 CHAT_IPC_CHANNELS 保持一致：
 *   chat:get-state / chat:send / chat:clear / chat:set-ui-state / chat:close。
 * - 只通过 contextBridge 暴露 window.hakimiChat；不暴露 Node / ipcRenderer 原语。
 */

const { contextBridge, ipcRenderer } = require('electron');

const CHAT_CHANNELS = Object.freeze({
  getState: 'chat:get-state',
  send: 'chat:send',
  clear: 'chat:clear',
  setUiState: 'chat:set-ui-state',
  close: 'chat:close',
  getStudyPlan: 'chat:get-study-plan',
  studyPlanAction: 'chat:study-plan-action',
  studyPlanEvent: 'chat:study-plan-event',
  avatarChanged: 'chat:avatar-changed',
});

const currentPlatform =
  typeof process !== 'undefined' && process && typeof process.platform === 'string'
    ? process.platform
    : 'win32';

function toPlainPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  return patch;
}

const chatBridge = {
  platform: currentPlatform,

  /** 读取初始状态：历史消息（用于重载后恢复气泡）与「钉住」状态。 */
  getState() {
    return ipcRenderer.invoke(CHAT_CHANNELS.getState);
  },

  /** 发送一条消息；options.withScreen=true 时由主进程统一触发隐身截屏识图。 */
  send(text, options) {
    const safeText = typeof text === 'string' ? text : '';
    const withScreen = !!(options && typeof options === 'object' && options.withScreen === true);
    return ipcRenderer.invoke(CHAT_CHANNELS.send, { text: safeText, withScreen });
  },

  /** 清空多轮对话（同时清空主进程 chat-service 上下文历史）。 */
  clear() {
    return ipcRenderer.invoke(CHAT_CHANNELS.clear);
  },

  /** 上报指针是否位于对话窗内 / 输入框是否聚焦 / 钉住开关。 */
  setUiState(patch) {
    return ipcRenderer.invoke(CHAT_CHANNELS.setUiState, toPlainPatch(patch));
  },

  /** 请求主进程收起对话窗（Esc / 标题栏关闭按钮）。 */
  close() {
    return ipcRenderer.invoke(CHAT_CHANNELS.close);
  },

  /** Task 5.1：订阅主进程自定义头像更新（返回取消订阅函数）。 */
  onAvatarChange(callback) {
    if (typeof callback !== 'function') return function noop() {};
    const listener = (_event, payload) => {
      try {
        callback(payload && typeof payload === 'object' ? payload : {});
      } catch (err) {
        console.warn('[Hakimi] 头像更新事件回调异常：' + (err && err.message ? err.message : err));
      }
    };
    ipcRenderer.on(CHAT_CHANNELS.avatarChanged, listener);
    return function unsubscribe() {
      try {
        ipcRenderer.removeListener(CHAT_CHANNELS.avatarChanged, listener);
      } catch (err) {
        /* ignore */
      }
    };
  },

  /** Task 3.3：读取今日学习计划打卡清单状态。 */
  getStudyPlanState() {
    return ipcRenderer.invoke(CHAT_CHANNELS.getStudyPlan);
  },

  /** Task 3.3：清单操作：{ action:'complete'|'delay'|'clear', id?, minutes? }。 */
  studyPlanAction(payload) {
    return ipcRenderer.invoke(CHAT_CHANNELS.studyPlanAction, toPlainPatch(payload));
  },

  /** Task 3.3：订阅学习计划事件（三段式反馈/状态同步），返回取消订阅函数。 */
  onStudyPlanEvent(callback) {
    if (typeof callback !== 'function') return function noop() {};
    const listener = (_event, payload) => {
      try {
        callback(payload && typeof payload === 'object' ? payload : {});
      } catch (err) {
        console.warn('[Hakimi] 学习计划事件回调异常：' + (err && err.message ? err.message : err));
      }
    };
    ipcRenderer.on(CHAT_CHANNELS.studyPlanEvent, listener);
    return function unsubscribe() {
      try {
        ipcRenderer.removeListener(CHAT_CHANNELS.studyPlanEvent, listener);
      } catch (err) {
        /* ignore */
      }
    };
  },
};

if (
  typeof contextBridge !== 'undefined' &&
  contextBridge &&
  typeof contextBridge.exposeInMainWorld === 'function'
) {
  contextBridge.exposeInMainWorld('hakimiChat', chatBridge);
}
