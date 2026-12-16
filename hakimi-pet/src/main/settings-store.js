'use strict';

/**
 * Hakimi 桌宠 · 配置与窗口状态存储（纯 Node，可脱离 Electron 单测）
 *
 * - 默认配置：`config/default-settings.json`（只读；缺失/损坏回落内置默认值，绝不回写）
 * - 用户设置：`data/settings.json`（持久化 alwaysOnTop / studyMode 开关及桌宠缩放 window.scale；
 *   缺失静默，损坏/非对象 warn 并忽略、不覆盖；先写 .tmp 再 rename 原子替换，失败回退直接写）
 * - 运行时窗口坐标：`data/window-state.json`（先写 .tmp 再 rename 原子替换；损坏静默忽略）
 * - 数据目录支持环境变量 HAKIMI_PET_DATA_DIR 覆盖（由 main.js 传入 dataDir）
 */

const fs = require('fs');
const path = require('path');
const states = require('../shared/states.js');

const DEFAULT_ACCELERATOR = 'Ctrl+Shift+Q';
const FEEDBACK_MODES = Object.freeze(['praise', 'bounce', 'none']);
// 桌宠缩放：以 320x380 为 100%，支持 50%~150%
const SCALE_MIN = 0.5;
const SCALE_MAX = 1.5;
const SCALE_DEFAULT = 0.75;
// 微信风对话窗记住的尺寸（Task 2.2-polish2）：越界夹紧，非法回落默认
const CHAT_WINDOW_SIZE_RULES = Object.freeze({
  width: Object.freeze({ min: 260, max: 760, fallback: 320 }),
  height: Object.freeze({ min: 300, max: 820, fallback: 420 }),
});

/**
 * 数值字段范围（契约 §10 settings-store）：越界夹紧到边界，非数值回落 fallback。
 */
const NUMBER_RULES = Object.freeze({
  window: Object.freeze({
    width: Object.freeze({ min: 240, max: 800, fallback: 320 }),
    height: Object.freeze({ min: 280, max: 900, fallback: 380 }),
    defaultMargin: Object.freeze({ min: 0, max: 400, fallback: 24 }),
    dragThresholdPx: Object.freeze({ min: 1, max: 40, fallback: 4 }),
    dragIntervalMs: Object.freeze({ min: 8, max: 50, fallback: 8 }),
  }),
  pet: Object.freeze({
    doubleClickPraiseMs: Object.freeze({ min: 200, max: 10000, fallback: 1400 }),
    doubleClickWindowMs: Object.freeze({ min: 150, max: 1000, fallback: 320 }),
    doubleClickDistancePx: Object.freeze({ min: 0, max: 100, fallback: 6 }),
    hitAlphaThreshold: Object.freeze({ min: 1, max: 254, fallback: 24 }),
  }),
});

/** 内置默认值与 config/default-settings.json 保持一致（配置缺失时的兜底）。 */
function builtInDefaults() {
  return {
    window: {
      width: 320,
      height: 380,
      defaultMargin: 24,
      dragThresholdPx: 4,
      dragIntervalMs: 8,
      alwaysOnTop: true,
    },
    pet: {
      defaultState: 'idle',
      doubleClickFeedback: 'praise',
      doubleClickPraiseMs: 1400,
      doubleClickWindowMs: 320,
      doubleClickDistancePx: 6,
      hitAlphaThreshold: 24,
    },
    shortcuts: {
      panicQuit: DEFAULT_ACCELERATOR,
    },
  };
}

const DEFAULT_SETTINGS = Object.freeze(builtInDefaults());

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeNumber(value, rule) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return rule.fallback;
  const clamped = Math.min(rule.max, Math.max(rule.min, value));
  return Math.round(clamped);
}

/**
 * 将任意输入归一化为合法配置对象：只保留契约字段；未知字段丢弃。
 * 数值越界夹紧，类型非法回落默认；枚举非法回落默认。
 */
function normalizeSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const winSrc = isPlainObject(src.window) ? src.window : {};
  const petSrc = isPlainObject(src.pet) ? src.pet : {};
  const shortcutsSrc = isPlainObject(src.shortcuts) ? src.shortcuts : {};

  const windowOut = {};
  for (const key of Object.keys(NUMBER_RULES.window)) {
    windowOut[key] = normalizeNumber(winSrc[key], NUMBER_RULES.window[key]);
  }
  windowOut.alwaysOnTop = typeof winSrc.alwaysOnTop === 'boolean' ? winSrc.alwaysOnTop : true;

  const petOut = {};
  for (const key of Object.keys(NUMBER_RULES.pet)) {
    petOut[key] = normalizeNumber(petSrc[key], NUMBER_RULES.pet[key]);
  }
  petOut.defaultState = states.isValidState(petSrc.defaultState)
    ? petSrc.defaultState
    : states.DEFAULT_STATE;
  petOut.doubleClickFeedback = FEEDBACK_MODES.indexOf(petSrc.doubleClickFeedback) !== -1
    ? petSrc.doubleClickFeedback
    : 'praise';

  const panicRaw = typeof shortcutsSrc.panicQuit === 'string' ? shortcutsSrc.panicQuit.trim() : '';
  const panicQuit = panicRaw || DEFAULT_ACCELERATOR;

  return {
    window: {
      width: windowOut.width,
      height: windowOut.height,
      defaultMargin: windowOut.defaultMargin,
      dragThresholdPx: windowOut.dragThresholdPx,
      dragIntervalMs: windowOut.dragIntervalMs,
      alwaysOnTop: windowOut.alwaysOnTop,
    },
    pet: {
      defaultState: petOut.defaultState,
      doubleClickFeedback: petOut.doubleClickFeedback,
      doubleClickPraiseMs: petOut.doubleClickPraiseMs,
      doubleClickWindowMs: petOut.doubleClickWindowMs,
      doubleClickDistancePx: petOut.doubleClickDistancePx,
      hitAlphaThreshold: petOut.hitAlphaThreshold,
    },
    shortcuts: {
      panicQuit,
    },
  };
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 归一化桌宠缩放比例：仅接受有限数值，夹紧到 [0.5, 1.5] 并保留两位小数。
 * @param {*} value
 * @returns {number|null} 非法返回 null
 */
function normalizeScale(value) {
  if (!isFiniteNumber(value)) return null;
  const clamped = Math.min(SCALE_MAX, Math.max(SCALE_MIN, value));
  return Math.round(clamped * 100) / 100;
}

/**
 * 归一化对话窗尺寸：缺省/非法回落默认 320×420，越界夹紧到 260~760 × 300~820。
 * @param {*} value
 * @returns {{width: number, height: number}}
 */
function normalizeChatWindowSize(value) {
  const src = isPlainObject(value) ? value : {};
  return {
    width: normalizeNumber(src.width, CHAT_WINDOW_SIZE_RULES.width),
    height: normalizeNumber(src.height, CHAT_WINDOW_SIZE_RULES.height),
  };
}

/**
 * 创建配置/窗口状态存储。
 * @param {{appRoot?: string, dataDir?: string, configPath?: string, skinDir?: string}} options
 */
function createSettingsStore(options) {
  const opts = isPlainObject(options) ? options : {};
  const appRoot = path.resolve(opts.appRoot || path.join(__dirname, '..', '..'));
  const dataDir = path.resolve(opts.dataDir || path.join(appRoot, 'data'));
  const configPath = path.resolve(
    opts.configPath || path.join(appRoot, 'config', 'default-settings.json')
  );
  const envSkinDir =
    typeof process.env.HAKIMI_PET_SKIN_DIR === 'string' && process.env.HAKIMI_PET_SKIN_DIR.trim()
      ? process.env.HAKIMI_PET_SKIN_DIR.trim()
      : '';
  const skinDir = path.resolve(opts.skinDir || envSkinDir || path.join(appRoot, 'skins', 'default'));

  const windowStatePath = path.join(dataDir, 'window-state.json');
  const userSettingsPath = path.join(dataDir, 'settings.json');
  const electronUserDataDir = path.join(dataDir, 'electron');

  const paths = Object.freeze({
    appRoot,
    configPath,
    dataDir,
    windowStatePath,
    userSettingsPath,
    electronUserDataDir,
    skinDir,
  });

  let settings = null;
  // 用户设置（与 getSettings 输出解耦：studyMode 只存在于此，不进入 normalizeSettings 结果）
  let userSettings = null;
  // 桌宠缩放（用户设置扩展字段；默认 0.75，未显式设置前不写入磁盘以保持旧 settings.json 结构兼容）
  let userScale = SCALE_DEFAULT;
  let hasExplicitScale = false;
  // 对话窗记住的尺寸（Task 2.2-polish2；未显式设置前不写入磁盘，默认 320×420）
  let chatWindowSize = { width: 320, height: 420 };
  let hasExplicitChatWindow = false;
  // 闹钟提示音开关（Task 3.1；未显式设置前不写入磁盘，默认 true 保持旧 settings.json 结构兼容）
  let alarmSound = true;
  let hasExplicitAlarmSound = false;

  function ensureDataDirs() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      console.warn(`[Hakimi] 创建数据目录失败（${dataDir}）：${err && err.message}`);
    }
    try {
      fs.mkdirSync(electronUserDataDir, { recursive: true });
    } catch (err) {
      console.warn(`[Hakimi] 创建 Electron userData 目录失败（${electronUserDataDir}）：${err && err.message}`);
    }
  }

  ensureDataDirs();

  /**
   * 静默读取 data/settings.json 中合法的布尔字段。
   * - 文件缺失：返回 null（不告警、不创建）
   * - 读取失败/JSON 损坏/顶层非对象：console.warn 并返回 null（不覆盖原文件、不崩溃）
   * - 合法对象：仅提取 window.alwaysOnTop / pet.studyMode 中的布尔值
   * @returns {{alwaysOnTop?: boolean, studyMode?: boolean}|null}
   */
  function readUserSettingsFile() {
    let text;
    try {
      text = fs.readFileSync(userSettingsPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      console.warn(`[Hakimi] 读取用户设置失败（${userSettingsPath}）：${err && err.message}，已忽略`);
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      console.warn(`[Hakimi] 用户设置格式损坏（${userSettingsPath}）：${err && err.message}，已忽略`);
      return null;
    }
    if (!isPlainObject(parsed)) {
      console.warn(`[Hakimi] 用户设置格式非法（${userSettingsPath}）：顶层必须为对象，已忽略`);
      return null;
    }
    const out = {};
    if (isPlainObject(parsed.window) && typeof parsed.window.alwaysOnTop === 'boolean') {
      out.alwaysOnTop = parsed.window.alwaysOnTop;
    }
    if (isPlainObject(parsed.pet) && typeof parsed.pet.studyMode === 'boolean') {
      out.studyMode = parsed.pet.studyMode;
    }
    if (isPlainObject(parsed.window)) {
      const parsedScale = normalizeScale(parsed.window.scale);
      if (parsedScale !== null) {
        out.scale = parsedScale;
        out.hasScale = true;
      }
    }
    if (isPlainObject(parsed.chatWindow)) {
      out.chatWindow = normalizeChatWindowSize(parsed.chatWindow);
      out.hasChatWindow = true;
    }
    if (typeof parsed.alarmSound === 'boolean') {
      out.alarmSound = parsed.alarmSound;
      out.hasAlarmSound = true;
    }
    return out;
  }

  /**
   * 原子写入 data/settings.json（确保 dataDir 存在 → 写 .tmp → rename）；
   * 失败时清理 .tmp 并回退直接写；仍失败则 warn。任何异常不向上抛。
   * @returns {boolean} 是否成功落盘
   */
  function writeUserSettingsFile(record) {
    const json = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      // 目录创建失败仍尝试写入，由下方写入报错并回退
    }
    const tmpPath = `${userSettingsPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, userSettingsPath);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        // ignore
      }
      console.warn(`[Hakimi] 原子写入用户设置失败（${err && err.message}），回退为直接写入`);
      try {
        fs.writeFileSync(userSettingsPath, json, 'utf8');
        return true;
      } catch (err2) {
        console.warn(`[Hakimi] 保存用户设置失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  /**
   * 读取并校验默认配置；读取失败/格式非法时回落内置默认值并 warn（不写回配置文件）。
   * 随后静默合并用户设置 data/settings.json：alwaysOnTop 覆盖到 settings.window.alwaysOnTop，
   * studyMode 单独保存于用户设置缓存（不进入 getSettings 输出结构）。
   * @returns {object} 归一化后的配置（副本）
   */
  function loadSettings() {
    let raw = null;
    try {
      const text = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(text);
      if (isPlainObject(parsed)) {
        raw = parsed;
      } else {
        console.warn(`[Hakimi] 默认配置格式非法（${configPath}），已使用内置默认值`);
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        console.warn(`[Hakimi] 未找到默认配置（${configPath}），已使用内置默认值`);
      } else {
        console.warn(`[Hakimi] 读取默认配置失败（${configPath}）：${err && err.message}，已使用内置默认值`);
      }
    }
    settings = normalizeSettings(raw);

    let alwaysOnTop = settings.window.alwaysOnTop;
    let studyMode = false;
    let scale = SCALE_DEFAULT;
    let explicitScale = false;
    let chatSize = { width: 320, height: 420 };
    let explicitChatSize = false;
    let storedAlarmSound = true;
    let explicitAlarmSound = false;
    const storedUser = readUserSettingsFile();
    if (storedUser) {
      if (typeof storedUser.alwaysOnTop === 'boolean') alwaysOnTop = storedUser.alwaysOnTop;
      if (typeof storedUser.studyMode === 'boolean') studyMode = storedUser.studyMode;
      if (storedUser.hasScale && typeof storedUser.scale === 'number') {
        scale = storedUser.scale;
        explicitScale = true;
      }
      if (storedUser.hasChatWindow && storedUser.chatWindow) {
        chatSize = { width: storedUser.chatWindow.width, height: storedUser.chatWindow.height };
        explicitChatSize = true;
      }
      if (storedUser.hasAlarmSound && typeof storedUser.alarmSound === 'boolean') {
        storedAlarmSound = storedUser.alarmSound;
        explicitAlarmSound = true;
      }
    }
    userSettings = { alwaysOnTop, studyMode };
    userScale = scale;
    hasExplicitScale = explicitScale;
    chatWindowSize = chatSize;
    hasExplicitChatWindow = explicitChatSize;
    alarmSound = storedAlarmSound;
    hasExplicitAlarmSound = explicitAlarmSound;
    settings.window.alwaysOnTop = alwaysOnTop;
    return clone(settings);
  }

  /** 返回当前生效配置（未加载则自动加载）；始终返回副本，避免调用方篡改。 */
  function getSettings() {
    if (!settings) loadSettings();
    return clone(settings);
  }

  /**
   * 返回当前用户设置（未加载则自动加载）：`{ alwaysOnTop, studyMode }`（副本）。
   * @returns {{alwaysOnTop: boolean, studyMode: boolean}}
   */
  function getUserSettings() {
    if (!settings || !userSettings) loadSettings();
    return { alwaysOnTop: userSettings.alwaysOnTop, studyMode: userSettings.studyMode };
  }

  /** 当前桌宠缩放比例（0.5~1.5，默认 0.75）。 */
  function getScale() {
    if (!settings || !userSettings) loadSettings();
    return userScale;
  }

  /** 当前记住的微信风对话窗尺寸（默认 320×420）。 */
  function getChatWindowSize() {
    if (!settings || !userSettings) loadSettings();
    return { width: chatWindowSize.width, height: chatWindowSize.height };
  }

  /**
   * 更新并持久化桌宠缩放比例到 data/settings.json（window.scale）。
   * 非数值/NaN 返回 { ok:false, error:'invalid-scale' } 且不写盘；越界自动夹紧到 0.5~1.5。
   * @param {number} scale
   * @returns {{ok:true, persisted:boolean, scale:number}|{ok:false, error:string, scale:number}}
   */
  function updateScale(scale) {
    if (!settings || !userSettings) loadSettings();
    const normalized = normalizeScale(scale);
    if (normalized === null) {
      return { ok: false, error: 'invalid-scale', scale: userScale };
    }
    userScale = normalized;
    hasExplicitScale = true;
    const record = {
      window: { alwaysOnTop: userSettings.alwaysOnTop, scale: userScale },
      pet: { studyMode: userSettings.studyMode },
      ...(hasExplicitChatWindow
        ? { chatWindow: { width: chatWindowSize.width, height: chatWindowSize.height } }
        : {}),
      ...(hasExplicitAlarmSound ? { alarmSound } : {}),
      updatedAt: new Date().toISOString(),
    };
    const persisted = writeUserSettingsFile(record);
    return { ok: true, persisted, scale: userScale };
  }

  /**
   * 记住微信风对话窗尺寸并持久化到 data/settings.json 的 `chatWindow: { width, height }`。
   * - 非对象或宽高都不是有限数值 → { ok:false, error:'invalid-size' } 且不写盘
   * - 只提供宽或高时另一维沿用当前记住的值；越界自动夹紧到 260~760 × 300~820
   * @param {{width?: number, height?: number}} size
   * @returns {{ok:true, persisted:boolean, size:{width:number, height:number}}|{ok:false, error:string, size:{width:number, height:number}}}
   */
  function updateChatWindowSize(size) {
    if (!settings || !userSettings) loadSettings();
    if (!isPlainObject(size)) {
      return {
        ok: false,
        error: 'invalid-size',
        size: { width: chatWindowSize.width, height: chatWindowSize.height },
      };
    }
    const hasWidth = isFiniteNumber(size.width);
    const hasHeight = isFiniteNumber(size.height);
    if (!hasWidth && !hasHeight) {
      return {
        ok: false,
        error: 'invalid-size',
        size: { width: chatWindowSize.width, height: chatWindowSize.height },
      };
    }
    const normalized = normalizeChatWindowSize({
      width: hasWidth ? size.width : chatWindowSize.width,
      height: hasHeight ? size.height : chatWindowSize.height,
    });
    chatWindowSize = normalized;
    hasExplicitChatWindow = true;
    const windowRecord = { alwaysOnTop: userSettings.alwaysOnTop };
    if (hasExplicitScale) windowRecord.scale = userScale;
    const record = {
      window: windowRecord,
      pet: { studyMode: userSettings.studyMode },
      chatWindow: { width: normalized.width, height: normalized.height },
      ...(hasExplicitAlarmSound ? { alarmSound } : {}),
      updatedAt: new Date().toISOString(),
    };
    const persisted = writeUserSettingsFile(record);
    return { ok: true, persisted, size: { width: normalized.width, height: normalized.height } };
  }

  /**
   * 更新用户设置（只接受布尔值，非法字段/非法 patch 忽略）。
   * patch 支持扁平 `{ alwaysOnTop?, studyMode? }` 或嵌套 `{ window: { alwaysOnTop }, pet: { studyMode } }`。
   * 没有任何有效字段时返回 `{ ok: false, error: 'invalid-patch', userSettings }`，不改内存、不写盘。
   * 有效时更新内存、同步合并到 getSettings().window.alwaysOnTop，并原子落盘 data/settings.json。
   * @param {object} patch
   * @returns {{ok: true, persisted: boolean, userSettings: {alwaysOnTop: boolean, studyMode: boolean}}|{ok: false, error: string, userSettings: {alwaysOnTop: boolean, studyMode: boolean}}}
   */
  function updateUserSettings(patch) {
    if (!settings || !userSettings) loadSettings();
    const next = { alwaysOnTop: userSettings.alwaysOnTop, studyMode: userSettings.studyMode };
    let valid = false;
    if (isPlainObject(patch)) {
      if (typeof patch.alwaysOnTop === 'boolean') {
        next.alwaysOnTop = patch.alwaysOnTop;
        valid = true;
      }
      if (typeof patch.studyMode === 'boolean') {
        next.studyMode = patch.studyMode;
        valid = true;
      }
      if (isPlainObject(patch.window) && typeof patch.window.alwaysOnTop === 'boolean') {
        next.alwaysOnTop = patch.window.alwaysOnTop;
        valid = true;
      }
      if (isPlainObject(patch.pet) && typeof patch.pet.studyMode === 'boolean') {
        next.studyMode = patch.pet.studyMode;
        valid = true;
      }
    }
    if (!valid) {
      return {
        ok: false,
        error: 'invalid-patch',
        userSettings: { alwaysOnTop: userSettings.alwaysOnTop, studyMode: userSettings.studyMode },
      };
    }
    userSettings = next;
    if (settings) settings.window.alwaysOnTop = next.alwaysOnTop;
    const windowRecord = { alwaysOnTop: next.alwaysOnTop };
    if (hasExplicitScale) windowRecord.scale = userScale;
    const record = {
      window: windowRecord,
      pet: { studyMode: next.studyMode },
      ...(hasExplicitChatWindow
        ? { chatWindow: { width: chatWindowSize.width, height: chatWindowSize.height } }
        : {}),
      ...(hasExplicitAlarmSound ? { alarmSound } : {}),
      updatedAt: new Date().toISOString(),
    };
    const persisted = writeUserSettingsFile(record);
    return {
      ok: true,
      persisted,
      userSettings: { alwaysOnTop: next.alwaysOnTop, studyMode: next.studyMode },
    };
  }

  /** 当前闹钟提示音开关（默认 true）。 */
  function getAlarmSound() {
    if (!settings || !userSettings) loadSettings();
    return alarmSound !== false;
  }

  /**
   * 更新并持久化闹钟提示音开关到 data/settings.json 的顶层 `alarmSound` 字段。
   * 非布尔返回 `{ ok:false, error:'invalid-sound' }` 且不写盘。
   * @param {boolean} enabled
   * @returns {{ok:true, persisted:boolean, alarmSound:boolean}|{ok:false, error:string, alarmSound:boolean}}
   */
  function updateAlarmSound(enabled) {
    if (!settings || !userSettings) loadSettings();
    if (typeof enabled !== 'boolean') {
      return { ok: false, error: 'invalid-sound', alarmSound: alarmSound !== false };
    }
    alarmSound = enabled;
    hasExplicitAlarmSound = true;
    const windowRecord = { alwaysOnTop: userSettings.alwaysOnTop };
    if (hasExplicitScale) windowRecord.scale = userScale;
    const record = {
      window: windowRecord,
      pet: { studyMode: userSettings.studyMode },
      ...(hasExplicitChatWindow
        ? { chatWindow: { width: chatWindowSize.width, height: chatWindowSize.height } }
        : {}),
      alarmSound,
      updatedAt: new Date().toISOString(),
    };
    const persisted = writeUserSettingsFile(record);
    return { ok: true, persisted, alarmSound };
  }

  function getSkinDir() {
    return paths.skinDir;
  }

  /**
   * 读取 data/window-state.json。
   * 缺失、损坏或 x/y 非法 → 返回 null（静默，不告警、不崩溃）。
   * updatedAt 容错：缺失/非字符串时补当前 ISO 时间（便于手写/测试最小化的坐标文件）。
   * @returns {{x:number, y:number, updatedAt:string}|null}
   */
  function getWindowState() {
    let text;
    try {
      text = fs.readFileSync(windowStatePath, 'utf8');
    } catch (err) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      return null;
    }
    if (!isPlainObject(parsed)) return null;
    if (!isFiniteNumber(parsed.x) || !isFiniteNumber(parsed.y)) return null;
    const updatedAt =
      typeof parsed.updatedAt === 'string' && parsed.updatedAt.trim()
        ? parsed.updatedAt
        : new Date().toISOString();
    return {
      x: Math.round(parsed.x),
      y: Math.round(parsed.y),
      updatedAt,
    };
  }

  /**
   * 保存窗口坐标：确保目录存在 → 写 .tmp → rename 原子替换；失败回退直接写并 warn。
   * @param {{x:number, y:number}} position
   * @returns {{x:number, y:number, updatedAt:string}|null} 成功返回写入的记录，非法/失败返回 null
   */
  function saveWindowPosition(position) {
    const x = position && position.x;
    const y = position && position.y;
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
      console.warn('[Hakimi] 保存窗口坐标失败：坐标非法');
      return null;
    }
    const record = {
      x: Math.round(x),
      y: Math.round(y),
      updatedAt: new Date().toISOString(),
    };
    const json = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      // 目录创建失败仍尝试写入，由下方 write 报错并回退
    }
    const tmpPath = `${windowStatePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, windowStatePath);
      return record;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        // ignore
      }
      console.warn(
        `[Hakimi] 原子写入窗口坐标失败（${err && err.message}），回退为直接写入`
      );
      try {
        fs.writeFileSync(windowStatePath, json, 'utf8');
        return record;
      } catch (err2) {
        console.warn(`[Hakimi] 保存窗口坐标失败：${err2 && err2.message}`);
        return null;
      }
    }
  }

  /** 可选清理钩子（当前无外部资源需要释放；同时重置默认配置缓存与用户设置缓存）。 */
  function close() {
    settings = null;
    userSettings = null;
    userScale = SCALE_DEFAULT;
    hasExplicitScale = false;
    chatWindowSize = { width: 320, height: 420 };
    hasExplicitChatWindow = false;
    alarmSound = true;
    hasExplicitAlarmSound = false;
  }

  return {
    paths,
    loadSettings,
    getSettings,
    getUserSettings,
    updateUserSettings,
    getScale,
    updateScale,
    getChatWindowSize,
    updateChatWindowSize,
    getAlarmSound,
    updateAlarmSound,
    getWindowState,
    saveWindowPosition,
    getSkinDir,
    close,
  };
}

module.exports = {
  createSettingsStore,
  normalizeSettings,
  DEFAULT_SETTINGS,
  NUMBER_RULES,
  DEFAULT_ACCELERATOR,
  FEEDBACK_MODES,
  SCALE_MIN,
  SCALE_MAX,
  SCALE_DEFAULT,
  CHAT_WINDOW_SIZE_RULES,
  normalizeScale,
  normalizeChatWindowSize,
  builtInDefaults,
};
