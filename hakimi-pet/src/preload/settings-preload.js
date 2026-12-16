'use strict';

/**
 * Hakimi 桌宠 · 基础设置窗口 preload（sandbox:true）
 *
 * 约束：
 * - 仅加载 electron 内置模块；不加载任何相对或第三方模块（sandbox 下不可用）。
 * - 通道名内联，必须与 src/main/settings-window.js 的 SETTINGS_IPC_CHANNELS 保持一致：
 *   settings:get-state / settings:update / settings:close / settings:ai-save / settings:ai-test。
 * - 只通过 contextBridge 暴露 window.hakimiSettings；不暴露 Node 原语或 ipcRenderer 本身。
 */

const { contextBridge, ipcRenderer } = require('electron');

const SETTINGS_CHANNELS = Object.freeze({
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
  alarmCancel: 'settings:alarm-cancel',
  // Task 3.2：防摸鱼监督配置保存
  studyGuardSave: 'settings:study-guard-save',
  // Task 3.3：学习计划设置 / 学习专属文件夹安全沙箱
  studyPlanSave: 'settings:study-plan-save',
  studyPlanAction: 'settings:study-plan-action',
  // Task 5.2：手动增改 / 撤销 / AI 提取 / 成就档案 / 免打扰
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
  dataExport: 'settings:data-export',
  dataImport: 'settings:data-import',
  customAssetSet: 'settings:custom-asset-set',
  customAssetReset: 'settings:custom-asset-reset',
  customAssetResetAll: 'settings:custom-asset-reset-all',
});

const currentPlatform =
  typeof process !== 'undefined' && process && typeof process.platform === 'string'
    ? process.platform
    : 'win32';

function toPlainPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  return patch;
}

const settingsBridge = {
  platform: currentPlatform,

  /** 读取设置页初始状态（应用信息、开关、快捷键、第二阶段预留信息）。 */
  getState() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.getState);
  },

  /** 更新基础开关（{ alwaysOnTop?, studyMode? }），主进程校验并回落持久化。 */
  update(patch) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.update, toPlainPatch(patch));
  },

  /** 保存 AI 大脑配置（仅允许结构化字段，主进程校验并原子落盘 data/ai-config.json）。 */
  aiSave(config) {
    const safeConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    return ipcRenderer.invoke(SETTINGS_CHANNELS.aiSave, safeConfig);
  },

  /** 测试 AI 接口连通性（可直接测试尚未保存的表单值，绝不返回或记录明文密钥到日志）。 */
  aiTest(config) {
    const safeConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    return ipcRenderer.invoke(SETTINGS_CHANNELS.aiTest, safeConfig);
  },

  /** 获取接口可用模型列表（GET {baseUrl}/models，主进程自动走系统代理并脱敏密钥）。 */
  aiModels(config) {
    const safeConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    return ipcRenderer.invoke(SETTINGS_CHANNELS.aiModels, safeConfig);
  },

  /** 多套配置方案管理：{ action: 'create'|'switch'|'delete', id?, name?, config? }。 */
  aiProfiles(payload) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.aiProfiles, toPlainPatch(payload));
  },

  /** 保存双人设（接受字符串或 { text?, persona?, userPersona? }）。 */
  personaSave(text) {
    let payload;
    if (typeof text === 'string') {
      payload = { text };
    } else if (text && typeof text === 'object' && !Array.isArray(text)) {
      payload = {};
      if (typeof text.text === 'string') payload.text = text.text;
      else if (typeof text.persona === 'string') payload.persona = text.persona;
      if (typeof text.userPersona === 'string') payload.userPersona = text.userPersona;
      if (Object.keys(payload).length === 0) payload.text = '';
    } else {
      payload = { text: '' };
    }
    return ipcRenderer.invoke(SETTINGS_CHANNELS.personaSave, payload);
  },

  /** 恢复默认人设；target='userPersona' 时仅清空主人设定。 */
  personaReset(target) {
    if (typeof target === 'string' && target.trim()) {
      return ipcRenderer.invoke(SETTINGS_CHANNELS.personaReset, { target: target.trim() });
    }
    return ipcRenderer.invoke(SETTINGS_CHANNELS.personaReset);
  },

  /** 从 .txt/.md/.json 文件导入人设文本（仅返回文本供预览，不自动保存）。 */
  personaImport(target) {
    const t = target === 'userPersona' || target === 'user' ? 'userPersona' : 'persona';
    return ipcRenderer.invoke(SETTINGS_CHANNELS.personaImport, { target: t });
  },

  /** 选择文件并设为某槽位自定义素材。 */
  customAssetChoose(slot) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.customAssetChoose, {
      slot: typeof slot === 'string' ? slot : '',
    });
  },

  /** 直接用本地路径设置某槽位自定义素材（供测试 / 高级调用）。 */
  customAssetSet(payload) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.customAssetSet, toPlainPatch(payload));
  },

  /** 恢复某槽位默认素材。 */
  customAssetReset(slot) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.customAssetReset, {
      slot: typeof slot === 'string' ? slot : '',
    });
  },

  /** 恢复全部槽位默认素材。 */
  customAssetResetAll() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.customAssetResetAll);
  },

  /** 保存双栏记忆本（enabled / maxChars / importantNotes / recentStudyLogs）。 */
  memorySave(patch) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.memorySave, toPlainPatch(patch));
  },

  /** 生成浓缩瘦身草稿（仅暂存待批准，不覆盖原记忆）。 */
  memoryDraft() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.memoryDraft);
  },

  /** 批准替换：把草稿落盘替换原双栏记忆。 */
  memoryApprove() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.memoryApprove);
  },

  /** 取消草稿：保留原记忆不变。 */
  memoryCancel() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.memoryCancel);
  },

  /** 取消 / 删除一个待响或响铃中的口语闹钟。 */
  alarmCancel(id) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.alarmCancel, {
      id: typeof id === 'string' ? id : '',
    });
  },

  /** 保存防摸鱼监督配置（模式 / 触发秒数 / 复查秒数 / 提示音 / 黑名单 / 免死词 / 白名单）。 */
  studyGuardSave(patch) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyGuardSave, toPlainPatch(patch));
  },

  /** Task 3.3：保存学习计划设置（超时宽限分钟数）。 */
  studyPlanSave(patch) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanSave, toPlainPatch(patch));
  },

  /** Task 3.3：学习计划操作：{ action:'complete'|'delay'|'clear', id?, minutes? }。 */
  studyPlanAction(payload) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanAction, toPlainPatch(payload));
  },

  /** Task 5.2：手动添加计划（title + 可选 deadlineAt / time，留空表示不设提醒）。 */
  studyPlanAdd(payload) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanAdd, toPlainPatch(payload));
  },

  /** Task 5.2：修改计划（id + title? / deadlineAt?，deadlineAt 传 null 可清空为不设提醒）。 */
  studyPlanUpdate(payload) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanUpdate, toPlainPatch(payload));
  },

  /** Task 5.2：删除计划项。 */
  studyPlanRemove(id) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanRemove, {
      id: typeof id === 'string' ? id : '',
    });
  },

  /** Task 5.2：多步撤销（回退上一步计划变更）。 */
  studyPlanUndo() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanUndo);
  },

  /** Task 5.2：AI 从粘贴文本中提取今日计划。 */
  studyPlanExtractText(text) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanExtractText, {
      text: typeof text === 'string' ? text : '',
    });
  },

  /** Task 5.2：从 .txt/.md/.docx/.pdf 文件读取文本后 AI 提取今日计划。 */
  studyPlanExtractFile(filePath) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanExtractFile, {
      filePath: typeof filePath === 'string' ? filePath : '',
    });
  },

  /** Task 5.2：AI 深度扫描双栏记忆本补全今日计划。 */
  studyPlanExtractMemory() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyPlanExtractMemory);
  },

  /** Task 5.2：删除单条学习成就记录。 */
  studyArchiveDelete(id) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyArchiveDelete, {
      id: typeof id === 'string' ? id : '',
    });
  },

  /** Task 5.2：清空学习成就档案。 */
  studyArchiveClear() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyArchiveClear);
  },

  /** Task 5.2：开启免打扰模式（0.1 ~ 24 小时）。 */
  dndStart(durationHours) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.dndStart, {
      durationHours: typeof durationHours === 'string' ? durationHours : Number(durationHours),
    });
  },

  /** Task 5.2：提前结束免打扰模式。 */
  dndStop() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.dndStop);
  },

  /** Task 3.3：保存学习专属文件夹配置（总开关 / 授权路径）。 */
  studyFolderSave(patch) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyFolderSave, toPlainPatch(patch));
  },

  /** Task 3.3：弹出系统文件夹选择框并走主进程路径安全校验。 */
  studyFolderChoose() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.studyFolderChoose);
  },

  /** 订阅主进程状态变化（学习计划事件 / 免打扰状态等），返回取消订阅函数。 */
  onStateChanged(callback) {
    if (typeof callback !== 'function') return function noop() {};
    const listener = (_event, payload) => {
      try {
        callback(payload && typeof payload === 'object' ? payload : {});
      } catch (err) {
        console.warn('[Hakimi] settings state-changed 回调异常：' + (err && err.message ? err.message : err));
      }
    };
    ipcRenderer.on(SETTINGS_CHANNELS.stateChanged, listener);
    return function unsubscribe() {
      try {
        ipcRenderer.removeListener(SETTINGS_CHANNELS.stateChanged, listener);
      } catch (err) {
        /* ignore */
      }
    };
  },

  /** v1.1：一键导出（mode: 'presets' | 'full'）。 */
  dataExport(options) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.dataExport, toPlainPatch(options));
  },

  /** v1.1：一键导入备份文件（自动识别预设或全盘备份）。 */
  dataImport(options) {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.dataImport, toPlainPatch(options));
  },

  /** 请求主进程关闭设置窗口。 */
  close() {
    return ipcRenderer.invoke(SETTINGS_CHANNELS.close);
  },
};

if (
  typeof contextBridge !== 'undefined' &&
  contextBridge &&
  typeof contextBridge.exposeInMainWorld === 'function'
) {
  contextBridge.exposeInMainWorld('hakimiSettings', settingsBridge);
}
