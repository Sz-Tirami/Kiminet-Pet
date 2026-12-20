'use strict';

/**
 * Hakimi 桌宠 · AI 模型配置存储（纯 Node，可脱离 Electron 单测）
 *
 * - AI 配置统一落盘 `data/ai-config.json`，与 `config/default-settings.json` 完全隔离（绝不改写默认配置）
 * - 原子写入：先写 `.tmp` 再 rename；失败时清理 `.tmp` 并回退为直接写入（warn）；任何异常都不向上抛
 * - 文件缺失：静默返回默认配置，不创建文件、不告警
 * - JSON 损坏 / 顶层非对象：warn 并忽略（不覆盖原文件），回落默认配置
 * - 只输出归一化后的固定字段；任何日志绝不包含 apiKey / visionApiKey 明文
 * - 预设 5 套：deepseek / gemini / siliconflow / custom / local（local 允许空 API Key）
 * - Task 2.2-polish2：支持多套配置方案（profiles + activeProfileId），旧版单配置自动升级为第 1 套方案；
 *   `getConfig()` 仍返回当前启用方案的扁平配置对象，旧调用方零破坏；落盘记录同时保留当前方案的扁平字段，
 *   旧版读取逻辑也能继续工作。
 */

const fs = require('fs');
const path = require('path');

const AI_CONFIG_FILE_NAME = 'ai-config.json';
const AI_CONFIG_SCHEMA_VERSION = 2;
const DEFAULT_PRESET_ID = 'deepseek';
const DEFAULT_REASONING_EFFORT = 'low';
const REASONING_EFFORT_VALUES = Object.freeze(['low', 'medium', 'high', 'default']);
const PROFILE_NAME_MAX_LENGTH = 40;
const DEFAULT_PROFILE_NAME = '默认方案';

/**
 * 一键预设（深冻结）：仅描述推荐连接参数，不包含任何内置密钥。
 * - allowEmptyKey: 该预设是否允许不填 API Key（本地模型端口）
 * - hint: 给设置界面的简短中文说明
 */
const AI_PRESETS = Object.freeze([
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    allowEmptyKey: false,
    hint: '前往 platform.deepseek.com 申请 API Key，常用模型 deepseek-chat',
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Gemini（OpenAI 兼容）',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-3.5-flash',
    allowEmptyKey: false,
    hint: '前往 Google AI Studio 申请 Gemini API Key，使用官方 OpenAI 兼容端点',
  }),
  Object.freeze({
    id: 'siliconflow',
    label: '硅基流动（SiliconFlow）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    allowEmptyKey: false,
    hint: '前往 cloud.siliconflow.cn 注册并创建 API Key，模型名可在控制台复制',
  }),
  Object.freeze({
    id: 'custom',
    label: '通用中转站（OpenAI 兼容）',
    baseUrl: '',
    defaultModel: '',
    allowEmptyKey: false,
    hint: 'Base URL 与模型名由用户自填，接口需兼容 OpenAI 的 /chat/completions',
  }),
  Object.freeze({
    id: 'local',
    label: '本地模型端口（Ollama / 本地代理）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    allowEmptyKey: true,
    hint: '本地模型免填 API Key，Base URL 填本机端口（Ollama 默认 http://127.0.0.1:11434/v1）',
  }),
]);

/** 字符串字段长度上限（归一化时 trim 后截断）。 */
const FIELD_LIMITS = Object.freeze({
  baseUrl: 500,
  apiKey: 500,
  chatModel: 120,
  visionBaseUrl: 500,
  visionApiKey: 500,
  visionModel: 120,
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 按 id 查找预设；找不到返回 undefined。
 * @param {*} id
 * @returns {object|undefined}
 */
function getPreset(id) {
  if (typeof id !== 'string') return undefined;
  const key = id.trim();
  if (!key) return undefined;
  for (const preset of AI_PRESETS) {
    if (preset.id === key) return preset;
  }
  return undefined;
}

/**
 * 归一化「思考速度」档位：
 * - 'low'：快速响应（默认，附加 reasoning_effort: 'low'）
 * - 'medium'：均衡（附加 reasoning_effort: 'medium'）
 * - 'default'：模型默认（不显式指定；谷歌官方接口仍兜底附加 low）
 * 其余非法/缺失值一律回落默认 'low'。
 * @param {*} value
 * @returns {'low'|'medium'|'default'}
 */
function normalizeReasoningEffort(value) {
  if (typeof value !== 'string') return DEFAULT_REASONING_EFFORT;
  const v = value.trim().toLowerCase();
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  if (v === 'default' || v === 'none' || v === 'off' || v === '') return 'default';
  return DEFAULT_REASONING_EFFORT;
}

/** 默认配置：deepseek 预设 + 其推荐 baseUrl / chatModel，其余字段为空。 */
function defaultAiConfig() {
  const preset = getPreset(DEFAULT_PRESET_ID);
  return {
    version: 1,
    presetId: DEFAULT_PRESET_ID,
    baseUrl: preset ? preset.baseUrl : '',
    apiKey: '',
    chatModel: preset ? preset.defaultModel : '',
    visionSeparate: false,
    visionBaseUrl: '',
    visionApiKey: '',
    visionModel: '',
    reasoningEffort: DEFAULT_REASONING_EFFORT,
  };
}

function hasProvided(raw, key) {
  return Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined;
}

/**
 * 将任意输入归一化为固定结构的 AI 配置副本（永不抛异常）：
 * `{ version, presetId, baseUrl, apiKey, chatModel, visionSeparate, visionBaseUrl, visionApiKey, visionModel, reasoningEffort }`
 *
 * 规则：
 * - 非对象输入 → 默认配置（deepseek 及其推荐 baseUrl / chatModel）
 * - presetId 非字符串/未知 → 回退 deepseek；若调用方自带合法 baseUrl / chatModel 则保留
 * - 字符串字段 trim 并限长；非字符串（非法类型）回落 ''；visionSeparate 仅接受 true
 * - 字段“完全未提供”时才回落预设推荐值；显式传空字符串代表用户刻意清空
 */
function normalizeAiConfig(raw) {
  if (!isPlainObject(raw)) return defaultAiConfig();

  const rawPresetId = typeof raw.presetId === 'string' ? raw.presetId.trim() : '';
  const matched = rawPresetId ? getPreset(rawPresetId) : undefined;
  const presetId = matched ? matched.id : DEFAULT_PRESET_ID;
  const preset = matched || getPreset(DEFAULT_PRESET_ID);

  const readString = (key, fallbackWhenMissing) => {
    if (!hasProvided(raw, key)) return fallbackWhenMissing;
    if (typeof raw[key] !== 'string') return '';
    return raw[key].trim().slice(0, FIELD_LIMITS[key]);
  };

  return {
    version: 1,
    presetId,
    baseUrl: readString('baseUrl', preset ? preset.baseUrl : ''),
    apiKey: readString('apiKey', ''),
    chatModel: readString('chatModel', preset ? preset.defaultModel : ''),
    visionSeparate: raw.visionSeparate === true,
    visionBaseUrl: readString('visionBaseUrl', ''),
    visionApiKey: readString('visionApiKey', ''),
    visionModel: readString('visionModel', ''),
    reasoningEffort: hasProvided(raw, 'reasoningEffort')
      ? normalizeReasoningEffort(raw.reasoningEffort)
      : DEFAULT_REASONING_EFFORT,
  };
}

/** 归一化方案备注名：trim + 限长；空则回落 fallback。 */
function normalizeProfileName(value, fallback) {
  if (typeof value === 'string') {
    const trimmed = value.trim().slice(0, PROFILE_NAME_MAX_LENGTH);
    if (trimmed) return trimmed;
  }
  return fallback;
}

/** 预设推荐的中文方案名（用于旧配置升级 / 空名称兜底）。 */
function suggestedProfileName(presetId) {
  const preset = getPreset(presetId);
  if (preset && typeof preset.label === 'string' && preset.label.trim()) return preset.label.trim();
  return DEFAULT_PROFILE_NAME;
}

/**
 * 将磁盘读到的任意对象归一化为方案集合：
 * - 新版 `{ profiles: [...], activeProfileId }`：逐项归一化，重复/缺失 id 自动补全，activeProfileId 非法则回落第 1 套
 * - 旧版扁平单配置（含缺字段文件）：自动升级为第 1 套方案（以预设名作备注名）
 * 返回 `{ activeProfileId, profiles: [{ id, name, ...config }] }`。
 * @param {*} raw
 * @returns {{activeProfileId: string, profiles: object[]}}
 */
function normalizeProfilesState(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const profiles = [];
  const usedIds = new Set();

  function allocId(preferred, index) {
    let base = typeof preferred === 'string' && preferred.trim() ? preferred.trim().slice(0, 64) : '';
    if (!base) base = `profile-${index}`;
    let id = base;
    let suffix = 1;
    while (usedIds.has(id)) {
      id = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
    return id;
  }

  if (Array.isArray(source.profiles) && source.profiles.length) {
    for (const item of source.profiles) {
      if (!isPlainObject(item)) continue;
      const config = normalizeAiConfig(item);
      const id = allocId(item.id, profiles.length + 1);
      const fallbackName =
        profiles.length === 0 ? suggestedProfileName(config.presetId) : `方案 ${profiles.length + 1}`;
      const name = normalizeProfileName(item.name, fallbackName);
      profiles.push(Object.assign({ id, name }, config));
    }
  }

  if (!profiles.length) {
    const config = normalizeAiConfig(source);
    const id = allocId('profile-1', 1);
    const name = normalizeProfileName(source.name, suggestedProfileName(config.presetId));
    profiles.push(Object.assign({ id, name }, config));
  }

  let activeProfileId = typeof source.activeProfileId === 'string' ? source.activeProfileId.trim() : '';
  if (!profiles.some((p) => p.id === activeProfileId)) activeProfileId = profiles[0].id;

  return { activeProfileId, profiles };
}

/** 从方案对象中提取纯扁平 AI 配置（去掉 id/name 等方案元信息）。 */
function extractProfileConfig(profile) {
  return normalizeAiConfig(profile);
}

/**
 * 创建 AI 配置存储（支持多套配置方案）。
 * @param {{dataDir?: string, warn?: (message: string) => void, now?: (() => Date|string|number|Date)}} [options]
 * @returns {{
 *   paths: {dataDir: string, configPath: string},
 *   getConfig: Function,
 *   loadConfig: Function,
 *   saveConfig: Function,
 *   getPreset: Function,
 *   getProfilesState: Function,
 *   switchProfile: Function,
 *   createProfile: Function,
 *   deleteProfile: Function
 * }}
 */
function createAiConfigStore(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir = path.resolve(
    typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? opts.dataDir.trim()
      : path.join(__dirname, '..', '..', 'data')
  );
  const configPath = path.join(dataDir, AI_CONFIG_FILE_NAME);
  const paths = Object.freeze({ dataDir, configPath });
  const warn = typeof opts.warn === 'function' ? opts.warn : (message) => console.warn(message);
  const nowOption = opts.now;

  function logWarn(message) {
    try {
      warn(message);
    } catch (err) {
      // 日志回调自身异常不影响主流程
    }
  }

  function isoNow() {
    try {
      let value;
      if (typeof nowOption === 'function') value = nowOption();
      else if (nowOption instanceof Date) value = nowOption;
      else value = new Date();
      if (value instanceof Date) {
        if (!Number.isNaN(value.getTime())) return value.toISOString();
      } else if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
        return new Date(value).toISOString();
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        return new Date(value).toISOString();
      }
    } catch (err) {
      // 回落到当前时间
    }
    return new Date().toISOString();
  }

  // 内存状态：{ activeProfileId, profiles: [{ id, name, ...config }] }
  let profilesState = null;

  function ensureLoaded() {
    if (!profilesState) loadConfig();
    return profilesState;
  }

  function getActiveProfile() {
    const st = ensureLoaded();
    for (const profile of st.profiles) {
      if (profile.id === st.activeProfileId) return profile;
    }
    return st.profiles[0];
  }

  function getActiveConfig() {
    return extractProfileConfig(getActiveProfile());
  }

  function buildProfilesState() {
    const st = ensureLoaded();
    return {
      activeProfileId: st.activeProfileId,
      profiles: clone(st.profiles),
    };
  }

  /**
   * 原子写入 data/ai-config.json：mkdir → 写 .tmp → rename；失败清理 .tmp 并回退直接写。
   * @returns {boolean} 是否成功落盘
   */
  function writeConfigFile(record) {
    const json = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      // 目录创建失败仍尝试写入，由下方写入报错并回退
    }
    const tmpPath = `${configPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, configPath);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        // ignore
      }
      logWarn(`[Hakimi] 原子写入 AI 配置失败（${err && err.message}），回退为直接写入`);
      try {
        fs.writeFileSync(configPath, json, 'utf8');
        return true;
      } catch (err2) {
        logWarn(`[Hakimi] 保存 AI 配置失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  /**
   * 落盘当前方案状态：扁平字段取当前启用方案，附带 profiles / activeProfileId / updatedAt。
   * 保留顶层扁平字段便于旧版读取逻辑继续兼容。
   */
  function persistState() {
    const active = getActiveConfig();
    const record = Object.assign({}, active, {
      schemaVersion: AI_CONFIG_SCHEMA_VERSION,
      activeProfileId: profilesState.activeProfileId,
      profiles: clone(profilesState.profiles),
      updatedAt: isoNow(),
    });
    return writeConfigFile(record);
  }

  /**
   * 从磁盘读取并归一化 AI 配置：
   * - 文件缺失（ENOENT）：静默返回默认配置，不创建文件、不告警
   * - 读取失败 / JSON 损坏 / 顶层非对象：warn 并回落默认配置，不覆盖原文件
   * - 合法对象：归一化方案集合后缓存
   */
  function loadConfig() {
    let text;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        profilesState = normalizeProfilesState(null);
        return clone(getActiveConfig());
      }
      logWarn(`[Hakimi] 读取 AI 配置失败（${configPath}）：${err && err.message}，已使用默认配置`);
      profilesState = normalizeProfilesState(null);
      return clone(getActiveConfig());
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      logWarn(`[Hakimi] AI 配置格式损坏（${configPath}）：${err && err.message}，已忽略并回落默认配置`);
      profilesState = normalizeProfilesState(null);
      return clone(getActiveConfig());
    }
    if (!isPlainObject(parsed)) {
      logWarn(`[Hakimi] AI 配置格式非法（${configPath}）：顶层必须为对象，已忽略并回落默认配置`);
      profilesState = normalizeProfilesState(null);
      return clone(getActiveConfig());
    }
    profilesState = normalizeProfilesState(parsed);
    return clone(getActiveConfig());
  }

  /** 返回当前启用方案的扁平 AI 配置副本（未加载则自动 load）。 */
  function getConfig() {
    ensureLoaded();
    return clone(getActiveConfig());
  }

  /** 返回当前方案列表状态副本：`{ activeProfileId, profiles }`。 */
  function getProfilesState() {
    return buildProfilesState();
  }

  /**
   * 将 patch（仅对象）浅合并到当前启用方案后归一化并原子落盘（附 updatedAt）。
   * patch.name 为字符串时同时重命名当前方案备注名（不影响 config 返回结构）。
   * 写盘失败不抛：persisted=false 且 warn，内存缓存仍更新。
   * @param {object} patch
   * @returns {{ok: true, persisted: boolean, config: object}}
   */
  function saveConfig(patch) {
    const st = ensureLoaded();
    const patchObj = isPlainObject(patch) ? patch : {};
    const active = getActiveProfile();
    const currentConfig = extractProfileConfig(active);
    const nextConfig = normalizeAiConfig(Object.assign({}, currentConfig, patchObj));
    const nextName = hasProvided(patchObj, 'name')
      ? normalizeProfileName(patchObj.name, active.name)
      : active.name;
    const nextProfile = Object.assign({ id: active.id, name: nextName }, nextConfig);
    st.profiles = st.profiles.map((p) => (p.id === active.id ? nextProfile : p));
    const persisted = persistState();
    return { ok: true, persisted, config: clone(nextConfig) };
  }

  /** 生成唯一的新方案 id。 */
  function allocProfileId() {
    const st = ensureLoaded();
    const used = new Set(st.profiles.map((p) => p.id));
    let n = st.profiles.length + 1;
    while (used.has(`profile-${n}`)) n += 1;
    return `profile-${n}`;
  }

  /** 生成不重复的默认方案备注名（方案 2、方案 3…）。 */
  function allocProfileName() {
    const st = ensureLoaded();
    const used = new Set(st.profiles.map((p) => p.name));
    let n = st.profiles.length + 1;
    while (used.has(`方案 ${n}`)) n += 1;
    return `方案 ${n}`;
  }

  /**
   * 新建一套配置方案并立即切换为当前启用方案。
   * @param {string} [name] 备注名；为空自动生成「方案 N」
   * @param {object} [patch] 完整或部分 AI 配置字段；为空则使用默认预设配置
   * @returns {{ok: true, persisted: boolean, profile: object, config: object, profileState: {activeProfileId: string, profiles: object[]}}}
   */
  function createProfile(name, patch) {
    const st = ensureLoaded();
    const patchObj = isPlainObject(patch) ? patch : {};
    const id = allocProfileId();
    const config = normalizeAiConfig(patchObj);
    const finalName = normalizeProfileName(name, '') || allocProfileName();
    const profile = Object.assign({ id, name: finalName }, config);
    st.profiles = st.profiles.concat([profile]);
    st.activeProfileId = id;
    const persisted = persistState();
    return {
      ok: true,
      persisted,
      profile: clone(profile),
      config: clone(config),
      profileState: buildProfilesState(),
    };
  }

  /**
   * 切换到指定配置方案；不存在返回 { ok:false, error:'not-found' }。
   * @param {string} id
   */
  function switchProfile(id) {
    const st = ensureLoaded();
    const key = typeof id === 'string' ? id.trim() : '';
    const target = st.profiles.find((p) => p.id === key);
    if (!target) {
      return {
        ok: false,
        error: 'not-found',
        config: clone(getActiveConfig()),
        profileState: buildProfilesState(),
      };
    }
    let persisted = true;
    if (st.activeProfileId !== key) {
      st.activeProfileId = key;
      persisted = persistState();
    }
    return {
      ok: true,
      persisted,
      config: clone(extractProfileConfig(target)),
      profileState: buildProfilesState(),
    };
  }

  /**
   * 删除指定配置方案；至少保留最后 1 套（否则 { ok:false, error:'last-profile' }）。
   * 若删除的是当前启用方案，自动切换到剩余的第 1 套。
   * @param {string} id
   */
  function deleteProfile(id) {
    const st = ensureLoaded();
    if (st.profiles.length <= 1) {
      return {
        ok: false,
        error: 'last-profile',
        config: clone(getActiveConfig()),
        profileState: buildProfilesState(),
      };
    }
    const key = typeof id === 'string' ? id.trim() : '';
    const idx = st.profiles.findIndex((p) => p.id === key);
    if (idx === -1) {
      return {
        ok: false,
        error: 'not-found',
        config: clone(getActiveConfig()),
        profileState: buildProfilesState(),
      };
    }
    st.profiles = st.profiles.filter((p) => p.id !== key);
    if (st.activeProfileId === key) st.activeProfileId = st.profiles[0].id;
    const persisted = persistState();
    return {
      ok: true,
      persisted,
      config: clone(getActiveConfig()),
      profileState: buildProfilesState(),
    };
  }

  return {
    paths,
    getConfig,
    loadConfig,
    saveConfig,
    getPreset,
    getProfilesState,
    switchProfile,
    createProfile,
    deleteProfile,
  };
}

module.exports = {
  AI_PRESETS,
  DEFAULT_PRESET_ID,
  AI_CONFIG_FILE_NAME,
  AI_CONFIG_SCHEMA_VERSION,
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_VALUES,
  PROFILE_NAME_MAX_LENGTH,
  DEFAULT_PROFILE_NAME,
  getPreset,
  normalizeReasoningEffort,
  normalizeAiConfig,
  normalizeProfilesState,
  normalizeProfileName,
  createAiConfigStore,
};
