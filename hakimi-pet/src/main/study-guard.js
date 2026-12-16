'use strict';

/**
 * Hakimi 桌宠 · 防摸鱼判定引擎 + 二次炸毛闭环状态机 + 配置存储（Task 3.2 模块 B）
 *
 * 配置：data/study-guard.json（原子写入：.tmp → rename，失败清理并回退直写；不碰 config/default-settings.json）
 * 判定：
 *  - 忽略桌宠自身进程（electron / hakimi）窗口，绝不把和桌宠聊天误判成摸鱼；
 *  - 黑名单模式（默认）：进程名或标题命中 blacklist，且未命中任何 exemptKeywords → 摸鱼；命中任意免死词立即豁免；
 *  - 严格白名单模式：既未命中 whitelist 也未命中 exemptKeywords → 摸鱼。
 * 状态机：
 *  - off →（开启学习监督）→ watching：连续摸鱼累计达 triggerSeconds → hissing(level 1)
 *      切桌宠 hiss 态（若隐藏则自动显示置前）、挂常驻警告 + 可选警示音；
 *  - 点「我错了这就学」（apologize）→ grace：暂回 focus 态收起气泡并开始 recheckSeconds 倒计时；
 *  - 宽限结束：已切回非摸鱼窗口 → watching 彻底消气；仍停留在摸鱼窗口 → hissing(level 2) 二次暴怒炸毛，
 *      仍需再次认错并继续复查，直到真正关掉摸鱼页；
 *  - 关闭学习监督 / 退出 → off：立即停止探针并收起警告气泡。
 *
 * 本模块仅依赖 Node 内置模块与同目录 window-probe.js，可完全脱离 Electron 单测（探针/时钟/定时器/窗口均可注入）。
 * 导出：{ createStudyGuard, STUDY_GUARD_FILENAME, STUDY_GUARD_IPC_CHANNELS, DEFAULT_STUDY_GUARD_CONFIG,
 *         getDefaultStudyGuardConfig, normalizeStudyGuardConfig, pickStudyGuardPatch, evaluateForeground,
 *         isOwnPetWindow, DEFAULTS }
 */

const fs = require('fs');
const path = require('path');
const { createWindowProbe, PROBE_INTERVAL_MS } = require('./window-probe.js');

const STUDY_GUARD_FILENAME = 'study-guard.json';
const STUDY_GUARD_IPC_CHANNELS = Object.freeze({
  getState: 'study-guard:get-state',
  apologize: 'study-guard:apologize',
  event: 'study-guard:event',
});

const MODE_BLACKLIST = 'blacklist';
const MODE_WHITELIST = 'whitelist';
const VALID_MODES = Object.freeze([MODE_BLACKLIST, MODE_WHITELIST]);

const TRIGGER_SECONDS_DEFAULT = 10;
const TRIGGER_SECONDS_MIN = 4;
const TRIGGER_SECONDS_MAX = 120;
const RECHECK_SECONDS_DEFAULT = 10;
const RECHECK_SECONDS_MIN = 4;
const RECHECK_SECONDS_MAX = 60;

const DEFAULT_BLACKLIST = Object.freeze([
  'bilibili',
  '哔哩哔哩',
  'B站',
  '抖音',
  'douyin',
  '微博',
  '虎牙',
  '斗鱼',
  'steam',
  '原神',
  '英雄联盟',
  '崩坏',
  '爱奇艺',
  '腾讯视频',
  '优酷',
  '小红书',
  '漫画',
  '游戏',
]);

const DEFAULT_EXEMPT_KEYWORDS = Object.freeze([
  '教程',
  '课程',
  '网课',
  '高数',
  '考研',
  '英语',
  '单词',
  '论文',
  '编程',
  '算法',
  '笔记',
  '习题',
  '讲解',
  '慕课',
  '学习',
  '文档',
  '实验',
]);

const DEFAULT_WHITELIST = Object.freeze([
  'word',
  'wps',
  'pdf',
  'code',
  'idea',
  'notion',
  'obsidian',
  'anki',
  '有道',
  '墨墨',
  '知网',
  '慕课',
  '学习',
]);

const DEFAULTS = Object.freeze({
  mode: MODE_BLACKLIST,
  triggerSeconds: TRIGGER_SECONDS_DEFAULT,
  recheckSeconds: RECHECK_SECONDS_DEFAULT,
  hissSound: true,
  blacklist: DEFAULT_BLACKLIST,
  exemptKeywords: DEFAULT_EXEMPT_KEYWORDS,
  whitelist: DEFAULT_WHITELIST,
});

const KEYWORD_MAX_LENGTH = 60;
const KEYWORD_MAX_COUNT = 200;
const OWN_PROCESS_RE = /electron|hakimi/i;
const DEFAULT_TICK_INTERVAL_MS = 250;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function warnDefault(message) {
  try {
    console.warn(`[study-guard] ${message}`);
  } catch (err) {
    // ignore
  }
}

function cloneKeywords(list) {
  return Array.from(list);
}

/** 返回一份全新的默认配置副本（调用方可安全修改）。 */
function getDefaultStudyGuardConfig() {
  return {
    mode: DEFAULTS.mode,
    triggerSeconds: DEFAULTS.triggerSeconds,
    recheckSeconds: DEFAULTS.recheckSeconds,
    hissSound: DEFAULTS.hissSound,
    blacklist: cloneKeywords(DEFAULT_BLACKLIST),
    exemptKeywords: cloneKeywords(DEFAULT_EXEMPT_KEYWORDS),
    whitelist: cloneKeywords(DEFAULT_WHITELIST),
  };
}

/** 默认配置冻结副本（只读展示用）。 */
const DEFAULT_STUDY_GUARD_CONFIG = Object.freeze(getDefaultStudyGuardConfig());

function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * 归一化关键词数组：去空白、去重（大小写不敏感）、限制长度与数量；非数组回落 fallback。
 */
function normalizeKeywords(raw, fallback) {
  if (!Array.isArray(raw)) return cloneKeywords(fallback);
  const out = [];
  const seen = Object.create(null);
  for (let i = 0; i < raw.length && out.length < KEYWORD_MAX_COUNT; i += 1) {
    if (typeof raw[i] !== 'string') continue;
    const word = raw[i].trim().slice(0, KEYWORD_MAX_LENGTH);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    out.push(word);
  }
  return out;
}

/** 把任意输入归一化为完整合法配置（数值越界夹紧，枚举/类型非法回落 base 或默认值）。 */
function normalizeStudyGuardConfig(raw, base) {
  const fallback = isPlainObject(base) ? base : DEFAULTS;
  const src = isPlainObject(raw) ? raw : {};
  return {
    mode: VALID_MODES.indexOf(src.mode) !== -1 ? src.mode : VALID_MODES.indexOf(fallback.mode) !== -1 ? fallback.mode : MODE_BLACKLIST,
    triggerSeconds: clampInt(
      src.triggerSeconds,
      TRIGGER_SECONDS_MIN,
      TRIGGER_SECONDS_MAX,
      clampInt(fallback.triggerSeconds, TRIGGER_SECONDS_MIN, TRIGGER_SECONDS_MAX, TRIGGER_SECONDS_DEFAULT)
    ),
    recheckSeconds: clampInt(
      src.recheckSeconds,
      RECHECK_SECONDS_MIN,
      RECHECK_SECONDS_MAX,
      clampInt(fallback.recheckSeconds, RECHECK_SECONDS_MIN, RECHECK_SECONDS_MAX, RECHECK_SECONDS_DEFAULT)
    ),
    hissSound:
      typeof src.hissSound === 'boolean'
        ? src.hissSound
        : typeof fallback.hissSound === 'boolean'
          ? fallback.hissSound
          : true,
    blacklist: normalizeKeywords(src.blacklist, Array.isArray(fallback.blacklist) ? fallback.blacklist : DEFAULT_BLACKLIST),
    exemptKeywords: normalizeKeywords(
      src.exemptKeywords,
      Array.isArray(fallback.exemptKeywords) ? fallback.exemptKeywords : DEFAULT_EXEMPT_KEYWORDS
    ),
    whitelist: normalizeKeywords(src.whitelist, Array.isArray(fallback.whitelist) ? fallback.whitelist : DEFAULT_WHITELIST),
  };
}

/** 只提取补丁中已知且类型正确的字段；空对象表示无有效字段。 */
function pickStudyGuardPatch(payload) {
  const picked = {};
  if (!isPlainObject(payload)) return picked;
  if (VALID_MODES.indexOf(payload.mode) !== -1) picked.mode = payload.mode;
  if (typeof payload.triggerSeconds === 'number' && Number.isFinite(payload.triggerSeconds)) {
    picked.triggerSeconds = payload.triggerSeconds;
  }
  if (typeof payload.recheckSeconds === 'number' && Number.isFinite(payload.recheckSeconds)) {
    picked.recheckSeconds = payload.recheckSeconds;
  }
  if (typeof payload.hissSound === 'boolean') picked.hissSound = payload.hissSound;
  if (Array.isArray(payload.blacklist)) picked.blacklist = payload.blacklist;
  if (Array.isArray(payload.exemptKeywords)) picked.exemptKeywords = payload.exemptKeywords;
  if (Array.isArray(payload.whitelist)) picked.whitelist = payload.whitelist;
  return picked;
}

function toDisplayString(value) {
  return typeof value === 'string' ? value : '';
}

/** 判断是否桌宠自身窗口（进程名含 electron / hakimi，忽略大小写）。 */
function isOwnPetWindow(sample) {
  const processName = toDisplayString(sample && sample.processName);
  if (!processName) return false;
  return OWN_PROCESS_RE.test(processName);
}

function findKeywordHit(haystack, keywords) {
  if (!haystack || !Array.isArray(keywords)) return null;
  for (let i = 0; i < keywords.length; i += 1) {
    const word = typeof keywords[i] === 'string' ? keywords[i].trim().toLowerCase() : '';
    if (word && haystack.indexOf(word) !== -1) return keywords[i];
  }
  return null;
}

/**
 * 纯判定函数：根据当前配置判断前台窗口样本是否为「摸鱼」。
 * @param {{processName?: string, title?: string}} sample
 * @param {object} config
 * @returns {{fishy: boolean, reason: string, processName: string, title: string, matched: string|null, exemptHit: string|null}}
 */
function evaluateForeground(sample, config) {
  const src = isPlainObject(sample) ? sample : {};
  const processName = toDisplayString(src.processName).trim();
  const title = toDisplayString(src.title);
  const cfg = isPlainObject(config) ? config : DEFAULTS;
  const result = {
    fishy: false,
    reason: 'no-window',
    processName,
    title,
    matched: null,
    exemptHit: null,
  };

  if (!processName && !title.trim()) return result;

  if (isOwnPetWindow({ processName })) {
    result.reason = 'self-pet';
    return result;
  }

  // 精确进程名优先 + 标题辅助：两者都参与关键词匹配
  const haystack = `${processName}\n${title}`.toLowerCase();
  const exemptList = Array.isArray(cfg.exemptKeywords) ? cfg.exemptKeywords : DEFAULT_EXEMPT_KEYWORDS;
  const exemptHit = findKeywordHit(haystack, exemptList);
  result.exemptHit = exemptHit;

  if (cfg.mode === MODE_WHITELIST) {
    const whitelist = Array.isArray(cfg.whitelist) ? cfg.whitelist : DEFAULT_WHITELIST;
    const whiteHit = findKeywordHit(haystack, whitelist);
    if (whiteHit) {
      result.reason = 'whitelisted';
      result.matched = whiteHit;
      return result;
    }
    if (exemptHit) {
      result.reason = 'exempt';
      return result;
    }
    result.fishy = true;
    result.reason = 'not-whitelisted';
    return result;
  }

  const blacklist = Array.isArray(cfg.blacklist) ? cfg.blacklist : DEFAULT_BLACKLIST;
  const blackHit = findKeywordHit(haystack, blacklist);
  if (!blackHit) {
    result.reason = 'not-blacklisted';
    return result;
  }
  result.matched = blackHit;
  if (exemptHit) {
    result.reason = 'exempt';
    return result;
  }
  result.fishy = true;
  result.reason = 'blacklisted';
  return result;
}

function dateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${y}-${m < 10 ? '0' + m : m}-${day < 10 ? '0' + day : day}`;
}

function toMsOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  return null;
}

/**
 * @param {{
 *   dataDir?: string, configPath?: string, probe?: object, spawn?: Function, probeIntervalMs?: number,
 *   now?: () => number, setInterval?: Function, clearInterval?: Function, timerIntervalMs?: number,
 *   ipcMain?: object, getWindow?: Function, getRendererWebContents?: Function,
 *   setPetState?: (state: string) => void, showPet?: () => void, getStudyMode?: () => boolean,
 *   onEvent?: (payload: object) => void, warn?: (message: string) => void,
 *   maxRestarts?: number, restartBaseDelayMs?: number,
 * }} options
 */
function createStudyGuard(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir
      ? opts.dataDir
      : path.join(__dirname, '..', '..', 'data');
  const configPath =
    typeof opts.configPath === 'string' && opts.configPath
      ? opts.configPath
      : path.join(dataDir, STUDY_GUARD_FILENAME);

  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setIntervalFn = typeof opts.setInterval === 'function' ? opts.setInterval : setInterval;
  const clearIntervalFn = typeof opts.clearInterval === 'function' ? opts.clearInterval : clearInterval;
  const timerIntervalMs =
    typeof opts.timerIntervalMs === 'number' && Number.isFinite(opts.timerIntervalMs) && opts.timerIntervalMs > 0
      ? opts.timerIntervalMs
      : DEFAULT_TICK_INTERVAL_MS;

  const setPetState = typeof opts.setPetState === 'function' ? opts.setPetState : null;
  const showPet = typeof opts.showPet === 'function' ? opts.showPet : null;
  const getStudyMode = typeof opts.getStudyMode === 'function' ? opts.getStudyMode : null;
  const getRendererWebContents =
    typeof opts.getRendererWebContents === 'function' ? opts.getRendererWebContents : null;
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
  const warnFn = typeof opts.warn === 'function' ? opts.warn : warnDefault;
  const ipcMain = opts.ipcMain && typeof opts.ipcMain === 'object' ? opts.ipcMain : null;
  const getWindow = typeof opts.getWindow === 'function' ? opts.getWindow : null;

  let config = getDefaultStudyGuardConfig();
  let configLoaded = false;
  let configPersisted = false;

  // 运行时状态机
  let active = false;
  let status = 'off'; // 'off' | 'watching' | 'hissing' | 'grace'
  let level = 0;
  let fishStartAt = null;
  let currentFish = null;
  let latestSample = null;
  let latestFishy = false;
  let graceDeadline = 0;
  let lastHissAt = 0;
  let lastFault = null;

  let catchDate = dateKey(currentNow());
  let todayFishCount = 0;
  let totalFishCount = 0;
  const stats = { hissLevel1: 0, hissLevel2: 0, apologizeCount: 0, calmCount: 0, triggers: 0 };

  let timer = null;
  let probe = opts.probe && typeof opts.probe === 'object' ? opts.probe : null;
  let probeStartedByGuard = false;
  let disposed = false;
  const registeredChannels = [];

  function logWarn(message, err) {
    try {
      const detail = err && err.message ? err.message : err ? String(err) : '';
      warnFn(`[study-guard] ${message}${detail ? `: ${detail}` : ''}`);
    } catch (e) {
      // ignore
    }
  }

  function currentNow(input) {
    if (input !== undefined && input !== null) {
      const ms = toMsOrNull(input);
      if (ms !== null) return ms;
    }
    try {
      const ms = toMsOrNull(nowFn());
      return ms === null ? Date.now() : ms;
    } catch (err) {
      logWarn('读取当前时间失败，回退 Date.now()', err);
      return Date.now();
    }
  }

  // ---------------------------------------------------------------- 配置持久化

  function loadConfig() {
    configLoaded = true;
    configPersisted = false;
    let rawText = null;
    try {
      if (!fs.existsSync(configPath)) {
        config = getDefaultStudyGuardConfig();
        return { ok: true, exists: false, config: getPublicConfig() };
      }
      rawText = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      logWarn('读取 study-guard.json 失败，使用默认配置', err);
      config = getDefaultStudyGuardConfig();
      return { ok: false, exists: true, config: getPublicConfig() };
    }
    try {
      const parsed = JSON.parse(rawText);
      if (!isPlainObject(parsed)) {
        logWarn('study-guard.json 顶层不是对象，使用默认配置');
        config = getDefaultStudyGuardConfig();
        return { ok: false, exists: true, config: getPublicConfig() };
      }
      config = normalizeStudyGuardConfig(parsed, DEFAULTS);
      configPersisted = true;
      return { ok: true, exists: true, config: getPublicConfig() };
    } catch (err) {
      logWarn('study-guard.json 不是合法 JSON，使用默认配置', err);
      config = getDefaultStudyGuardConfig();
      return { ok: false, exists: true, config: getPublicConfig() };
    }
  }

  function ensureConfigLoaded() {
    if (!configLoaded) loadConfig();
  }

  /** 原子写入 data/study-guard.json（写 .tmp → rename；失败清理 tmp 并回退直接写）。 */
  function saveConfig() {
    const json = `${JSON.stringify(config, null, 2)}\n`;
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
    } catch (err) {
      logWarn('创建配置目录失败', err);
      return false;
    }
    const tmpPath = `${configPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, configPath);
      configPersisted = true;
      return true;
    } catch (err) {
      logWarn('原子写入 study-guard.json 失败，尝试回退直接写入', err);
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (e) {
        // ignore
      }
      try {
        fs.writeFileSync(configPath, json, 'utf8');
        configPersisted = true;
        return true;
      } catch (err2) {
        logWarn('直接写入 study-guard.json 失败，本次配置未持久化', err2);
        return false;
      }
    }
  }

  function getPublicConfig() {
    return {
      mode: config.mode,
      triggerSeconds: config.triggerSeconds,
      recheckSeconds: config.recheckSeconds,
      hissSound: config.hissSound,
      blacklist: cloneKeywords(config.blacklist),
      exemptKeywords: cloneKeywords(config.exemptKeywords),
      whitelist: cloneKeywords(config.whitelist),
    };
  }

  // ---------------------------------------------------------------- 对外协作（全部防御式）

  function safeSend(wc, payload) {
    try {
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.send !== 'function') return false;
      wc.send(STUDY_GUARD_IPC_CHANNELS.event, payload);
      return true;
    } catch (err) {
      logWarn('发送 study-guard:event 失败', err);
      return false;
    }
  }

  function notifyRenderer(payload) {
    try {
      if (!getRendererWebContents) return false;
      const wc = getRendererWebContents();
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.isLoading === 'function' && wc.isLoading() && typeof wc.once === 'function') {
        wc.once('did-finish-load', () => {
          safeSend(wc, payload);
        });
        return true;
      }
      return safeSend(wc, payload);
    } catch (err) {
      logWarn('notifyRenderer 失败', err);
      return false;
    }
  }

  function applyPetState(state) {
    if (!setPetState) return;
    try {
      setPetState(state);
    } catch (err) {
      logWarn(`setPetState(${state}) 失败`, err);
    }
  }

  function callShowPet() {
    if (!showPet) return;
    try {
      showPet();
    } catch (err) {
      logWarn('showPet 失败', err);
    }
  }

  function emit(type, extra) {
    const payload = Object.assign({ type, state: getState() }, extra || {});
    notifyRenderer(payload);
    if (onEvent) {
      try {
        onEvent(payload);
      } catch (err) {
        logWarn('onEvent 回调失败', err);
      }
    }
    return payload;
  }

  // ---------------------------------------------------------------- 探针与定时器生命周期

  function ensureProbe() {
    if (probe) return probe;
    probe = createWindowProbe({
      intervalMs:
        typeof opts.probeIntervalMs === 'number' && Number.isFinite(opts.probeIntervalMs) && opts.probeIntervalMs > 0
          ? opts.probeIntervalMs
          : PROBE_INTERVAL_MS,
      spawn: opts.spawn,
      maxRestarts: opts.maxRestarts,
      restartBaseDelayMs: opts.restartBaseDelayMs,
      onSample: (sample) => {
        try {
          handleSample(sample);
        } catch (err) {
          logWarn('处理前台窗口样本失败', err);
        }
      },
      onError: (err) => {
        lastFault = err && err.message ? err.message : String(err || 'probe-error');
        logWarn('探针告警（不影响桌宠运行）', err);
      },
      warn: warnFn,
    });
    return probe;
  }

  function startProbe() {
    const p = ensureProbe();
    if (typeof p.start === 'function') {
      const wasRunning = typeof p.isRunning === 'function' ? !!p.isRunning() : false;
      try {
        p.start();
        if (!wasRunning) probeStartedByGuard = true;
      } catch (err) {
        lastFault = err && err.message ? err.message : String(err);
        logWarn('启动探针失败（不影响桌宠运行）', err);
      }
    }
  }

  function stopProbe() {
    if (!probe) return;
    try {
      if (typeof probe.stop === 'function') {
        probe.stop();
        probeStartedByGuard = false;
      }
    } catch (err) {
      logWarn('停止探针失败', err);
    }
  }

  function startTimer() {
    if (timer) return;
    try {
      timer = setIntervalFn(() => {
        try {
          tick();
        } catch (err) {
          logWarn('定时检查失败', err);
        }
      }, timerIntervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch (err) {
      logWarn('启动防摸鱼检查定时器失败', err);
      timer = null;
    }
  }

  function stopTimer() {
    if (!timer) return;
    try {
      clearIntervalFn(timer);
    } catch (err) {
      // ignore
    }
    timer = null;
  }

  // ---------------------------------------------------------------- 状态机

  function fishMsAt(nowMs) {
    if (status !== 'watching' || fishStartAt === null) return 0;
    return Math.max(0, nowMs - fishStartAt);
  }

  function refreshDailyCounter(nowMs) {
    const key = dateKey(nowMs);
    if (key !== catchDate) {
      catchDate = key;
      todayFishCount = 0;
    }
  }

  function copyFish(fish) {
    if (!fish) return null;
    return { processName: fish.processName || '', title: fish.title || '' };
  }

  function getState(nowInput) {
    const nowMs = currentNow(nowInput);
    refreshDailyCounter(nowMs);
    const fishMs = fishMsAt(nowMs);
    const inGrace = status === 'grace';
    const graceRemainingMs = inGrace ? Math.max(0, graceDeadline - nowMs) : 0;
    return {
      ok: true,
      active,
      status,
      level,
      fishMs,
      fishSeconds: Math.floor(fishMs / 1000),
      triggerSeconds: config.triggerSeconds,
      recheckSeconds: config.recheckSeconds,
      graceRemainingMs,
      graceRemainingSeconds: inGrace ? Math.ceil(graceRemainingMs / 1000) : 0,
      currentFish: copyFish(currentFish),
      latestSample: latestSample ? { processName: latestSample.processName, title: latestSample.title } : null,
      latestFishy,
      todayFishCount,
      totalFishCount,
      hissSound: config.hissSound,
      configPersisted,
      lastFault,
      stats: Object.assign({}, stats),
      config: getPublicConfig(),
    };
  }

  function triggerHiss(nextLevel, nowMs, fish) {
    status = 'hissing';
    level = nextLevel >= 2 ? 2 : 1;
    refreshDailyCounter(nowMs);
    todayFishCount += 1;
    totalFishCount += 1;
    stats.triggers += 1;
    if (level === 2) stats.hissLevel2 += 1;
    else stats.hissLevel1 += 1;
    lastHissAt = nowMs;
    const fishInfo = copyFish(fish) || copyFish(currentFish);
    if (fishInfo) currentFish = fishInfo;
    callShowPet();
    applyPetState('hiss');
    return emit('hiss', {
      level,
      fish: copyFish(currentFish),
      hissSound: config.hissSound,
    });
  }

  function enterCalm(nowMs, notify) {
    status = 'watching';
    level = 0;
    fishStartAt = null;
    currentFish = null;
    graceDeadline = 0;
    stats.calmCount += 1;
    if (notify) emit('calm', { at: nowMs });
    return getState(nowMs);
  }

  function checkWatchingThreshold(nowMs) {
    if (status !== 'watching') return false;
    if (fishStartAt === null) return false;
    if (nowMs - fishStartAt >= config.triggerSeconds * 1000) {
      triggerHiss(1, nowMs, currentFish);
      return true;
    }
    return false;
  }

  function checkGraceDeadline(nowMs) {
    if (status !== 'grace') return false;
    if (nowMs < graceDeadline) return false;
    if (latestFishy) {
      const fish = currentFish || (latestSample ? { processName: latestSample.processName, title: latestSample.title } : null);
      triggerHiss(2, nowMs, fish);
    } else {
      enterCalm(nowMs, true);
    }
    return true;
  }

  /**
   * 接收一次前台窗口样本（探针回调 / 单测直接调用）。
   * @param {{processName?: string, title?: string}} sample
   * @param {number|Date} [nowInput]
   */
  function handleSample(sample, nowInput) {
    ensureConfigLoaded();
    const nowMs = currentNow(nowInput);
    if (!active) return { accepted: false, reason: 'inactive', state: getState(nowMs) };

    const src = isPlainObject(sample) ? sample : {};
    const processName = toDisplayString(src.processName).trim();
    const title = toDisplayString(src.title);
    latestSample = { processName, title, at: nowMs };
    const verdict = evaluateForeground({ processName, title }, config);
    latestFishy = verdict.fishy;

    if (status === 'watching') {
      if (verdict.fishy) {
        if (fishStartAt === null) fishStartAt = nowMs;
        currentFish = { processName, title };
        checkWatchingThreshold(nowMs);
      } else if (fishStartAt !== null) {
        fishStartAt = null;
        currentFish = null;
      }
    } else if (status === 'hissing') {
      if (verdict.fishy) currentFish = { processName, title };
    } else if (status === 'grace') {
      if (verdict.fishy) currentFish = { processName, title };
      checkGraceDeadline(nowMs);
    }

    return { accepted: true, verdict, state: getState(nowMs) };
  }

  /** 轻量定时检查：watching 连续摸鱼是否达到触发秒数；grace 宽限是否到期。 */
  function tick(nowInput) {
    ensureConfigLoaded();
    const nowMs = currentNow(nowInput);
    if (!active) return getState(nowMs);
    if (status === 'watching') checkWatchingThreshold(nowMs);
    else if (status === 'grace') checkGraceDeadline(nowMs);
    return getState(nowMs);
  }

  /** 开启巡逻（学习监督开启时调用；幂等）。 */
  function start() {
    ensureConfigLoaded();
    if (disposed) return getState();
    if (active) return getState();
    active = true;
    status = 'watching';
    level = 0;
    fishStartAt = null;
    currentFish = null;
    latestSample = null;
    latestFishy = false;
    graceDeadline = 0;
    lastHissAt = 0;
    startProbe();
    startTimer();
    emit('start');
    return getState();
  }

  /** 关闭巡逻（学习监督关闭 / 退出时调用；幂等）：立即停探针并收起警告气泡。 */
  function stop() {
    const wasActive = active;
    active = false;
    status = 'off';
    level = 0;
    fishStartAt = null;
    currentFish = null;
    latestFishy = false;
    latestSample = null;
    graceDeadline = 0;
    stopTimer();
    stopProbe();
    if (wasActive) emit('off');
    return getState();
  }

  /** 按当前学习监督开关同步启停（托盘 / 设置中心切换学习监督时调用）。 */
  function syncStudyMode(override) {
    let on = false;
    if (typeof override === 'boolean') on = override;
    else if (getStudyMode) {
      try {
        on = Boolean(getStudyMode());
      } catch (err) {
        logWarn('getStudyMode 失败，按关闭处理', err);
        on = false;
      }
    }
    if (on) {
      if (!active) start();
    } else if (active) {
      stop();
    }
    return { ok: true, studyMode: on, state: getState() };
  }

  /**
   * 用户点击「我错了这就学」：仅 hissing 态有效 → 进入 grace（暂回 focus，开始复查倒计时）。
   */
  function apologize(nowInput) {
    ensureConfigLoaded();
    const nowMs = currentNow(nowInput);
    if (!active || status !== 'hissing') {
      return { ok: false, error: 'not-hissing', state: getState(nowMs) };
    }
    status = 'grace';
    graceDeadline = nowMs + config.recheckSeconds * 1000;
    stats.apologizeCount += 1;
    applyPetState('focus');
    emit('grace', {
      level,
      fish: copyFish(currentFish),
      recheckSeconds: config.recheckSeconds,
      graceDeadline,
      graceRemainingSeconds: config.recheckSeconds,
    });
    return {
      ok: true,
      graceDeadline,
      recheckSeconds: config.recheckSeconds,
      state: getState(nowMs),
    };
  }

  /**
   * 更新并持久化配置（data/study-guard.json）。
   * 无任何有效字段 → { ok:false, error:'invalid-patch' }；否则归一化、落盘并广播 config 事件。
   */
  function setConfig(patch) {
    ensureConfigLoaded();
    const picked = pickStudyGuardPatch(patch);
    if (Object.keys(picked).length === 0) {
      return { ok: false, error: 'invalid-patch', config: getPublicConfig(), state: getState() };
    }
    const next = normalizeStudyGuardConfig(Object.assign({}, config, picked), config);
    config = next;
    const persisted = saveConfig();
    const nowMs = currentNow();
    if (active && status === 'watching') tick(nowMs);
    emit('config', { hissSound: config.hissSound });
    return { ok: true, persisted, config: getPublicConfig(), state: getState(nowMs) };
  }

  function load() {
    const result = loadConfig();
    return result;
  }

  // ---------------------------------------------------------------- IPC（仅桌宠主窗口主 frame）

  function isAuthorized(event) {
    try {
      if (!event || !getWindow) return false;
      const win = getWindow();
      if (!win) return false;
      const wc = win.webContents;
      if (!wc || event.sender !== wc) return false;
      const senderFrame = event.senderFrame;
      const mainFrame = wc.mainFrame;
      if (senderFrame && mainFrame && senderFrame !== mainFrame) return false;
      return true;
    } catch (err) {
      logWarn('IPC 授权检查失败', err);
      return false;
    }
  }

  function registerIpc() {
    if (!ipcMain || !getWindow) return;
    if (typeof ipcMain.handle !== 'function') return;
    const register = (channel, handler) => {
      try {
        if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (err) {
        // ignore
      }
      try {
        ipcMain.handle(channel, handler);
        registeredChannels.push(channel);
      } catch (err) {
        logWarn(`注册 IPC ${channel} 失败`, err);
      }
    };

    register(STUDY_GUARD_IPC_CHANNELS.getState, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        const state = getState();
        return Object.assign({}, state, { ok: true });
      } catch (err) {
        logWarn('处理 study-guard:get-state 失败', err);
        return { ok: false, error: 'internal-error' };
      }
    });

    register(STUDY_GUARD_IPC_CHANNELS.apologize, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return apologize();
      } catch (err) {
        logWarn('处理 study-guard:apologize 失败', err);
        return { ok: false, error: 'internal-error' };
      }
    });
  }

  function dispose() {
    disposed = true;
    try {
      stop();
    } catch (err) {
      // ignore
    }
    stopTimer();
    if (probe) {
      try {
        if (typeof probe.dispose === 'function') probe.dispose();
        else if (typeof probe.stop === 'function') probe.stop();
      } catch (err) {
        logWarn('释放探针失败', err);
      }
    }
    while (registeredChannels.length > 0) {
      const channel = registeredChannels.pop();
      try {
        if (ipcMain && typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (err) {
        logWarn(`注销 IPC ${channel} 失败`, err);
      }
    }
  }

  loadConfig();
  registerIpc();

  return {
    // 配置
    load,
    save: saveConfig,
    setConfig,
    getConfig: getPublicConfig,
    // 状态机
    start,
    stop,
    syncStudyMode,
    handleSample,
    tick,
    apologize,
    // 查询
    getState,
    getTodayFishCount: () => {
      refreshDailyCounter(currentNow());
      return todayFishCount;
    },
    isActive: () => active,
    getProbeState: () => {
      try {
        if (probe && typeof probe.getState === 'function') return probe.getState();
      } catch (err) {
        // ignore
      }
      return null;
    },
    // 生命周期
    dispose,
  };
}

module.exports = {
  createStudyGuard,
  STUDY_GUARD_FILENAME,
  STUDY_GUARD_IPC_CHANNELS,
  DEFAULT_STUDY_GUARD_CONFIG,
  getDefaultStudyGuardConfig,
  normalizeStudyGuardConfig,
  pickStudyGuardPatch,
  evaluateForeground,
  isOwnPetWindow,
  DEFAULTS,
  MODE_BLACKLIST,
  MODE_WHITELIST,
  VALID_MODES,
  TRIGGER_SECONDS_MIN,
  TRIGGER_SECONDS_MAX,
  TRIGGER_SECONDS_DEFAULT,
  RECHECK_SECONDS_MIN,
  RECHECK_SECONDS_MAX,
  RECHECK_SECONDS_DEFAULT,
};
