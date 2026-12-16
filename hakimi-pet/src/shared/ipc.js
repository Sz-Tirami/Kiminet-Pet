'use strict';

/**
 * Hakimi 桌宠 · IPC 通道常量（主进程 require；preload 因 sandbox 内联同名常量，见 docs/INTERFACES.md §4）。
 */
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
  // Task 1.2：本地用户基础设置、聊天接口（第二阶段替换为真实大模型 API）、窗口聚焦
  getUserSettings: 'pet:get-user-settings',
  updateUserSettings: 'pet:update-user-settings',
  sendChat: 'pet:send-chat',
  focusWindow: 'pet:focus-window',
  // Task 2.2-polish：悬停小猫弹出微信风对话窗 / 双击切换对话窗
  petHover: 'pet:pet-hover',
  toggleChatWindow: 'pet:toggle-chat-window',
  // Task 3.3：双击桌宠本体一键打开基础设置面板（复用托盘菜单同一套逻辑）
  openSettings: 'pet:open-settings',
});

module.exports = { CHANNELS };
