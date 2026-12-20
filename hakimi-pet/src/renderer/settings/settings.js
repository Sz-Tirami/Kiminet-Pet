/* Hakimi 桌宠 · 基础设置窗口交互脚本
 * 只通过 preload 暴露的 window.hakimiSettings 与主进程通信；
 * 所有调用均捕获异常并回显为页面文本状态，不弹系统对话框。
 */
(function () {
  'use strict';

  var STATE_LABELS = {
    idle: '待机',
    chatting: '思考回话',
    focus: '监督专注',
    praise: '开心夸夸',
    hiss: '炸毛哈气',
    remind: '闹钟提醒',
  };

  var bridge = null;
  try {
    bridge = typeof window !== 'undefined' && window.hakimiSettings ? window.hakimiSettings : null;
  } catch (err) {
    bridge = null;
  }

  var els = {};
  var latestState = null;
  var lastStatusKind = '';
  var saving = false;
  var refreshing = false;
  var requestSeq = 0;
  var baseDisabled = false;
  var SCALE_MIN = 0.5;
  var SCALE_MAX = 1.5;
  var SCALE_DEFAULT = 0.75;
  var scaleDirty = false;
  var scaleSaving = false;
  var pendingScale = null;
  var scaleTimer = null;
  var currentScale = SCALE_DEFAULT;

  // AI 大脑配置表单状态（Task 2.1 模块 C）
  var aiDirty = false;
  var aiBusy = false;
  var aiSaving = false;
  var aiTesting = false;
  var aiFetching = false;
  var aiConfigLoaded = false;
  var aiPresets = [];
  var aiLastState = null;
  var aiModelList = [];
  var aiProfiles = [];
  var aiActiveProfileId = '';
  var aiProfileBusy = false;
  var AI_PROFILE_HINT_DEFAULT = '切换方案即时生效；修改备注名或参数后点「保存配置」。';

  // 人设与系统提示词
  var PERSONA_MAX_CHARS = 8000;
  var personaDirty = false;
  var personaBusy = false;
  var personaDefaultKnown = false;
  var personaCurrent = { text: '', defaultText: '', isDefault: true };
  var PERSONA_UNSUPPORTED_TEXT = '当前设置桥不支持人设编辑，请从系统托盘重新打开设置窗口。';

  // 可视化双栏记忆本
  var MEMORY_MAX_MIN = 500;
  var MEMORY_MAX_MAX = 10000;
  var DEFAULT_MEMORY_MAX = 2000;
  var MEMORY_UNSUPPORTED_TEXT = '当前设置桥不支持记忆本编辑，请从系统托盘重新打开设置窗口。';
  var memoryBusy = false;
  var memoryDirty = false;
  var memoryLoaded = false;
  var memoryEnabled = false;
  var memoryMaxChars = DEFAULT_MEMORY_MAX;
  var memoryModel = { importantNotes: [], recentStudyLogs: [] };
  var memoryStats = { chars: 0, maxChars: DEFAULT_MEMORY_MAX, remaining: DEFAULT_MEMORY_MAX, percent: 0, overLimit: false };
  var memoryConfirmed = createDefaultMemory();

  // 口语闹钟管理（Task 3.1）
  var alarmItems = [];
  var alarmSoundEnabled = true;
  var alarmBusy = false;

  // 防摸鱼监督配置（Task 3.2）
  var studyGuardConfig = null;
  var studyGuardDirty = false;
  var studyGuardBusy = false;
  var SG_MODE_BLACKLIST = 'blacklist';
  var SG_MODE_WHITELIST = 'whitelist';

  // 学习计划 & 学习专属文件夹（Task 3.3）
  var studyPlanBusy = false;
  var studyFolderBusy = false;
  var studyFolderState = { enabled: false, folderPath: '', fileCount: 0, files: [] };
  // Task 5.2：学习计划增强 / 成就档案 / 免打扰
  var spEditingTaskId = '';
  var lastPlanState = { tasks: [], canUndo: false, undoDepth: 0 };
  var studyArchiveState = { totalCompleted: 0, onTimeRate: 0, entries: [], records: [] };
  var dndState = { active: false, remainingMs: 0, remainingMinutes: 0, queuedCount: 0, replaying: false, quickHours: [0.5, 1, 2, 4] };
  var dndBusy = false;

  // Task 5.1 / v1.1：顶部 6 标签页 / 双人设 / 自定义素材 / 导入与导出
  var activeTab = 'appearance';
  var TAB_IDS = ['appearance', 'brain', 'memory', 'guard', 'alarm', 'transfer'];
  var TAB_STORAGE_KEY = 'hakimi.settings.activeTab';
  var USER_PERSONA_MAX_CHARS = 4000;
  var userPersonaDirty = false;
  var userPersonaBusy = false;
  var userPersonaCurrent = '';
  var customAssetsState = { version: 1, slots: {} };
  var customAssetsBusy = false;
  var DEFAULT_AVATAR_SRC = '../assets/app-icon.png';

  function byId(id) {
    return document.getElementById(id);
  }

  function collectElements() {
    els = {
      appMeta: byId('app-meta'),
      heroAvatarImg: byId('hero-avatar-img'),
      petStateChip: byId('pet-state-chip'),
      tabsButtons: Array.prototype.slice.call(
        document.querySelectorAll ? document.querySelectorAll('.settings-tab-btn[data-tab]') : []
      ),
      tabPanels: Array.prototype.slice.call(
        document.querySelectorAll ? document.querySelectorAll('.tab-panel[data-tab-panel]') : []
      ),
      warning: byId('bridge-warning'),
      toggleAlwaysOnTop: byId('toggle-always-on-top'),
      toggleStudyMode: byId('toggle-study-mode'),
      status: byId('status'),
      shortcutKeys: byId('shortcut-keys'),
      shortcutLabel: byId('shortcut-label'),
      shortcutDesc: byId('shortcut-desc'),
      btnClose: byId('btn-close'),
      petScaleRange: byId('pet-scale-range'),
      petScaleValue: byId('pet-scale-value'),
      sizePresets: Array.prototype.slice.call(
        document.querySelectorAll ? document.querySelectorAll('.size-preset[data-scale]') : []
      ),
      // AI 大脑配置
      aiPreset: byId('ai-preset'),
      aiPresetHint: byId('ai-preset-hint'),
      aiBaseUrl: byId('ai-base-url'),
      aiApiKey: byId('ai-api-key'),
      aiApiKeyToggle: byId('ai-api-key-toggle'),
      aiChatModel: byId('ai-chat-model'),
      aiReasoningEffort: byId('ai-reasoning-effort'),
      aiVisionSeparate: byId('ai-vision-separate'),
      aiVisionPanel: byId('ai-vision-panel'),
      aiVisionBaseUrl: byId('ai-vision-base-url'),
      aiVisionApiKey: byId('ai-vision-api-key'),
      aiVisionApiKeyToggle: byId('ai-vision-api-key-toggle'),
      aiVisionModel: byId('ai-vision-model'),
      aiTestBtn: byId('ai-test-btn'),
      aiFetchModelsBtn: byId('ai-fetch-models-btn'),
      aiModelsPanel: byId('ai-models-panel'),
      aiSaveBtn: byId('ai-save-btn'),
      aiStatus: byId('ai-status'),
      // AI 配置方案管理
      aiProfilesBar: byId('ai-profiles-bar'),
      aiProfileSelect: byId('ai-profile-select'),
      aiProfileName: byId('ai-profile-name'),
      aiProfileNewBtn: byId('ai-profile-new-btn'),
      aiProfileSaveBtn: byId('ai-profile-save-btn'),
      aiProfileDeleteBtn: byId('ai-profile-delete-btn'),
      aiProfileHint: byId('ai-profile-hint'),
      // 人设与系统提示词
      personaText: byId('persona-text'),
      personaCount: byId('persona-count'),
      personaImportBtn: byId('persona-import-btn'),
      personaSaveBtn: byId('persona-save-btn'),
      personaResetBtn: byId('persona-reset-btn'),
      personaStatus: byId('persona-status'),
      userPersonaText: byId('user-persona-text'),
      userPersonaCount: byId('user-persona-count'),
      userPersonaImportBtn: byId('user-persona-import-btn'),
      userPersonaSaveBtn: byId('user-persona-save-btn'),
      userPersonaResetBtn: byId('user-persona-reset-btn'),
      userPersonaStatus: byId('user-persona-status'),
      // 可视化双栏记忆本
      memoryEnabled: byId('memory-enabled'),
      memoryCount: byId('memory-count'),
      memoryMaxChars: byId('memory-max-chars'),
      memoryMaxSaveBtn: byId('memory-max-save-btn'),
      memoryNotesList: byId('memory-notes-list'),
      memoryNotesInput: byId('memory-notes-input'),
      memoryNotesAdd: byId('memory-notes-add'),
      memoryLogsList: byId('memory-logs-list'),
      memoryLogsInput: byId('memory-logs-input'),
      memoryLogsAdd: byId('memory-logs-add'),
      memoryDraftBtn: byId('memory-draft-btn'),
      memoryStatus: byId('memory-status'),
      memoryDraftPanel: byId('memory-draft-panel'),
      memoryDraftMeta: byId('memory-draft-meta'),
      memoryDraftPreview: byId('memory-draft-preview'),
      memoryApproveBtn: byId('memory-approve-btn'),
      memoryCancelBtn: byId('memory-cancel-btn'),
      // 口语闹钟管理
      toggleAlarmSound: byId('toggle-alarm-sound'),
      alarmManageList: byId('alarm-manage-list'),
      alarmEmpty: byId('alarm-empty'),
      alarmTestBtn: byId('alarm-test-btn'),
      alarmSoundPreviewBtn: byId('alarm-sound-preview-btn'),
      alarmStatus: byId('alarm-status'),
      // 防摸鱼监督
      sgModeBlacklist: byId('sg-mode-blacklist'),
      sgModeWhitelist: byId('sg-mode-whitelist'),
      sgTriggerSeconds: byId('sg-trigger-seconds'),
      sgRecheckSeconds: byId('sg-recheck-seconds'),
      sgHissSound: byId('sg-hiss-sound'),
      sgBlacklist: byId('sg-blacklist'),
      sgExempt: byId('sg-exempt'),
      sgWhitelist: byId('sg-whitelist'),
      sgSaveBtn: byId('sg-save-btn'),
      sgHissPreviewBtn: byId('sg-hiss-preview-btn'),
      sgStatus: byId('sg-status'),
      // 学习计划设置（Task 3.3）
      spOverdueMinutes: byId('sp-overdue-minutes'),
      spSaveBtn: byId('sp-save-btn'),
      spRefreshBtn: byId('sp-refresh-btn'),
      spTaskList: byId('sp-task-list'),
      spEmpty: byId('sp-empty'),
      spClearBtn: byId('sp-clear-btn'),
      spStatus: byId('sp-status'),
      // Task 5.2：学习计划增强 / 成就档案 / 免打扰
      spUndoBtn: byId('sp-undo-btn'),
      spUndoHint: byId('sp-undo-hint'),
      spAddTitle: byId('sp-add-title'),
      spAddTime: byId('sp-add-time'),
      spAddBtn: byId('sp-add-btn'),
      spExtractText: byId('sp-extract-text'),
      spExtractBtn: byId('sp-extract-btn'),
      spExtractFileBtn: byId('sp-extract-file-btn'),
      spExtractMemoryBtn: byId('sp-extract-memory-btn'),
      spArchiveHighlight: byId('sp-archive-highlight'),
      spArchiveList: byId('sp-archive-list'),
      spArchiveEmpty: byId('sp-archive-empty'),
      spArchiveClearBtn: byId('sp-archive-clear-btn'),
      spArchiveStatus: byId('sp-archive-status'),
      dndHoursInput: byId('dnd-hours-input'),
      dndStartBtn: byId('dnd-start-btn'),
      dndStopBtn: byId('dnd-stop-btn'),
      dndStateText: byId('dnd-state-text'),
      dndStatus: byId('dnd-status'),
      dndTag: byId('dnd-tag'),
      transferExportPresetsBtn: byId('transfer-export-presets-btn'),
      transferExportFullBtn: byId('transfer-export-full-btn'),
      transferImportBtn: byId('transfer-import-btn'),
      transferStatus: byId('transfer-status'),
      dndQuickBtns: Array.prototype.slice.call(
        document.querySelectorAll ? document.querySelectorAll('.dnd-quick-btn') : []
      ),
      // 学习专属文件夹（Task 3.3）
      sfEnabled: byId('sf-enabled'),
      sfChooseBtn: byId('sf-choose-btn'),
      sfSaveBtn: byId('sf-save-btn'),
      sfPath: byId('sf-path'),
      sfFileCount: byId('sf-file-count'),
      sfFileList: byId('sf-file-list'),
      sfStatus: byId('sf-status'),
      // 自定义素材定制（Task 5.1）
      customAssetList: byId('custom-asset-list'),
      customHissPreviewBtn: byId('custom-hiss-preview-btn'),
      customAlarmPreviewBtn: byId('custom-alarm-preview-btn'),
      customResetAllBtn: byId('custom-reset-all-btn'),
      customAssetsStatus: byId('custom-assets-status'),
      customAssetChooseBtns: Array.prototype.slice.call(
        document.querySelectorAll ? document.querySelectorAll('.custom-asset-choose-btn[data-slot]') : []
      ),
      customAssetResetBtns: Array.prototype.slice.call(
        document.querySelectorAll ? document.querySelectorAll('.custom-asset-reset-btn[data-slot]') : []
      ),
    };
  }

  function normalizeScale(value) {
    if (typeof value !== 'number' || !isFinite(value)) return currentScale || SCALE_DEFAULT;
    var clamped = Math.min(SCALE_MAX, Math.max(SCALE_MIN, value));
    return Math.round(clamped * 100) / 100;
  }

  function formatScalePercent(scale) {
    return Math.round(scale * 100) + '%';
  }

  function renderScale(scale) {
    var next = normalizeScale(scale);
    currentScale = next;
    var pct = formatScalePercent(next);
    if (els.petScaleRange) els.petScaleRange.value = String(Math.round(next * 100));
    if (els.petScaleValue) els.petScaleValue.textContent = pct;
    if (els.sizePresets && els.sizePresets.length) {
      for (var i = 0; i < els.sizePresets.length; i += 1) {
        var btn = els.sizePresets[i];
        var btnScale = Number(btn.getAttribute('data-scale'));
        var active = isFinite(btnScale) && Math.abs(btnScale - next) < 0.001;
        if (btn.classList) btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }
  }

  function errorText(input) {
    if (!input) return '未知错误';
    if (typeof input === 'string') return input;
    if (typeof input.message === 'string' && input.message) return input.message;
    if (typeof input.error === 'string' && input.error) return input.error;
    return '未知错误';
  }

  function bridgeReady() {
    return !!(bridge && typeof bridge.getState === 'function' && typeof bridge.update === 'function');
  }

  function setStatus(text, kind) {
    if (!els.status) return;
    lastStatusKind = kind || '';
    els.status.textContent = typeof text === 'string' ? text : '';
    els.status.className = kind ? 'status is-' + kind : 'status';
  }

  /* ---------------- AI 大脑配置辅助（Task 2.1 模块 C） ---------------- */

  function aiSaveAvailable() {
    return !!(bridge && typeof bridge.aiSave === 'function');
  }

  function aiTestAvailable() {
    return !!(bridge && typeof bridge.aiTest === 'function');
  }

  function aiModelsAvailable() {
    return !!(bridge && typeof bridge.aiModels === 'function');
  }

  function aiProfilesAvailable() {
    return !!(bridge && typeof bridge.aiProfiles === 'function');
  }

  function refreshAiBusy() {
    aiBusy = !!(aiSaving || aiTesting || aiFetching || aiProfileBusy);
  }

  function setAiStatus(text, kind) {
    if (!els.aiStatus) return;
    els.aiStatus.textContent = typeof text === 'string' ? text : '';
    els.aiStatus.className = kind ? 'status ai-status is-' + kind : 'status ai-status';
  }

  function aiRawError(input) {
    if (!input) return '';
    if (typeof input === 'string') return input.trim();
    if (typeof input.message === 'string' && input.message) return input.message;
    if (typeof input.error === 'string' && input.error) return input.error;
    if (input.error && typeof input.error.message === 'string' && input.error.message) {
      return input.error.message;
    }
    return '';
  }

  function formatAiError(prefix, fallback, input) {
    var msg = aiRawError(input);
    if (!msg) return fallback;
    var bare = prefix.replace(/[：:]+$/, '');
    if (bare && msg.indexOf(bare) === 0) return msg;
    return prefix + msg;
  }

  function syncAiDisabled() {
    var methodsMissing = !aiSaveAvailable() && !aiTestAvailable();
    var fieldsLocked = baseDisabled || methodsMissing || aiBusy;
    var profilesAvailable = aiProfilesAvailable();
    var profileLocked = fieldsLocked || !profilesAvailable;
    var fields = [
      els.aiPreset,
      els.aiBaseUrl,
      els.aiApiKey,
      els.aiChatModel,
      els.aiReasoningEffort,
      els.aiVisionSeparate,
      els.aiVisionBaseUrl,
      els.aiVisionApiKey,
      els.aiVisionModel,
    ];
    for (var i = 0; i < fields.length; i += 1) {
      if (fields[i]) fields[i].disabled = fieldsLocked;
    }
    if (els.aiApiKeyToggle) els.aiApiKeyToggle.disabled = fieldsLocked;
    if (els.aiVisionApiKeyToggle) els.aiVisionApiKeyToggle.disabled = fieldsLocked;
    if (els.aiTestBtn) {
      els.aiTestBtn.disabled = baseDisabled || aiBusy || !aiTestAvailable();
    }
    if (els.aiFetchModelsBtn) {
      els.aiFetchModelsBtn.disabled = baseDisabled || aiBusy || !aiModelsAvailable();
    }
    if (els.aiSaveBtn) {
      els.aiSaveBtn.disabled = baseDisabled || aiBusy || !aiSaveAvailable();
    }
    if (els.aiProfileSelect) els.aiProfileSelect.disabled = profileLocked;
    if (els.aiProfileName) els.aiProfileName.disabled = profileLocked;
    if (els.aiProfileNewBtn) els.aiProfileNewBtn.disabled = profileLocked;
    if (els.aiProfileSaveBtn) {
      els.aiProfileSaveBtn.disabled = baseDisabled || aiBusy || !aiSaveAvailable();
    }
    if (els.aiProfileDeleteBtn) {
      var deleteBlocked = profileLocked || !aiActiveProfileId || aiProfiles.length <= 1;
      els.aiProfileDeleteBtn.disabled = deleteBlocked;
      els.aiProfileDeleteBtn.title = aiProfiles.length <= 1 ? '至少保留 1 套配置方案' : '删除当前方案';
    }
    if (els.aiProfileHint) {
      els.aiProfileHint.textContent = profilesAvailable
        ? AI_PROFILE_HINT_DEFAULT
        : '当前设置桥不支持配置方案管理，请从系统托盘重新打开设置窗口；仍可保存当前配置。';
    }
    if (els.aiModelsPanel && els.aiModelsPanel.querySelectorAll) {
      var modelBtns = els.aiModelsPanel.querySelectorAll('button');
      for (var m = 0; m < modelBtns.length; m += 1) {
        modelBtns[m].disabled = fieldsLocked;
      }
    }
  }

  function syncDisabled() {
    var togglesDisabled = baseDisabled || saving;
    if (els.toggleAlwaysOnTop) els.toggleAlwaysOnTop.disabled = togglesDisabled;
    if (els.toggleStudyMode) els.toggleStudyMode.disabled = togglesDisabled;
    if (els.btnClose) els.btnClose.disabled = baseDisabled;
    if (els.petScaleRange) els.petScaleRange.disabled = baseDisabled;
    if (els.sizePresets && els.sizePresets.length) {
      for (var i = 0; i < els.sizePresets.length; i += 1) {
        els.sizePresets[i].disabled = baseDisabled;
      }
    }
    syncAiDisabled();
    syncPersonaDisabled();
    syncMemoryDisabled();
    syncStudyGuardDisabled();
    syncCustomAssetsDisabled();
  }

  function renderKeys(accelerator) {
    if (!els.shortcutKeys) return;
    var raw = typeof accelerator === 'string' && accelerator.trim() ? accelerator.trim() : 'Ctrl+Shift+Q';
    var parts = raw
      .split('+')
      .map(function (part) {
        return part.trim();
      })
      .filter(function (part) {
        return !!part;
      });
    if (parts.length === 0) parts = ['Ctrl', 'Shift', 'Q'];

    while (els.shortcutKeys.firstChild) {
      els.shortcutKeys.removeChild(els.shortcutKeys.firstChild);
    }
    parts.forEach(function (part, index) {
      if (index > 0) {
        var plus = document.createElement('span');
        plus.className = 'key-plus';
        plus.setAttribute('aria-hidden', 'true');
        plus.textContent = '+';
        els.shortcutKeys.appendChild(plus);
      }
      var kbd = document.createElement('kbd');
      kbd.textContent = part;
      els.shortcutKeys.appendChild(kbd);
    });
    els.shortcutKeys.setAttribute('aria-label', parts.join(' '));
  }

  /* ---------------- AI 预设与表单回填 ---------------- */

  function findAiPreset(id) {
    for (var i = 0; i < aiPresets.length; i += 1) {
      if (aiPresets[i].id === id) return aiPresets[i];
    }
    return null;
  }

  function normalizeAiPresets(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id !== 'string' || !item.id) continue;
      out.push({
        id: item.id,
        label: typeof item.label === 'string' && item.label ? item.label : item.id,
        baseUrl: typeof item.baseUrl === 'string' ? item.baseUrl : '',
        defaultModel: typeof item.defaultModel === 'string' ? item.defaultModel : '',
        allowEmptyKey: !!item.allowEmptyKey,
        hint: typeof item.hint === 'string' ? item.hint : '',
      });
    }
    return out;
  }

  function describeAiPreset(preset) {
    if (!preset) return '请选择服务预设，或在下方手动填写接口地址与模型。';
    if (preset.hint) return preset.hint;
    if (preset.allowEmptyKey) return '本地预设，无需填写 API Key；接口地址与模型已自动填充，可按需修改。';
    if (preset.baseUrl) return '已自动填充推荐接口地址与默认模型，可手动修改；使用该预设需要填写对应的 API Key。';
    return '自定义接口：请填写兼容 OpenAI 格式的接口地址、API Key 与聊天模型名称。';
  }

  function updateAiPresetHint(presetId) {
    if (!els.aiPresetHint) return;
    els.aiPresetHint.textContent = describeAiPreset(findAiPreset(presetId));
  }

  function renderAiPresets(list, preferredId) {
    aiPresets = normalizeAiPresets(list);
    if (!els.aiPreset) return;
    var select = els.aiPreset;
    var targetId = typeof preferredId === 'string' && preferredId ? preferredId : select.value;
    while (select.firstChild) select.removeChild(select.firstChild);
    if (!aiPresets.length) {
      var placeholder = document.createElement('option');
      placeholder.value = 'custom';
      placeholder.textContent = '自定义接口（手动填写）';
      select.appendChild(placeholder);
      select.value = 'custom';
      updateAiPresetHint('custom');
      return;
    }
    for (var i = 0; i < aiPresets.length; i += 1) {
      var option = document.createElement('option');
      option.value = aiPresets[i].id;
      option.textContent = aiPresets[i].label;
      select.appendChild(option);
    }
    if (!findAiPreset(targetId)) {
      targetId = findAiPreset('custom') ? 'custom' : aiPresets[0].id;
    }
    select.value = targetId;
    updateAiPresetHint(targetId);
  }

  /* ---------------- AI 配置方案（多套配置切换） ---------------- */

  function findAiProfile(id) {
    for (var i = 0; i < aiProfiles.length; i += 1) {
      if (aiProfiles[i].id === id) return aiProfiles[i];
    }
    return null;
  }

  function normalizeAiProfiles(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id !== 'string' || !item.id) continue;
      out.push({
        id: item.id,
        name: typeof item.name === 'string' ? item.name : '',
      });
    }
    return out;
  }

  function renderAiProfiles(list, activeId, lenientKeys) {
    aiProfiles = normalizeAiProfiles(list);
    var select = els.aiProfileSelect;
    if (!aiProfiles.length) {
      aiActiveProfileId = '';
      if (select) {
        while (select.firstChild) select.removeChild(select.firstChild);
        var placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '当前配置';
        select.appendChild(placeholder);
        select.value = '';
      }
      if (els.aiProfileName && !lenientKeys) els.aiProfileName.value = '';
      return;
    }
    var target = typeof activeId === 'string' && activeId ? activeId : '';
    if (!findAiProfile(target)) target = aiProfiles[0].id;
    aiActiveProfileId = target;
    if (select) {
      while (select.firstChild) select.removeChild(select.firstChild);
      for (var i = 0; i < aiProfiles.length; i += 1) {
        var option = document.createElement('option');
        option.value = aiProfiles[i].id;
        option.textContent = aiProfiles[i].name || '未命名方案';
        select.appendChild(option);
      }
      select.value = target;
    }
    if (els.aiProfileName) {
      var active = findAiProfile(target);
      var nameVal = active && active.name ? active.name : '';
      if (!lenientKeys || els.aiProfileName.value !== nameVal) {
        els.aiProfileName.value = nameVal;
      }
    }
  }

  function collectAiProfileName() {
    return els.aiProfileName ? String(els.aiProfileName.value || '').trim() : '';
  }

  function applyAiResultState(res, lenientKeys) {
    if (!res || typeof res !== 'object') return null;
    var ai = res.ai && typeof res.ai === 'object' ? res.ai : null;
    if (!ai) {
      ai = {};
      if (res.config && typeof res.config === 'object') ai.config = res.config;
      if (Array.isArray(res.presets)) ai.presets = res.presets;
    }
    fillAiForm(ai, !!lenientKeys);
    rememberAiSaved(
      Array.isArray(ai.presets) ? ai.presets : null,
      ai.config && typeof ai.config === 'object' ? ai.config : null,
      ai
    );
    return ai;
  }

  // lenientKeys=true 用于保存成功后的回填：返回的 apiKey 为空时不覆盖用户刚输入的密钥
  function fillAiForm(ai, lenientKeys) {
    if (!ai || typeof ai !== 'object') return false;
    var presets = Array.isArray(ai.presets) ? ai.presets : null;
    var config = ai.config && typeof ai.config === 'object' ? ai.config : null;
    var changed = false;

    if (presets) {
      var preferredId =
        config && typeof config.presetId === 'string' && config.presetId
          ? config.presetId
          : els.aiPreset
            ? els.aiPreset.value
            : '';
      renderAiPresets(presets, preferredId);
      if (
        config &&
        els.aiPreset &&
        typeof config.presetId === 'string' &&
        config.presetId &&
        findAiPreset(config.presetId)
      ) {
        els.aiPreset.value = config.presetId;
      }
      changed = true;
    }

    if (Array.isArray(ai.profiles)) {
      renderAiProfiles(
        ai.profiles,
        typeof ai.activeProfileId === 'string' ? ai.activeProfileId : '',
        !!lenientKeys
      );
      changed = true;
    } else if (!lenientKeys || !aiProfiles.length) {
      // 旧桥未返回 profiles：下拉只保留占位项，备注名仍可编辑
      renderAiProfiles([], '', !!lenientKeys);
    }

    if (!config) return changed;

    if (els.aiBaseUrl && typeof config.baseUrl === 'string') {
      els.aiBaseUrl.value = config.baseUrl;
    }
    if (els.aiChatModel && typeof config.chatModel === 'string') {
      els.aiChatModel.value = config.chatModel;
    }
    if (els.aiApiKey && typeof config.apiKey === 'string') {
      if (!lenientKeys || config.apiKey || !els.aiApiKey.value) {
        els.aiApiKey.value = config.apiKey;
      }
    }
    if (els.aiVisionSeparate && typeof config.visionSeparate === 'boolean') {
      els.aiVisionSeparate.checked = config.visionSeparate;
    }
    if (els.aiVisionPanel) {
      els.aiVisionPanel.hidden = !(els.aiVisionSeparate && els.aiVisionSeparate.checked);
    }
    if (els.aiVisionBaseUrl && typeof config.visionBaseUrl === 'string') {
      els.aiVisionBaseUrl.value = config.visionBaseUrl;
    }
    if (els.aiVisionApiKey && typeof config.visionApiKey === 'string') {
      if (!lenientKeys || config.visionApiKey || !els.aiVisionApiKey.value) {
        els.aiVisionApiKey.value = config.visionApiKey;
      }
    }
    if (els.aiVisionModel && typeof config.visionModel === 'string') {
      els.aiVisionModel.value = config.visionModel;
    }
    if (els.aiReasoningEffort) {
      els.aiReasoningEffort.value = normalizeAiReasoningEffort(config.reasoningEffort);
    }
    aiConfigLoaded = true;
    return true;
  }

  // 思考速度：接受 low / medium / high / default，其余（含空值）回落到 low
  function normalizeAiReasoningEffort(value) {
    if (value === 'low' || value === 'medium' || value === 'high' || value === 'default') return value;
    return 'low';
  }

  function collectAiConfig() {
    return {
      presetId: els.aiPreset && typeof els.aiPreset.value === 'string' ? els.aiPreset.value.trim() : '',
      baseUrl: els.aiBaseUrl ? String(els.aiBaseUrl.value || '').trim() : '',
      apiKey: els.aiApiKey ? String(els.aiApiKey.value || '').trim() : '',
      chatModel: els.aiChatModel ? String(els.aiChatModel.value || '').trim() : '',
      reasoningEffort: normalizeAiReasoningEffort(
        els.aiReasoningEffort ? String(els.aiReasoningEffort.value || '').trim() : ''
      ),
      visionSeparate: !!(els.aiVisionSeparate && els.aiVisionSeparate.checked),
      visionBaseUrl: els.aiVisionBaseUrl ? String(els.aiVisionBaseUrl.value || '').trim() : '',
      visionApiKey: els.aiVisionApiKey ? String(els.aiVisionApiKey.value || '').trim() : '',
      visionModel: els.aiVisionModel ? String(els.aiVisionModel.value || '').trim() : '',
    };
  }

  function rememberAiSaved(presets, config, aiState) {
    var src = aiState && typeof aiState === 'object' ? aiState : null;
    var nextPresets =
      Array.isArray(presets) && presets.length
        ? presets
        : src && Array.isArray(src.presets) && src.presets.length
          ? src.presets
          : aiLastState && Array.isArray(aiLastState.presets)
            ? aiLastState.presets
            : [];
    var nextProfiles =
      src && Array.isArray(src.profiles)
        ? src.profiles
        : aiLastState && Array.isArray(aiLastState.profiles)
          ? aiLastState.profiles
          : aiProfiles;
    var nextActive =
      src && typeof src.activeProfileId === 'string' && src.activeProfileId
        ? src.activeProfileId
        : aiLastState && typeof aiLastState.activeProfileId === 'string' && aiLastState.activeProfileId
          ? aiLastState.activeProfileId
          : aiActiveProfileId;
    aiLastState = {
      presets: nextPresets,
      config: config && typeof config === 'object' ? config : aiLastState ? aiLastState.config : null,
      profiles: nextProfiles,
      activeProfileId: nextActive,
    };
    if (latestState && typeof latestState === 'object') {
      if (!latestState.ai || typeof latestState.ai !== 'object') latestState.ai = {};
      latestState.ai.presets = nextPresets;
      if (config && typeof config === 'object') latestState.ai.config = config;
      if (Array.isArray(nextProfiles)) latestState.ai.profiles = nextProfiles;
      latestState.ai.activeProfileId = nextActive;
    }
  }

  function showAiSupportNotice() {
    if (baseDisabled) return;
    var canSave = aiSaveAvailable();
    var canTest = aiTestAvailable();
    if (canSave && canTest) return;
    if (!canSave && !canTest) {
      setAiStatus('当前设置桥不支持 AI 配置功能，请从系统托盘重新打开设置窗口。', 'warn');
    } else if (!canSave) {
      setAiStatus('当前设置桥不支持保存 AI 配置，仅可测试连接。', 'warn');
    } else {
      setAiStatus('当前设置桥不支持测试连接，仅可保存配置。', 'warn');
    }
  }

  // ------------------------------------------------------------------ 口语闹钟管理（Task 3.1）

  function setAlarmStatus(text, kind) {
    if (!els.alarmStatus) return;
    els.alarmStatus.textContent = text || '';
    els.alarmStatus.setAttribute('data-kind', kind || '');
  }

  function pad2Number(n) {
    var v = Math.floor(Number(n) || 0);
    return v < 10 ? '0' + v : String(v);
  }

  function formatAlarmClock(triggerAt) {
    var d = new Date(Number(triggerAt));
    if (!isFinite(d.getTime())) return '时间未知';
    var now = new Date();
    var hhmm = pad2Number(d.getHours()) + ':' + pad2Number(d.getMinutes());
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    var diffDays = Math.round((target.getTime() - today.getTime()) / 86400000);
    if (diffDays === 0) return '今天 ' + hhmm;
    if (diffDays === 1) return '明天 ' + hhmm;
    if (diffDays === -1) return '昨天 ' + hhmm;
    if (d.getFullYear() === now.getFullYear()) {
      return d.getMonth() + 1 + '月' + d.getDate() + '日 ' + hhmm;
    }
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hhmm;
  }

  function syncAlarmDisabled() {
    var disabled = baseDisabled || !bridgeReady() || alarmBusy;
    if (els.toggleAlarmSound) els.toggleAlarmSound.disabled = disabled;
    if (els.alarmTestBtn) els.alarmTestBtn.disabled = baseDisabled;
    if (els.alarmManageList && typeof els.alarmManageList.querySelectorAll === 'function') {
      var buttons = els.alarmManageList.querySelectorAll('button[data-alarm-id]');
      for (var i = 0; i < buttons.length; i += 1) {
        buttons[i].disabled = disabled;
      }
    }
  }

  function renderAlarms() {
    if (els.toggleAlarmSound) {
      els.toggleAlarmSound.checked = alarmSoundEnabled !== false;
    }
    var list = els.alarmManageList;
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    var items = Array.isArray(alarmItems) ? alarmItems.slice() : [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i] || {};
      var li = document.createElement('li');
      li.className = 'alarm-manage-item' + (item.status === 'ringing' ? ' is-ringing' : '');
      if (typeof item.id === 'string') li.setAttribute('data-alarm-id', item.id);

      var main = document.createElement('div');
      main.className = 'alarm-manage-main';

      var title = document.createElement('p');
      title.className = 'alarm-manage-item-title';
      title.textContent = typeof item.title === 'string' && item.title ? item.title : '时间到啦！';
      main.appendChild(title);

      var meta = document.createElement('p');
      meta.className = 'alarm-manage-item-meta';
      var prefix = item.status === 'ringing' ? '响铃中 · ' : '响铃时间：';
      meta.textContent = prefix + formatAlarmClock(item.triggerAt);
      main.appendChild(meta);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-btn ai-btn-danger alarm-manage-cancel';
      btn.setAttribute('data-alarm-id', typeof item.id === 'string' ? item.id : '');
      btn.textContent = item.status === 'ringing' ? '删除' : '取消';
      btn.setAttribute('aria-label', '取消闹钟 ' + title.textContent);

      li.appendChild(main);
      li.appendChild(btn);
      list.appendChild(li);
    }
    if (els.alarmEmpty) els.alarmEmpty.hidden = items.length > 0;
    syncAlarmDisabled();
  }

  function applyAlarmsFromState(raw) {
    if (!raw || typeof raw !== 'object') return;
    alarmItems = Array.isArray(raw.items)
      ? raw.items.filter(function (a) {
          return a && typeof a === 'object' && typeof a.id === 'string';
        })
      : [];
    if (typeof raw.alarmSound === 'boolean') alarmSoundEnabled = raw.alarmSound;
    renderAlarms();
  }

  function handleAlarmSoundToggle() {
    if (!bridgeReady() || !els.toggleAlarmSound || alarmBusy) {
      renderAlarms();
      return;
    }
    var desired = !!els.toggleAlarmSound.checked;
    if (typeof bridge.update !== 'function') {
      setAlarmStatus('当前设置桥不支持修改提示音开关，请从系统托盘重新打开设置窗口。', 'warn');
      renderAlarms();
      return;
    }
    alarmBusy = true;
    syncAlarmDisabled();
    setAlarmStatus('正在保存提示音设置…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.update({ alarmSound: desired });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          alarmSoundEnabled = desired;
          if (res.state && res.state.ok !== false) {
            latestState = res.state;
            applyState(res.state);
          } else {
            renderAlarms();
          }
          var persisted = !(res.result && res.result.persisted === false);
          setAlarmStatus(
            persisted ? '已保存' : '已应用，但未能写入配置文件（重启后可能恢复原值）',
            persisted ? 'ok' : 'warn'
          );
        } else {
          alarmSoundEnabled = !desired;
          renderAlarms();
          setAlarmStatus('保存失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        alarmSoundEnabled = !desired;
        renderAlarms();
        setAlarmStatus('保存失败：' + errorText(err), 'error');
      })
      .then(function () {
        alarmBusy = false;
        syncAlarmDisabled();
      });
  }

  function handleAlarmListClick(event) {
    if (baseDisabled || alarmBusy) return;
    var target = event && event.target ? event.target : null;
    var id = '';
    var guard = 0;
    while (target && guard < 5) {
      if (target.getAttribute) {
        var candidate = target.getAttribute('data-alarm-id');
        if (candidate) {
          id = candidate;
          break;
        }
      }
      target = target.parentNode;
      guard += 1;
    }
    if (!id) return;
    if (typeof bridge.alarmCancel !== 'function') {
      setAlarmStatus('当前设置桥不支持取消闹钟，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    alarmBusy = true;
    syncAlarmDisabled();
    setAlarmStatus('正在取消闹钟…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.alarmCancel(id);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.state && res.state.ok !== false) {
            latestState = res.state;
            applyState(res.state);
          } else {
            refresh(true);
          }
          setAlarmStatus(res.removed === false ? '该闹钟已不存在' : '已取消该闹钟', 'ok');
        } else {
          setAlarmStatus('取消失败：' + errorText(res), 'error');
          refresh(true);
        }
        return res;
      })
      .catch(function (err) {
        setAlarmStatus('取消失败：' + errorText(err), 'error');
      })
      .then(function () {
        alarmBusy = false;
        syncAlarmDisabled();
      });
  }

  /** 设置页内置闹钟合成音（纯 Web Audio API 轻柔双音风铃，无自定义音效/失败时兜底）。 */
  function playSynthAlarmChime() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (typeof Ctx !== 'function') {
        setAlarmStatus('当前环境不支持 Web Audio，无法播放测试响铃。', 'warn');
        return;
      }
      var ctx = new Ctx();
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        try {
          Promise.resolve(ctx.resume()).catch(function () {});
        } catch (e) {
          /* ignore */
        }
      }
      var t0 = (typeof ctx.currentTime === 'number' ? ctx.currentTime : 0) + 0.03;
      var tones = [
        { f: 1318.51, at: 0, dur: 0.5, gain: 0.12 },
        { f: 987.77, at: 0.26, dur: 0.72, gain: 0.11 },
        { f: 1567.98, at: 0.55, dur: 0.85, gain: 0.07 },
      ];
      for (var i = 0; i < tones.length; i += 1) {
        var tone = tones[i];
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(tone.f, t0 + tone.at);
        gain.gain.setValueAtTime(0.0001, t0 + tone.at);
        gain.gain.exponentialRampToValueAtTime(tone.gain, t0 + tone.at + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.at + tone.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + tone.at);
        osc.stop(t0 + tone.at + tone.dur + 0.05);
      }
      setTimeout(function () {
        try {
          if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close();
        } catch (e) {
          /* ignore */
        }
      }, 1900);
      setAlarmStatus('已播放测试响铃声', 'ok');
    } catch (err) {
      setAlarmStatus('播放测试响铃失败：' + errorText(err), 'error');
    }
  }

  /** 设置页「试听闹钟音效 / 测试响铃」：优先播放自定义闹钟音效，否则内置合成音。 */
  function playAlarmTestChime() {
    playAlarmPreview(false);
  }

  // ------------------------------------------------------------------ 防摸鱼监督配置（Task 3.2）

  function sgSaveAvailable() {
    return !!(bridge && typeof bridge.studyGuardSave === 'function');
  }

  function setStudyGuardStatus(text, kind) {
    if (!els.sgStatus) return;
    els.sgStatus.textContent = typeof text === 'string' ? text : '';
    els.sgStatus.className = kind ? 'status sg-status is-' + kind : 'status sg-status';
  }

  function syncStudyGuardDisabled() {
    var disabled = baseDisabled || !bridgeReady() || studyGuardBusy || !sgSaveAvailable();
    var fields = [
      els.sgModeBlacklist,
      els.sgModeWhitelist,
      els.sgTriggerSeconds,
      els.sgRecheckSeconds,
      els.sgHissSound,
      els.sgBlacklist,
      els.sgExempt,
      els.sgWhitelist,
    ];
    for (var i = 0; i < fields.length; i += 1) {
      if (fields[i]) fields[i].disabled = disabled;
    }
    if (els.sgSaveBtn) els.sgSaveBtn.disabled = baseDisabled || !bridgeReady() || studyGuardBusy || !sgSaveAvailable();
  }

  function splitKeywordText(text) {
    if (typeof text !== 'string') return [];
    var parts = text.split(/[\n,，、;；]+/);
    var out = [];
    var seen = {};
    for (var i = 0; i < parts.length; i += 1) {
      var word = parts[i].trim();
      if (!word) continue;
      var key = word.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      out.push(word);
    }
    return out;
  }

  function joinKeywordList(list) {
    if (!Array.isArray(list)) return '';
    return list
      .filter(function (w) {
        return typeof w === 'string' && w.trim();
      })
      .join('\n');
  }

  function normalizeStudyGuardConfig(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var cfg = src.config && typeof src.config === 'object' ? src.config : src;
    return {
      mode: cfg.mode === SG_MODE_WHITELIST ? SG_MODE_WHITELIST : SG_MODE_BLACKLIST,
      triggerSeconds: typeof cfg.triggerSeconds === 'number' && isFinite(cfg.triggerSeconds) ? Math.round(cfg.triggerSeconds) : 10,
      recheckSeconds: typeof cfg.recheckSeconds === 'number' && isFinite(cfg.recheckSeconds) ? Math.round(cfg.recheckSeconds) : 10,
      hissSound: cfg.hissSound !== false,
      blacklist: Array.isArray(cfg.blacklist) ? cfg.blacklist.slice() : [],
      exemptKeywords: Array.isArray(cfg.exemptKeywords) ? cfg.exemptKeywords.slice() : [],
      whitelist: Array.isArray(cfg.whitelist) ? cfg.whitelist.slice() : [],
    };
  }

  function renderStudyGuard(raw, force) {
    var cfg = normalizeStudyGuardConfig(raw);
    studyGuardConfig = cfg;
    if (studyGuardDirty && !force) return;
    if (els.sgModeBlacklist) els.sgModeBlacklist.checked = cfg.mode !== SG_MODE_WHITELIST;
    if (els.sgModeWhitelist) els.sgModeWhitelist.checked = cfg.mode === SG_MODE_WHITELIST;
    if (els.sgTriggerSeconds) els.sgTriggerSeconds.value = String(cfg.triggerSeconds);
    if (els.sgRecheckSeconds) els.sgRecheckSeconds.value = String(cfg.recheckSeconds);
    if (els.sgHissSound) els.sgHissSound.checked = cfg.hissSound !== false;
    if (els.sgBlacklist) els.sgBlacklist.value = joinKeywordList(cfg.blacklist);
    if (els.sgExempt) els.sgExempt.value = joinKeywordList(cfg.exemptKeywords);
    if (els.sgWhitelist) els.sgWhitelist.value = joinKeywordList(cfg.whitelist);
  }

  function applyStudyGuardFromState(raw) {
    if (!raw || typeof raw !== 'object') return;
    renderStudyGuard(raw, false);
  }

  function markStudyGuardDirty() {
    studyGuardDirty = true;
  }

  function collectStudyGuardPayload() {
    var mode = els.sgModeWhitelist && els.sgModeWhitelist.checked ? SG_MODE_WHITELIST : SG_MODE_BLACKLIST;
    var trigger = els.sgTriggerSeconds ? Number(els.sgTriggerSeconds.value) : NaN;
    var recheck = els.sgRecheckSeconds ? Number(els.sgRecheckSeconds.value) : NaN;
    return {
      mode: mode,
      triggerSeconds: isFinite(trigger) ? trigger : 10,
      recheckSeconds: isFinite(recheck) ? recheck : 10,
      hissSound: !!(els.sgHissSound && els.sgHissSound.checked),
      blacklist: splitKeywordText(els.sgBlacklist ? els.sgBlacklist.value : ''),
      exemptKeywords: splitKeywordText(els.sgExempt ? els.sgExempt.value : ''),
      whitelist: splitKeywordText(els.sgWhitelist ? els.sgWhitelist.value : ''),
    };
  }

  function handleStudyGuardSave() {
    if (baseDisabled || studyGuardBusy) return;
    if (!bridgeReady() || !sgSaveAvailable()) {
      setStudyGuardStatus('当前设置桥不支持保存防摸鱼配置，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    var payload = collectStudyGuardPayload();
    studyGuardBusy = true;
    syncStudyGuardDisabled();
    setStudyGuardStatus('正在保存防摸鱼设置…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyGuardSave(payload);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          studyGuardDirty = false;
          if (res.state && res.state.ok !== false) {
            latestState = res.state;
            applyState(res.state);
          }
          if (res.studyGuard && typeof res.studyGuard === 'object') {
            renderStudyGuard(res.studyGuard, true);
          } else if (res.state && res.state.studyGuard) {
            renderStudyGuard(res.state.studyGuard, true);
          }
          var persisted = res.persisted !== false;
          setStudyGuardStatus(
            persisted === false
              ? '已保存到当前运行配置，但未能写入 data/study-guard.json（重启后可能恢复原值）'
              : '防摸鱼设置已保存',
            persisted === false ? 'warn' : 'ok'
          );
        } else {
          setStudyGuardStatus('保存失败：' + errorText(res), 'error');
          if (latestState && latestState.studyGuard) renderStudyGuard(latestState.studyGuard, true);
          studyGuardDirty = false;
        }
        return res;
      })
      .catch(function (err) {
        setStudyGuardStatus('保存失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyGuardBusy = false;
        syncStudyGuardDisabled();
      });
  }

  // ------------------------------------------------------------------ 学习计划设置（Task 3.3）

  function spSaveAvailable() {
    return !!(bridge && typeof bridge.studyPlanSave === 'function');
  }

  function spActionAvailable() {
    return !!(bridge && typeof bridge.studyPlanAction === 'function');
  }

  function setStudyPlanStatus(text, kind) {
    if (!els.spStatus) return;
    els.spStatus.textContent = typeof text === 'string' ? text : '';
    els.spStatus.className = kind ? 'status is-' + kind : 'status';
  }

  function spBridgeMethod(name) {
    return !!(bridge && typeof bridge[name] === 'function');
  }

  function syncStudyPlanDisabled() {
    var disabled = baseDisabled || !bridgeReady() || studyPlanBusy;
    if (els.spOverdueMinutes) els.spOverdueMinutes.disabled = disabled || !spSaveAvailable();
    if (els.spSaveBtn) els.spSaveBtn.disabled = disabled || !spSaveAvailable();
    if (els.spRefreshBtn) els.spRefreshBtn.disabled = baseDisabled || !bridgeReady() || studyPlanBusy;
    if (els.spClearBtn) els.spClearBtn.disabled = disabled || !spActionAvailable();
    if (els.spUndoBtn) {
      var depth = Number(lastPlanState && lastPlanState.undoDepth) || 0;
      els.spUndoBtn.disabled = disabled || depth <= 0 || !spBridgeMethod('studyPlanUndo');
    }
    if (els.spAddBtn) els.spAddBtn.disabled = disabled || !spBridgeMethod('studyPlanAdd');
    if (els.spAddTitle) els.spAddTitle.disabled = disabled || !spBridgeMethod('studyPlanAdd');
    if (els.spAddTime) els.spAddTime.disabled = disabled || !spBridgeMethod('studyPlanAdd');
    if (els.spExtractBtn) els.spExtractBtn.disabled = disabled || !spBridgeMethod('studyPlanExtractText');
    if (els.spExtractText) els.spExtractText.disabled = disabled || !spBridgeMethod('studyPlanExtractText');
    if (els.spExtractFileBtn) els.spExtractFileBtn.disabled = disabled || !spBridgeMethod('studyPlanExtractFile');
    if (els.spExtractMemoryBtn) els.spExtractMemoryBtn.disabled = disabled || !spBridgeMethod('studyPlanExtractMemory');
    if (els.spArchiveClearBtn) {
      var hasArchive = !!(studyArchiveState && studyArchiveState.totalCompleted > 0);
      els.spArchiveClearBtn.disabled = disabled || !hasArchive || !spBridgeMethod('studyArchiveClear');
    }
    if (els.dndStartBtn) els.dndStartBtn.disabled = disabled || !!dndState.active || !spBridgeMethod('dndStart');
    if (els.dndStopBtn) els.dndStopBtn.disabled = disabled || !dndState.active || !spBridgeMethod('dndStop');
    if (els.transferExportPresetsBtn) els.transferExportPresetsBtn.disabled = disabled || !spBridgeMethod('dataExport');
    if (els.transferExportFullBtn) els.transferExportFullBtn.disabled = disabled || !spBridgeMethod('dataExport');
    if (els.transferImportBtn) els.transferImportBtn.disabled = disabled || !spBridgeMethod('dataImport');
    if (els.dndHoursInput) els.dndHoursInput.disabled = disabled || !spBridgeMethod('dndStart');
    if (els.dndQuickBtns && els.dndQuickBtns.length) {
      for (var q = 0; q < els.dndQuickBtns.length; q += 1) {
        els.dndQuickBtns[q].disabled = disabled || !!dndState.active || !spBridgeMethod('dndStart');
      }
    }
    if (els.spTaskList) {
      var btns = els.spTaskList.querySelectorAll ? els.spTaskList.querySelectorAll('button, input') : [];
      for (var i = 0; i < btns.length; i += 1) btns[i].disabled = disabled || !spActionAvailable() || btns[i].getAttribute('data-done') === '1';
    }
    if (els.spArchiveList) {
      var delBtns = els.spArchiveList.querySelectorAll ? els.spArchiveList.querySelectorAll('button[data-sp-archive-action="delete"]') : [];
      for (var d = 0; d < delBtns.length; d += 1) delBtns[d].disabled = disabled || !spBridgeMethod('studyArchiveDelete');
    }
  }

  function spClock(ms) {
    var d = new Date(Number(ms) || 0);
    if (isNaN(d.getTime())) return '--:--';
    var p = function (n) {
      return n < 10 ? '0' + n : String(n);
    };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function spStatusLabel(status) {
    if (status === 'done') return '已完成';
    if (status === 'overdue') return '已超时';
    if (status === 'reminded') return '到点未汇报';
    return '待完成';
  }

  function normalizeStudyPlanState(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var tasks = Array.isArray(src.tasks) ? src.tasks : [];
    var overdue = Number(src.overdueMinutes);
    if (!isFinite(overdue) || overdue < 1) overdue = 15;
    return {
      available: src.available !== false,
      active: !!src.active,
      overdueMinutes: Math.min(120, Math.max(1, Math.round(overdue))),
      tasks: tasks,
      counts: src.counts && typeof src.counts === 'object' ? src.counts : { total: tasks.length, done: 0 },
      canUndo: !!src.canUndo,
      undoDepth: Number(src.undoDepth) || 0,
      scheduledFuture: Array.isArray(src.scheduledFuture) ? src.scheduledFuture : [],
    };
  }

  function renderStudyPlan(raw) {
    var st = normalizeStudyPlanState(raw);
    lastPlanState = st;
    if (els.spOverdueMinutes && document.activeElement !== els.spOverdueMinutes) {
      els.spOverdueMinutes.value = String(st.overdueMinutes);
    }
    var depth = Number(st.undoDepth) || 0;
    if (els.spUndoBtn) {
      els.spUndoBtn.textContent = depth > 0 ? '↩️ 撤销 (' + depth + ')' : '↩️ 撤销';
    }
    if (els.spUndoHint) {
      els.spUndoHint.textContent = depth > 0 ? '可撤销 ' + depth + ' 步' : '暂无可撤销的操作';
    }
    if (!els.spTaskList) {
      syncStudyPlanDisabled();
      return st;
    }
    while (els.spTaskList.firstChild) els.spTaskList.removeChild(els.spTaskList.firstChild);
    var tasks = st.tasks;
    if (els.spEmpty) els.spEmpty.hidden = tasks.length > 0;
    for (var i = 0; i < tasks.length; i += 1) {
      var task = tasks[i] || {};
      if (spEditingTaskId && task.id === spEditingTaskId) {
        var editRow = document.createElement('li');
        editRow.className = 'sp-task-item is-editing';
        editRow.setAttribute('data-task-id', task.id || '');
        var editTitle = document.createElement('input');
        editTitle.type = 'text';
        editTitle.id = 'sp-edit-title';
        editTitle.className = 'ai-input sp-edit-title';
        editTitle.maxLength = 80;
        editTitle.value = task.title || '';
        editTitle.setAttribute('aria-label', '修改任务标题');
        var editTime = document.createElement('input');
        editTime.type = 'time';
        editTime.id = 'sp-edit-time';
        editTime.className = 'ai-input sp-edit-time';
        var untimedEdit = task.deadlineAt === null || task.deadlineAt === undefined || !isFinite(Number(task.deadlineAt)) || Number(task.deadlineAt) <= 0;
        editTime.value = untimedEdit ? '' : spClock(task.deadlineAt);
        editTime.setAttribute('aria-label', '修改截止时间（留空不设提醒）');
        var saveEditBtn = document.createElement('button');
        saveEditBtn.type = 'button';
        saveEditBtn.className = 'sp-task-btn is-primary';
        saveEditBtn.setAttribute('data-sp-action', 'save-edit');
        saveEditBtn.setAttribute('data-task-id', task.id || '');
        saveEditBtn.textContent = '保存修改';
        var cancelEditBtn = document.createElement('button');
        cancelEditBtn.type = 'button';
        cancelEditBtn.className = 'sp-task-btn';
        cancelEditBtn.setAttribute('data-sp-action', 'cancel-edit');
        cancelEditBtn.setAttribute('data-task-id', task.id || '');
        cancelEditBtn.textContent = '取消';
        editRow.appendChild(editTitle);
        editRow.appendChild(editTime);
        editRow.appendChild(saveEditBtn);
        editRow.appendChild(cancelEditBtn);
        els.spTaskList.appendChild(editRow);
        continue;
      }
      var li = document.createElement('li');
      li.className = 'sp-task-item is-' + (task.status || 'pending');
      li.setAttribute('data-task-id', task.id || '');
      var check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'sp-task-check';
      check.checked = task.status === 'done';
      check.disabled = baseDisabled || !bridgeReady() || studyPlanBusy || !spActionAvailable() || task.status === 'done';
      check.setAttribute('data-sp-action', 'complete');
      check.setAttribute('data-task-id', task.id || '');
      check.setAttribute('data-done', task.status === 'done' ? '1' : '0');
      check.setAttribute('aria-label', '勾选完成 ' + (task.title || ''));
      li.appendChild(check);
      var main = document.createElement('div');
      main.className = 'sp-task-main';
      var title = document.createElement('span');
      title.className = 'sp-task-title';
      title.textContent = task.title || '学习任务';
      var meta = document.createElement('span');
      meta.className = 'sp-task-meta';
      var untimed = task.deadlineAt === null || task.deadlineAt === undefined || !isFinite(Number(task.deadlineAt)) || Number(task.deadlineAt) <= 0;
      meta.textContent = (untimed ? '不设提醒' : '截止 ' + spClock(task.deadlineAt)) + ' · ' + spStatusLabel(task.status);
      main.appendChild(title);
      main.appendChild(meta);
      li.appendChild(main);
      var editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'sp-task-btn';
      editBtn.setAttribute('data-sp-action', 'edit');
      editBtn.setAttribute('data-task-id', task.id || '');
      editBtn.textContent = '✏️ 修改';
      editBtn.disabled = baseDisabled || !bridgeReady() || studyPlanBusy || !spBridgeMethod('studyPlanUpdate');
      li.appendChild(editBtn);
      if (task.status !== 'done') {
        var delayBtn = document.createElement('button');
        delayBtn.type = 'button';
        delayBtn.className = 'sp-task-btn';
        delayBtn.setAttribute('data-sp-action', 'delay');
        delayBtn.setAttribute('data-task-id', task.id || '');
        delayBtn.textContent = '推迟15分钟';
        delayBtn.disabled = baseDisabled || !bridgeReady() || studyPlanBusy || !spActionAvailable();
        li.appendChild(delayBtn);
      }
      var removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'sp-task-btn';
      removeBtn.setAttribute('data-sp-action', 'remove');
      removeBtn.setAttribute('data-task-id', task.id || '');
      removeBtn.textContent = '删除';
      removeBtn.disabled = baseDisabled || !bridgeReady() || studyPlanBusy || !spBridgeMethod('studyPlanRemove');
      li.appendChild(removeBtn);
      els.spTaskList.appendChild(li);
    }
    syncStudyPlanDisabled();
    return st;
  }

  function applyStudyPlanFromState(raw) {
    if (!raw || typeof raw !== 'object') return;
    renderStudyPlan(raw);
  }

  function handleStudyPlanSave() {
    if (baseDisabled || studyPlanBusy) return;
    if (!bridgeReady() || !spSaveAvailable()) {
      setStudyPlanStatus('当前设置桥不支持保存学习计划设置，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    var val = els.spOverdueMinutes ? Number(els.spOverdueMinutes.value) : NaN;
    if (!isFinite(val) || val < 1 || val > 120) {
      setStudyPlanStatus('超时宽限分钟数请在 1~120 之间填写。', 'warn');
      return;
    }
    studyPlanBusy = true;
    syncStudyPlanDisabled();
    setStudyPlanStatus('正在保存学习计划设置…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyPlanSave({ overdueMinutes: Math.round(val) });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var st = res.studyPlan || (res.state && res.state.studyPlan) || res.state;
          if (st) renderStudyPlan(st);
          setStudyPlanStatus(
            res.persisted === false
              ? '已保存到当前运行配置，但未能写入 data/study-plan.json（重启后可能恢复原值）'
              : '学习计划设置已保存',
            res.persisted === false ? 'warn' : 'ok'
          );
        } else {
          setStudyPlanStatus('保存失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setStudyPlanStatus('保存失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyPlanBusy = false;
        syncStudyPlanDisabled();
      });
  }

  function findSpActionEl(node) {
    var cur = node || null;
    var hops = 0;
    while (cur && hops < 8) {
      if (cur.getAttribute && cur.getAttribute('data-sp-action')) return cur;
      cur = cur.parentNode || null;
      hops += 1;
    }
    return null;
  }

  function handleStudyPlanListClick(ev) {
    var target = ev && ev.target ? ev.target : null;
    var el = findSpActionEl(target);
    if (!el) return;
    if (studyPlanBusy || baseDisabled || !bridgeReady()) return;
    var action = el.getAttribute('data-sp-action');
    var id = el.getAttribute('data-task-id') || '';
    if (action === 'edit') {
      if (el.disabled) return;
      spEditingTaskId = id;
      renderStudyPlan(lastPlanState);
      return;
    }
    if (action === 'cancel-edit') {
      spEditingTaskId = '';
      renderStudyPlan(lastPlanState);
      return;
    }
    if (action === 'save-edit') {
      if (el.disabled) return;
      var editTitle = document.getElementById('sp-edit-title');
      var editTime = document.getElementById('sp-edit-time');
      var nextTitle = editTitle ? String(editTitle.value || '').trim() : '';
      if (!nextTitle) {
        setStudyPlanStatus('任务标题不能为空哦。', 'warn');
        return;
      }
      var nextTime = editTime ? String(editTime.value || '').trim() : '';
      studyPlanBusy = true;
      syncStudyPlanDisabled();
      setStudyPlanStatus('正在保存修改…', 'pending');
      Promise.resolve()
        .then(function () {
          return bridge.studyPlanUpdate({ id: id, title: nextTitle, deadlineAt: nextTime ? nextTime : null });
        })
        .then(function (res) {
          if (res && res.ok !== false) {
            spEditingTaskId = '';
            applyPlanPayload(res, '已保存修改');
          } else {
            setStudyPlanStatus(res && res.message ? res.message : '修改失败：' + errorText(res), 'error');
          }
          return res;
        })
        .catch(function (err) {
          setStudyPlanStatus('修改失败：' + errorText(err), 'error');
        })
        .then(function () {
          studyPlanBusy = false;
          syncStudyPlanDisabled();
        });
      return;
    }
    if (action === 'remove') {
      if (el.disabled) return;
      if (!spBridgeMethod('studyPlanRemove')) {
        setStudyPlanStatus('当前设置桥不支持删除计划。', 'warn');
        return;
      }
      studyPlanBusy = true;
      syncStudyPlanDisabled();
      setStudyPlanStatus('正在删除该计划…', 'pending');
      Promise.resolve()
        .then(function () {
          return bridge.studyPlanRemove(id);
        })
        .then(function (res) {
          if (res && res.ok !== false) applyPlanPayload(res, '已删除该计划');
          else setStudyPlanStatus(res && res.message ? res.message : '删除失败：' + errorText(res), 'error');
          return res;
        })
        .catch(function (err) {
          setStudyPlanStatus('删除失败：' + errorText(err), 'error');
        })
        .then(function () {
          studyPlanBusy = false;
          syncStudyPlanDisabled();
        });
      return;
    }
    if (action !== 'complete' && action !== 'delay') return;
    if (el.disabled || !spActionAvailable()) return;
    studyPlanBusy = true;
    syncStudyPlanDisabled();
    setStudyPlanStatus(action === 'complete' ? '正在标记完成…' : '正在推迟 15 分钟…', 'pending');
    var payload = { action: action, id: id };
    if (action === 'delay') payload.minutes = 15;
    Promise.resolve()
      .then(function () {
        return bridge.studyPlanAction(payload);
      })
      .then(function (res) {
        if (res && res.ok !== false) {
          applyPlanPayload(res, '已更新学习计划');
        } else {
          setStudyPlanStatus('操作失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setStudyPlanStatus('操作失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyPlanBusy = false;
        syncStudyPlanDisabled();
      });
  }

  function handleStudyPlanClear() {
    if (baseDisabled || studyPlanBusy) return;
    if (!bridgeReady() || !spActionAvailable()) {
      setStudyPlanStatus('当前设置桥不支持清空学习计划。', 'warn');
      return;
    }
    studyPlanBusy = true;
    syncStudyPlanDisabled();
    setStudyPlanStatus('正在清空今日计划…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyPlanAction({ action: 'clear' });
      })
      .then(function (res) {
        if (res && res.ok !== false) {
          var st = res.studyPlan || (res.state && res.state.studyPlan) || res.state;
          renderStudyPlan(st || { tasks: [] });
          setStudyPlanStatus('今日学习计划已清空', 'ok');
        } else {
          setStudyPlanStatus('清空失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setStudyPlanStatus('清空失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyPlanBusy = false;
        syncStudyPlanDisabled();
      });
  }

  function refreshStudyPlan() {
    if (!bridgeReady()) return;
    Promise.resolve()
      .then(function () {
        return bridge.getState();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.studyPlan) renderStudyPlan(res.studyPlan);
          if (res.studyArchive) renderStudyArchive(res.studyArchive);
          if (res.dnd) renderDnd(res.dnd);
          if (res.studyFolder) renderStudyFolder(res.studyFolder);
        }
      })
      .catch(function () {
        /* ignore */
      });
  }

  // ------------------------------------------------------------------ Task 5.2：学习计划增强 / 成就档案 / 免打扰

  function spSetArchiveStatus(text, kind) {
    if (!els.spArchiveStatus) return;
    els.spArchiveStatus.textContent = typeof text === 'string' ? text : '';
    els.spArchiveStatus.className = kind ? 'status is-' + kind : 'status';
  }

  function spBadgeText(outcome) {
    if (outcome === 'on-time') return '按时';
    if (outcome === 'delayed') return '延期';
    if (outcome === 'overdue') return '超时';
    if (outcome === 'untimed') return '无定时';
    return '按时';
  }

  function spFormatDate(ms) {
    var d = new Date(Number(ms) || 0);
    if (isNaN(d.getTime())) return '';
    var p = function (n) {
      return n < 10 ? '0' + n : String(n);
    };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function normalizeStudyArchiveState(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    return {
      totalCompleted: Number(src.totalCompleted) || 0,
      onTimeRate: Number(src.onTimeRate) || 0,
      entries: Array.isArray(src.entries) ? src.entries : [],
      records: Array.isArray(src.records) ? src.records : [],
    };
  }

  function renderStudyArchive(raw) {
    var st = normalizeStudyArchiveState(raw);
    studyArchiveState = st;
    if (els.spArchiveHighlight) {
      els.spArchiveHighlight.textContent = '累计完成 ' + st.totalCompleted + ' 项 · 按时率 ' + st.onTimeRate + '%';
    }
    if (!els.spArchiveList) return st;
    while (els.spArchiveList.firstChild) els.spArchiveList.removeChild(els.spArchiveList.firstChild);
    var hasAny = st.entries.length > 0;
    if (els.spArchiveEmpty) els.spArchiveEmpty.hidden = hasAny;
    for (var g = 0; g < st.entries.length; g += 1) {
      var group = st.entries[g] || {};
      var groupEl = document.createElement('div');
      groupEl.className = 'sp-archive-group';
      var head = document.createElement('div');
      head.className = 'sp-archive-date';
      head.textContent = group.dateKey || '';
      groupEl.appendChild(head);
      var items = Array.isArray(group.items) ? group.items : [];
      for (var i = 0; i < items.length; i += 1) {
        var rec = items[i] || {};
        var row = document.createElement('div');
        row.className = 'sp-archive-item';
        row.setAttribute('data-archive-id', rec.id || '');
        var badge = document.createElement('span');
        badge.className = 'sp-archive-badge is-' + (rec.outcome || 'on-time');
        badge.textContent = spBadgeText(rec.outcome);
        var title = document.createElement('span');
        title.className = 'sp-archive-title';
        title.textContent = rec.title || '学习任务';
        var time = document.createElement('span');
        time.className = 'sp-archive-time';
        time.textContent = spFormatDate(rec.completedAt);
        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'sp-task-btn sp-archive-del';
        del.setAttribute('data-sp-archive-action', 'delete');
        del.setAttribute('data-archive-id', rec.id || '');
        del.textContent = '删除';
        row.appendChild(badge);
        row.appendChild(title);
        row.appendChild(time);
        row.appendChild(del);
        groupEl.appendChild(row);
      }
      els.spArchiveList.appendChild(groupEl);
    }
    syncStudyPlanDisabled();
    return st;
  }

  function normalizeDndState(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    return {
      active: !!src.active,
      remainingMs: Number(src.remainingMs) || 0,
      remainingMinutes: Number(src.remainingMinutes) || 0,
      queuedCount: Number(src.queuedCount) || 0,
      replaying: !!src.replaying,
      progressText: typeof src.progressText === 'string' ? src.progressText : '',
      quickHours: Array.isArray(src.quickHours) && src.quickHours.length ? src.quickHours : [0.5, 1, 2, 4],
    };
  }

  function renderDnd(raw) {
    var st = normalizeDndState(raw);
    dndState = st;
    if (els.dndTag) els.dndTag.textContent = st.active ? '免打扰中' : '专注静默';
    if (els.dndStateText) {
      if (st.active) {
        var mins = Math.max(1, Math.ceil(st.remainingMinutes || st.remainingMs / 60000));
        els.dndStateText.textContent = '免打扰进行中：剩余约 ' + mins + ' 分钟 · 已拦截提醒 ' + st.queuedCount + ' 条';
      } else if (st.replaying || st.queuedCount > 0) {
        els.dndStateText.textContent = '免打扰已结束，正在逐条回放错过的提醒（剩余 ' + st.queuedCount + ' 条）';
      } else {
        els.dndStateText.textContent = '当前未开启免打扰。';
      }
    }
    syncStudyPlanDisabled();
    return st;
  }

  function setDndStatus(text, kind) {
    if (!els.dndStatus) return;
    els.dndStatus.textContent = typeof text === 'string' ? text : '';
    els.dndStatus.className = kind ? 'status is-' + kind : 'status';
  }

  function applyPlanPayload(res, okText) {
    if (!res || res.ok === false) return false;
    var st = res.studyPlan || (res.state && res.state.studyPlan);
    if (st) renderStudyPlan(st);
    var arc = res.studyArchive || (res.state && res.state.studyArchive);
    if (arc) renderStudyArchive(arc);
    var dnd = res.dnd || (res.state && res.state.dnd);
    if (dnd) renderDnd(dnd);
    var msg =
      typeof res.message === 'string' && res.message
        ? res.message
        : typeof res.reply === 'string' && res.reply
          ? res.reply
          : okText;
    setStudyPlanStatus(msg, 'ok');
    return true;
  }

  function runStudyPlanBridge(method, payload, pendingText, okText, failPrefix) {
    if (baseDisabled || studyPlanBusy) return;
    if (!bridgeReady() || !spBridgeMethod(method)) {
      setStudyPlanStatus('当前设置桥不支持该操作，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    studyPlanBusy = true;
    syncStudyPlanDisabled();
    setStudyPlanStatus(pendingText, 'pending');
    Promise.resolve()
      .then(function () {
        return payload === undefined ? bridge[method]() : bridge[method](payload);
      })
      .then(function (res) {
        if (res && res.ok === false) {
          var st = res.studyPlan || (res.state && res.state.studyPlan);
          if (st) renderStudyPlan(st);
          setStudyPlanStatus(res.message ? res.message : failPrefix + errorText(res), 'error');
          return res;
        }
        applyPlanPayload(res, okText);
        return res;
      })
      .catch(function (err) {
        setStudyPlanStatus(failPrefix + errorText(err), 'error');
      })
      .then(function () {
        studyPlanBusy = false;
        syncStudyPlanDisabled();
      });
  }

  function handleStudyPlanUndo() {
    spEditingTaskId = '';
    runStudyPlanBridge('studyPlanUndo', undefined, '正在撤销上一步…', '已撤销上一步操作', '撤销失败：');
  }

  function handleStudyPlanAdd() {
    if (baseDisabled || studyPlanBusy) return;
    var title = els.spAddTitle ? String(els.spAddTitle.value || '').trim() : '';
    if (!title) {
      setStudyPlanStatus('请先填写任务标题哦。', 'warn');
      return;
    }
    var time = els.spAddTime ? String(els.spAddTime.value || '').trim() : '';
    if (bridgeReady() && spBridgeMethod('studyPlanAdd')) {
      if (els.spAddTitle) els.spAddTitle.value = '';
      if (els.spAddTime) els.spAddTime.value = '';
    }
    runStudyPlanBridge(
      'studyPlanAdd',
      { title: title, deadlineAt: time ? time : null },
      '正在添加计划…',
      '已添加到今日学习计划',
      '添加失败：'
    );
  }

  function handleStudyPlanExtract() {
    var text = els.spExtractText ? String(els.spExtractText.value || '') : '';
    if (!text.trim()) {
      setStudyPlanStatus('先粘贴一段文字，再点 AI 提取吧。', 'warn');
      return;
    }
    runStudyPlanBridge(
      'studyPlanExtractText',
      { text: text },
      'AI 正在提取今日计划，请稍候…',
      'AI 已提取并加入今日计划',
      'AI 提取失败：'
    );
  }

  function handleStudyPlanExtractFile() {
    runStudyPlanBridge(
      'studyPlanExtractFile',
      {},
      '请选择要导入的文件…',
      'AI 已从文件提取并加入今日计划',
      '文件导入失败：'
    );
  }

  function handleStudyPlanExtractMemory() {
    runStudyPlanBridge(
      'studyPlanExtractMemory',
      undefined,
      'AI 正在扫描记忆本，请稍候…',
      'AI 已扫描记忆库并补全今日计划',
      '记忆库扫描失败：'
    );
  }

  function handleStudyArchiveListClick(ev) {
    var el = ev && ev.target ? ev.target : null;
    var hops = 0;
    while (el && hops < 8 && !(el.getAttribute && el.getAttribute('data-sp-archive-action'))) {
      el = el.parentNode || null;
      hops += 1;
    }
    if (!el || !el.getAttribute) return;
    if (el.getAttribute('data-sp-archive-action') !== 'delete') return;
    var id = el.getAttribute('data-archive-id') || '';
    if (!id || el.disabled || baseDisabled || studyPlanBusy || !bridgeReady() || !spBridgeMethod('studyArchiveDelete')) return;
    studyPlanBusy = true;
    syncStudyPlanDisabled();
    spSetArchiveStatus('正在删除该条记录…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyArchiveDelete(id);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.studyArchive) renderStudyArchive(res.studyArchive);
          spSetArchiveStatus('已删除该条学习记录', 'ok');
        } else {
          spSetArchiveStatus('删除失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        spSetArchiveStatus('删除失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyPlanBusy = false;
        syncStudyPlanDisabled();
      });
  }

  function handleStudyArchiveClear() {
    if (baseDisabled || studyPlanBusy || !bridgeReady() || !spBridgeMethod('studyArchiveClear')) return;
    studyPlanBusy = true;
    syncStudyPlanDisabled();
    spSetArchiveStatus('正在清空成就档案…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyArchiveClear();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.studyArchive) renderStudyArchive(res.studyArchive);
          spSetArchiveStatus('学习成就档案已清空', 'ok');
        } else {
          spSetArchiveStatus('清空失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        spSetArchiveStatus('清空失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyPlanBusy = false;
        syncStudyPlanDisabled();
      });
  }

  function handleDndStart(hoursInput) {
    if (baseDisabled || dndBusy) return;
    if (!bridgeReady() || !spBridgeMethod('dndStart')) {
      setDndStatus('当前设置桥不支持免打扰模式，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    var hours = Number(hoursInput !== undefined ? hoursInput : els.dndHoursInput ? els.dndHoursInput.value : NaN);
    if (!isFinite(hours) || hours < 0.1 || hours > 24) {
      setDndStatus('免打扰时长请填写 0.1 ~ 24 小时之间的数字。', 'warn');
      return;
    }
    dndBusy = true;
    syncStudyPlanDisabled();
    setDndStatus('正在开启免打扰…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.dndStart(hours);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var st = res.dnd || (res.state && res.state.dnd);
          if (st) renderDnd(st);
          setDndStatus('已开启免打扰 ' + hours + ' 小时，期间提醒将静默收纳。', 'ok');
        } else {
          setDndStatus('开启失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setDndStatus('开启失败：' + errorText(err), 'error');
      })
      .then(function () {
        dndBusy = false;
        syncStudyPlanDisabled();
      });
  }

  var transferBusy = false;

  function setTransferStatus(text, kind) {
    if (!els.transferStatus) return;
    els.transferStatus.textContent = typeof text === 'string' ? text : '';
    els.transferStatus.className = kind ? 'status is-' + kind : 'status';
  }

  function syncTransferDisabled() {
    var locked = baseDisabled || transferBusy || !bridgeReady();
    if (els.transferExportPresetsBtn) els.transferExportPresetsBtn.disabled = locked || !spBridgeMethod('dataExport');
    if (els.transferExportFullBtn) els.transferExportFullBtn.disabled = locked || !spBridgeMethod('dataExport');
    if (els.transferImportBtn) els.transferImportBtn.disabled = locked || !spBridgeMethod('dataImport');
  }

  function handleDataExport(mode) {
    if (baseDisabled || transferBusy) return;
    if (!bridgeReady() || !spBridgeMethod('dataExport')) {
      setTransferStatus('当前设置桥不支持导出功能。', 'warn');
      syncTransferDisabled();
      return;
    }
    transferBusy = true;
    syncTransferDisabled();
    setTransferStatus(mode === 'full' ? '正在全盘导出，请选择保存位置…' : '正在导出设置预设，请选择保存位置…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.dataExport({ mode: mode });
      })
      .then(function (res) {
        if (!res || res.canceled) {
          setTransferStatus('已取消导出。', '');
          return res;
        }
        if (res.ok) {
          var label = mode === 'full' ? '全盘迁移备份' : '设置预设';
          var extra = res.assetCount > 0 ? '（含 ' + res.assetCount + ' 个自定义素材）' : '';
          setTransferStatus('已成功导出' + label + '（共 ' + (res.fileCount || 0) + ' 项配置' + extra + '）：' + res.filePath, 'ok');
        } else {
          setTransferStatus((res && (res.message || res.error)) || '导出失败，请重试。', 'error');
        }
        return res;
      })
      .catch(function (err) {
        setTransferStatus(formatAiError('导出失败：', '导出过程中发生异常，请重试。', err), 'error');
      })
      .then(function () {
        transferBusy = false;
        syncTransferDisabled();
      });
  }

  function handleDataImport() {
    if (baseDisabled || transferBusy) return;
    if (!bridgeReady() || !spBridgeMethod('dataImport')) {
      setTransferStatus('当前设置桥不支持导入功能。', 'warn');
      syncTransferDisabled();
      return;
    }
    transferBusy = true;
    syncTransferDisabled();
    setTransferStatus('请选择要导入的备份文件…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.dataImport({});
      })
      .then(function (res) {
        if (!res || res.canceled) {
          setTransferStatus('已取消导入。', '');
          return res;
        }
        if (res.ok) {
          var label = res.mode === 'full' ? '全盘迁移备份' : '设置预设';
          var extra = res.restoredAssets > 0 ? '、' + res.restoredAssets + ' 个自定义素材' : '';
          if (res.state) applyState(res.state);
          setTransferStatus('已成功导入' + label + '（恢复 ' + (res.restoredCount || 0) + ' 项配置' + extra + '），已立即热重载生效！', 'ok');
        } else {
          setTransferStatus((res && (res.message || res.error)) || '导入失败，请确认文件未损坏。', 'error');
        }
        return res;
      })
      .catch(function (err) {
        setTransferStatus(formatAiError('导入失败：', '导入过程中发生异常，请重试。', err), 'error');
      })
      .then(function () {
        transferBusy = false;
        syncTransferDisabled();
      });
  }

  function handleDndStop() {
    if (baseDisabled || dndBusy) return;
    if (!bridgeReady() || !spBridgeMethod('dndStop')) {
      setDndStatus('当前设置桥不支持免打扰模式。', 'warn');
      return;
    }
    dndBusy = true;
    syncStudyPlanDisabled();
    setDndStatus('正在结束免打扰…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.dndStop();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var st = res.dnd || (res.state && res.state.dnd);
          if (st) renderDnd(st);
          setDndStatus(res.replaying ? '免打扰已结束，正在逐条回放错过的提醒。' : '免打扰已结束，桌宠恢复显示。', 'ok');
        } else {
          setDndStatus('结束失败：' + errorText(res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setDndStatus('结束失败：' + errorText(err), 'error');
      })
      .then(function () {
        dndBusy = false;
        syncStudyPlanDisabled();
      });
  }

  // ------------------------------------------------------------------ 学习专属文件夹（Task 3.3）

  function sfAvailable() {
    return !!(bridge && typeof bridge.studyFolderSave === 'function');
  }

  function setStudyFolderStatus(text, kind) {
    if (!els.sfStatus) return;
    els.sfStatus.textContent = typeof text === 'string' ? text : '';
    els.sfStatus.className = kind ? 'status is-' + kind : 'status';
  }

  function syncStudyFolderDisabled() {
    var disabled = baseDisabled || !bridgeReady() || studyFolderBusy;
    if (els.sfEnabled) els.sfEnabled.disabled = disabled || !sfAvailable();
    if (els.sfSaveBtn) els.sfSaveBtn.disabled = disabled || !sfAvailable();
    if (els.sfChooseBtn) {
      els.sfChooseBtn.disabled = disabled || !bridge || typeof bridge.studyFolderChoose !== 'function';
    }
  }

  function formatFileSize(n) {
    var size = Number(n) || 0;
    if (size < 1024) return size + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function renderStudyFolder(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var state = {
      available: src.available !== false,
      enabled: !!src.enabled,
      folderPath: typeof src.folderPath === 'string' ? src.folderPath : '',
      fileCount: Number(src.fileCount) || 0,
      files: Array.isArray(src.files) ? src.files : [],
      message: typeof src.message === 'string' ? src.message : '',
      error: typeof src.error === 'string' ? src.error : '',
    };
    studyFolderState = state;
    if (els.sfEnabled) els.sfEnabled.checked = state.enabled;
    if (els.sfPath) els.sfPath.textContent = state.folderPath || '未选择';
    if (els.sfFileCount) {
      els.sfFileCount.textContent =
        '已扫描到 ' + state.fileCount + ' 个资料文件（仅 .txt / .md / .docx / .pdf，最多 2 层、100 项）';
    }
    if (els.sfFileList) {
      while (els.sfFileList.firstChild) els.sfFileList.removeChild(els.sfFileList.firstChild);
      for (var i = 0; i < state.files.length; i += 1) {
        var f = state.files[i] || {};
        var li = document.createElement('li');
        li.className = 'sf-file-item';
        var name = document.createElement('span');
        name.className = 'sf-file-name';
        name.textContent = f.name || '';
        var size = document.createElement('span');
        size.className = 'sf-file-size';
        size.textContent = formatFileSize(f.size);
        li.appendChild(name);
        li.appendChild(size);
        els.sfFileList.appendChild(li);
      }
    }
    syncStudyFolderDisabled();
    return state;
  }

  function applyStudyFolderFromState(raw) {
    if (!raw || typeof raw !== 'object') return;
    renderStudyFolder(raw);
  }

  function handleStudyFolderSave() {
    if (baseDisabled || studyFolderBusy) return;
    if (!bridgeReady() || !sfAvailable()) {
      setStudyFolderStatus('当前设置桥不支持保存学习专属文件夹配置，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    var enabled = !!(els.sfEnabled && els.sfEnabled.checked);
    var folderPath = studyFolderState.folderPath || '';
    if (enabled && !folderPath) {
      setStudyFolderStatus('开启前请先点「选择文件夹」授权一个安全的文件夹。', 'warn');
      return;
    }
    studyFolderBusy = true;
    syncStudyFolderDisabled();
    setStudyFolderStatus('正在保存学习专属文件夹设置…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyFolderSave({ enabled: enabled, folderPath: folderPath });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.studyFolder) renderStudyFolder(res.studyFolder);
          setStudyFolderStatus(enabled ? '学习专属文件夹已开启（安全沙箱生效）' : '学习专属文件夹已关闭', 'ok');
        } else {
          if (res && res.studyFolder) renderStudyFolder(res.studyFolder);
          setStudyFolderStatus('保存失败：' + (res && res.message ? res.message : errorText(res)), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setStudyFolderStatus('保存失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyFolderBusy = false;
        syncStudyFolderDisabled();
      });
  }

  function handleStudyFolderChoose() {
    if (baseDisabled || studyFolderBusy) return;
    if (!bridge || typeof bridge.studyFolderChoose !== 'function') {
      setStudyFolderStatus('当前设置桥不支持选择文件夹，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    studyFolderBusy = true;
    syncStudyFolderDisabled();
    setStudyFolderStatus('请在弹出的窗口里选择学习专属文件夹…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.studyFolderChoose();
      })
      .then(function (res) {
        if (res && res.canceled) {
          setStudyFolderStatus('已取消选择文件夹', 'warn');
          return res;
        }
        if (res && res.ok === true) {
          if (res.studyFolder) renderStudyFolder(res.studyFolder);
          setStudyFolderStatus('已选择并授权学习文件夹，安全沙箱已开启', 'ok');
        } else {
          if (res && res.studyFolder) renderStudyFolder(res.studyFolder);
          setStudyFolderStatus('选择失败：' + (res && res.message ? res.message : errorText(res)), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setStudyFolderStatus('选择失败：' + errorText(err), 'error');
      })
      .then(function () {
        studyFolderBusy = false;
        syncStudyFolderDisabled();
      });
  }

  function applyState(state) {
    if (!state || typeof state !== 'object') return;

    if (els.appMeta && state.app && typeof state.app === 'object') {
      var name = typeof state.app.name === 'string' && state.app.name ? state.app.name : 'Hakimi 桌宠';
      var version = typeof state.app.version === 'string' && state.app.version ? state.app.version : '';
      els.appMeta.textContent = version ? name + ' · v' + version : name;
    }

    var userSettings = state.userSettings && typeof state.userSettings === 'object' ? state.userSettings : {};
    if (els.toggleAlwaysOnTop) {
      els.toggleAlwaysOnTop.checked =
        typeof userSettings.alwaysOnTop === 'boolean' ? userSettings.alwaysOnTop : true;
    }
    if (els.toggleStudyMode) {
      els.toggleStudyMode.checked = !!userSettings.studyMode;
    }

    if (state.shortcut && typeof state.shortcut === 'object') {
      var accel =
        typeof state.shortcut.accelerator === 'string' && state.shortcut.accelerator
          ? state.shortcut.accelerator
          : 'Ctrl+Shift+Q';
      renderKeys(accel);
      if (els.shortcutLabel && typeof state.shortcut.label === 'string' && state.shortcut.label) {
        els.shortcutLabel.textContent = state.shortcut.label;
      }
      if (
        els.shortcutDesc &&
        typeof state.shortcut.description === 'string' &&
        state.shortcut.description
      ) {
        els.shortcutDesc.textContent = state.shortcut.description;
      }
    }

    if (state.ai && typeof state.ai === 'object') {
      aiLastState = state.ai;
      if (!aiDirty && !aiBusy) {
        fillAiForm(state.ai, false);
      } else if (!aiPresets.length && Array.isArray(state.ai.presets)) {
        // 用户正在编辑时至少把预设下拉准备好，不覆盖已输入字段
        renderAiPresets(state.ai.presets, els.aiPreset ? els.aiPreset.value : '');
      }
    }

    if (state.persona && typeof state.persona === 'object') {
      applyPersonaFromState(state.persona);
    }

    if (
      (state.memory && typeof state.memory === 'object') ||
      (state.memoryStats && typeof state.memoryStats === 'object')
    ) {
      applyMemoryFromState(state.memory, state.memoryStats);
    }

    if (state.alarms && typeof state.alarms === 'object') {
      applyAlarmsFromState(state.alarms);
    }

    if (state.studyGuard && typeof state.studyGuard === 'object') {
      applyStudyGuardFromState(state.studyGuard);
    }

    if (state.studyPlan && typeof state.studyPlan === 'object') {
      applyStudyPlanFromState(state.studyPlan);
    }

    if (state.studyArchive && typeof state.studyArchive === 'object') {
      renderStudyArchive(state.studyArchive);
    }

    if (state.dnd && typeof state.dnd === 'object') {
      renderDnd(state.dnd);
    }

    if (state.studyFolder && typeof state.studyFolder === 'object') {
      applyStudyFolderFromState(state.studyFolder);
    }

    if (state.customAssets && typeof state.customAssets === 'object') {
      applyCustomAssetsFromState(state.customAssets);
    }

    if (
      typeof state.scale === 'number' &&
      isFinite(state.scale) &&
      !scaleDirty &&
      !scaleSaving &&
      pendingScale === null &&
      scaleTimer === null
    ) {
      renderScale(state.scale);
    }

    if (els.petStateChip) {
      var rawState = typeof state.currentState === 'string' && state.currentState ? state.currentState : 'idle';
      var stateLabel = STATE_LABELS[rawState] || rawState;
      var visible = state.visible !== false;
      els.petStateChip.textContent = stateLabel + ' · ' + (visible ? '显示中' : '已隐藏');
      els.petStateChip.setAttribute('data-visible', visible ? 'true' : 'false');
      els.petStateChip.hidden = false;
    }
  }

  function refresh(silent) {
    if (!bridgeReady()) return Promise.resolve(null);
    if (refreshing) return Promise.resolve(latestState);
    refreshing = true;
    requestSeq += 1;
    var seq = requestSeq;
    return Promise.resolve()
      .then(function () {
        return bridge.getState();
      })
      .then(function (res) {
        if (seq === requestSeq) {
          if (res && res.ok === true) {
            latestState = res;
            applyState(res);
            if (!saving && (!silent || lastStatusKind === 'error')) setStatus('', '');
          } else {
            setStatus('读取设置失败：' + errorText(res), 'error');
          }
        }
        return res || null;
      })
      .catch(function (err) {
        if (seq === requestSeq) setStatus('读取设置失败：' + errorText(err), 'error');
        return null;
      })
      .then(function (res) {
        refreshing = false;
        return res;
      });
  }

  function handleToggle(key, input) {
    if (!bridgeReady() || !input) return;
    if (saving) {
      if (latestState) applyState(latestState);
      return;
    }
    var patch = {};
    patch[key] = !!input.checked;
    saving = true;
    syncDisabled();
    setStatus('正在保存…', 'pending');
    requestSeq += 1;
    Promise.resolve()
      .then(function () {
        return bridge.update(patch);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.state && res.state.ok !== false) {
            latestState = res.state;
            applyState(res.state);
          } else {
            refresh(true);
          }
          var persisted = !(res.result && res.result.persisted === false);
          if (persisted) {
            setStatus('已保存', 'ok');
          } else {
            setStatus('已应用，但未能写入配置文件（重启后可能恢复原值）', 'warn');
          }
        } else {
          setStatus('保存失败：' + errorText(res), 'error');
          if (latestState) applyState(latestState);
          else refresh(true);
        }
        return res;
      })
      .catch(function (err) {
        setStatus('保存失败：' + errorText(err), 'error');
        if (latestState) applyState(latestState);
      })
      .then(function () {
        saving = false;
        syncDisabled();
      });
  }

  function flushScale() {
    if (pendingScale === null) return;
    if (scaleSaving) return; // 当前请求结束后会自动补发最新值
    var target = pendingScale;
    pendingScale = null;
    scaleSaving = true;
    Promise.resolve()
      .then(function () {
        return bridge.update({ scale: target });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.state && res.state.ok !== false) {
            latestState = res.state;
            if (pendingScale === null && !scaleTimer) {
              scaleDirty = false;
              applyState(res.state);
            }
          } else if (pendingScale === null && !scaleTimer) {
            refresh(true);
          }
          var persisted = !(res.result && res.result.persisted === false);
          if (pendingScale === null && !scaleTimer) {
            if (persisted) setStatus('已保存', 'ok');
            else setStatus('已应用，但未能写入配置文件（重启后可能恢复原值）', 'warn');
          }
        } else {
          setStatus('保存失败：' + errorText(res), 'error');
          pendingScale = null;
          scaleDirty = false;
          if (latestState) applyState(latestState);
        }
        return res;
      })
      .catch(function (err) {
        setStatus('保存失败：' + errorText(err), 'error');
        pendingScale = null;
        scaleDirty = false;
        if (latestState) applyState(latestState);
      })
      .then(function () {
        scaleSaving = false;
        if (pendingScale !== null && !scaleTimer) flushScale();
      });
  }

  function requestScale(raw, immediate) {
    var next = normalizeScale(raw);
    scaleDirty = true;
    renderScale(next);
    if (!bridgeReady() || baseDisabled) return;
    pendingScale = next;
    if (scaleTimer) {
      clearTimeout(scaleTimer);
      scaleTimer = null;
    }
    if (immediate) {
      flushScale();
      return;
    }
    scaleTimer = setTimeout(function () {
      scaleTimer = null;
      flushScale();
    }, 60);
  }

  function handleClose() {
    if (!bridge || typeof bridge.close !== 'function') {
      setStatus('当前环境无法通过按钮关闭，请直接关闭本窗口。', 'warn');
      return;
    }
    if (els.btnClose) els.btnClose.disabled = true;
    setStatus('正在关闭…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.close();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          setStatus('已关闭设置窗口', 'ok');
        } else {
          setStatus('关闭失败：' + errorText(res), 'error');
          if (els.btnClose) els.btnClose.disabled = baseDisabled;
        }
      })
      .catch(function (err) {
        setStatus('关闭失败：' + errorText(err), 'error');
        if (els.btnClose) els.btnClose.disabled = baseDisabled;
      });
  }

  /* ---------------- AI 表单交互 ---------------- */

  function markAiEdited() {
    aiDirty = true;
    setAiStatus('', '');
  }

  function handleAiPresetChange() {
    if (!els.aiPreset) return;
    var preset = findAiPreset(els.aiPreset.value);
    updateAiPresetHint(els.aiPreset.value);
    if (preset) {
      if (els.aiBaseUrl) els.aiBaseUrl.value = preset.baseUrl;
      if (els.aiChatModel) els.aiChatModel.value = preset.defaultModel;
      if (!preset.baseUrl && els.aiBaseUrl && !els.aiBaseUrl.disabled) {
        try {
          els.aiBaseUrl.focus();
        } catch (err) {
          /* 忽略聚焦失败 */
        }
      }
    }
    aiDirty = true;
    setAiStatus('', '');
  }

  function handleAiVisionToggle() {
    var checked = !!(els.aiVisionSeparate && els.aiVisionSeparate.checked);
    if (els.aiVisionPanel) els.aiVisionPanel.hidden = !checked;
    if (aiModelList.length) renderAiModelsPanel(aiModelList.slice());
    aiDirty = true;
    setAiStatus('', '');
  }

  function bindAiKeyToggle(button, input, name) {
    if (!button || !input) return;
    button.addEventListener('click', function () {
      if (input.disabled) return;
      var show = button.getAttribute('aria-pressed') !== 'true';
      input.type = show ? 'text' : 'password';
      button.setAttribute('aria-pressed', show ? 'true' : 'false');
      button.setAttribute('aria-label', (show ? '隐藏 ' : '显示 ') + name);
      try {
        button.focus();
      } catch (err) {
        /* 忽略聚焦失败 */
      }
    });
  }

  function handleAiSave() {
    if (baseDisabled || aiBusy) return;
    if (!aiSaveAvailable()) {
      setAiStatus('当前设置桥不支持保存 AI 配置，请从系统托盘重新打开设置窗口。', 'warn');
      syncDisabled();
      return;
    }
    var submitted = collectAiConfig();
    var submittedName = collectAiProfileName();
    var payload = {
      presetId: submitted.presetId,
      baseUrl: submitted.baseUrl,
      apiKey: submitted.apiKey,
      chatModel: submitted.chatModel,
      reasoningEffort: submitted.reasoningEffort,
      visionSeparate: submitted.visionSeparate,
      visionBaseUrl: submitted.visionBaseUrl,
      visionApiKey: submitted.visionApiKey,
      visionModel: submitted.visionModel,
      name: submittedName,
    };
    aiSaving = true;
    aiBusy = true;
    syncDisabled();
    setAiStatus('正在保存配置…', 'pending');
    // 使之前发出的 getState 响应失效，避免旧状态回填覆盖刚保存的配置
    requestSeq += 1;
    Promise.resolve()
      .then(function () {
        return bridge.aiSave(payload);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          aiDirty = false;
          var resAi = res.ai && typeof res.ai === 'object' ? res.ai : null;
          var resPresets = null;
          var resConfig = null;
          if (resAi) {
            if (Array.isArray(resAi.presets)) resPresets = resAi.presets;
            if (resAi.config && typeof resAi.config === 'object') resConfig = resAi.config;
          }
          if (!resConfig && res.config && typeof res.config === 'object') {
            resConfig = res.config;
          }
          if (resAi) {
            applyAiResultState(res, true);
          } else {
            if (resPresets || resConfig) {
              fillAiForm({ presets: resPresets, config: resConfig }, true);
            }
            rememberAiSaved(resPresets, resConfig || submitted);
          }
          if (res.persisted === false) {
            setAiStatus('已应用，但写入 ai-config.json 失败，重启后可能丢失', 'warn');
          } else {
            setAiStatus('已保存到 data/ai-config.json', 'ok');
          }
        } else {
          setAiStatus(formatAiError('保存失败：', '保存失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setAiStatus(formatAiError('保存失败：', '保存失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        aiSaving = false;
        refreshAiBusy();
        syncDisabled();
      });
  }

  function aiProfileUnsupportedNotice() {
    setAiStatus('当前设置桥不支持配置方案管理，请从系统托盘重新打开设置窗口。', 'warn');
    syncDisabled();
  }

  function handleAiProfileSwitch() {
    if (!els.aiProfileSelect) return;
    if (baseDisabled || aiBusy) {
      els.aiProfileSelect.value = aiActiveProfileId || '';
      return;
    }
    if (!aiProfilesAvailable()) {
      els.aiProfileSelect.value = aiActiveProfileId || '';
      aiProfileUnsupportedNotice();
      return;
    }
    var targetId = String(els.aiProfileSelect.value || '');
    if (!targetId || targetId === aiActiveProfileId) {
      els.aiProfileSelect.value = aiActiveProfileId || '';
      return;
    }
    var targetProfile = findAiProfile(targetId);
    var targetName = targetProfile && targetProfile.name ? targetProfile.name : '未命名方案';
    aiProfileBusy = true;
    refreshAiBusy();
    syncDisabled();
    setAiStatus('正在切换到方案「' + targetName + '」…', 'pending');
    requestSeq += 1;
    Promise.resolve()
      .then(function () {
        return bridge.aiProfiles({ action: 'switch', id: targetId });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          aiDirty = false;
          applyAiResultState(res, false);
          var active = findAiProfile(aiActiveProfileId);
          var activeName = active && active.name ? active.name : targetName;
          setAiStatus('已切换到方案「' + activeName + '」', 'ok');
        } else {
          if (els.aiProfileSelect) els.aiProfileSelect.value = aiActiveProfileId || '';
          setAiStatus(formatAiError('切换失败：', '切换方案失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        if (els.aiProfileSelect) els.aiProfileSelect.value = aiActiveProfileId || '';
        setAiStatus(formatAiError('切换失败：', '切换方案失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        aiProfileBusy = false;
        refreshAiBusy();
        syncDisabled();
      });
  }

  function handleAiProfileNew() {
    if (baseDisabled || aiBusy) return;
    if (!aiProfilesAvailable()) {
      aiProfileUnsupportedNotice();
      return;
    }
    var config = collectAiConfig();
    var focusNameAfter = false;
    aiProfileBusy = true;
    refreshAiBusy();
    syncDisabled();
    setAiStatus('正在新建配置方案…', 'pending');
    requestSeq += 1;
    Promise.resolve()
      .then(function () {
        return bridge.aiProfiles({ action: 'create', name: '', config: config });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          aiDirty = false;
          applyAiResultState(res, false);
          var active = findAiProfile(aiActiveProfileId);
          var activeName = active && active.name ? active.name : '未命名方案';
          setAiStatus('已新建并切换到方案「' + activeName + '」', 'ok');
          focusNameAfter = true;
        } else {
          setAiStatus(formatAiError('新建方案失败：', '新建方案失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setAiStatus(formatAiError('新建方案失败：', '新建方案失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        aiProfileBusy = false;
        refreshAiBusy();
        syncDisabled();
        if (focusNameAfter && els.aiProfileName && !els.aiProfileName.disabled) {
          try {
            els.aiProfileName.focus();
          } catch (err1) {
            /* 忽略聚焦失败 */
          }
          try {
            if (typeof els.aiProfileName.select === 'function') els.aiProfileName.select();
          } catch (err2) {
            /* 忽略选中失败 */
          }
        }
      });
  }

  function handleAiProfileDelete() {
    if (baseDisabled || aiBusy) return;
    if (!aiProfilesAvailable()) {
      aiProfileUnsupportedNotice();
      return;
    }
    if (aiProfiles.length <= 1 || !aiActiveProfileId) {
      setAiStatus('至少保留 1 套配置方案，无法删除', 'warn');
      syncDisabled();
      return;
    }
    var target = findAiProfile(aiActiveProfileId);
    var targetName = target && target.name ? target.name : '未命名方案';
    var deleteId = aiActiveProfileId;
    aiProfileBusy = true;
    refreshAiBusy();
    syncDisabled();
    setAiStatus('正在删除方案「' + targetName + '」…', 'pending');
    requestSeq += 1;
    Promise.resolve()
      .then(function () {
        return bridge.aiProfiles({ action: 'delete', id: deleteId });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          aiDirty = false;
          applyAiResultState(res, false);
          setAiStatus('已删除方案「' + targetName + '」', 'ok');
        } else {
          var errMsg = res && typeof res.message === 'string' ? res.message.trim() : '';
          if (res && res.error === 'last-profile') {
            setAiStatus(errMsg || '至少保留 1 套配置方案', 'warn');
          } else if (errMsg) {
            setAiStatus('删除失败：' + errMsg, 'error');
          } else {
            setAiStatus(formatAiError('删除失败：', '删除方案失败，请稍后重试。', res), 'error');
          }
        }
        return res;
      })
      .catch(function (err) {
        setAiStatus(formatAiError('删除失败：', '删除方案失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        aiProfileBusy = false;
        refreshAiBusy();
        syncDisabled();
      });
  }

  function handleAiTest() {
    if (baseDisabled || aiBusy) return;
    if (!aiTestAvailable()) {
      setAiStatus('当前设置桥不支持连接测试，请从系统托盘重新打开设置窗口。', 'warn');
      syncDisabled();
      return;
    }
    var config = collectAiConfig();
    aiTesting = true;
    aiBusy = true;
    syncDisabled();
    setAiStatus('正在测试连接，请稍候（最长约 15 秒）…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.aiTest(config);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var okMsg =
            typeof res.message === 'string' && res.message.trim() ? res.message.trim() : '连接成功';
          setAiStatus(okMsg, 'ok');
        } else {
          setAiStatus(
            formatAiError('连接失败：', '连接失败，请检查接口地址、密钥与模型后重试。', res),
            'error'
          );
        }
        return res;
      })
      .catch(function (err) {
        setAiStatus(formatAiError('测试失败：', '测试失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        aiTesting = false;
        refreshAiBusy();
        syncDisabled();
      });
  }

  /* ---------------- AI 模型清单（获取模型） ---------------- */

  function applyModelToForm(model, forVision) {
    if (baseDisabled || aiBusy) return;
    var name = typeof model === 'string' ? model.trim() : '';
    if (!name) return;
    if (forVision) {
      if (!els.aiVisionModel) return;
      els.aiVisionModel.value = name;
      aiDirty = true;
      setAiStatus('已填入识图模型：' + name, 'ok');
    } else {
      if (!els.aiChatModel) return;
      els.aiChatModel.value = name;
      aiDirty = true;
      setAiStatus('已填入聊天模型：' + name, 'ok');
    }
  }

  function renderAiModelsPanel(models) {
    var panel = els.aiModelsPanel;
    aiModelList = [];
    if (!panel) return;
    while (panel.firstChild) panel.removeChild(panel.firstChild);
    var source = Array.isArray(models) ? models : [];
    var seen = {};
    for (var i = 0; i < source.length; i += 1) {
      var raw = typeof source[i] === 'string' ? source[i].trim() : '';
      if (!raw || seen[raw]) continue;
      seen[raw] = true;
      aiModelList.push(raw);
    }
    if (!aiModelList.length) {
      panel.hidden = true;
      syncAiDisabled();
      return;
    }
    var showVision = !!(els.aiVisionSeparate && els.aiVisionSeparate.checked);
    var title = document.createElement('p');
    title.className = 'ai-models-title';
    title.textContent =
      '共 ' +
      aiModelList.length +
      ' 个模型，点击模型名填入聊天模型' +
      (showVision ? '；点「填入识图」填入识图模型' : '') +
      '（不会自动保存）';
    panel.appendChild(title);
    var list = document.createElement('div');
    list.className = 'ai-models-list';
    for (var j = 0; j < aiModelList.length; j += 1) {
      (function (modelName) {
        var row = document.createElement('div');
        row.className = 'ai-model-row';
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ai-model-chip';
        chip.setAttribute('data-model', modelName);
        chip.title = '点击填入聊天模型：' + modelName;
        chip.textContent = modelName;
        chip.addEventListener('click', function () {
          applyModelToForm(modelName, false);
        });
        row.appendChild(chip);
        if (showVision) {
          var visionBtn = document.createElement('button');
          visionBtn.type = 'button';
          visionBtn.className = 'ai-model-vision-btn';
          visionBtn.setAttribute('data-model', modelName);
          visionBtn.title = '填入识图模型：' + modelName;
          visionBtn.textContent = '填入识图';
          visionBtn.addEventListener('click', function () {
            applyModelToForm(modelName, true);
          });
          row.appendChild(visionBtn);
        }
        list.appendChild(row);
      })(aiModelList[j]);
    }
    panel.appendChild(list);
    panel.hidden = false;
    syncAiDisabled();
  }

  function handleAiFetchModels() {
    if (baseDisabled || aiBusy) return;
    if (!aiModelsAvailable()) {
      setAiStatus('当前设置桥不支持获取模型，请从系统托盘重新打开设置窗口。', 'warn');
      syncAiDisabled();
      return;
    }
    var config = collectAiConfig();
    aiFetching = true;
    refreshAiBusy();
    syncAiDisabled();
    setAiStatus('正在获取模型列表，请稍候（最长约 15 秒）…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.aiModels(config);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          renderAiModelsPanel(res.models);
          var count =
            typeof res.count === 'number' && isFinite(res.count) ? res.count : aiModelList.length;
          setAiStatus('已获取 ' + count + ' 个模型，点击下方模型名即可填入', 'ok');
        } else {
          renderAiModelsPanel([]);
          setAiStatus(
            formatAiError('获取模型失败：', '获取模型失败，请检查接口地址、密钥后重试。', res),
            'error'
          );
        }
        return res;
      })
      .catch(function (err) {
        renderAiModelsPanel([]);
        setAiStatus(
          formatAiError('获取模型失败：', '获取模型失败，请检查接口地址、密钥后重试。', err),
          'error'
        );
      })
      .then(function () {
        aiFetching = false;
        refreshAiBusy();
        syncAiDisabled();
      });
  }

  /* ---------------- 人设与系统提示词 ---------------- */

  function personaSaveAvailable() {
    return !!(bridge && typeof bridge.personaSave === 'function');
  }

  function personaResetAvailable() {
    return !!(bridge && typeof bridge.personaReset === 'function');
  }

  function setPersonaStatus(text, kind) {
    if (!els.personaStatus) return;
    els.personaStatus.textContent = typeof text === 'string' ? text : '';
    els.personaStatus.className = kind ? 'status persona-status is-' + kind : 'status persona-status';
  }

  function syncPersonaDisabled() {
    var locked = baseDisabled || personaBusy;
    if (els.personaText) els.personaText.disabled = locked;
    if (els.personaImportBtn) els.personaImportBtn.disabled = locked;
    if (els.personaSaveBtn) els.personaSaveBtn.disabled = locked;
    if (els.personaResetBtn) els.personaResetBtn.disabled = locked;
    var userLocked = baseDisabled || userPersonaBusy;
    if (els.userPersonaText) els.userPersonaText.disabled = userLocked;
    if (els.userPersonaImportBtn) els.userPersonaImportBtn.disabled = userLocked;
    if (els.userPersonaSaveBtn) els.userPersonaSaveBtn.disabled = userLocked;
    if (els.userPersonaResetBtn) els.userPersonaResetBtn.disabled = userLocked;
  }

  function normalizePersona(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.text !== 'string' && typeof raw.defaultText !== 'string') return null;
    var text = typeof raw.text === 'string' ? raw.text : '';
    var defaultText = typeof raw.defaultText === 'string' ? raw.defaultText : '';
    var isDefault = typeof raw.isDefault === 'boolean' ? raw.isDefault : text === defaultText;
    var userPersona = typeof raw.userPersona === 'string' ? raw.userPersona : '';
    return { text: text, defaultText: defaultText, isDefault: isDefault, userPersona: userPersona };
  }

  function readPersonaResult(res, fallbackText) {
    var p = res && res.persona && typeof res.persona === 'object' ? res.persona : null;
    var base = personaCurrent || { text: '', defaultText: '', isDefault: true };
    var baseUser = typeof base.userPersona === 'string' ? base.userPersona : '';
    if (!p) {
      var fb = typeof fallbackText === 'string' ? fallbackText : base.text;
      return { text: fb, defaultText: base.defaultText, isDefault: fb === base.defaultText, userPersona: baseUser };
    }
    var text = typeof p.text === 'string' ? p.text : typeof fallbackText === 'string' ? fallbackText : base.text;
    var hasDefaultField = typeof p.defaultText === 'string';
    var defaultText = hasDefaultField ? p.defaultText : base.defaultText;
    if (hasDefaultField) personaDefaultKnown = true;
    var isDefault = typeof p.isDefault === 'boolean' ? p.isDefault : text === defaultText;
    var userPersona = typeof p.userPersona === 'string' ? p.userPersona : baseUser;
    return { text: text, defaultText: defaultText, isDefault: isDefault, userPersona: userPersona };
  }

  function updatePersonaCount() {
    if (els.personaCount && els.personaText) {
      var len = String(els.personaText.value || '').length;
      els.personaCount.textContent = len + ' / ' + PERSONA_MAX_CHARS + ' 字';
      if (els.personaCount.classList) els.personaCount.classList.toggle('is-over', len > PERSONA_MAX_CHARS);
    }
    if (els.userPersonaCount && els.userPersonaText) {
      var ulen = String(els.userPersonaText.value || '').length;
      els.userPersonaCount.textContent = ulen + ' / ' + USER_PERSONA_MAX_CHARS + ' 字';
      if (els.userPersonaCount.classList) els.userPersonaCount.classList.toggle('is-over', ulen > USER_PERSONA_MAX_CHARS);
    }
  }

  function applyPersonaToForm(force) {
    var current = personaCurrent || { text: '', defaultText: '', isDefault: true, userPersona: '' };
    if (force || (!personaDirty && !personaBusy)) {
      if (els.personaText) els.personaText.value = current.text;
    }
    if (force || (!userPersonaDirty && !userPersonaBusy)) {
      if (els.userPersonaText) els.userPersonaText.value = typeof current.userPersona === 'string' ? current.userPersona : '';
    }
    updatePersonaCount();
  }

  function applyPersonaFromState(raw) {
    var next = normalizePersona(raw);
    if (!next) return;
    if (typeof raw.defaultText === 'string') personaDefaultKnown = true;
    personaCurrent = next;
    applyPersonaToForm(false);
  }

  function showPersonaSupportNotice() {
    if (baseDisabled) return;
    if (!personaSaveAvailable() && !personaResetAvailable()) {
      setPersonaStatus(PERSONA_UNSUPPORTED_TEXT, 'warn');
    }
  }

  function rememberPersona(next) {
    personaCurrent = next;
    personaDirty = false;
    userPersonaDirty = false;
    if (els.personaText) els.personaText.value = next.text;
    if (els.userPersonaText) els.userPersonaText.value = typeof next.userPersona === 'string' ? next.userPersona : '';
    updatePersonaCount();
    if (latestState && typeof latestState === 'object') {
      latestState.persona = {
        text: next.text,
        defaultText: next.defaultText,
        isDefault: next.isDefault,
        userPersona: typeof next.userPersona === 'string' ? next.userPersona : '',
      };
    }
  }

  function handlePersonaInput() {
    personaDirty = true;
    updatePersonaCount();
    setPersonaStatus('', '');
  }

  function handlePersonaSave() {
    if (baseDisabled || personaBusy) return;
    if (!personaSaveAvailable()) {
      setPersonaStatus(PERSONA_UNSUPPORTED_TEXT, 'warn');
      syncPersonaDisabled();
      return;
    }
    var text = els.personaText ? String(els.personaText.value || '') : '';
    personaBusy = true;
    syncPersonaDisabled();
    setPersonaStatus('正在保存人设…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.personaSave({ text: text });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var next = readPersonaResult(res, text);
          rememberPersona(next);
          if (res.persisted === false) {
            setPersonaStatus('已应用到当前会话，但写入 persona.json 失败', 'ok');
          } else {
            setPersonaStatus('人设已保存，下一条消息生效', 'ok');
          }
        } else {
          setPersonaStatus(formatAiError('保存失败：', '保存人设失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setPersonaStatus(formatAiError('保存失败：', '保存人设失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        personaBusy = false;
        syncPersonaDisabled();
      });
  }

  function handlePersonaReset() {
    if (baseDisabled || personaBusy) return;
    var canSave = personaSaveAvailable();
    var canReset = personaResetAvailable();
    if (!canSave && !canReset) {
      setPersonaStatus(PERSONA_UNSUPPORTED_TEXT, 'warn');
      syncPersonaDisabled();
      return;
    }
    var useSave = canSave && personaDefaultKnown;
    var defaultText =
      personaCurrent && typeof personaCurrent.defaultText === 'string' ? personaCurrent.defaultText : '';
    personaBusy = true;
    syncPersonaDisabled();
    setPersonaStatus('正在恢复默认人设…', 'pending');
    Promise.resolve()
      .then(function () {
        if (useSave) return bridge.personaSave({ text: defaultText });
        return bridge.personaReset();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var fallback = useSave ? defaultText : personaDefaultKnown ? defaultText : personaCurrent.text;
          var next = readPersonaResult(res, fallback);
          rememberPersona(next);
          if (res.persisted === false) {
            setPersonaStatus('已恢复默认人设，但写入 persona.json 失败', 'ok');
          } else {
            setPersonaStatus('已恢复默认人设，下一条消息生效', 'ok');
          }
        } else {
          setPersonaStatus(formatAiError('恢复默认失败：', '恢复默认人设失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setPersonaStatus(formatAiError('恢复默认失败：', '恢复默认人设失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        personaBusy = false;
        syncPersonaDisabled();
      });
  }

  /* ---------------- 双人设：主人设定 + 文件导入（Task 5.1） ---------------- */

  function setUserPersonaStatus(text, kind) {
    if (!els.userPersonaStatus) return;
    els.userPersonaStatus.textContent = typeof text === 'string' ? text : '';
    els.userPersonaStatus.className = kind ? 'status persona-status is-' + kind : 'status persona-status';
  }

  function handleUserPersonaInput() {
    userPersonaDirty = true;
    updatePersonaCount();
    setUserPersonaStatus('', '');
  }

  function handleUserPersonaSave() {
    if (baseDisabled || userPersonaBusy) return;
    if (!personaSaveAvailable()) {
      setUserPersonaStatus(PERSONA_UNSUPPORTED_TEXT, 'warn');
      syncPersonaDisabled();
      return;
    }
    var text = els.userPersonaText ? String(els.userPersonaText.value || '') : '';
    userPersonaBusy = true;
    syncPersonaDisabled();
    setUserPersonaStatus('正在保存主人设定…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.personaSave({ userPersona: text });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var next = readPersonaResult(res, personaCurrent ? personaCurrent.text : '');
          rememberPersona(next);
          if (res.persisted === false) {
            setUserPersonaStatus('已应用到当前会话，但写入 persona.json 失败', 'ok');
          } else {
            setUserPersonaStatus('主人设定已保存，下一条消息生效', 'ok');
          }
        } else {
          setUserPersonaStatus(formatAiError('保存失败：', '保存主人设定失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setUserPersonaStatus(formatAiError('保存失败：', '保存主人设定失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        userPersonaBusy = false;
        syncPersonaDisabled();
      });
  }

  function handleUserPersonaReset() {
    if (baseDisabled || userPersonaBusy) return;
    if (!personaResetAvailable() && !personaSaveAvailable()) {
      setUserPersonaStatus(PERSONA_UNSUPPORTED_TEXT, 'warn');
      syncPersonaDisabled();
      return;
    }
    userPersonaBusy = true;
    syncPersonaDisabled();
    setUserPersonaStatus('正在清空主人设定…', 'pending');
    Promise.resolve()
      .then(function () {
        if (bridge && typeof bridge.personaReset === 'function') {
          return bridge.personaReset('userPersona');
        }
        return bridge.personaSave({ userPersona: '' });
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var next = readPersonaResult(res, personaCurrent ? personaCurrent.text : '');
          next.userPersona = '';
          rememberPersona(next);
          setUserPersonaStatus(res.persisted === false ? '已清空，但写入 persona.json 失败' : '已清空主人设定，下一条消息生效', 'ok');
        } else {
          setUserPersonaStatus(formatAiError('清空失败：', '清空主人设定失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setUserPersonaStatus(formatAiError('清空失败：', '清空主人设定失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        userPersonaBusy = false;
        syncPersonaDisabled();
      });
  }

  /** 由文件导入人设：只填入编辑框供预览修改，不自动保存落盘。 */
  function handlePersonaImport(target) {
    var isUser = target === 'userPersona';
    var setStatusFn = isUser ? setUserPersonaStatus : setPersonaStatus;
    if (baseDisabled || personaBusy || userPersonaBusy) return;
    if (!bridge || typeof bridge.personaImport !== 'function') {
      setStatusFn('当前设置桥不支持文件导入，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    setStatusFn('请选择人设文件（.txt / .md / .json）…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.personaImport(isUser ? 'userPersona' : 'persona');
      })
      .then(function (res) {
        if (!res || res.ok !== true) {
          setStatusFn(formatAiError('导入失败：', '导入人设文件失败，请稍后再试。', res), 'error');
          return res;
        }
        if (res.canceled) {
          setStatusFn('已取消导入', '');
          return res;
        }
        var text = typeof res.text === 'string' ? res.text : '';
        if (isUser) {
          if (els.userPersonaText) els.userPersonaText.value = text;
          userPersonaDirty = true;
        } else {
          if (els.personaText) els.personaText.value = text;
          personaDirty = true;
        }
        updatePersonaCount();
        var fname = typeof res.fileName === 'string' && res.fileName ? '「' + res.fileName + '」' : '';
        setStatusFn('已从' + fname + '导入到编辑框，请预览修改后点击保存才生效（尚未写入磁盘）', 'ok');
        return res;
      })
      .catch(function (err) {
        setStatusFn(formatAiError('导入失败：', '导入人设文件失败，请稍后再试。', err), 'error');
      });
  }

  /* ---------------- 顶部 5 标签页切换（Task 5.1） ---------------- */

  function saveActiveTab(tabId) {
    try {
      if (window.localStorage) window.localStorage.setItem(TAB_STORAGE_KEY, tabId);
    } catch (err) {
      /* ignore */
    }
  }

  function readSavedTab() {
    try {
      if (window.localStorage) {
        var v = window.localStorage.getItem(TAB_STORAGE_KEY);
        if (v && TAB_IDS.indexOf(v) !== -1) return v;
      }
    } catch (err) {
      /* ignore */
    }
    return 'appearance';
  }

  function activateTab(tabId, options) {
    var id = TAB_IDS.indexOf(tabId) === -1 ? 'appearance' : tabId;
    activeTab = id;
    if (els.tabsButtons && els.tabsButtons.length) {
      for (var i = 0; i < els.tabsButtons.length; i += 1) {
        var btn = els.tabsButtons[i];
        var on = btn.getAttribute('data-tab') === id;
        if (btn.classList) btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        btn.setAttribute('tabindex', on ? '0' : '-1');
      }
    }
    if (els.tabPanels && els.tabPanels.length) {
      for (var j = 0; j < els.tabPanels.length; j += 1) {
        var panel = els.tabPanels[j];
        var show = panel.getAttribute('data-tab-panel') === id;
        panel.hidden = !show;
        if (panel.classList) panel.classList.toggle('is-active', show);
      }
    }
    if (!options || options.persist !== false) saveActiveTab(id);
    if (!options || options.focus !== false) {
      if (els.tabsButtons && els.tabsButtons.length) {
        for (var k = 0; k < els.tabsButtons.length; k += 1) {
          if (els.tabsButtons[k].getAttribute('data-tab') === id && options && options.focusTab) {
            try {
              els.tabsButtons[k].focus();
            } catch (err) {
              /* ignore */
            }
          }
        }
      }
    }
  }

  function restoreActiveTab() {
    activateTab(readSavedTab(), { persist: false });
  }

  function handleTabKeydown(event) {
    if (!event || !els.tabsButtons || !els.tabsButtons.length) return;
    var key = event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
    var current = -1;
    for (var i = 0; i < els.tabsButtons.length; i += 1) {
      if (els.tabsButtons[i].getAttribute('data-tab') === activeTab) {
        current = i;
        break;
      }
    }
    var next = current;
    if (key === 'ArrowLeft') next = (current - 1 + els.tabsButtons.length) % els.tabsButtons.length;
    else if (key === 'ArrowRight') next = (current + 1) % els.tabsButtons.length;
    else if (key === 'Home') next = 0;
    else if (key === 'End') next = els.tabsButtons.length - 1;
    if (next < 0) next = 0;
    var nextId = els.tabsButtons[next].getAttribute('data-tab');
    if (typeof event.preventDefault === 'function') event.preventDefault();
    activateTab(nextId, { persist: true, focusTab: true });
  }

  /* ---------------- 个性化素材定制（Task 5.1） ---------------- */

  function setCustomAssetsStatus(text, kind) {
    if (!els.customAssetsStatus) return;
    els.customAssetsStatus.textContent = typeof text === 'string' ? text : '';
    els.customAssetsStatus.className = kind ? 'status is-' + kind : 'status';
  }

  function customDefaultLabel(slot) {
    return String(slot || '').indexOf('sound:') === 0 ? '默认合成音' : '默认';
  }

  function getCustomSlot(slot) {
    var slots = customAssetsState && customAssetsState.slots ? customAssetsState.slots : {};
    return slots[slot] && typeof slots[slot] === 'object' ? slots[slot] : null;
  }

  function getCustomAssetUrl(slot) {
    var item = getCustomSlot(slot);
    return item && item.customized && typeof item.url === 'string' ? item.url : '';
  }

  function applyCustomAssetsFromState(raw) {
    if (!raw || typeof raw !== 'object' || !raw.slots || typeof raw.slots !== 'object') return;
    customAssetsState = { version: raw.version || 1, slots: raw.slots };
    refreshCustomAssetUi();
  }

  function refreshCustomAssetUi() {
    var rows = document.querySelectorAll ? document.querySelectorAll('.custom-asset-row[data-slot]') : [];
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var slot = row.getAttribute('data-slot');
      var item = getCustomSlot(slot);
      var customized = !!(item && item.customized);
      var stateEl = row.querySelector ? row.querySelector('.custom-asset-state') : null;
      if (!stateEl) continue;
      if (customized) {
        var name = item.originalName || item.filename || '';
        stateEl.textContent = '已自定义' + (name ? '：' + name : '');
      } else {
        stateEl.textContent = customDefaultLabel(slot);
      }
      if (stateEl.classList) stateEl.classList.toggle('is-custom', customized);
      var resetBtn = row.querySelector ? row.querySelector('.custom-asset-reset-btn') : null;
      if (resetBtn) resetBtn.disabled = baseDisabled || customAssetsBusy || !customized;
    }
    var avatar = getCustomSlot('avatar');
    if (els.heroAvatarImg) {
      var src = avatar && avatar.customized && avatar.url ? avatar.url : DEFAULT_AVATAR_SRC;
      try {
        els.heroAvatarImg.setAttribute('src', src);
      } catch (err) {
        /* ignore */
      }
    }
    syncCustomAssetsDisabled();
  }

  function syncCustomAssetsDisabled() {
    var locked = baseDisabled || customAssetsBusy;
    var chooseBtns = els.customAssetChooseBtns || [];
    for (var i = 0; i < chooseBtns.length; i += 1) chooseBtns[i].disabled = locked;
    var resetBtns = els.customAssetResetBtns || [];
    for (var j = 0; j < resetBtns.length; j += 1) {
      var slot = resetBtns[j].getAttribute('data-slot');
      var item = getCustomSlot(slot);
      resetBtns[j].disabled = locked || !(item && item.customized);
    }
    if (els.customResetAllBtn) els.customResetAllBtn.disabled = locked;
    if (els.customHissPreviewBtn) els.customHissPreviewBtn.disabled = baseDisabled;
    if (els.customAlarmPreviewBtn) els.customAlarmPreviewBtn.disabled = baseDisabled;
    if (els.sgHissPreviewBtn) els.sgHissPreviewBtn.disabled = baseDisabled;
    if (els.alarmSoundPreviewBtn) els.alarmSoundPreviewBtn.disabled = baseDisabled;
    if (els.alarmTestBtn) els.alarmTestBtn.disabled = baseDisabled || alarmBusy;
  }

  function handleCustomAssetChoose(slot) {
    if (baseDisabled || customAssetsBusy) return;
    if (!bridge || typeof bridge.customAssetChoose !== 'function') {
      setCustomAssetsStatus('当前设置桥不支持自定义素材，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    customAssetsBusy = true;
    syncCustomAssetsDisabled();
    setCustomAssetsStatus('请选择素材文件…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.customAssetChoose(slot);
      })
      .then(function (res) {
        if (res && res.canceled) {
          setCustomAssetsStatus('已取消选择', '');
          return res;
        }
        if (res && res.ok === true) {
          if (res.customAssets) applyCustomAssetsFromState(res.customAssets);
          setCustomAssetsStatus('自定义素材已生效（仅保存在本机 data/custom-assets/）', 'ok');
        } else {
          setCustomAssetsStatus(formatAiError('设置失败：', '保存自定义素材失败，请稍后再试。', res), 'error');
          if (res && res.customAssets) applyCustomAssetsFromState(res.customAssets);
        }
        return res;
      })
      .catch(function (err) {
        setCustomAssetsStatus(formatAiError('设置失败：', '保存自定义素材失败，请稍后再试。', err), 'error');
      })
      .then(function () {
        customAssetsBusy = false;
        syncCustomAssetsDisabled();
      });
  }

  function handleCustomAssetReset(slot) {
    if (baseDisabled || customAssetsBusy) return;
    if (!bridge || typeof bridge.customAssetReset !== 'function') {
      setCustomAssetsStatus('当前设置桥不支持自定义素材，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    customAssetsBusy = true;
    syncCustomAssetsDisabled();
    setCustomAssetsStatus('正在恢复默认素材…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.customAssetReset(slot);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.customAssets) applyCustomAssetsFromState(res.customAssets);
          setCustomAssetsStatus('已恢复默认素材', 'ok');
        } else {
          setCustomAssetsStatus(formatAiError('恢复失败：', '恢复默认素材失败，请稍后再试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setCustomAssetsStatus(formatAiError('恢复失败：', '恢复默认素材失败，请稍后再试。', err), 'error');
      })
      .then(function () {
        customAssetsBusy = false;
        syncCustomAssetsDisabled();
      });
  }

  function handleCustomAssetResetAll() {
    if (baseDisabled || customAssetsBusy) return;
    if (!bridge || typeof bridge.customAssetResetAll !== 'function') {
      setCustomAssetsStatus('当前设置桥不支持自定义素材，请从系统托盘重新打开设置窗口。', 'warn');
      return;
    }
    customAssetsBusy = true;
    syncCustomAssetsDisabled();
    setCustomAssetsStatus('正在恢复全部默认素材…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.customAssetResetAll();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          if (res.customAssets) applyCustomAssetsFromState(res.customAssets);
          setCustomAssetsStatus('已全部恢复默认素材', 'ok');
        } else {
          setCustomAssetsStatus(formatAiError('恢复失败：', '恢复全部默认素材失败，请稍后再试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setCustomAssetsStatus(formatAiError('恢复失败：', '恢复全部默认素材失败，请稍后再试。', err), 'error');
      })
      .then(function () {
        customAssetsBusy = false;
        syncCustomAssetsDisabled();
      });
  }

  /** 自定义音频优先 new Audio(url).play()，失败/无自定义时兜底内置 Web Audio 合成音。 */
  function playCustomAudioOrFallback(slot, fallback) {
    var url = getCustomAssetUrl(slot);
    if (!url) {
      fallback(false);
      return;
    }
    try {
      var audio = new Audio(url);
      var played = audio.play();
      if (played && typeof played.then === 'function') {
        played.then(
          function () {},
          function () {
            fallback(true);
          }
        );
      } else {
        fallback(false);
      }
      return true;
    } catch (err) {
      fallback(false);
      return false;
    }
  }

  /** 用纯 Web Audio 合成短促哈气警报音（无自定义音效时兜底）。 */
  function playSynthHissChime() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (typeof Ctx !== 'function') return false;
      var ctx = new Ctx();
      try {
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          Promise.resolve(ctx.resume()).catch(function () {});
        }
      } catch (e) {
        /* ignore */
      }
      var t0 = (typeof ctx.currentTime === 'number' ? ctx.currentTime : 0) + 0.02;
      var tones = [
        { f0: 860, f1: 360, at: 0, dur: 0.11, gain: 0.15 },
        { f0: 760, f1: 240, at: 0.14, dur: 0.16, gain: 0.16 },
      ];
      var lastOsc = null;
      for (var i = 0; i < tones.length; i += 1) {
        var tone = tones[i];
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(tone.f0, t0 + tone.at);
        osc.frequency.exponentialRampToValueAtTime(tone.f1, t0 + tone.at + tone.dur);
        gain.gain.setValueAtTime(0.0001, t0 + tone.at);
        gain.gain.exponentialRampToValueAtTime(tone.gain, t0 + tone.at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.at + tone.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + tone.at);
        osc.stop(t0 + tone.at + tone.dur + 0.03);
        lastOsc = osc;
      }
      if (lastOsc) {
        lastOsc.onended = function () {
          try {
            if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close();
          } catch (e) {
            /* ignore */
          }
        };
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  function playHissPreview(useCustomStatus) {
    var report = function (msg, kind) {
      if (useCustomStatus) setCustomAssetsStatus(msg, kind);
      else setStudyGuardStatus(msg, kind);
    };
    playCustomAudioOrFallback('sound:hiss', function (fallbacked) {
      try {
        var ok = playSynthHissChime();
        if (!ok) report('当前环境不支持播放提示音。', 'warn');
        else report(fallbacked ? '自定义音频播放失败，已回退内置哈气合成音' : '已播放内置哈气合成音', 'ok');
      } catch (err) {
        report('播放哈气音效失败', 'error');
      }
    });
    if (getCustomAssetUrl('sound:hiss')) report('正在播放自定义哈气音效', 'ok');
  }

  function playAlarmPreview(useCustomStatus) {
    var report = function (msg, kind) {
      if (useCustomStatus) setCustomAssetsStatus(msg, kind);
      else setAlarmStatus(msg, kind);
    };
    var url = getCustomAssetUrl('sound:alarm');
    if (!url) {
      playSynthAlarmChime();
      if (useCustomStatus) report('已播放内置闹钟合成音', 'ok');
      return;
    }
    playCustomAudioOrFallback('sound:alarm', function (fallbacked) {
      playSynthAlarmChime();
      if (useCustomStatus) report('自定义音频播放失败，已回退内置闹钟合成音', 'warn');
    });
    report('正在播放自定义闹钟音效', 'ok');
  }

  /* ---------------- 可视化双栏记忆本 ---------------- */

  function createDefaultMemory() {
    return {
      enabled: false,
      maxChars: DEFAULT_MEMORY_MAX,
      importantNotes: [],
      recentStudyLogs: [],
      pendingCompaction: null,
      updatedAt: '',
    };
  }

  function memorySaveAvailable() {
    return !!(bridge && typeof bridge.memorySave === 'function');
  }

  function memoryDraftAvailable() {
    return !!(bridge && typeof bridge.memoryDraft === 'function');
  }

  function memoryApproveAvailable() {
    return !!(bridge && typeof bridge.memoryApprove === 'function');
  }

  function memoryCancelAvailable() {
    return !!(bridge && typeof bridge.memoryCancel === 'function');
  }

  function setMemoryStatus(text, kind) {
    if (!els.memoryStatus) return;
    els.memoryStatus.textContent = typeof text === 'string' ? text : '';
    els.memoryStatus.className = kind ? 'status memory-status is-' + kind : 'status memory-status';
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function normalizeMemoryMax(value, fallback) {
    if (typeof value === 'number' && isFinite(value) && value > 0) return Math.round(value);
    return fallback;
  }

  function normalizeMemoryItem(item) {
    if (!item || typeof item !== 'object') return null;
    var text = typeof item.text === 'string' ? item.text : '';
    var createdAt = typeof item.createdAt === 'number' || typeof item.createdAt === 'string' ? item.createdAt : '';
    return { id: typeof item.id === 'string' ? item.id : '', text: text, createdAt: createdAt };
  }

  function normalizeMemoryList(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i += 1) {
      var it = normalizeMemoryItem(list[i]);
      if (it) out.push(it);
    }
    return out;
  }

  function normalizePending(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var before = raw.before && typeof raw.before === 'object' ? raw.before : {};
    var after = raw.after && typeof raw.after === 'object' ? raw.after : {};
    return {
      createdAt: typeof raw.createdAt === 'string' || typeof raw.createdAt === 'number' ? raw.createdAt : '',
      engine: raw.engine === 'local' ? 'local' : 'ai',
      beforeChars: typeof raw.beforeChars === 'number' && isFinite(raw.beforeChars) ? raw.beforeChars : 0,
      afterChars: typeof raw.afterChars === 'number' && isFinite(raw.afterChars) ? raw.afterChars : 0,
      before: {
        importantNotes: normalizeMemoryList(before.importantNotes),
        recentStudyLogs: normalizeMemoryList(before.recentStudyLogs),
      },
      after: {
        importantNotes: normalizeMemoryList(after.importantNotes),
        recentStudyLogs: normalizeMemoryList(after.recentStudyLogs),
      },
    };
  }

  function normalizeMemory(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      enabled: !!raw.enabled,
      maxChars: normalizeMemoryMax(raw.maxChars, DEFAULT_MEMORY_MAX),
      importantNotes: normalizeMemoryList(raw.importantNotes),
      recentStudyLogs: normalizeMemoryList(raw.recentStudyLogs),
      pendingCompaction:
        raw.pendingCompaction && typeof raw.pendingCompaction === 'object'
          ? normalizePending(raw.pendingCompaction)
          : null,
      updatedAt:
        typeof raw.updatedAt === 'string' || typeof raw.updatedAt === 'number' ? raw.updatedAt : '',
    };
  }

  function normalizeMemoryStats(raw, memory) {
    var fallbackMax = memory && typeof memory.maxChars === 'number' ? memory.maxChars : memoryMaxChars;
    var st = raw && typeof raw === 'object' ? raw : null;
    var chars = st && typeof st.chars === 'number' && isFinite(st.chars) ? st.chars : 0;
    var max =
      st && typeof st.maxChars === 'number' && isFinite(st.maxChars) && st.maxChars > 0
        ? st.maxChars
        : fallbackMax;
    var remaining =
      st && typeof st.remaining === 'number' && isFinite(st.remaining)
        ? st.remaining
        : Math.max(0, max - chars);
    var percent =
      st && typeof st.percent === 'number' && isFinite(st.percent)
        ? st.percent
        : max > 0
          ? Math.min(100, Math.round((chars / max) * 100))
          : 0;
    var overLimit =
      st && typeof st.overLimit === 'boolean' ? st.overLimit : max > 0 && chars >= max;
    return { chars: chars, maxChars: max, remaining: remaining, percent: percent, overLimit: overLimit };
  }

  function computeMemoryStats(memory) {
    var chars = 0;
    var notes = memory && Array.isArray(memory.importantNotes) ? memory.importantNotes : [];
    var logs = memory && Array.isArray(memory.recentStudyLogs) ? memory.recentStudyLogs : [];
    for (var i = 0; i < notes.length; i += 1) chars += String(notes[i].text || '').length;
    for (var j = 0; j < logs.length; j += 1) chars += String(logs[j].text || '').length;
    var max = memory && typeof memory.maxChars === 'number' ? memory.maxChars : DEFAULT_MEMORY_MAX;
    return {
      chars: chars,
      maxChars: max,
      remaining: Math.max(0, max - chars),
      percent: max > 0 ? Math.min(100, Math.round((chars / max) * 100)) : 0,
      overLimit: max > 0 && chars >= max,
    };
  }

  function cloneMemoryItems(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i += 1) {
      var it = list[i];
      if (!it) continue;
      out.push({
        id: typeof it.id === 'string' ? it.id : '',
        text: typeof it.text === 'string' ? it.text : '',
        createdAt: it.createdAt || '',
      });
    }
    return out;
  }

  function syncEditableFromConfirmed() {
    var confirmed = memoryConfirmed || createDefaultMemory();
    memoryEnabled = !!confirmed.enabled;
    memoryMaxChars = normalizeMemoryMax(confirmed.maxChars, DEFAULT_MEMORY_MAX);
    memoryModel = {
      importantNotes: cloneMemoryItems(confirmed.importantNotes),
      recentStudyLogs: cloneMemoryItems(confirmed.recentStudyLogs),
    };
  }

  function syncMemoryDisabled() {
    var locked = baseDisabled || memoryBusy;
    var saveLocked = locked || !memorySaveAvailable();
    if (els.memoryEnabled) els.memoryEnabled.disabled = saveLocked;
    if (els.memoryMaxChars) els.memoryMaxChars.disabled = saveLocked;
    if (els.memoryMaxSaveBtn) els.memoryMaxSaveBtn.disabled = saveLocked;
    if (els.memoryNotesInput) els.memoryNotesInput.disabled = saveLocked;
    if (els.memoryNotesAdd) els.memoryNotesAdd.disabled = saveLocked;
    if (els.memoryLogsInput) els.memoryLogsInput.disabled = saveLocked;
    if (els.memoryLogsAdd) els.memoryLogsAdd.disabled = saveLocked;
    var containers = [els.memoryNotesList, els.memoryLogsList];
    for (var c = 0; c < containers.length; c += 1) {
      var container = containers[c];
      if (!container || !container.querySelectorAll) continue;
      var controls = container.querySelectorAll('textarea, button');
      for (var k = 0; k < controls.length; k += 1) {
        controls[k].disabled = saveLocked;
      }
    }
    if (els.memoryDraftBtn) els.memoryDraftBtn.disabled = locked || !memoryDraftAvailable();
    if (els.memoryApproveBtn) els.memoryApproveBtn.disabled = locked || !memoryApproveAvailable();
    if (els.memoryCancelBtn) els.memoryCancelBtn.disabled = locked || !memoryCancelAvailable();
  }

  function showMemorySupportNotice() {
    if (baseDisabled) return;
    if (!memorySaveAvailable()) {
      setMemoryStatus(MEMORY_UNSUPPORTED_TEXT, 'warn');
    } else if (!memoryDraftAvailable()) {
      setMemoryStatus('当前设置桥不支持生成浓缩草稿，仅可编辑记忆本。', 'warn');
    } else if (!memoryApproveAvailable() || !memoryCancelAvailable()) {
      setMemoryStatus('当前设置桥不支持审阅浓缩草稿，仅可编辑记忆本。', 'warn');
    }
  }

  function renderMemoryTop(force) {
    if (els.memoryEnabled) els.memoryEnabled.checked = !!memoryEnabled;
    if (els.memoryMaxChars && (force || document.activeElement !== els.memoryMaxChars)) {
      els.memoryMaxChars.value = String(memoryMaxChars);
    }
    if (els.memoryCount) {
      var stats = memoryStats || { chars: 0, maxChars: memoryMaxChars, overLimit: false };
      els.memoryCount.textContent = stats.chars + ' / ' + stats.maxChars + ' 字';
      var over = !!(stats.overLimit || (stats.maxChars > 0 && stats.chars >= stats.maxChars));
      if (els.memoryCount.classList) els.memoryCount.classList.toggle('is-over', over);
    }
  }

  function buildMemoryRow(kind, item, index) {
    var row = document.createElement('div');
    row.className = 'memory-item';
    var ta = document.createElement('textarea');
    ta.className = 'ai-input memory-item-input';
    ta.rows = 2;
    ta.spellcheck = false;
    ta.setAttribute('data-kind', kind);
    ta.setAttribute('data-index', String(index));
    ta.setAttribute('aria-label', (kind === 'logs' ? '短期记忆' : '重要备忘') + '第 ' + (index + 1) + ' 条');
    ta.value = typeof item.text === 'string' ? item.text : '';
    ta.addEventListener('input', handleMemoryItemInput);
    ta.addEventListener('change', handleMemoryItemEdit);
    ta.addEventListener('blur', handleMemoryItemBlur);
    row.appendChild(ta);
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'memory-item-del';
    del.setAttribute('data-kind', kind);
    del.setAttribute('data-index', String(index));
    del.title = '删除这一条并立即保存';
    del.textContent = '删除';
    del.addEventListener('click', handleMemoryItemDelete);
    row.appendChild(del);
    return row;
  }

  function renderMemoryList(container, kind, items) {
    if (!container) return;
    clearNode(container);
    if (!items.length) {
      var empty = document.createElement('p');
      empty.className = 'memory-empty';
      empty.textContent = kind === 'logs' ? '还没有短期记忆，点下面添加一条。' : '还没有备忘，点下面添加一条。';
      container.appendChild(empty);
      return;
    }
    for (var i = 0; i < items.length; i += 1) {
      container.appendChild(buildMemoryRow(kind, items[i], i));
    }
  }

  function renderMemoryLists(force) {
    var active = null;
    try {
      active = document.activeElement;
    } catch (err) {
      active = null;
    }
    var editing = false;
    if (active) {
      editing = !!(
        (els.memoryNotesList && els.memoryNotesList.contains(active)) ||
        (els.memoryLogsList && els.memoryLogsList.contains(active))
      );
    }
    if (!force && editing) return;
    if (els.memoryNotesList) renderMemoryList(els.memoryNotesList, 'notes', memoryModel.importantNotes);
    if (els.memoryLogsList) renderMemoryList(els.memoryLogsList, 'logs', memoryModel.recentStudyLogs);
  }

  function memoryTextSet(list) {
    var set = {};
    if (!Array.isArray(list)) return set;
    for (var i = 0; i < list.length; i += 1) {
      var text = String(list[i] && list[i].text != null ? list[i].text : '').trim();
      if (text) set['$' + text] = true;
    }
    return set;
  }

  function buildDraftGroup(title, beforeItems, afterItems, side) {
    var group = document.createElement('div');
    group.className = 'memory-draft-group';
    var head = document.createElement('p');
    head.className = 'memory-draft-group-title';
    head.textContent = title;
    group.appendChild(head);
    var items = side === 'before' ? beforeItems : afterItems;
    var otherSet = memoryTextSet(side === 'before' ? afterItems : beforeItems);
    var shown = 0;
    for (var i = 0; i < items.length; i += 1) {
      var text = String(items[i] && items[i].text != null ? items[i].text : '').trim();
      if (!text) continue;
      shown += 1;
      var kept = !!otherSet['$' + text];
      var row = document.createElement('div');
      row.className =
        'memory-draft-item ' +
        (side === 'before'
          ? kept
            ? 'is-old-kept'
            : 'is-old-dropped'
          : kept
            ? 'is-new-kept'
            : 'is-new-added');
      var badge = document.createElement('span');
      badge.className = 'memory-draft-badge';
      badge.textContent = side === 'before' ? '原' : '草稿';
      row.appendChild(badge);
      var body = document.createElement('span');
      body.className = 'memory-draft-text';
      body.textContent = text;
      row.appendChild(body);
      var flag = document.createElement('span');
      flag.className = 'memory-draft-flag';
      if (side === 'before') flag.textContent = kept ? '保留' : '删除';
      else flag.textContent = kept ? '保留' : '新增/合并';
      row.appendChild(flag);
      group.appendChild(row);
    }
    if (!shown) {
      var empty = document.createElement('p');
      empty.className = 'memory-draft-empty';
      empty.textContent = side === 'before' ? '（旧版这一栏为空）' : '（草稿这一栏为空）';
      group.appendChild(empty);
    }
    return group;
  }

  function renderMemoryDraftPanel() {
    var panel = els.memoryDraftPanel;
    if (!panel) return;
    var pending =
      memoryConfirmed && memoryConfirmed.pendingCompaction ? memoryConfirmed.pendingCompaction : null;
    if (!pending) {
      panel.hidden = true;
      clearNode(els.memoryDraftPreview);
      if (els.memoryDraftMeta) els.memoryDraftMeta.textContent = '';
      return;
    }
    if (els.memoryDraftMeta) {
      els.memoryDraftMeta.textContent =
        '引擎：' +
        (pending.engine === 'local' ? '本地规则精简' : 'AI 浓缩') +
        ' · 旧 ' +
        pending.beforeChars +
        ' 字 → 新 ' +
        pending.afterChars +
        ' 字';
    }
    var preview = els.memoryDraftPreview;
    if (preview) {
      clearNode(preview);
      var cols = document.createElement('div');
      cols.className = 'memory-draft-cols';

      var beforeCol = document.createElement('div');
      beforeCol.className = 'memory-draft-col is-before';
      var beforeHead = document.createElement('p');
      beforeHead.className = 'memory-draft-col-title';
      beforeHead.textContent = '旧版 · 原（浓缩前）';
      beforeCol.appendChild(beforeHead);
      beforeCol.appendChild(
        buildDraftGroup('重要备忘栏', pending.before.importantNotes, pending.after.importantNotes, 'before')
      );
      beforeCol.appendChild(
        buildDraftGroup('短期记忆栏', pending.before.recentStudyLogs, pending.after.recentStudyLogs, 'before')
      );
      cols.appendChild(beforeCol);

      var afterCol = document.createElement('div');
      afterCol.className = 'memory-draft-col is-after';
      var afterHead = document.createElement('p');
      afterHead.className = 'memory-draft-col-title';
      afterHead.textContent = '新版 · 草稿（浓缩后）';
      afterCol.appendChild(afterHead);
      afterCol.appendChild(
        buildDraftGroup('重要备忘栏', pending.before.importantNotes, pending.after.importantNotes, 'after')
      );
      afterCol.appendChild(
        buildDraftGroup('短期记忆栏', pending.before.recentStudyLogs, pending.after.recentStudyLogs, 'after')
      );
      cols.appendChild(afterCol);
      preview.appendChild(cols);
    }
    panel.hidden = false;
  }

  function renderMemoryAll(force) {
    renderMemoryTop(!!force);
    renderMemoryLists(!!force);
    renderMemoryDraftPanel();
    syncMemoryDisabled();
  }

  function applyMemoryFromState(rawMemory, rawStats) {
    var mem = rawMemory && typeof rawMemory === 'object' ? normalizeMemory(rawMemory) : null;
    if (mem) {
      memoryConfirmed = mem;
      memoryLoaded = true;
      if (latestState && typeof latestState === 'object') {
        latestState.memory = mem;
        if (rawStats && typeof rawStats === 'object') latestState.memoryStats = rawStats;
      }
    }
    if (memoryDirty || memoryBusy) return;
    if (mem) syncEditableFromConfirmed();
    memoryStats = normalizeMemoryStats(rawStats, memoryConfirmed);
    renderMemoryAll(false);
  }

  function applyMemoryResult(res) {
    if (!res || typeof res !== 'object') return;
    var mem = res.memory && typeof res.memory === 'object' ? normalizeMemory(res.memory) : null;
    if (mem && !mem.pendingCompaction && res.draft && typeof res.draft === 'object') {
      mem.pendingCompaction = normalizePending(res.draft);
    }
    if (mem) {
      memoryConfirmed = mem;
      memoryLoaded = true;
      syncEditableFromConfirmed();
      if (latestState && typeof latestState === 'object') latestState.memory = mem;
    }
    var stats = res.memoryStats && typeof res.memoryStats === 'object' ? res.memoryStats : null;
    if (stats) {
      memoryStats = normalizeMemoryStats(stats, memoryConfirmed);
      if (latestState && typeof latestState === 'object') latestState.memoryStats = stats;
    } else if (mem) {
      memoryStats = computeMemoryStats(memoryConfirmed);
    }
    memoryDirty = false;
    renderMemoryAll(true);
  }

  function revertMemoryFromConfirmed() {
    syncEditableFromConfirmed();
    memoryDirty = false;
    renderMemoryAll(true);
  }

  function buildMemoryPayload() {
    return {
      enabled: !!memoryEnabled,
      maxChars: memoryMaxChars,
      importantNotes: collectMemoryItems(memoryModel.importantNotes),
      recentStudyLogs: collectMemoryItems(memoryModel.recentStudyLogs),
    };
  }

  function collectMemoryItems(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      var text = typeof item.text === 'string' ? item.text.trim() : '';
      if (!text) continue;
      var entry = { text: text };
      if (typeof item.id === 'string' && item.id) entry.id = item.id;
      out.push(entry);
    }
    return out;
  }

  function submitMemorySave(pendingText, okText, onFail) {
    if (baseDisabled || memoryBusy) return;
    if (!memorySaveAvailable()) {
      setMemoryStatus(MEMORY_UNSUPPORTED_TEXT, 'warn');
      syncMemoryDisabled();
      return;
    }
    var payload = buildMemoryPayload();
    memoryBusy = true;
    memoryDirty = true;
    syncMemoryDisabled();
    setMemoryStatus(pendingText || '正在保存记忆本…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.memorySave(payload);
      })
      .then(function (res) {
        if (res && res.ok === true) {
          applyMemoryResult(res);
          if (res.persisted === false) {
            setMemoryStatus('已应用，但写入 memory.json 失败，重启后可能丢失', 'warn');
          } else {
            setMemoryStatus(typeof okText === 'string' && okText ? okText : '记忆本已保存', 'ok');
          }
        } else {
          revertMemoryFromConfirmed();
          if (typeof onFail === 'function') {
            try {
              onFail();
            } catch (err) {
              /* 忽略回调异常 */
            }
          }
          setMemoryStatus(formatAiError('保存失败：', '保存记忆本失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        revertMemoryFromConfirmed();
        if (typeof onFail === 'function') {
          try {
            onFail();
          } catch (inner) {
            /* 忽略回调异常 */
          }
        }
        setMemoryStatus(formatAiError('保存失败：', '保存记忆本失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        memoryBusy = false;
        syncMemoryDisabled();
      });
  }

  function handleMemoryToggle() {
    if (baseDisabled || memoryBusy) {
      if (els.memoryEnabled) els.memoryEnabled.checked = !!memoryEnabled;
      return;
    }
    var next = !!(els.memoryEnabled && els.memoryEnabled.checked);
    if (next === memoryEnabled) return;
    memoryEnabled = next;
    memoryDirty = true;
    submitMemorySave('正在保存记忆本…', next ? '长期记忆已开启，记忆本已保存' : '长期记忆已关闭，记忆本已保存');
  }

  function handleMemoryMaxInput() {
    if (baseDisabled || memoryBusy) return;
    memoryDirty = true;
    setMemoryStatus('', '');
  }

  function commitMemoryMax() {
    if (baseDisabled || memoryBusy) {
      if (els.memoryMaxChars) els.memoryMaxChars.value = String(memoryMaxChars);
      return;
    }
    var raw = els.memoryMaxChars ? String(els.memoryMaxChars.value || '').trim() : '';
    var num = raw ? Number(raw) : NaN;
    if (!raw || !isFinite(num)) {
      if (els.memoryMaxChars) els.memoryMaxChars.value = String(memoryMaxChars);
      memoryDirty = false;
      setMemoryStatus('警戒线需为 ' + MEMORY_MAX_MIN + ' ~ ' + MEMORY_MAX_MAX + ' 之间的数字。', 'warn');
      return;
    }
    var parsed = Math.round(num);
    var clamped = Math.min(MEMORY_MAX_MAX, Math.max(MEMORY_MAX_MIN, parsed));
    if (els.memoryMaxChars) els.memoryMaxChars.value = String(clamped);
    if (clamped === memoryMaxChars) {
      memoryDirty = false;
      return;
    }
    memoryMaxChars = clamped;
    memoryDirty = true;
    var okText =
      '警戒线已保存：' +
      clamped +
      ' 字' +
      (parsed !== clamped ? '（已自动调整到 ' + MEMORY_MAX_MIN + '~' + MEMORY_MAX_MAX + ' 范围内）' : '');
    submitMemorySave('正在保存警戒线…', okText);
  }

  function handleMemoryAdd(kind) {
    if (baseDisabled || memoryBusy) return;
    var input = kind === 'logs' ? els.memoryLogsInput : els.memoryNotesInput;
    if (!input) return;
    var text = String(input.value || '').trim();
    if (!text) {
      setMemoryStatus('内容不能为空，请先输入再添加。', 'warn');
      try {
        input.focus();
      } catch (err) {
        /* 忽略聚焦失败 */
      }
      return;
    }
    var list = kind === 'logs' ? memoryModel.recentStudyLogs : memoryModel.importantNotes;
    list.push({ id: '', text: text, createdAt: '' });
    input.value = '';
    memoryDirty = true;
    submitMemorySave(
      '正在保存记忆本…',
      kind === 'logs' ? '已添加到短期记忆并保存' : '已添加到重要备忘并保存',
      function () {
        if (!String(input.value || '').trim()) input.value = text;
      }
    );
  }

  function handleMemoryItemInput() {
    if (baseDisabled || memoryBusy) return;
    memoryDirty = true;
    setMemoryStatus('', '');
  }

  function handleMemoryItemBlur() {
    if (baseDisabled || memoryBusy) return;
    // 输入后又被改回原样时 change 不会触发，这里清理 dirty，避免后续刷新无法回填
    memoryDirty = false;
  }

  function handleMemoryMaxBlur() {
    if (baseDisabled || memoryBusy) return;
    if (!memoryDirty) return;
    commitMemoryMax();
  }

  function handleMemoryItemEdit(event) {
    if (baseDisabled || memoryBusy) return;
    var target = event && event.target ? event.target : null;
    if (!target) return;
    var kind = target.getAttribute('data-kind');
    var index = Number(target.getAttribute('data-index'));
    var list = kind === 'logs' ? memoryModel.recentStudyLogs : memoryModel.importantNotes;
    if (!isFinite(index) || index < 0 || index >= list.length) return;
    var prev = typeof list[index].text === 'string' ? list[index].text : '';
    var next = String(target.value || '').trim();
    if (next === prev.trim()) {
      target.value = prev;
      memoryDirty = false;
      return;
    }
    list[index].text = next;
    memoryDirty = true;
    submitMemorySave('正在保存记忆本…', next ? '已更新记忆条目并保存' : '已移除空白条目并保存');
  }

  function handleMemoryItemDelete(event) {
    if (baseDisabled || memoryBusy) return;
    var target = event && event.target ? event.target : null;
    if (!target) return;
    var kind = target.getAttribute('data-kind');
    var index = Number(target.getAttribute('data-index'));
    var list = kind === 'logs' ? memoryModel.recentStudyLogs : memoryModel.importantNotes;
    if (!isFinite(index) || index < 0 || index >= list.length) return;
    list.splice(index, 1);
    memoryDirty = true;
    submitMemorySave('正在保存记忆本…', '已删除该条并保存');
  }

  function handleMemoryDraft() {
    if (baseDisabled || memoryBusy) return;
    if (!memoryDraftAvailable()) {
      setMemoryStatus('当前设置桥不支持生成浓缩草稿，请从系统托盘重新打开设置窗口。', 'warn');
      syncMemoryDisabled();
      return;
    }
    memoryBusy = true;
    syncMemoryDisabled();
    setMemoryStatus('正在浓缩旧记忆，请稍候（最长约 30 秒）…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.memoryDraft();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          applyMemoryResult(res);
          var hasPending = !!(memoryConfirmed && memoryConfirmed.pendingCompaction);
          if (res.persisted === false) {
            setMemoryStatus('草稿已生成，但写入 memory.json 失败；请在下方审阅后决定是否替换', 'warn');
          } else {
            setMemoryStatus(
              hasPending
                ? '草稿已生成，请在下方审阅后决定是否替换'
                : '草稿已生成，但未返回待审阅内容，请稍后重试',
              hasPending ? 'ok' : 'warn'
            );
          }
        } else {
          var msg = aiRawError(res);
          setMemoryStatus(msg || '生成浓缩草稿失败，请稍后重试。', 'error');
        }
        return res;
      })
      .catch(function (err) {
        var msg = aiRawError(err);
        setMemoryStatus(msg || '生成浓缩草稿失败，请稍后重试。', 'error');
      })
      .then(function () {
        memoryBusy = false;
        syncMemoryDisabled();
      });
  }

  function handleMemoryApprove() {
    if (baseDisabled || memoryBusy) return;
    if (!memoryApproveAvailable()) {
      setMemoryStatus('当前设置桥不支持批准草稿，请从系统托盘重新打开设置窗口。', 'warn');
      syncMemoryDisabled();
      return;
    }
    memoryBusy = true;
    syncMemoryDisabled();
    setMemoryStatus('正在替换为浓缩后的记忆…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.memoryApprove();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var hadMemory = !!(res.memory && typeof res.memory === 'object');
          applyMemoryResult(res);
          if (!hadMemory && memoryConfirmed) {
            memoryConfirmed.pendingCompaction = null;
            renderMemoryAll(true);
          }
          if (res.persisted === false) {
            setMemoryStatus('已替换为新版记忆，但写入 memory.json 失败', 'warn');
          } else {
            setMemoryStatus('已替换为新版记忆并保存', 'ok');
          }
        } else {
          setMemoryStatus(formatAiError('批准失败：', '批准替换失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setMemoryStatus(formatAiError('批准失败：', '批准替换失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        memoryBusy = false;
        syncMemoryDisabled();
      });
  }

  function handleMemoryCancel() {
    if (baseDisabled || memoryBusy) return;
    if (!memoryCancelAvailable()) {
      setMemoryStatus('当前设置桥不支持取消草稿，请从系统托盘重新打开设置窗口。', 'warn');
      syncMemoryDisabled();
      return;
    }
    memoryBusy = true;
    syncMemoryDisabled();
    setMemoryStatus('正在取消草稿…', 'pending');
    Promise.resolve()
      .then(function () {
        return bridge.memoryCancel();
      })
      .then(function (res) {
        if (res && res.ok === true) {
          var hadMemory = !!(res.memory && typeof res.memory === 'object');
          applyMemoryResult(res);
          if (!hadMemory && memoryConfirmed) {
            memoryConfirmed.pendingCompaction = null;
            renderMemoryAll(true);
          }
          if (res.persisted === false) {
            setMemoryStatus('已取消草稿，但写入 memory.json 失败', 'warn');
          } else {
            setMemoryStatus('已取消草稿，原记忆保留不变', 'ok');
          }
        } else {
          setMemoryStatus(formatAiError('取消失败：', '取消草稿失败，请稍后重试。', res), 'error');
        }
        return res;
      })
      .catch(function (err) {
        setMemoryStatus(formatAiError('取消失败：', '取消草稿失败，请稍后重试。', err), 'error');
      })
      .then(function () {
        memoryBusy = false;
        syncMemoryDisabled();
      });
  }

  function bindEvents() {
    if (els.toggleAlwaysOnTop) {
      els.toggleAlwaysOnTop.addEventListener('change', function () {
        handleToggle('alwaysOnTop', els.toggleAlwaysOnTop);
      });
    }
    if (els.toggleStudyMode) {
      els.toggleStudyMode.addEventListener('change', function () {
        handleToggle('studyMode', els.toggleStudyMode);
      });
    }
    if (els.btnClose) {
      els.btnClose.addEventListener('click', handleClose);
    }
    if (els.sizePresets && els.sizePresets.length) {
      els.sizePresets.forEach(function (btn) {
        btn.addEventListener('click', function () {
          requestScale(Number(btn.getAttribute('data-scale')), true);
        });
      });
    }
    if (els.petScaleRange) {
      els.petScaleRange.addEventListener('input', function () {
        requestScale(Number(els.petScaleRange.value) / 100, false);
      });
      els.petScaleRange.addEventListener('change', function () {
        requestScale(Number(els.petScaleRange.value) / 100, true);
      });
    }
    // AI 大脑配置：任意编辑只标记 dirty，不自动保存；仅「保存配置」落盘
    if (els.aiPreset) {
      els.aiPreset.addEventListener('change', handleAiPresetChange);
    }
    if (els.aiVisionSeparate) {
      els.aiVisionSeparate.addEventListener('change', handleAiVisionToggle);
    }
    if (els.aiReasoningEffort) {
      // 思考速度只标记 dirty，不自动保存；切换服务预设时不重置
      els.aiReasoningEffort.addEventListener('change', markAiEdited);
    }
    [
      els.aiBaseUrl,
      els.aiApiKey,
      els.aiChatModel,
      els.aiVisionBaseUrl,
      els.aiVisionApiKey,
      els.aiVisionModel,
    ].forEach(function (input) {
      if (!input) return;
      input.addEventListener('input', markAiEdited);
    });
    bindAiKeyToggle(els.aiApiKeyToggle, els.aiApiKey, 'API Key');
    bindAiKeyToggle(els.aiVisionApiKeyToggle, els.aiVisionApiKey, '识图 API Key');
    if (els.aiTestBtn) els.aiTestBtn.addEventListener('click', handleAiTest);
    if (els.aiSaveBtn) els.aiSaveBtn.addEventListener('click', handleAiSave);
    if (els.aiFetchModelsBtn) els.aiFetchModelsBtn.addEventListener('click', handleAiFetchModels);
    // AI 配置方案管理
    if (els.aiProfileSelect) els.aiProfileSelect.addEventListener('change', handleAiProfileSwitch);
    if (els.aiProfileName) els.aiProfileName.addEventListener('input', markAiEdited);
    if (els.aiProfileNewBtn) els.aiProfileNewBtn.addEventListener('click', handleAiProfileNew);
    if (els.aiProfileSaveBtn) els.aiProfileSaveBtn.addEventListener('click', handleAiSave);
    if (els.aiProfileDeleteBtn) els.aiProfileDeleteBtn.addEventListener('click', handleAiProfileDelete);

    // 人设与系统提示词：输入只标记 dirty，点击「保存人设」才提交
    if (els.personaText) els.personaText.addEventListener('input', handlePersonaInput);
    if (els.personaSaveBtn) els.personaSaveBtn.addEventListener('click', handlePersonaSave);
    if (els.personaResetBtn) els.personaResetBtn.addEventListener('click', handlePersonaReset);

    // 可视化双栏记忆本
    if (els.memoryEnabled) els.memoryEnabled.addEventListener('change', handleMemoryToggle);
    if (els.memoryMaxChars) {
      els.memoryMaxChars.addEventListener('input', handleMemoryMaxInput);
      els.memoryMaxChars.addEventListener('change', commitMemoryMax);
      els.memoryMaxChars.addEventListener('blur', handleMemoryMaxBlur);
    }
    if (els.memoryMaxSaveBtn) els.memoryMaxSaveBtn.addEventListener('click', commitMemoryMax);
    if (els.memoryNotesInput) {
      els.memoryNotesInput.addEventListener('keydown', function (event) {
        if (event && event.key === 'Enter') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          handleMemoryAdd('notes');
        }
      });
    }
    if (els.memoryLogsInput) {
      els.memoryLogsInput.addEventListener('keydown', function (event) {
        if (event && event.key === 'Enter') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          handleMemoryAdd('logs');
        }
      });
    }
    if (els.memoryNotesAdd) {
      els.memoryNotesAdd.addEventListener('click', function () {
        handleMemoryAdd('notes');
      });
    }
    if (els.memoryLogsAdd) {
      els.memoryLogsAdd.addEventListener('click', function () {
        handleMemoryAdd('logs');
      });
    }
    if (els.memoryDraftBtn) els.memoryDraftBtn.addEventListener('click', handleMemoryDraft);
    if (els.memoryApproveBtn) els.memoryApproveBtn.addEventListener('click', handleMemoryApprove);
    if (els.memoryCancelBtn) els.memoryCancelBtn.addEventListener('click', handleMemoryCancel);

    // 口语闹钟管理（Task 3.1）
    if (els.toggleAlarmSound) els.toggleAlarmSound.addEventListener('change', handleAlarmSoundToggle);
    if (els.alarmManageList) els.alarmManageList.addEventListener('click', handleAlarmListClick);
    if (els.alarmTestBtn) els.alarmTestBtn.addEventListener('click', playAlarmTestChime);

    // 防摸鱼监督配置（Task 3.2）
    if (els.sgSaveBtn) els.sgSaveBtn.addEventListener('click', handleStudyGuardSave);
    [
      els.sgModeBlacklist,
      els.sgModeWhitelist,
      els.sgTriggerSeconds,
      els.sgRecheckSeconds,
      els.sgHissSound,
    ].forEach(function (input) {
      if (!input) return;
      input.addEventListener('change', markStudyGuardDirty);
      if (input.type === 'number') input.addEventListener('input', markStudyGuardDirty);
    });
    [els.sgBlacklist, els.sgExempt, els.sgWhitelist].forEach(function (textarea) {
      if (textarea) textarea.addEventListener('input', markStudyGuardDirty);
    });

    // 学习计划设置（Task 3.3）
    if (els.spSaveBtn) els.spSaveBtn.addEventListener('click', handleStudyPlanSave);
    if (els.spRefreshBtn) els.spRefreshBtn.addEventListener('click', refreshStudyPlan);
    if (els.spClearBtn) els.spClearBtn.addEventListener('click', handleStudyPlanClear);
    if (els.spTaskList) els.spTaskList.addEventListener('click', handleStudyPlanListClick);
    // Task 5.2：撤销 / 手动添加 / AI 提取 / 成就档案 / 免打扰
    if (els.spUndoBtn) els.spUndoBtn.addEventListener('click', handleStudyPlanUndo);
    if (els.spAddBtn) els.spAddBtn.addEventListener('click', handleStudyPlanAdd);
    if (els.spAddTitle) {
      els.spAddTitle.addEventListener('keydown', function (event) {
        if (event && event.key === 'Enter') {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          handleStudyPlanAdd();
        }
      });
    }
    if (els.spExtractBtn) els.spExtractBtn.addEventListener('click', handleStudyPlanExtract);
    if (els.spExtractFileBtn) els.spExtractFileBtn.addEventListener('click', handleStudyPlanExtractFile);
    if (els.spExtractMemoryBtn) els.spExtractMemoryBtn.addEventListener('click', handleStudyPlanExtractMemory);
    if (els.spArchiveList) els.spArchiveList.addEventListener('click', handleStudyArchiveListClick);
    if (els.spArchiveClearBtn) els.spArchiveClearBtn.addEventListener('click', handleStudyArchiveClear);
    if (els.dndStartBtn) {
      els.dndStartBtn.addEventListener('click', function () {
        handleDndStart();
      });
    }
    if (els.dndStopBtn) els.dndStopBtn.addEventListener('click', handleDndStop);
    if (els.transferExportPresetsBtn) {
      els.transferExportPresetsBtn.addEventListener('click', function () {
        handleDataExport('presets');
      });
    }
    if (els.transferExportFullBtn) {
      els.transferExportFullBtn.addEventListener('click', function () {
        handleDataExport('full');
      });
    }
    if (els.transferImportBtn) {
      els.transferImportBtn.addEventListener('click', handleDataImport);
    }
    if (els.dndQuickBtns && els.dndQuickBtns.length) {
      els.dndQuickBtns.forEach(function (btn) {
        btn.addEventListener('click', function () {
          handleDndStart(btn.getAttribute('data-dnd-hours'));
        });
      });
    }
    if (bridge && typeof bridge.onStateChanged === 'function') {
      try {
        bridge.onStateChanged(function () {
          if (bridgeReady()) refresh(true);
        });
      } catch (err) {
        /* ignore */
      }
    }

    // 学习专属文件夹（Task 3.3）
    if (els.sfSaveBtn) els.sfSaveBtn.addEventListener('click', handleStudyFolderSave);
    if (els.sfChooseBtn) els.sfChooseBtn.addEventListener('click', handleStudyFolderChoose);
    if (els.sfEnabled) {
      els.sfEnabled.addEventListener('change', function () {
        setStudyFolderStatus(
          els.sfEnabled.checked ? '已勾选启用，记得点「保存开关」生效哦。' : '已取消勾选，记得点「保存开关」生效哦。',
          'warn'
        );
      });
    }

    // Task 5.1：顶部 5 标签页切换 / 键盘左右方向键切换
    if (els.tabsButtons && els.tabsButtons.length) {
      els.tabsButtons.forEach(function (btn) {
        btn.addEventListener('click', function () {
          activateTab(btn.getAttribute('data-tab'), { persist: true });
        });
        btn.addEventListener('keydown', handleTabKeydown);
      });
    }

    // Task 5.1：双人设导入 / 主人设定保存与清空
    if (els.personaImportBtn) {
      els.personaImportBtn.addEventListener('click', function () {
        handlePersonaImport('persona');
      });
    }
    if (els.userPersonaText) els.userPersonaText.addEventListener('input', handleUserPersonaInput);
    if (els.userPersonaImportBtn) {
      els.userPersonaImportBtn.addEventListener('click', function () {
        handlePersonaImport('userPersona');
      });
    }
    if (els.userPersonaSaveBtn) els.userPersonaSaveBtn.addEventListener('click', handleUserPersonaSave);
    if (els.userPersonaResetBtn) els.userPersonaResetBtn.addEventListener('click', handleUserPersonaReset);

    // Task 5.1：个性化素材定制（6 态立绘 / 头像 / 音效）
    if (els.customAssetChooseBtns && els.customAssetChooseBtns.length) {
      els.customAssetChooseBtns.forEach(function (btn) {
        btn.addEventListener('click', function () {
          handleCustomAssetChoose(btn.getAttribute('data-slot'));
        });
      });
    }
    if (els.customAssetResetBtns && els.customAssetResetBtns.length) {
      els.customAssetResetBtns.forEach(function (btn) {
        btn.addEventListener('click', function () {
          handleCustomAssetReset(btn.getAttribute('data-slot'));
        });
      });
    }
    if (els.customResetAllBtn) els.customResetAllBtn.addEventListener('click', handleCustomAssetResetAll);
    if (els.customHissPreviewBtn) {
      els.customHissPreviewBtn.addEventListener('click', function () {
        playHissPreview(true);
      });
    }
    if (els.customAlarmPreviewBtn) {
      els.customAlarmPreviewBtn.addEventListener('click', function () {
        playAlarmPreview(true);
      });
    }
    if (els.sgHissPreviewBtn) {
      els.sgHissPreviewBtn.addEventListener('click', function () {
        playHissPreview(false);
      });
    }
    if (els.alarmSoundPreviewBtn) {
      els.alarmSoundPreviewBtn.addEventListener('click', function () {
        playAlarmPreview(false);
      });
    }

    // 窗口重新获得焦点时重新拉取状态，保证托盘侧修改能及时回显
    window.addEventListener('focus', function () {
      if (bridgeReady()) refresh(true);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && bridgeReady()) refresh(true);
    });
    window.addEventListener('unhandledrejection', function (event) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      setStatus('遇到一点小问题，请再试一次。', 'error');
    });
  }

  function init() {
    collectElements();
    renderMemoryAll(true);
    updatePersonaCount();
    restoreActiveTab();
    refreshCustomAssetUi();
    if (!bridgeReady()) {
      baseDisabled = true;
      if (els.warning) els.warning.hidden = false;
      syncDisabled();
      setCustomAssetsStatus('未连接到桌宠主进程，自定义素材暂时不可修改。', 'warn');
      setUserPersonaStatus('未连接到桌宠主进程，主人设定暂时不可修改。', 'warn');
      setStatus('未连接到桌宠主进程，设置暂时不可修改。', 'warn');
      setAiStatus('未连接到桌宠主进程，AI 配置暂时不可修改。', 'warn');
      setPersonaStatus('未连接到桌宠主进程，人设暂时不可修改。', 'warn');
      setMemoryStatus('未连接到桌宠主进程，记忆本暂时不可修改。', 'warn');
      setAlarmStatus('未连接到桌宠主进程，口语闹钟暂时不可修改。', 'warn');
      setStudyGuardStatus('未连接到桌宠主进程，防摸鱼配置暂时不可修改。', 'warn');
      setStudyPlanStatus('未连接到桌宠主进程，学习计划设置暂时不可修改。', 'warn');
      setDndStatus('未连接到桌宠主进程，免打扰模式暂时不可修改。', 'warn');
      setStudyFolderStatus('未连接到桌宠主进程，学习专属文件夹暂时不可修改。', 'warn');
      setTransferStatus('未连接到桌宠主进程，导入导出功能暂时不可用。', 'warn');
      syncTransferDisabled();
      return;
    }
    renderScale(SCALE_DEFAULT);
    renderAlarms();
    bindEvents();
    syncDisabled();
    syncAlarmDisabled();
    syncStudyGuardDisabled();
    syncStudyPlanDisabled();
    syncTransferDisabled();
    renderStudyArchive(studyArchiveState);
    renderDnd(dndState);
    syncStudyFolderDisabled();
    showAiSupportNotice();
    showPersonaSupportNotice();
    showMemorySupportNotice();
    refresh(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
