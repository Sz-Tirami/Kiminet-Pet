'use strict';

/**
 * Hakimi 桌宠 · 全局退出快捷键（Ctrl+Shift+Q）
 * 注册失败不阻塞启动：明确 console.warn 后继续运行。
 * 触发处理由调用方（main.js → windowManager.handlePanicQuit）负责：先保存坐标再 app.exit(0)。
 */

const electron = require('electron');
const globalShortcut =
  electron && typeof electron === 'object' && electron.globalShortcut
    ? electron.globalShortcut
    : null;

const DEFAULT_ACCELERATOR = 'Ctrl+Shift+Q';

let current = { accelerator: null, registered: false };

function normalizeAccelerator(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_ACCELERATOR;
}

/**
 * 注册退出快捷键。若同一快捷键已注册会先注销再注册（更换回调也生效）。
 * @param {string} accelerator 例如 'Ctrl+Shift+Q'
 * @param {Function} handler 触发回调
 * @returns {{registered: boolean, accelerator: string}}
 */
function registerPanicShortcut(accelerator, handler) {
  const accel = normalizeAccelerator(accelerator);
  const callback = typeof handler === 'function' ? handler : () => {};

  if (!globalShortcut) {
    console.warn(`[Hakimi] 全局快捷键模块不可用，退出快捷键 ${accel} 未注册；程序继续运行`);
    current = { accelerator: accel, registered: false };
    return { accelerator: accel, registered: false };
  }

  try {
    if (current.registered && current.accelerator) {
      globalShortcut.unregister(current.accelerator);
    }
  } catch (err) {
    // ignore：继续尝试注册
  }

  let registered = false;
  try {
    registered = globalShortcut.register(accel, () => {
      try {
        callback();
      } catch (err) {
        console.warn(`[Hakimi] 退出快捷键回调执行异常：${err && err.message ? err.message : err}`);
      }
    });
  } catch (err) {
    console.warn(`[Hakimi] 注册退出快捷键 ${accel} 时异常：${err && err.message ? err.message : err}`);
    registered = false;
  }

  if (!registered) {
    console.warn(
      `[Hakimi] 退出快捷键 ${accel} 注册失败（可能被其他程序占用）；程序继续运行，可结束进程退出`
    );
  }

  current = { accelerator: accel, registered: !!registered };
  return { accelerator: accel, registered: !!registered };
}

function unregisterPanicShortcut() {
  const accel = current.accelerator;
  if (globalShortcut && accel && current.registered) {
    try {
      globalShortcut.unregister(accel);
    } catch (err) {
      // ignore
    }
  }
  current = { accelerator: accel, registered: false };
  return { accelerator: accel, registered: false };
}

function isPanicShortcutRegistered() {
  if (!current.registered || !current.accelerator || !globalShortcut) return false;
  try {
    return !!globalShortcut.isRegistered(current.accelerator);
  } catch (err) {
    return false;
  }
}

function getPanicShortcut() {
  return { accelerator: current.accelerator, registered: isPanicShortcutRegistered() };
}

/** 注销全部全局快捷键（will-quit / 快捷键退出时调用）。 */
function unregisterAllShortcuts() {
  if (globalShortcut) {
    try {
      globalShortcut.unregisterAll();
    } catch (err) {
      // ignore
    }
  }
  current = { accelerator: current.accelerator, registered: false };
}

module.exports = {
  DEFAULT_ACCELERATOR,
  normalizeAccelerator,
  registerPanicShortcut,
  unregisterPanicShortcut,
  isPanicShortcutRegistered,
  getPanicShortcut,
  unregisterAllShortcuts,
};
