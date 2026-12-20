'use strict';

/**
 * Hakimi 桌宠 · 独立基础设置窗口控制器
 *
 * - 普通有边框窗口（非透明、不置顶、可缩放、不进全屏），通过本地协议
 *   hakimi://pet/renderer/settings/index.html 加载设置页面；
 * - 注册 3 个仅限设置窗口主 frame 调用的 ipcMain.handle 通道：
 *   settings:get-state / settings:update / settings:close；
 * - 所有 IPC 与窗口操作防御式处理：异常只告警并返回 { ok:false, error }，不让主进程崩溃。
 *
 * 注意：本模块不调用窗口最大化接口；窗口尺寸与最小尺寸固定。
 */

const fs = require('fs');
const path = require('path');
const aiConfigMod = require('./ai-config.js');
const aiClientMod = require('./ai-client.js');
const personaStoreMod = require('./persona-store.js');
const memoryStoreMod = require('./memory-store.js');
const studyGuardMod = require('./study-guard.js');
const studyPlanMod = require('./study-plan.js');
const customAssetsMod = require('./custom-assets.js');
const dataTransferMod = require('./data-transfer.js');

const SETTINGS_URL = 'hakimi://pet/renderer/settings/index.html';
const SETTINGS_TITLE = 'Kiminet Pet · 基础设置';
const SETTINGS_IPC_CHANNELS = Object.freeze({
  getState: 'settings:get-state',
  update: 'settings:update',
  close: 'settings:close',
  aiSave: 'settings:ai-save',
  aiTest: 'settings:ai-test',
  aiModels: 'settings:ai-models',
  aiProfiles: 'settings:ai-profiles',
  personaSave: 'settings:persona-save',
  personaReset: 'settings:persona-reset',
  personaImport: 'settings:persona-import',
  memorySave: 'settings:memory-save',
  memoryDraft: 'settings:memory-draft',
  memoryApprove: 'settings:memory-approve',
  memoryCancel: 'settings:memory-cancel',
  // Task 3.1：口语闹钟管理（取消/删除待响闹钟）
  alarmCancel: 'settings:alarm-cancel',
  // Task 3.2：防摸鱼监督配置保存
  studyGuardSave: 'settings:study-guard-save',
  // Task 3.3：学习计划设置与学习专属文件夹沙箱
  studyPlanSave: 'settings:study-plan-save',
  studyPlanAction: 'settings:study-plan-action',
  // Task 5.2：学习计划手动增改 / 撤销 / AI 提取 / 成就档案 / 免打扰
  studyPlanAdd: 'settings:study-plan-add',
  studyPlanUpdate: 'settings:study-plan-update',
  studyPlanRemove: 'settings:study-plan-remove',
  studyPlanUndo: 'settings:study-plan-undo',
  studyPlanExtractText: 'settings:study-plan-extract-text',
  studyPlanExtractFile: 'settings:study-plan-extract-file',
  studyPlanExtractMemory: 'settings:study-plan-extract-memory',
  studyArchiveDelete: 'settings:study-archive-delete',
  studyArchiveClear: 'settings:study-archive-clear',
  dndStart: 'settings:dnd-start',
  dndStop: 'settings:dnd-stop',
  stateChanged: 'settings:state-changed',
  studyFolderSave: 'settings:study-folder-save',
  studyFolderChoose: 'settings:study-folder-choose',
  // Task 5.1：自定义素材管理（立绘 / 头像 / 音效）
  customAssetChoose: 'settings:custom-asset-choose',
  // v1.1：一键导入导出（设置预设 / 全盘迁移）
  dataExport: 'settings:data-export',
  dataImport: 'settings:data-import',
  customAssetSet: 'settings:custom-asset-set',
  customAssetReset: 'settings:custom-asset-reset',
  customAssetResetAll: 'settings:custom-asset-reset-all',
});
const DEFAULT_ACCELERATOR = 'Ctrl+Shift+Q';
const APP_FALLBACK_NAME = 'Kiminet Pet';
const SCALE_MIN = 0.5;
const SCALE_MAX = 1.5;
const SCALE_DEFAULT = 0.75;
const SCALE_PRESETS = Object.freeze([
  Object.freeze({ key: 'small', label: '小', scale: 0.75 }),
  Object.freeze({ key: 'medium', label: '中', scale: 1.0 }),
  Object.freeze({ key: 'large', label: '大', scale: 1.25 }),
]);
const PANIC_LABEL = 'Ctrl+Shift+Q 退出快捷键';
const PANIC_DESCRIPTION = '任何时候按下都会保存位置并立即退出桌宠';
const PHASE2_INFO = Object.freeze({
  api: 'AI 大脑配置',
  memory: '记忆本',
  note: '记忆本将在下一单（Task 2.2）开放，当前仅保留入口',
});

const AI_STRING_FIELDS = Object.freeze([
  'presetId',
  'baseUrl',
  'apiKey',
  'chatModel',
  'visionBaseUrl',
  'visionApiKey',
  'visionModel',
  'reasoningEffort',
]);

/** 只从任意 payload 中提取 AI 配置的合法字段（字符串 / visionSeparate 布尔）；忽略未知字段。 */
function pickAiConfigPatch(payload) {
  const picked = {};
  if (!isPlainObject(payload)) return picked;
  for (const field of AI_STRING_FIELDS) {
    if (typeof payload[field] === 'string') picked[field] = payload[field];
  }
  if (typeof payload.visionSeparate === 'boolean') picked.visionSeparate = payload.visionSeparate;
  return picked;
}

/** 从 payload 中提取配置方案备注名（字符串）；未提供返回 undefined。 */
function pickAiProfileName(payload) {
  if (!isPlainObject(payload)) return undefined;
  if (typeof payload.name !== 'string') return undefined;
  return payload.name.trim().slice(0, aiConfigMod.PROFILE_NAME_MAX_LENGTH || 40);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return 'internal-error';
}

/** 从任意 patch 中只提取合法布尔字段（扁平优先，其次嵌套 window.alwaysOnTop / pet.studyMode）。 */
function pickSettingsPatch(payload) {
  const picked = {};
  if (!isPlainObject(payload)) return picked;
  if (typeof payload.alwaysOnTop === 'boolean') picked.alwaysOnTop = payload.alwaysOnTop;
  if (typeof payload.studyMode === 'boolean') picked.studyMode = payload.studyMode;
  if (picked.alwaysOnTop === undefined && isPlainObject(payload.window)) {
    if (typeof payload.window.alwaysOnTop === 'boolean') picked.alwaysOnTop = payload.window.alwaysOnTop;
  }
  if (picked.studyMode === undefined && isPlainObject(payload.pet)) {
    if (typeof payload.pet.studyMode === 'boolean') picked.studyMode = payload.pet.studyMode;
  }
  if (typeof payload.alarmSound === 'boolean') picked.alarmSound = payload.alarmSound;
  if (isPlainObject(payload.studyGuard)) picked.studyGuard = payload.studyGuard;
  if (typeof payload.scale === 'number' && Number.isFinite(payload.scale)) {
    picked.scale = payload.scale;
  } else if (
    isPlainObject(payload.window) &&
    typeof payload.window.scale === 'number' &&
    Number.isFinite(payload.window.scale)
  ) {
    picked.scale = payload.window.scale;
  }
  return picked;
}

function normalizeScale(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SCALE_DEFAULT;
  return Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, value)) * 100) / 100;
}

/**
 * @param {{app?: object, petControls?: object, settingsStore?: object, windowManager?: object, onChanged?: Function, electron?: object, isDev?: boolean}} options
 */
function createSettingsWindowController(options) {
  const opts = isPlainObject(options) ? options : {};
  const petControls = opts.petControls || {};
  const settingsStore = opts.settingsStore || {};
  const windowManager = opts.windowManager || {};
  const onChanged = typeof opts.onChanged === 'function' ? opts.onChanged : null;
  const isDev = !!opts.isDev;

  // AI 大脑配置：优先使用注入的 store / client（便于单测注入临时目录与 Mock HTTP），否则按需懒创建。
  let aiConfigStore = opts.aiConfigStore && typeof opts.aiConfigStore.getConfig === 'function'
    ? opts.aiConfigStore
    : null;
  let aiClient = opts.aiClient && typeof opts.aiClient.testConnection === 'function' ? opts.aiClient : null;

  function getAiConfigStore() {
    if (aiConfigStore) return aiConfigStore;
    let dataDir = '';
    try {
      if (settingsStore && settingsStore.paths && typeof settingsStore.paths.dataDir === 'string') {
        dataDir = settingsStore.paths.dataDir;
      }
    } catch (err) {
      dataDir = '';
    }
    aiConfigStore = aiConfigMod.createAiConfigStore({
      dataDir: dataDir || path.resolve(__dirname, '..', '..', 'data'),
    });
    return aiConfigStore;
  }

  function getAiClient() {
    if (aiClient) return aiClient;
    aiClient = aiClientMod.createAiClient();
    return aiClient;
  }

  // ------------------------------------------------------------------ 人设 / 双栏记忆存储（Task 2.2）

  let personaStore = opts.personaStore && typeof opts.personaStore.getPersona === 'function' ? opts.personaStore : null;
  let memoryStore =
    opts.memoryStore && typeof opts.memoryStore.getMemory === 'function' ? opts.memoryStore : null;
  // Task 3.1：口语闹钟管理器（展示待响列表 / 提示音开关 / 取消闹钟）
  const alarmManager =
    opts.alarmManager && typeof opts.alarmManager.getState === 'function' ? opts.alarmManager : null;
  // Task 3.2：防摸鱼监督（展示/保存模式、触发秒数、提示音、关键词列表）
  const studyGuard =
    opts.studyGuard && typeof opts.studyGuard.getState === 'function' ? opts.studyGuard : null;
  // Task 3.3：学习计划引擎 / 学习专属文件夹安全沙箱
  const studyPlan =
    opts.studyPlan && typeof opts.studyPlan.getState === 'function' ? opts.studyPlan : null;
  const studyFolder =
    opts.studyFolder && typeof opts.studyFolder.getState === 'function' ? opts.studyFolder : null;
  // Task 5.2：免打扰模式管理器
  const dndManager =
    opts.dndManager && typeof opts.dndManager.getState === 'function' ? opts.dndManager : null;
  const transferDataDir =
    typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? path.resolve(opts.dataDir)
      : settingsStore && settingsStore.paths && settingsStore.paths.dataDir
        ? path.resolve(settingsStore.paths.dataDir)
        : path.resolve(__dirname, '..', '..', 'data');
  // Task 5.1：自定义素材管理器（立绘 / 头像 / 音效）
  const customAssets =
    opts.customAssets &&
    typeof opts.customAssets.getState === 'function' &&
    typeof opts.customAssets.setCustomAsset === 'function'
      ? opts.customAssets
      : null;
  const onCustomAssetsChanged =
    typeof opts.onCustomAssetsChanged === 'function' ? opts.onCustomAssetsChanged : null;

  function buildDefaultCustomAssetsState() {
    const slots = {};
    for (const def of customAssetsMod.SLOT_DEFS) {
      slots[def.slot] = {
        slot: def.slot,
        kind: def.kind,
        label: def.label,
        customized: false,
        originalName: '',
        filename: '',
        ext: '',
        size: 0,
        updatedAt: '',
        url: '',
      };
    }
    return { version: 1, slots };
  }

  function buildCustomAssetsState() {
    if (customAssets) {
      try {
        const st = customAssets.getState();
        if (isPlainObject(st) && isPlainObject(st.slots)) return st;
      } catch (err) {
        console.warn(`[Hakimi] 读取自定义素材状态失败：${errorMessage(err)}`);
      }
    }
    return buildDefaultCustomAssetsState();
  }

  function notifyCustomAssetsChanged(payload) {
    if (!onCustomAssetsChanged) return;
    try {
      onCustomAssetsChanged(payload);
    } catch (err) {
      console.warn(`[Hakimi] 自定义素材变更回调异常：${errorMessage(err)}`);
    }
  }

  function resolveDataDir() {
    let dataDir = '';
    try {
      if (settingsStore && settingsStore.paths && typeof settingsStore.paths.dataDir === 'string') {
        dataDir = settingsStore.paths.dataDir;
      }
    } catch (err) {
      dataDir = '';
    }
    return dataDir || path.resolve(__dirname, '..', '..', 'data');
  }

  function getPersonaStore() {
    if (personaStore) return personaStore;
    personaStore = personaStoreMod.createPersonaStore({ dataDir: resolveDataDir() });
    return personaStore;
  }

  function getMemoryStore() {
    if (memoryStore) return memoryStore;
    memoryStore = memoryStoreMod.createMemoryStore({ dataDir: resolveDataDir() });
    return memoryStore;
  }

  function buildPersonaState() {
    try {
      return getPersonaStore().getPersona();
    } catch (err) {
      console.warn(`[Hakimi] 读取人设状态失败：${errorMessage(err)}`);
      return {
        text: personaStoreMod.DEFAULT_PERSONA_TEXT,
        defaultText: personaStoreMod.DEFAULT_PERSONA_TEXT,
        isDefault: true,
        userPersona: '',
      };
    }
  }

  /** 组装口语闹钟管理状态：待响/响铃中列表（按 triggerAt 升序）+ 提示音开关。 */
  function buildAlarmsState() {
    let items = [];
    let alarmSound = true;
    if (alarmManager) {
      try {
        const st = alarmManager.getState();
        if (st && Array.isArray(st.alarms)) {
          items = st.alarms
            .filter((a) => a && (a.status === 'pending' || a.status === 'ringing'))
            .map((a) => ({
              id: a.id,
              title: a.title,
              triggerAt: a.triggerAt,
              status: a.status,
              sourceText: a.sourceText || '',
            }))
            .sort((a, b) => Number(a.triggerAt) - Number(b.triggerAt));
        }
        if (st && typeof st.alarmSound === 'boolean') alarmSound = st.alarmSound;
      } catch (err) {
        console.warn(`[Hakimi] 读取闹钟状态失败：${errorMessage(err)}`);
      }
    }
    return { items, alarmSound };
  }

  /** 组装防摸鱼监督状态：配置项 + 当前运行态（未注入 studyGuard 时回落默认配置）。 */
  function buildStudyGuardState() {
    if (studyGuard) {
      try {
        const st = studyGuard.getState();
        if (isPlainObject(st)) {
          return {
            available: true,
            active: !!st.active,
            status: typeof st.status === 'string' ? st.status : 'off',
            level: Number(st.level) || 0,
            todayFishCount: Number(st.todayFishCount) || 0,
            configPersisted: st.configPersisted !== false,
            config: isPlainObject(st.config) ? st.config : studyGuardMod.getDefaultStudyGuardConfig(),
          };
        }
      } catch (err) {
        console.warn(`[Hakimi] 读取防摸鱼状态失败：${errorMessage(err)}`);
      }
    }
    return {
      available: !!studyGuard,
      active: false,
      status: 'off',
      level: 0,
      todayFishCount: 0,
      configPersisted: false,
      config: studyGuardMod.getDefaultStudyGuardConfig(),
    };
  }

  /** 组装学习计划设置状态（未注入时回落空计划）。 */
  function buildStudyPlanState() {
    if (studyPlan) {
      try {
        const st = studyPlan.getState();
        if (isPlainObject(st)) {
          return {
            available: true,
            active: !!st.active,
            overdueMinutes: Number(st.overdueMinutes) || studyPlanMod.OVERDUE_MINUTES_DEFAULT,
            tasks: Array.isArray(st.tasks) ? st.tasks : [],
            counts: isPlainObject(st.counts) ? st.counts : { total: 0, done: 0, pending: 0, reminded: 0, overdue: 0 },
            nextDeadlineAt: st.nextDeadlineAt || null,
            canUndo: !!st.canUndo,
            undoDepth: Number(st.undoDepth) || 0,
            scheduledFuture: Array.isArray(st.scheduledFuture) ? st.scheduledFuture : [],
          };
        }
      } catch (err) {
        console.warn(`[Hakimi] 读取学习计划状态失败：${errorMessage(err)}`);
      }
    }
    return {
      available: !!studyPlan,
      active: false,
      overdueMinutes: studyPlanMod.OVERDUE_MINUTES_DEFAULT,
      tasks: [],
      counts: { total: 0, done: 0, pending: 0, reminded: 0, overdue: 0 },
      nextDeadlineAt: null,
      canUndo: false,
      undoDepth: 0,
      scheduledFuture: [],
    };
  }

  /** 组装《学习成就档案》状态（Task 5.2）。 */
  function buildStudyArchiveState() {
    let summary = null;
    try {
      if (studyPlan && typeof studyPlan.getArchiveSummary === 'function') {
        summary = studyPlan.getArchiveSummary();
      } else if (opts.studyArchive && typeof opts.studyArchive.getArchiveSummary === 'function') {
        summary = opts.studyArchive.getArchiveSummary();
      }
    } catch (err) {
      console.warn(`[Hakimi] 读取学习成就档案失败：${errorMessage(err)}`);
      summary = null;
    }
    if (isPlainObject(summary) && summary.ok !== false) {
      return {
        available: true,
        totalCompleted: Number(summary.totalCompleted) || 0,
        timedCount: Number(summary.timedCount) || 0,
        onTimeCount: Number(summary.onTimeCount) || 0,
        delayedCount: Number(summary.delayedCount) || 0,
        overdueCount: Number(summary.overdueCount) || 0,
        untimedCount: Number(summary.untimedCount) || 0,
        onTimeRate: Number(summary.onTimeRate) || 0,
        entries: Array.isArray(summary.entries) ? summary.entries : [],
        records: Array.isArray(summary.records) ? summary.records : [],
      };
    }
    return {
      available: !!(studyPlan || opts.studyArchive),
      totalCompleted: 0,
      timedCount: 0,
      onTimeCount: 0,
      delayedCount: 0,
      overdueCount: 0,
      untimedCount: 0,
      onTimeRate: 0,
      entries: [],
      records: [],
    };
  }

  /** 组装免打扰模式状态（Task 5.2）。 */
  function buildDndState() {
    if (dndManager) {
      try {
        const st = dndManager.getState();
        if (isPlainObject(st)) {
          return {
            available: true,
            active: !!st.active,
            startedAt: st.startedAt || null,
            untilAt: st.untilAt || null,
            remainingMs: Number(st.remainingMs) || 0,
            remainingMinutes: Number(st.remainingMinutes) || 0,
            queuedCount: Number(st.queuedCount) || 0,
            queuedReminders: Array.isArray(st.queuedReminders) ? st.queuedReminders : [],
            replaying: !!st.replaying,
            currentReminder: st.currentReminder || null,
            progressText: typeof st.progressText === 'string' ? st.progressText : '',
            quickHours: Array.isArray(st.quickHours) ? st.quickHours : [0.5, 1, 2, 4],
          };
        }
      } catch (err) {
        console.warn(`[Hakimi] 读取免打扰状态失败：${errorMessage(err)}`);
      }
    }
    return {
      available: !!dndManager,
      active: false,
      startedAt: null,
      untilAt: null,
      remainingMs: 0,
      remainingMinutes: 0,
      queuedCount: 0,
      queuedReminders: [],
      replaying: false,
      currentReminder: null,
      progressText: '',
      quickHours: [0.5, 1, 2, 4],
    };
  }

  /** 组装学习专属文件夹状态（安全沙箱：文件数量预览只读扫描）。 */
  function buildStudyFolderState() {
    if (studyFolder) {
      try {
        const st = studyFolder.getState();
        if (isPlainObject(st)) {
          return {
            available: true,
            enabled: !!st.enabled,
            folderPath: typeof st.folderPath === 'string' ? st.folderPath : '',
            fileCount: Number(st.fileCount) || 0,
            files: Array.isArray(st.files) ? st.files : [],
            truncated: !!st.truncated,
            notice: typeof st.notice === 'string' ? st.notice : '物理禁止删除，覆写自动留 .bak 备份',
            error: typeof st.error === 'string' ? st.error : '',
            message: typeof st.message === 'string' ? st.message : '',
          };
        }
      } catch (err) {
        console.warn(`[Hakimi] 读取学习专属文件夹状态失败：${errorMessage(err)}`);
      }
    }
    return {
      available: !!studyFolder,
      enabled: false,
      folderPath: '',
      fileCount: 0,
      files: [],
      truncated: false,
      notice: '物理禁止删除，覆写自动留 .bak 备份',
      error: '',
      message: '',
    };
  }

  function buildMemoryState() {
    try {
      const store = getMemoryStore();
      return { memory: store.getMemory(), memoryStats: store.getStats() };
    } catch (err) {
      console.warn(`[Hakimi] 读取记忆本状态失败：${errorMessage(err)}`);
      return {
        memory: memoryStoreMod.normalizeMemory(null, new Date().toISOString()),
        memoryStats: memoryStoreMod.computeStats(null),
      };
    }
  }

  function buildAiState() {
    let config;
    let profileState = { activeProfileId: '', profiles: [] };
    try {
      const store = getAiConfigStore();
      config = store.getConfig();
      if (typeof store.getProfilesState === 'function') {
        const st = store.getProfilesState();
        if (st && Array.isArray(st.profiles)) {
          profileState = {
            activeProfileId: typeof st.activeProfileId === 'string' ? st.activeProfileId : '',
            profiles: st.profiles.map((p) => ({ ...p })),
          };
        }
      }
    } catch (err) {
      console.warn(`[Hakimi] 读取 AI 配置失败：${errorMessage(err)}`);
      config = aiConfigMod.normalizeAiConfig(null);
    }
    return {
      presets: aiConfigMod.AI_PRESETS.map((p) => ({ ...p })),
      config: { ...config },
      activeProfileId: profileState.activeProfileId,
      profiles: profileState.profiles,
    };
  }

  let injectedElectron =
    opts.electron && typeof opts.electron === 'object' ? opts.electron : null;

  let winRef = null;
  let handlersRegistered = false;
  let registeredIpcMain = null;

  /** 延迟取 electron（注入优先；默认函数内加载，纯 Node 下返回 null 不抛）。 */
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
      // 纯 Node 环境：无 Electron
    }
    return null;
  }

  function resolveApp() {
    if (opts.app) return opts.app;
    const electron = resolveElectron();
    return electron && electron.app ? electron.app : null;
  }

  function getWindow() {
    if (winRef && typeof winRef.isDestroyed === 'function' && winRef.isDestroyed()) {
      winRef = null;
      return null;
    }
    return winRef;
  }

  function isOpen() {
    return !!getWindow();
  }

  // ------------------------------------------------------------------ 状态读取

  function readAppInfo() {
    const appRef = resolveApp();
    let name = APP_FALLBACK_NAME;
    let version = '0.0.0';
    try {
      if (appRef && typeof appRef.getName === 'function') {
        const n = appRef.getName();
        if (typeof n === 'string' && n) name = n;
      }
    } catch (err) {
      // 使用兜底
    }
    try {
      if (appRef && typeof appRef.getVersion === 'function') {
        const v = appRef.getVersion();
        if (typeof v === 'string' && v) version = v;
      }
    } catch (err) {
      // 使用兜底
    }
    return { name, version };
  }

  function readUserSettings() {
    let st = null;
    if (typeof petControls.getState === 'function') {
      try {
        st = petControls.getState();
      } catch (err) {
        st = null;
      }
    }
    let alwaysOnTop;
    let studyMode;
    if (isPlainObject(st)) {
      if (typeof st.alwaysOnTop === 'boolean') alwaysOnTop = st.alwaysOnTop;
      if (typeof st.studyMode === 'boolean') studyMode = st.studyMode;
    }
    if (alwaysOnTop === undefined || studyMode === undefined) {
      let stored = null;
      try {
        if (typeof settingsStore.getUserSettings === 'function') stored = settingsStore.getUserSettings();
      } catch (err) {
        stored = null;
      }
      if (!isPlainObject(stored)) {
        stored = {};
        try {
          if (typeof settingsStore.getSettings === 'function') {
            const s = settingsStore.getSettings();
            if (isPlainObject(s) && isPlainObject(s.window)) {
              stored = { alwaysOnTop: s.window.alwaysOnTop };
            }
          }
        } catch (err) {
          stored = {};
        }
      }
      if (alwaysOnTop === undefined) {
        alwaysOnTop = typeof stored.alwaysOnTop === 'boolean' ? stored.alwaysOnTop : true;
      }
      if (studyMode === undefined) {
        studyMode = typeof stored.studyMode === 'boolean' ? stored.studyMode : false;
      }
    }
    return { alwaysOnTop, studyMode };
  }

  function readPetStatus() {
    let visible = true;
    let currentState = 'idle';
    if (typeof windowManager.isPetVisible === 'function') {
      try {
        visible = !!windowManager.isPetVisible();
      } catch (err) {
        visible = true;
      }
    }
    if (typeof windowManager.getCurrentState === 'function') {
      try {
        const s = windowManager.getCurrentState();
        if (typeof s === 'string' && s) currentState = s;
      } catch (err) {
        currentState = 'idle';
      }
    }
    return { visible, currentState };
  }

  function readAccelerator() {
    try {
      if (typeof settingsStore.getSettings === 'function') {
        const s = settingsStore.getSettings();
        if (isPlainObject(s) && isPlainObject(s.shortcuts)) {
          if (typeof s.shortcuts.panicQuit === 'string' && s.shortcuts.panicQuit.trim()) {
            return s.shortcuts.panicQuit.trim();
          }
        }
      }
    } catch (err) {
      // 使用默认快捷键
    }
    return DEFAULT_ACCELERATOR;
  }

  function readScale() {
    if (typeof petControls.getScale === 'function') {
      try {
        return normalizeScale(petControls.getScale());
      } catch (err) {
        // 回退
      }
    }
    if (typeof settingsStore.getScale === 'function') {
      try {
        return normalizeScale(settingsStore.getScale());
      } catch (err) {
        // 回退
      }
    }
    return SCALE_DEFAULT;
  }

  /** 组装 settings:get-state 响应体（也是 settings:update 的 state 字段）。 */
  function buildState() {
    const appInfo = readAppInfo();
    const userSettings = readUserSettings();
    const petStatus = readPetStatus();
    const memState = buildMemoryState();
    return {
      ok: true,
      app: { name: appInfo.name, version: appInfo.version },
      userSettings,
      scale: readScale(),
      scaleRange: {
        min: SCALE_MIN,
        max: SCALE_MAX,
        step: 0.05,
        presets: SCALE_PRESETS.map((p) => ({ key: p.key, label: p.label, scale: p.scale })),
      },
      visible: petStatus.visible,
      currentState: petStatus.currentState,
      shortcut: {
        accelerator: readAccelerator(),
        label: PANIC_LABEL,
        description: PANIC_DESCRIPTION,
      },
      phase2: {
        api: PHASE2_INFO.api,
        memory: PHASE2_INFO.memory,
        note: PHASE2_INFO.note,
      },
      ai: buildAiState(),
      persona: buildPersonaState(),
      customAssets: buildCustomAssetsState(),
      memory: memState.memory,
      memoryStats: memState.memoryStats,
      alarms: buildAlarmsState(),
      studyGuard: buildStudyGuardState(),
      studyPlan: buildStudyPlanState(),
      studyArchive: buildStudyArchiveState(),
      dnd: buildDndState(),
      studyFolder: buildStudyFolderState(),
    };
  }

  function safeBuildState() {
    try {
      return buildState();
    } catch (err) {
      return {
        ok: false,
        error: 'state-unavailable',
      };
    }
  }

  // ------------------------------------------------------------------ IPC 处理

  /** 严格校验请求来源：必须是当前设置窗口 webContents 的主 frame。 */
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

  function unauthorized() {
    return { ok: false, error: 'unauthorized' };
  }

  const rawHandlers = {
    [SETTINGS_IPC_CHANNELS.getState]: async () => safeBuildState(),

    [SETTINGS_IPC_CHANNELS.update]: async (_event, payload) => {
      const picked = pickSettingsPatch(payload);
      const hasScale = typeof picked.scale === 'number' && Number.isFinite(picked.scale);
      const hasAlarmSound = typeof picked.alarmSound === 'boolean';
      const hasStudyGuard = isPlainObject(picked.studyGuard);
      const boolPatch = {};
      if (typeof picked.alwaysOnTop === 'boolean') boolPatch.alwaysOnTop = picked.alwaysOnTop;
      if (typeof picked.studyMode === 'boolean') boolPatch.studyMode = picked.studyMode;
      if (!hasScale && !hasAlarmSound && !hasStudyGuard && Object.keys(boolPatch).length === 0) {
        return { ok: false, error: 'invalid-patch', state: safeBuildState() };
      }
      let result = null;
      let scaleResult = null;
      let soundResult = null;
      let guardResult = null;
      try {
        if (hasStudyGuard) {
          if (!studyGuard || typeof studyGuard.setConfig !== 'function') {
            return { ok: false, error: 'study-guard-unavailable', state: safeBuildState() };
          }
          guardResult = studyGuard.setConfig(picked.studyGuard);
          if (!guardResult || guardResult.ok !== true) {
            return {
              ok: false,
              error:
                (guardResult && typeof guardResult.error === 'string' && guardResult.error) || 'update-failed',
              state: safeBuildState(),
              studyGuard: buildStudyGuardState(),
            };
          }
        }
        if (hasAlarmSound) {
          if (!alarmManager || typeof alarmManager.setAlarmSound !== 'function') {
            return { ok: false, error: 'alarms-unavailable', state: safeBuildState() };
          }
          soundResult = alarmManager.setAlarmSound(picked.alarmSound);
          if (!soundResult || soundResult.ok !== true) {
            return {
              ok: false,
              error: (soundResult && typeof soundResult.error === 'string' && soundResult.error) || 'update-failed',
              state: safeBuildState(),
            };
          }
        }
        if (hasScale) {
          if (typeof petControls.setScale === 'function') {
            scaleResult = petControls.setScale(picked.scale);
          } else if (typeof windowManager.setScale === 'function') {
            const normalized = normalizeScale(picked.scale);
            windowManager.setScale(normalized);
            scaleResult = { ok: true, persisted: false, scale: normalized };
          } else {
            return { ok: false, error: 'scale-unavailable', state: safeBuildState() };
          }
          if (!scaleResult || scaleResult.ok !== true) {
            return {
              ok: false,
              error: (scaleResult && typeof scaleResult.error === 'string' && scaleResult.error) || 'update-failed',
              state: safeBuildState(),
            };
          }
        }
        if (Object.keys(boolPatch).length > 0) {
          if (typeof petControls.updateUserSettings !== 'function') {
            return { ok: false, error: 'settings-unavailable', state: safeBuildState() };
          }
          result = petControls.updateUserSettings(boolPatch);
          if (!result || result.ok !== true) {
            return {
              ok: false,
              error: (result && typeof result.error === 'string' && result.error) || 'update-failed',
              state: safeBuildState(),
            };
          }
        } else if (hasScale) {
          result = scaleResult;
        } else if (hasAlarmSound) {
          result = soundResult;
        } else if (hasStudyGuard) {
          result = guardResult;
        }
      } catch (err) {
        console.warn(`[Hakimi] 设置窗口更新失败：${errorMessage(err)}`);
        return { ok: false, error: errorMessage(err), state: safeBuildState() };
      }
      if (onChanged) {
        try {
          onChanged(result);
        } catch (err) {
          console.warn(`[Hakimi] 设置变更回调异常：${errorMessage(err)}`);
        }
      }
      const response = { ok: true, result, state: safeBuildState() };
      if (hasScale) response.scale = readScale();
      if (hasStudyGuard) response.studyGuard = buildStudyGuardState();
      return response;
    },

    [SETTINGS_IPC_CHANNELS.studyGuardSave]: async (_event, payload) => {
      if (!studyGuard || typeof studyGuard.setConfig !== 'function') {
        return { ok: false, error: 'study-guard-unavailable', state: safeBuildState() };
      }
      const patch = isPlainObject(payload) && isPlainObject(payload.patch) ? payload.patch : payload;
      const picked = studyGuardMod.pickStudyGuardPatch(patch);
      if (Object.keys(picked).length === 0) {
        return { ok: false, error: 'invalid-patch', state: safeBuildState() };
      }
      try {
        const saved = studyGuard.setConfig(picked);
        if (!saved || saved.ok !== true) {
          return {
            ok: false,
            error: (saved && typeof saved.error === 'string' && saved.error) || 'save-failed',
            state: safeBuildState(),
          };
        }
        return {
          ok: true,
          persisted: saved.persisted !== false,
          studyGuard: buildStudyGuardState(),
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 保存防摸鱼配置失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed', state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanSave]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.setOverdueMinutes !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const raw = p.overdueMinutes !== undefined ? p.overdueMinutes : p.minutes;
      const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
      if (typeof num !== 'number' || !Number.isFinite(num)) {
        return { ok: false, error: 'invalid-minutes', state: safeBuildState() };
      }
      try {
        const saved = studyPlan.setOverdueMinutes(num);
        if (!saved || saved.ok !== true) {
          return { ok: false, error: (saved && saved.error) || 'save-failed', state: safeBuildState() };
        }
        return {
          ok: true,
          persisted: saved.persisted !== false,
          overdueMinutes: saved.overdueMinutes,
          studyPlan: buildStudyPlanState(),
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 保存学习计划设置失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed', state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanAction]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.handleAction !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      try {
        const result = await studyPlan.handleAction(p);
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            {
              ok: false,
              error: (result && result.error) || 'action-failed',
              message: (result && result.message) || '',
            },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] 学习计划操作失败：${errorMessage(err)}`);
        return { ok: false, error: 'action-failed', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanAdd]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.addTask !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const patch = { title: typeof p.title === 'string' ? p.title : '' };
      if (Object.prototype.hasOwnProperty.call(p, 'deadlineAt')) patch.deadlineAt = p.deadlineAt;
      else if (typeof p.time === 'string' && p.time.trim()) patch.deadlineAt = p.time.trim();
      try {
        const result = studyPlan.addTask(patch);
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            { ok: false, error: (result && result.error) || 'add-failed', message: (result && result.message) || '' },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] 添加学习计划失败：${errorMessage(err)}`);
        return { ok: false, error: 'add-failed', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanUpdate]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.updateTask !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      if (!id) return { ok: false, error: 'invalid-id', state: safeBuildState() };
      const patch = {};
      if (Object.prototype.hasOwnProperty.call(p, 'title')) patch.title = p.title;
      if (Object.prototype.hasOwnProperty.call(p, 'deadlineAt')) patch.deadlineAt = p.deadlineAt;
      else if (Object.prototype.hasOwnProperty.call(p, 'time')) patch.deadlineAt = p.time;
      try {
        const result = studyPlan.updateTask(id, patch);
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            { ok: false, error: (result && result.error) || 'update-failed', message: (result && result.message) || '' },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] 修改学习计划失败：${errorMessage(err)}`);
        return { ok: false, error: 'update-failed', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanRemove]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.removeTask !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      if (!id) return { ok: false, error: 'invalid-id', state: safeBuildState() };
      try {
        const result = studyPlan.removeTask(id);
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign({ ok: false, error: (result && result.error) || 'remove-failed' }, extra);
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] 删除学习计划失败：${errorMessage(err)}`);
        return { ok: false, error: 'remove-failed', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanUndo]: async () => {
      if (!studyPlan || typeof studyPlan.undo !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      try {
        const result = studyPlan.undo();
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            { ok: false, error: (result && result.error) || 'undo-failed', message: (result && result.message) || '' },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] 撤销学习计划失败：${errorMessage(err)}`);
        return { ok: false, error: 'undo-failed', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanExtractText]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.extractPlanFromText !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const text = typeof p.text === 'string' ? p.text : '';
      try {
        const result = await studyPlan.extractPlanFromText(text, { aiClient: getAiClient() });
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            { ok: false, error: (result && result.error) || 'extract-failed', message: (result && result.message) || '' },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] AI 提取学习计划失败：${errorMessage(err)}`);
        return { ok: false, error: 'extract-failed', message: 'AI 提取失败了，原计划保持不变。', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanExtractFile]: async (_event, payload) => {
      if (!studyPlan || typeof studyPlan.extractPlanFromFile !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      let filePath = typeof p.filePath === 'string' ? p.filePath.trim() : '';
      if (!filePath) {
        const electron = resolveElectron();
        if (!electron || !electron.dialog || typeof electron.dialog.showOpenDialog !== 'function') {
          return { ok: false, error: 'dialog-unavailable', state: safeBuildState() };
        }
        try {
          const owner = getWindow();
          const options = {
            title: '选择要导入的学习资料（.txt / .md / .docx / .pdf）',
            properties: ['openFile'],
            filters: [
              { name: '学习资料', extensions: ['txt', 'md', 'docx', 'pdf'] },
              { name: '全部文件', extensions: ['*'] },
            ],
          };
          const picked = owner
            ? await electron.dialog.showOpenDialog(owner, options)
            : await electron.dialog.showOpenDialog(options);
          if (!picked || picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths.length) {
            return { ok: true, canceled: true, studyPlan: buildStudyPlanState(), state: safeBuildState() };
          }
          filePath = picked.filePaths[0];
        } catch (err) {
          console.warn(`[Hakimi] 选择导入文件失败：${errorMessage(err)}`);
          return { ok: false, error: 'choose-failed', state: safeBuildState() };
        }
      }
      try {
        const result = await studyPlan.extractPlanFromFile(filePath, { aiClient: getAiClient() });
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            { ok: false, error: (result && result.error) || 'extract-failed', message: (result && result.message) || '' },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] 从文件 AI 提取学习计划失败：${errorMessage(err)}`);
        return { ok: false, error: 'extract-failed', message: '读取或提取文件失败了，原计划保持不变。', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyPlanExtractMemory]: async () => {
      if (!studyPlan || typeof studyPlan.extractPlanFromMemory !== 'function') {
        return { ok: false, error: 'study-plan-unavailable', state: safeBuildState() };
      }
      try {
        let memStore = null;
        try {
          memStore = getMemoryStore();
        } catch (err) {
          memStore = null;
        }
        const result = await studyPlan.extractPlanFromMemory({ memoryStore: memStore, aiClient: getAiClient() });
        const extra = {
          studyPlan: buildStudyPlanState(),
          studyArchive: buildStudyArchiveState(),
          state: safeBuildState(),
        };
        if (!result || result.ok === false) {
          return Object.assign(
            { ok: false, error: (result && result.error) || 'extract-failed', message: (result && result.message) || '' },
            extra
          );
        }
        return Object.assign({}, result, extra);
      } catch (err) {
        console.warn(`[Hakimi] AI 扫描记忆库失败：${errorMessage(err)}`);
        return { ok: false, error: 'extract-failed', message: 'AI 扫描记忆库失败了，原计划保持不变。', studyPlan: buildStudyPlanState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyArchiveDelete]: async (_event, payload) => {
      const p = isPlainObject(payload) ? payload : {};
      const id = typeof p.id === 'string' ? p.id.trim() : typeof p.entryId === 'string' ? p.entryId.trim() : '';
      if (!id) return { ok: false, error: 'invalid-id', state: safeBuildState() };
      try {
        let result = null;
        if (studyPlan && typeof studyPlan.deleteArchiveEntry === 'function') {
          result = studyPlan.deleteArchiveEntry(id);
        } else if (opts.studyArchive && typeof opts.studyArchive.deleteArchiveEntry === 'function') {
          result = opts.studyArchive.deleteArchiveEntry(id);
        } else {
          return { ok: false, error: 'archive-unavailable', state: safeBuildState() };
        }
        if (!result || result.ok !== true) {
          return { ok: false, error: (result && result.error) || 'delete-failed', studyArchive: buildStudyArchiveState(), state: safeBuildState() };
        }
        return { ok: true, removed: result.removed || null, studyArchive: buildStudyArchiveState(), state: safeBuildState() };
      } catch (err) {
        console.warn(`[Hakimi] 删除成就记录失败：${errorMessage(err)}`);
        return { ok: false, error: 'delete-failed', studyArchive: buildStudyArchiveState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyArchiveClear]: async () => {
      try {
        let result = null;
        if (studyPlan && typeof studyPlan.clearArchive === 'function') {
          result = studyPlan.clearArchive();
        } else if (opts.studyArchive && typeof opts.studyArchive.clearArchive === 'function') {
          result = opts.studyArchive.clearArchive();
        } else {
          return { ok: false, error: 'archive-unavailable', state: safeBuildState() };
        }
        if (!result || result.ok !== true) {
          return { ok: false, error: (result && result.error) || 'clear-failed', studyArchive: buildStudyArchiveState(), state: safeBuildState() };
        }
        return { ok: true, cleared: result.cleared || 0, studyArchive: buildStudyArchiveState(), state: safeBuildState() };
      } catch (err) {
        console.warn(`[Hakimi] 清空成就档案失败：${errorMessage(err)}`);
        return { ok: false, error: 'clear-failed', studyArchive: buildStudyArchiveState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.dndStart]: async (_event, payload) => {
      if (!dndManager || typeof dndManager.startDnd !== 'function') {
        return { ok: false, error: 'dnd-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const raw = p.durationHours !== undefined ? p.durationHours : p.hours;
      try {
        const result = dndManager.startDnd(raw);
        if (!result || result.ok !== true) {
          return {
            ok: false,
            error: (result && result.error) || 'dnd-start-failed',
            message: (result && result.message) || '',
            dnd: buildDndState(),
            state: safeBuildState(),
          };
        }
        return Object.assign({}, result, { dnd: buildDndState(), state: safeBuildState() });
      } catch (err) {
        console.warn(`[Hakimi] 开启免打扰失败：${errorMessage(err)}`);
        return { ok: false, error: 'dnd-start-failed', dnd: buildDndState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.dndStop]: async () => {
      if (!dndManager || typeof dndManager.stopDnd !== 'function') {
        return { ok: false, error: 'dnd-unavailable', state: safeBuildState() };
      }
      try {
        const result = dndManager.stopDnd();
        if (!result || result.ok !== true) {
          return {
            ok: false,
            error: (result && result.error) || 'dnd-stop-failed',
            message: (result && result.message) || '',
            dnd: buildDndState(),
            state: safeBuildState(),
          };
        }
        return Object.assign({}, result, { dnd: buildDndState(), state: safeBuildState() });
      } catch (err) {
        console.warn(`[Hakimi] 结束免打扰失败：${errorMessage(err)}`);
        return { ok: false, error: 'dnd-stop-failed', dnd: buildDndState(), state: safeBuildState() };
      }
    },

    // v1.1：一键导出（mode: 'presets' | 'full'）
    [SETTINGS_IPC_CHANNELS.dataExport]: async (_event, payload) => {
      const mode = payload && payload.mode === 'full' ? 'full' : 'presets';
      let targetPath = payload && typeof payload.filePath === 'string' ? payload.filePath.trim() : '';
      if (!targetPath) {
        const electron = resolveElectron();
        const dialog = electron && electron.dialog;
        if (!dialog || typeof dialog.showSaveDialog !== 'function') {
          return { ok: false, error: 'dialog-unavailable', message: '当前环境无法打开保存对话框。' };
        }
        try {
          const hostWin = getWindow();
          const picked = await dialog.showSaveDialog(hostWin || undefined, {
            title: mode === 'full' ? '全盘导出备份（含密钥与记忆，请妥善保管）' : '导出设置预设（不含密钥与记忆）',
            defaultPath: dataTransferMod.defaultBackupFilename(mode),
            filters: [{ name: '基米奈备份文件 (*.json)', extensions: ['json'] }],
          });
          if (!picked || picked.canceled || !picked.filePath) {
            return { ok: false, canceled: true, error: 'canceled' };
          }
          targetPath = picked.filePath;
        } catch (err) {
          return { ok: false, error: 'dialog-failed', message: `打开保存框失败：${errorMessage(err)}` };
        }
      }
      const appInst = resolveApp();
      return dataTransferMod.exportBackupToFile(transferDataDir, targetPath, mode, {
        appVersion: appInst && typeof appInst.getVersion === 'function' ? appInst.getVersion() : '1.1.0',
      });
    },

    // v1.1：一键导入（自动识别 presets / full，并触发全模块内存热重载）
    [SETTINGS_IPC_CHANNELS.dataImport]: async (_event, payload) => {
      let sourcePath = payload && typeof payload.filePath === 'string' ? payload.filePath.trim() : '';
      if (!sourcePath) {
        const electron = resolveElectron();
        const dialog = electron && electron.dialog;
        if (!dialog || typeof dialog.showOpenDialog !== 'function') {
          return { ok: false, error: 'dialog-unavailable', message: '当前环境无法打开文件选择框。' };
        }
        try {
          const hostWin = getWindow();
          const picked = await dialog.showOpenDialog(hostWin || undefined, {
            title: '选择基米奈备份文件（设置预设或全盘备份）',
            properties: ['openFile'],
            filters: [{ name: '基米奈备份文件 (*.json)', extensions: ['json'] }],
          });
          if (!picked || picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths[0]) {
            return { ok: false, canceled: true, error: 'canceled' };
          }
          sourcePath = picked.filePaths[0];
        } catch (err) {
          return { ok: false, error: 'dialog-failed', message: `打开文件选择框失败：${errorMessage(err)}` };
        }
      }
      const res = dataTransferMod.importBackupFromFile(transferDataDir, sourcePath);
      if (res.ok && typeof opts.onDataImported === 'function') {
        try {
          await Promise.resolve(opts.onDataImported(res));
        } catch (err) {
          console.warn(`[Hakimi] 导入备份后热重载内存失败：${errorMessage(err)}`);
        }
      }
      if (res.ok && onChanged) {
        try {
          onChanged(res);
        } catch (err) {
          console.warn(`[Hakimi] 导入后通知变更回调失败：${errorMessage(err)}`);
        }
      }
      return Object.assign({}, res, { state: safeBuildState() });
    },

    [SETTINGS_IPC_CHANNELS.studyFolderSave]: async (_event, payload) => {
      if (!studyFolder || typeof studyFolder.setConfig !== 'function') {
        return { ok: false, error: 'study-folder-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const patch = {};
      if (typeof p.enabled === 'boolean') patch.enabled = p.enabled;
      if (typeof p.folderPath === 'string') patch.folderPath = p.folderPath;
      if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'invalid-patch', state: safeBuildState() };
      }
      try {
        const saved = studyFolder.setConfig(patch);
        if (!saved || saved.ok !== true) {
          return {
            ok: false,
            error: (saved && saved.error) || 'save-failed',
            message: (saved && saved.message) || '',
            studyFolder: buildStudyFolderState(),
            state: safeBuildState(),
          };
        }
        return {
          ok: true,
          persisted: saved.persisted !== false,
          studyFolder: buildStudyFolderState(),
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 保存学习专属文件夹失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed', state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.studyFolderChoose]: async (_event) => {
      if (!studyFolder || typeof studyFolder.setConfig !== 'function') {
        return { ok: false, error: 'study-folder-unavailable', state: safeBuildState() };
      }
      const electron = resolveElectron();
      if (!electron || !electron.dialog || typeof electron.dialog.showOpenDialog !== 'function') {
        return { ok: false, error: 'dialog-unavailable', state: safeBuildState() };
      }
      try {
        const owner = getWindow();
        const options = {
          title: '选择学习专属文件夹（安全沙箱授权）',
          properties: ['openDirectory'],
        };
        const picked = owner
          ? await electron.dialog.showOpenDialog(owner, options)
          : await electron.dialog.showOpenDialog(options);
        if (!picked || picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths.length) {
          return { ok: true, canceled: true, studyFolder: buildStudyFolderState(), state: safeBuildState() };
        }
        const chosen = picked.filePaths[0];
        const saved = studyFolder.setConfig({ enabled: true, folderPath: chosen });
        if (!saved || saved.ok !== true) {
          return {
            ok: false,
            error: (saved && saved.error) || 'invalid-folder',
            message: (saved && saved.message) || '',
            studyFolder: buildStudyFolderState(),
            state: safeBuildState(),
          };
        }
        return {
          ok: true,
          persisted: saved.persisted !== false,
          studyFolder: buildStudyFolderState(),
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 选择学习专属文件夹失败：${errorMessage(err)}`);
        return { ok: false, error: 'choose-failed', studyFolder: buildStudyFolderState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.alarmCancel]: async (_event, payload) => {
      if (!alarmManager || typeof alarmManager.cancelAlarm !== 'function') {
        return { ok: false, error: 'alarms-unavailable', state: safeBuildState() };
      }
      const p = isPlainObject(payload) ? payload : {};
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      if (!id) return { ok: false, error: 'invalid-id', state: safeBuildState() };
      try {
        const cancelled = alarmManager.cancelAlarm(id);
        if (!cancelled || cancelled.ok !== true) {
          return {
            ok: false,
            error: (cancelled && typeof cancelled.error === 'string' && cancelled.error) || 'cancel-failed',
            state: safeBuildState(),
          };
        }
        return { ok: true, removed: cancelled.removed === true, id, state: safeBuildState() };
      } catch (err) {
        console.warn(`[Hakimi] 取消闹钟失败：${errorMessage(err)}`);
        return { ok: false, error: 'cancel-failed', state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.aiSave]: async (_event, payload) => {
      const patch = pickAiConfigPatch(payload);
      const name = pickAiProfileName(payload);
      if (name !== undefined) patch.name = name;
      try {
        const saved = getAiConfigStore().saveConfig(patch);
        if (!saved || saved.ok !== true) {
          return { ok: false, error: (saved && saved.error) || 'save-failed' };
        }
        return {
          ok: true,
          persisted: saved.persisted !== false,
          config: { ...saved.config },
          ai: buildAiState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 保存 AI 配置失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed' };
      }
    },

    [SETTINGS_IPC_CHANNELS.aiProfiles]: async (_event, payload) => {
      const p = isPlainObject(payload) ? payload : {};
      const action = typeof p.action === 'string' ? p.action.trim().toLowerCase() : '';
      const id = typeof p.id === 'string' ? p.id : '';
      try {
        const store = getAiConfigStore();
        let result = null;
        if (action === 'create') {
          const configPatch = pickAiConfigPatch(p.config && typeof p.config === 'object' ? p.config : p);
          const name = pickAiProfileName(p);
          result = store.createProfile(name === undefined ? '' : name, configPatch);
        } else if (action === 'switch') {
          result = store.switchProfile(id);
        } else if (action === 'delete') {
          result = store.deleteProfile(id);
        } else {
          return { ok: false, error: 'invalid-action', ai: buildAiState() };
        }
        if (!result || result.ok !== true) {
          const errCode = (result && result.error) || 'profile-failed';
          return {
            ok: false,
            error: errCode,
            message:
              errCode === 'last-profile'
                ? '至少保留 1 套配置方案，无法删除'
                : errCode === 'not-found'
                  ? '找不到该配置方案，请刷新后重试'
                  : '配置方案操作失败，请稍后重试',
            ai: buildAiState(),
          };
        }
        const state = result.profileState || (typeof store.getProfilesState === 'function' ? store.getProfilesState() : null);
        return {
          ok: true,
          persisted: result.persisted !== false,
          config: state && state.activeProfileId && typeof store.getConfig === 'function'
            ? { ...store.getConfig() }
            : result.config && typeof result.config === 'object'
              ? { ...result.config }
              : {},
          ...(result.profile ? { profile: { ...result.profile } } : {}),
          ai: buildAiState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 配置方案操作失败：${errorMessage(err)}`);
        return { ok: false, error: 'profile-failed', message: '配置方案操作失败，请稍后重试', ai: buildAiState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.aiTest]: async (_event, payload) => {
      const patch = pickAiConfigPatch(payload);
      try {
        const base = getAiConfigStore().getConfig();
        const merged = aiConfigMod.normalizeAiConfig({ ...base, ...patch });
        const result = await getAiClient().testConnection(merged);
        if (!result || typeof result !== 'object') {
          return { ok: false, code: 'invalid-result', message: '连接测试返回异常结果' };
        }
        return {
          ok: result.ok === true,
          code: result.code || (result.ok === true ? 'ok' : 'test-failed'),
          message: typeof result.message === 'string' && result.message ? result.message : result.ok === true ? '连接成功' : '连接失败',
          ...(typeof result.model === 'string' && result.model ? { model: result.model } : {}),
          ...(Number.isFinite(result.latencyMs) ? { latencyMs: Math.round(result.latencyMs) } : {}),
        };
      } catch (err) {
        console.warn(`[Hakimi] 测试 AI 连接异常：${errorMessage(err)}`);
        return { ok: false, code: 'test-exception', message: '连接测试异常，请稍后再试' };
      }
    },

    [SETTINGS_IPC_CHANNELS.aiModels]: async (_event, payload) => {
      const patch = pickAiConfigPatch(payload);
      try {
        const base = getAiConfigStore().getConfig();
        const merged = aiConfigMod.normalizeAiConfig({ ...base, ...patch });
        const client = getAiClient();
        let fetchModelsFn =
          client && typeof client.fetchModels === 'function' ? client.fetchModels.bind(client) : null;
        if (!fetchModelsFn) {
          const fallback = aiClientMod.createAiClient();
          if (fallback && typeof fallback.fetchModels === 'function') {
            fetchModelsFn = fallback.fetchModels.bind(fallback);
          }
        }
        if (!fetchModelsFn) {
          return { ok: false, code: 'models-unavailable', message: '当前客户端不支持获取模型列表' };
        }
        const result = await fetchModelsFn(merged);
        if (!result || typeof result !== 'object') {
          return { ok: false, code: 'invalid-result', message: '获取模型列表返回异常结果' };
        }
        if (result.ok === true && Array.isArray(result.models)) {
          return { ok: true, models: result.models.slice(), count: result.models.length };
        }
        return {
          ok: false,
          code: typeof result.code === 'string' && result.code ? result.code : 'fetch-models-failed',
          message:
            typeof result.message === 'string' && result.message
              ? result.message
              : '获取模型列表失败，请检查接口地址、密钥后重试',
        };
      } catch (err) {
        console.warn(`[Hakimi] 获取模型列表异常：${errorMessage(err)}`);
        return { ok: false, code: 'models-exception', message: '获取模型列表异常，请稍后再试' };
      }
    },

    [SETTINGS_IPC_CHANNELS.personaSave]: async (_event, payload) => {
      try {
        let saved;
        if (typeof payload === 'string') {
          saved = getPersonaStore().savePersona(payload);
        } else if (isPlainObject(payload)) {
          const patch = {};
          if (typeof payload.text === 'string') patch.text = payload.text;
          else if (typeof payload.persona === 'string') patch.persona = payload.persona;
          if (typeof payload.userPersona === 'string') patch.userPersona = payload.userPersona;
          if (Object.keys(patch).length === 0) return { ok: false, error: 'invalid-patch' };
          saved = getPersonaStore().savePersona(patch);
        } else {
          saved = getPersonaStore().savePersona(payload);
        }
        if (!saved || saved.ok !== true) return { ok: false, error: 'save-failed' };
        return { ok: true, persisted: saved.persisted !== false, persona: saved.persona };
      } catch (err) {
        console.warn(`[Hakimi] 保存人设失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed' };
      }
    },

    [SETTINGS_IPC_CHANNELS.personaReset]: async (_event, payload) => {
      try {
        let target = '';
        if (typeof payload === 'string') target = payload;
        else if (isPlainObject(payload) && typeof payload.target === 'string') target = payload.target;
        const saved = getPersonaStore().resetPersona(target || undefined);
        if (!saved || saved.ok !== true) return { ok: false, error: 'reset-failed' };
        return { ok: true, persisted: saved.persisted !== false, persona: saved.persona };
      } catch (err) {
        console.warn(`[Hakimi] 恢复默认人设失败：${errorMessage(err)}`);
        return { ok: false, error: 'reset-failed' };
      }
    },

    [SETTINGS_IPC_CHANNELS.personaImport]: async (_event, payload) => {
      const p = isPlainObject(payload) ? payload : {};
      const target = p.target === 'userPersona' || p.target === 'user' ? 'userPersona' : 'persona';
      const electron = resolveElectron();
      if (!electron || !electron.dialog || typeof electron.dialog.showOpenDialog !== 'function') {
        return { ok: false, error: 'dialog-unavailable' };
      }
      try {
        const options = {
          title: '导入人设文件（.txt / .md / .json）',
          properties: ['openFile'],
          filters: [{ name: '人设文件', extensions: ['txt', 'md', 'json'] }],
        };
        const owner = getWindow();
        const picked = owner
          ? await electron.dialog.showOpenDialog(owner, options)
          : await electron.dialog.showOpenDialog(options);
        if (!picked || picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths.length) {
          return { ok: true, canceled: true, target };
        }
        const chosen = picked.filePaths[0];
        const ext = path.extname(chosen).toLowerCase();
        if (ext !== '.txt' && ext !== '.md' && ext !== '.json') {
          return { ok: false, error: 'unsupported-file', message: '仅支持 .txt / .md / .json 人设文件' };
        }
        let raw = '';
        try {
          raw = fs.readFileSync(chosen, 'utf8');
        } catch (err) {
          return { ok: false, error: 'read-failed', message: '读取人设文件失败' };
        }
        const text = personaStoreMod.parsePersonaFile(chosen, raw);
        return {
          ok: true,
          canceled: false,
          target,
          text: typeof text === 'string' ? text : '',
          fileName: path.basename(chosen),
        };
      } catch (err) {
        console.warn(`[Hakimi] 导入人设文件失败：${errorMessage(err)}`);
        return { ok: false, error: 'import-failed', message: '导入人设文件失败，请稍后再试' };
      }
    },

    [SETTINGS_IPC_CHANNELS.memorySave]: async (_event, payload) => {
      const p = isPlainObject(payload) ? payload : {};
      const patch = {};
      if (typeof p.enabled === 'boolean') patch.enabled = p.enabled;
      if (typeof p.maxChars === 'number' && Number.isFinite(p.maxChars)) patch.maxChars = p.maxChars;
      else if (typeof p.maxChars === 'string' && p.maxChars.trim() && Number.isFinite(Number(p.maxChars))) {
        patch.maxChars = Number(p.maxChars);
      }
      if (Array.isArray(p.importantNotes)) patch.importantNotes = p.importantNotes;
      if (Array.isArray(p.recentStudyLogs)) patch.recentStudyLogs = p.recentStudyLogs;
      else if (Array.isArray(p.shortTermLogs)) patch.recentStudyLogs = p.shortTermLogs;
      if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'invalid-patch' };
      }
      try {
        const store = getMemoryStore();
        const saved = store.saveMemory(patch);
        if (!saved || saved.ok !== true) return { ok: false, error: 'save-failed' };
        return {
          ok: true,
          persisted: saved.persisted !== false,
          memory: saved.memory,
          memoryStats: store.getStats(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 保存记忆本失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed' };
      }
    },

    [SETTINGS_IPC_CHANNELS.memoryDraft]: async () => {
      try {
        const store = getMemoryStore();
        const summarizer = memoryStoreMod.createAiSummarizer({
          aiClient: getAiClient(),
          getConfig: () => getAiConfigStore().getConfig(),
          warn: (message) => console.warn(message),
        });
        const result = await store.generateCompactionDraft({ summarize: summarizer });
        if (!result || result.ok !== true) {
          return {
            ok: false,
            error: (result && result.error) || 'draft-failed',
            message: (result && result.message) || '生成浓缩草稿失败，请稍后再试',
            memory: store.getMemory(),
            memoryStats: store.getStats(),
          };
        }
        return {
          ok: true,
          persisted: result.persisted !== false,
          draft: result.draft,
          memory: result.memory || store.getMemory(),
          memoryStats: store.getStats(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 生成浓缩草稿失败：${errorMessage(err)}`);
        return { ok: false, error: 'draft-failed', message: '生成浓缩草稿异常，请稍后再试' };
      }
    },

    [SETTINGS_IPC_CHANNELS.memoryApprove]: async () => {
      try {
        const store = getMemoryStore();
        const result = store.approveCompaction();
        if (!result || result.ok !== true) {
          return {
            ok: false,
            error: (result && result.error) || 'approve-failed',
            message: (result && result.message) || '当前没有待审阅的草稿',
            memory: store.getMemory(),
            memoryStats: store.getStats(),
          };
        }
        return {
          ok: true,
          persisted: result.persisted !== false,
          memory: result.memory || store.getMemory(),
          memoryStats: store.getStats(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 批准浓缩草稿失败：${errorMessage(err)}`);
        return { ok: false, error: 'approve-failed' };
      }
    },

    [SETTINGS_IPC_CHANNELS.memoryCancel]: async () => {
      try {
        const store = getMemoryStore();
        const result = store.cancelCompaction();
        return {
          ok: true,
          persisted: !result || result.persisted !== false,
          memory: (result && result.memory) || store.getMemory(),
          memoryStats: store.getStats(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 取消浓缩草稿失败：${errorMessage(err)}`);
        return { ok: false, error: 'cancel-failed' };
      }
    },

    [SETTINGS_IPC_CHANNELS.customAssetChoose]: async (_event, payload) => {
      if (!customAssets) return { ok: false, error: 'custom-assets-unavailable' };
      const p = isPlainObject(payload) ? payload : {};
      const slot = typeof p.slot === 'string' ? p.slot.trim() : '';
      const def = customAssetsMod.SLOT_BY_ID.get(slot);
      if (!def) return { ok: false, error: 'invalid-slot', message: '未知的素材槽位' };
      const electron = resolveElectron();
      if (!electron || !electron.dialog || typeof electron.dialog.showOpenDialog !== 'function') {
        return { ok: false, error: 'dialog-unavailable' };
      }
      try {
        const options = {
          title: `选择${def.label}文件`,
          properties: ['openFile'],
          filters: [
            def.kind === 'audio'
              ? { name: '音频文件', extensions: ['mp3', 'wav', 'ogg', 'm4a'] }
              : { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
          ],
        };
        const owner = getWindow();
        const picked = owner
          ? await electron.dialog.showOpenDialog(owner, options)
          : await electron.dialog.showOpenDialog(options);
        if (!picked || picked.canceled || !Array.isArray(picked.filePaths) || !picked.filePaths.length) {
          return { ok: true, canceled: true, slot, customAssets: buildCustomAssetsState(), state: safeBuildState() };
        }
        const result = customAssets.setCustomAsset(slot, picked.filePaths[0]);
        const state = buildCustomAssetsState();
        if (!result || result.ok !== true) {
          return {
            ok: false,
            canceled: false,
            error: (result && result.error) || 'save-failed',
            message: (result && result.message) || '保存自定义素材失败',
            slot,
            customAssets: state,
            state: safeBuildState(),
          };
        }
        notifyCustomAssetsChanged({ slot, action: 'set', state });
        return {
          ok: true,
          canceled: false,
          slot,
          persisted: result.persisted !== false,
          asset: state.slots ? state.slots[slot] : null,
          customAssets: state,
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 选择自定义素材失败：${errorMessage(err)}`);
        return { ok: false, error: 'choose-failed', customAssets: buildCustomAssetsState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.customAssetSet]: async (_event, payload) => {
      if (!customAssets) return { ok: false, error: 'custom-assets-unavailable' };
      const p = isPlainObject(payload) ? payload : {};
      const slot = typeof p.slot === 'string' ? p.slot.trim() : '';
      const source =
        typeof p.sourcePath === 'string'
          ? p.sourcePath
          : typeof p.path === 'string'
            ? p.path
            : typeof p.filePath === 'string'
              ? p.filePath
              : '';
      try {
        const result = customAssets.setCustomAsset(slot, source);
        const state = buildCustomAssetsState();
        if (!result || result.ok !== true) {
          return {
            ok: false,
            error: (result && result.error) || 'save-failed',
            message: (result && result.message) || '保存自定义素材失败',
            slot,
            customAssets: state,
            state: safeBuildState(),
          };
        }
        notifyCustomAssetsChanged({ slot, action: 'set', state });
        return {
          ok: true,
          slot,
          persisted: result.persisted !== false,
          asset: state.slots ? state.slots[slot] : null,
          customAssets: state,
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 保存自定义素材失败：${errorMessage(err)}`);
        return { ok: false, error: 'save-failed', customAssets: buildCustomAssetsState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.customAssetReset]: async (_event, payload) => {
      if (!customAssets) return { ok: false, error: 'custom-assets-unavailable' };
      const slot =
        typeof payload === 'string'
          ? payload.trim()
          : isPlainObject(payload) && typeof payload.slot === 'string'
            ? payload.slot.trim()
            : '';
      try {
        const result = customAssets.resetCustomAsset(slot);
        const state = buildCustomAssetsState();
        if (!result || result.ok !== true) {
          return {
            ok: false,
            error: (result && result.error) || 'reset-failed',
            slot,
            customAssets: state,
            state: safeBuildState(),
          };
        }
        notifyCustomAssetsChanged({ slot, action: 'reset', state });
        return {
          ok: true,
          slot,
          removed: result.removed !== false,
          persisted: result.persisted !== false,
          customAssets: state,
          state: safeBuildState(),
        };
      } catch (err) {
        console.warn(`[Hakimi] 恢复默认自定义素材失败：${errorMessage(err)}`);
        return { ok: false, error: 'reset-failed', customAssets: buildCustomAssetsState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.customAssetResetAll]: async () => {
      if (!customAssets) return { ok: false, error: 'custom-assets-unavailable' };
      try {
        const result = customAssets.resetAllCustomAssets();
        const state = buildCustomAssetsState();
        if (!result || result.ok !== true) {
          return { ok: false, error: (result && result.error) || 'reset-failed', customAssets: state, state: safeBuildState() };
        }
        notifyCustomAssetsChanged({ slot: '*', action: 'reset-all', state });
        return { ok: true, persisted: result.persisted !== false, customAssets: state, state: safeBuildState() };
      } catch (err) {
        console.warn(`[Hakimi] 恢复全部默认素材失败：${errorMessage(err)}`);
        return { ok: false, error: 'reset-failed', customAssets: buildCustomAssetsState(), state: safeBuildState() };
      }
    },

    [SETTINGS_IPC_CHANNELS.close]: async () => {
      // 先返回结果，再异步关闭窗口，避免 invoke 的 Promise 因窗口销毁悬挂
      setImmediate(() => {
        try {
          close();
        } catch (err) {
          // ignore
        }
      });
      return { ok: true };
    },
  };

  function wrapHandler(channel, fn) {
    return async (event, ...args) => {
      if (!isAuthorized(event)) return unauthorized();
      try {
        return await fn(event, ...args);
      } catch (err) {
        console.warn(`[Hakimi] 设置 IPC ${channel} 处理失败：${errorMessage(err)}`);
        return { ok: false, error: errorMessage(err), state: safeBuildState() };
      }
    };
  }

  /** 注册 3 个设置 IPC 通道（幂等；先 removeHandler 再 handle）。 */
  function registerHandlers() {
    if (handlersRegistered) return true;
    const electron = resolveElectron();
    const ipcMain = electron && electron.ipcMain;
    if (!ipcMain || typeof ipcMain.handle !== 'function') return false;
    for (const channel of Object.keys(rawHandlers)) {
      try {
        if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (err) {
        // ignore：尚未注册
      }
      try {
        ipcMain.handle(channel, wrapHandler(channel, rawHandlers[channel]));
      } catch (err) {
        console.warn(`[Hakimi] 注册设置 IPC ${channel} 失败：${errorMessage(err)}`);
      }
    }
    handlersRegistered = true;
    registeredIpcMain = ipcMain;
    return true;
  }

  function unregisterHandlers() {
    const ipcMain = registeredIpcMain || ((resolveElectron() || {}).ipcMain);
    if (ipcMain && typeof ipcMain.removeHandler === 'function') {
      for (const channel of Object.keys(rawHandlers)) {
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

  // ------------------------------------------------------------------ 窗口生命周期

  /** 打开设置窗口（已存在则显示并聚焦）。 */
  function open() {
    registerHandlers();
    const existing = getWindow();
    if (existing) {
      try {
        if (typeof existing.isMinimized === 'function' && existing.isMinimized()) {
          if (typeof existing.restore === 'function') existing.restore();
        }
        if (typeof existing.show === 'function') existing.show();
        if (typeof existing.focus === 'function') existing.focus();
      } catch (err) {
        // ignore
      }
      return existing;
    }

    const electron = resolveElectron();
    if (!electron || typeof electron.BrowserWindow !== 'function') {
      console.warn('[Hakimi] 无法创建设置窗口：BrowserWindow 不可用');
      return null;
    }

    const preloadPath = path.join(__dirname, '..', 'preload', 'settings-preload.js');
    let win;
    try {
      win = new electron.BrowserWindow({
        width: 860,
        height: 660,
        minWidth: 680,
        minHeight: 540,
        title: SETTINGS_TITLE,
        icon: path.join(__dirname, 'assets', 'app-icon.png'),
        frame: true,
        transparent: false,
        backgroundColor: '#F5F3FF',
        show: false,
        resizable: true,
        maximizable: false,
        fullscreenable: false,
        autoHideMenuBar: true,
        skipTaskbar: false,
        alwaysOnTop: false,
        webPreferences: {
          preload: preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          spellcheck: false,
        },
      });
    } catch (err) {
      console.warn(`[Hakimi] 创建设置窗口失败：${errorMessage(err)}`);
      return null;
    }

    winRef = win;

    try {
      win.once('ready-to-show', () => {
        try {
          if (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) {
            if (typeof win.show === 'function') win.show();
            if (typeof win.focus === 'function') win.focus();
          }
        } catch (err) {
          // ignore
        }
      });
    } catch (err) {
      // ignore
    }

    try {
      win.on('closed', () => {
        if (winRef === win) winRef = null;
      });
    } catch (err) {
      // ignore
    }

    // 安全加固：禁止新窗口与离开本地协议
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

    try {
      const loadResult = win.loadURL(SETTINGS_URL);
      if (loadResult && typeof loadResult.catch === 'function') {
        loadResult.catch((err) => {
          const code = err && (err.code || err.errno);
          if (code === 'ERR_ABORTED' || code === -3) return;
          console.warn(`[Hakimi] 加载设置页面失败：${errorMessage(err)}`);
        });
      }
    } catch (err) {
      console.warn(`[Hakimi] 调用设置窗口 loadURL 失败：${errorMessage(err)}`);
    }

    return win;
  }

  /** 关闭设置窗口（若有）。 */
  function close() {
    const w = getWindow();
    if (!w) {
      winRef = null;
      return false;
    }
    winRef = null;
    try {
      if (!(typeof w.isDestroyed === 'function' && w.isDestroyed())) {
        if (typeof w.close === 'function') w.close();
      }
    } catch (err) {
      try {
        if (typeof w.destroy === 'function' && !(typeof w.isDestroyed === 'function' && w.isDestroyed())) {
          w.destroy();
        }
      } catch (err2) {
        // ignore
      }
    }
    return true;
  }

  /** 退出清理：关闭窗口并移除 3 个 IPC handler。 */
  function dispose() {
    try {
      close();
    } catch (err) {
      // ignore
    }
    unregisterHandlers();
  }

  /** 主进程状态变化时通知设置页轻量刷新（窗口未打开时静默忽略）。 */
  function notifyStateChanged(payload) {
    try {
      const w = getWindow();
      if (!w) return false;
      const wc = w.webContents;
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.send === 'function') {
        wc.send(SETTINGS_IPC_CHANNELS.stateChanged, isPlainObject(payload) ? payload : { at: Date.now() });
        return true;
      }
    } catch (err) {
      // ignore
    }
    return false;
  }

  function getDebugInfo() {
    const w = getWindow();
    let bounds = null;
    let url = SETTINGS_URL;
    let title = SETTINGS_TITLE;
    if (w) {
      try {
        if (typeof w.getBounds === 'function') bounds = w.getBounds();
      } catch (err) {
        bounds = null;
      }
      try {
        const wc = w.webContents;
        if (wc && typeof wc.getURL === 'function') {
          const current = wc.getURL();
          if (typeof current === 'string' && current) url = current;
        }
      } catch (err) {
        // 保留默认 URL
      }
      try {
        if (typeof w.getTitle === 'function') {
          const t = w.getTitle();
          if (typeof t === 'string' && t) title = t;
        }
      } catch (err) {
        // ignore
      }
    }
    return {
      open: !!w,
      bounds,
      url,
      title,
      isDev,
      ipcRegistered: handlersRegistered,
      channels: Object.keys(SETTINGS_IPC_CHANNELS).map((k) => SETTINGS_IPC_CHANNELS[k]),
    };
  }

  // 创建 controller 时即尝试注册 IPC（Electron 环境下 ipcMain 可用）
  registerHandlers();

  return {
    open,
    close,
    dispose,
    getWindow,
    isOpen,
    getDebugInfo,
    // 供主进程/自检复用的只读信息
    buildState,
    getState: safeBuildState,
    notifyStateChanged,
  };
}

module.exports = {
  createSettingsWindowController,
  SETTINGS_IPC_CHANNELS,
  SETTINGS_URL,
  SETTINGS_TITLE,
  SCALE_MIN,
  SCALE_MAX,
  SCALE_DEFAULT,
  SCALE_PRESETS,
  pickSettingsPatch,
  pickAiConfigPatch,
};
