'use strict';

/**
 * Hakimi 桌宠 · 用户基础开关控制层（纯 Node，无 Electron 依赖，可单测）
 *
 * 统一封装「窗口置顶 / 学习监督模式 / 显隐 / 置前 / 安全退出」：
 * - 持久化交给 settingsStore.updateUserSettings（data/settings.json）；
 * - 窗口行为交给 windowManager（所有方法均用 typeof 防御，缺失时安全兜底）；
 * - 状态变化通过 onChange(state) 通知外部（托盘菜单刷新、主进程广播等），回调异常只告警。
 *
 * 兼容扁平 patch：{ alwaysOnTop?, studyMode? }
 * 与嵌套 patch：{ window: { alwaysOnTop? }, pet: { studyMode? } }
 */

const SETTINGS_KEYS = Object.freeze(['alwaysOnTop', 'studyMode']);
const SCALE_MIN = 0.5;
const SCALE_MAX = 1.5;
const SCALE_DEFAULT = 0.75;

/** 归一化桌宠缩放比例（0.5~1.5，两位小数）；非法返回 null。 */
function normalizePetScale(value) {
  if (typeof value !== 'number' || !isFinite(value)) return null;
  const clamped = Math.min(SCALE_MAX, Math.max(SCALE_MIN, value));
  return Math.round(clamped * 100) / 100;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 从任意 patch 中只提取合法的布尔字段（扁平优先，其次嵌套）。
 * @param {*} patch
 * @returns {{alwaysOnTop?: boolean, studyMode?: boolean}}
 */
function pickUserSettingsPatch(patch) {
  const picked = {};
  if (!isPlainObject(patch)) return picked;
  if (typeof patch.alwaysOnTop === 'boolean') picked.alwaysOnTop = patch.alwaysOnTop;
  if (typeof patch.studyMode === 'boolean') picked.studyMode = patch.studyMode;
  if (picked.alwaysOnTop === undefined && isPlainObject(patch.window)) {
    if (typeof patch.window.alwaysOnTop === 'boolean') picked.alwaysOnTop = patch.window.alwaysOnTop;
  }
  if (picked.studyMode === undefined && isPlainObject(patch.pet)) {
    if (typeof patch.pet.studyMode === 'boolean') picked.studyMode = patch.pet.studyMode;
  }
  return picked;
}

/**
 * 将任意来源的用户设置归一化为 { alwaysOnTop:boolean, studyMode:boolean }。
 * raw 中缺失/非布尔的字段回落到 base。
 */
function normalizeUserSettings(raw, base) {
  const fallback = isPlainObject(base) ? base : {};
  const src = isPlainObject(raw) ? raw : {};
  return {
    alwaysOnTop:
      typeof src.alwaysOnTop === 'boolean'
        ? src.alwaysOnTop
        : typeof fallback.alwaysOnTop === 'boolean'
          ? fallback.alwaysOnTop
          : true,
    studyMode:
      typeof src.studyMode === 'boolean'
        ? src.studyMode
        : typeof fallback.studyMode === 'boolean'
          ? fallback.studyMode
          : false,
  };
}

function errorMessage(err, fallback) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback || 'internal-error';
}

/**
 * @param {{settingsStore?: object, windowManager?: object, onChange?: Function}} options
 */
function createPetControls(options) {
  const opts = isPlainObject(options) ? options : {};
  const settingsStore = opts.settingsStore || {};
  const windowManager = opts.windowManager || {};
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : null;

  /** 调用 settingsStore.getSettings() 并兜底空对象。 */
  function readRawSettings() {
    if (typeof settingsStore.getSettings !== 'function') return {};
    try {
      const s = settingsStore.getSettings();
      return isPlainObject(s) ? s : {};
    } catch (err) {
      return {};
    }
  }

  /**
   * 读取当前用户基础开关：
   * 优先 settingsStore.getUserSettings()；缺失时从 getSettings().window.alwaysOnTop 回退，studyMode=false。
   */
  function readUserSettings() {
    const settings = readRawSettings();
    const win = isPlainObject(settings.window) ? settings.window : {};
    const fallback = {
      alwaysOnTop: typeof win.alwaysOnTop === 'boolean' ? win.alwaysOnTop : true,
      studyMode: false,
    };
    if (typeof settingsStore.getUserSettings === 'function') {
      try {
        const raw = settingsStore.getUserSettings();
        if (isPlainObject(raw)) return normalizeUserSettings(raw, fallback);
      } catch (err) {
        // 回退到 getSettings()
      }
    }
    return fallback;
  }

  function safeVisible() {
    if (typeof windowManager.isPetVisible === 'function') {
      try {
        return !!windowManager.isPetVisible();
      } catch (err) {
        // 兜底
      }
    }
    return true;
  }

  function safeCurrentState() {
    if (typeof windowManager.getCurrentState === 'function') {
      try {
        const s = windowManager.getCurrentState();
        if (typeof s === 'string' && s) return s;
      } catch (err) {
        // 兜底
      }
    }
    return 'idle';
  }

  /** 当前完整状态快照（读失败也返回安全默认值）。 */
  function getState() {
    let userSettings;
    try {
      userSettings = readUserSettings();
    } catch (err) {
      userSettings = { alwaysOnTop: true, studyMode: false };
    }
    return {
      alwaysOnTop: !!userSettings.alwaysOnTop,
      studyMode: !!userSettings.studyMode,
      visible: safeVisible(),
      currentState: safeCurrentState(),
    };
  }

  /** 触发 onChange(state)，回调异常不外抛。 */
  function notifyChange(stateOverride) {
    if (!onChange) return;
    let snapshot = stateOverride;
    if (!snapshot) {
      try {
        snapshot = getState();
      } catch (err) {
        snapshot = { alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' };
      }
    }
    try {
      onChange(snapshot);
    } catch (err) {
      console.warn(`[Hakimi] 用户设置变更回调异常：${errorMessage(err)}`);
    }
  }

  /** 调用 windowManager 可选方法（缺失/异常都吞掉）。 */
  function invokeWindowManager(method, arg) {
    if (typeof windowManager[method] !== 'function') return undefined;
    try {
      return windowManager[method](arg);
    } catch (err) {
      console.warn(`[Hakimi] windowManager.${method} 调用失败：${errorMessage(err)}`);
      return undefined;
    }
  }

  /**
   * 更新用户基础设置并即时应用到窗口。
   * @param {object} patch 扁平 {alwaysOnTop?, studyMode?} 或嵌套 {window:{alwaysOnTop}, pet:{studyMode}}
   */
  function updateUserSettings(patch) {
    const picked = pickUserSettingsPatch(patch);
    const keys = Object.keys(picked);
    if (keys.length === 0) {
      return { ok: false, error: 'invalid-patch', state: getState() };
    }
    try {
      if (typeof settingsStore.updateUserSettings !== 'function') {
        return { ok: false, error: 'settings-unavailable', state: getState() };
      }
      const res = settingsStore.updateUserSettings(picked);
      if (!res || res.ok !== true) {
        return {
          ok: false,
          error: (res && typeof res.error === 'string' && res.error) || 'update-failed',
          state: getState(),
        };
      }
      const after = readUserSettings();
      const userSettings = normalizeUserSettings(res.userSettings, {
        alwaysOnTop: picked.alwaysOnTop !== undefined ? picked.alwaysOnTop : after.alwaysOnTop,
        studyMode: picked.studyMode !== undefined ? picked.studyMode : after.studyMode,
      });
      if (picked.alwaysOnTop !== undefined) {
        invokeWindowManager('setAlwaysOnTop', userSettings.alwaysOnTop);
      }
      if (picked.studyMode !== undefined) {
        // 开启学习监督 → 进入 focus（监督专注）状态；关闭 → 回到 idle（待机）
        invokeWindowManager('requestState', userSettings.studyMode ? 'focus' : 'idle');
      }
      const state = getState();
      notifyChange(state);
      return {
        ok: true,
        persisted: !!res.persisted,
        userSettings,
        state,
      };
    } catch (err) {
      console.warn(`[Hakimi] 更新用户设置失败：${errorMessage(err)}`);
      return { ok: false, error: errorMessage(err), state: getState() };
    }
  }

  /** 设置窗口置顶（非布尔会被当作非法 patch 拒绝）。 */
  function setAlwaysOnTop(enabled) {
    return updateUserSettings({ alwaysOnTop: enabled });
  }

  /** 设置学习监督模式（非布尔会被当作非法 patch 拒绝）。 */
  function setStudyMode(enabled) {
    return updateUserSettings({ studyMode: enabled });
  }

  /** 当前桌宠缩放比例（优先 settingsStore.getScale，其次 windowManager.getScale，兜底 1.0）。 */
  function getScale() {
    if (typeof settingsStore.getScale === 'function') {
      try {
        const v = normalizePetScale(settingsStore.getScale());
        if (v !== null) return v;
      } catch (err) {
        // 回退
      }
    }
    if (typeof windowManager.getScale === 'function') {
      try {
        const v = normalizePetScale(windowManager.getScale());
        if (v !== null) return v;
      } catch (err) {
        // 回退
      }
    }
    return SCALE_DEFAULT;
  }

  /**
   * 设置桌宠缩放比例（0.5~1.5）：持久化到 data/settings.json 并即时应用到窗口。
   * @param {number} scale
   */
  function setScale(scale) {
    const normalized = normalizePetScale(scale);
    if (normalized === null) {
      return { ok: false, error: 'invalid-scale', scale: getScale(), state: getState() };
    }
    if (typeof settingsStore.updateScale !== 'function') {
      return { ok: false, error: 'settings-unavailable', scale: getScale(), state: getState() };
    }
    try {
      const res = settingsStore.updateScale(normalized);
      if (!res || res.ok !== true) {
        return {
          ok: false,
          error: (res && typeof res.error === 'string' && res.error) || 'update-failed',
          scale: getScale(),
          state: getState(),
        };
      }
      const appliedScale = normalizePetScale(res.scale);
      const finalScale = appliedScale !== null ? appliedScale : normalized;
      invokeWindowManager('setScale', finalScale);
      return {
        ok: true,
        persisted: !!res.persisted,
        scale: finalScale,
        state: getState(),
      };
    } catch (err) {
      console.warn(`[Hakimi] 更新桌宠大小失败：${errorMessage(err)}`);
      return { ok: false, error: errorMessage(err), scale: getScale(), state: getState() };
    }
  }

  /** 切换桌宠显示/隐藏。 */
  function toggleVisibility() {
    invokeWindowManager('togglePetVisibility');
    const state = getState();
    notifyChange(state);
    return { ok: true, state };
  }

  /** 把桌宠带到最前。 */
  function bringToFront() {
    invokeWindowManager('bringToFront');
    const state = getState();
    notifyChange(state);
    return { ok: true, state };
  }

  /** 读取是否处于鼠标穿透模式。 */
  function isClickThrough() {
    if (typeof windowManager.isClickThrough === 'function') {
      try {
        return !!windowManager.isClickThrough();
      } catch (err) {
        return false;
      }
    }
    return false;
  }

  /** 设置或切换鼠标穿透模式（Linux Wayland 下使用）。 */
  function setClickThrough(enabled) {
    const res = invokeWindowManager('setClickThrough', enabled);
    const state = getState();
    notifyChange(state);
    return {
      ok: true,
      clickThrough: res && typeof res.clickThrough === 'boolean' ? res.clickThrough : isClickThrough(),
      state,
    };
  }

  function toggleClickThrough() {
    return setClickThrough(!isClickThrough());
  }

  /** 安全退出（内部会保存坐标并退出）。 */
  function quit() {
    if (typeof windowManager.quitSafely !== 'function') {
      return { ok: false, error: 'quit-unavailable' };
    }
    try {
      windowManager.quitSafely();
      return { ok: true };
    } catch (err) {
      console.warn(`[Hakimi] 安全退出失败：${errorMessage(err)}`);
      return { ok: false, error: errorMessage(err) };
    }
  }

  return {
    getState,
    updateUserSettings,
    getScale,
    setScale,
    setAlwaysOnTop,
    setStudyMode,
    isClickThrough,
    setClickThrough,
    toggleClickThrough,
    toggleVisibility,
    bringToFront,
    quit,
    notifyChange,
  };
}

module.exports = {
  createPetControls,
  pickUserSettingsPatch,
  normalizeUserSettings,
  normalizePetScale,
  SETTINGS_KEYS,
  SCALE_MIN,
  SCALE_MAX,
  SCALE_DEFAULT,
};
