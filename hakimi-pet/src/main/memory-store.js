'use strict';

/**
 * Hakimi 桌宠 · 可视化双栏长期记忆存储引擎（Task 2.2 模块 B）
 *
 * - 统一落盘 `data/memory.json`，与 `config/default-settings.json` 隔离；原子写入
 * - 字段：{ version, enabled, maxChars, importantNotes[], recentStudyLogs[], pendingCompaction, updatedAt }
 * - 底线：达到/超过 maxChars 时只生成浓缩草稿暂存到 pendingCompaction，
 *   **绝不自动覆盖原记忆**；必须用户显式 approveCompaction() 才落盘替换，cancelCompaction() 清除草稿。
 * - 所有方法永不向外抛异常；缺失文件静默默认且不创建；损坏 warn 并忽略、不覆盖原文件。
 */

const fs = require('fs');
const path = require('path');

const MEMORY_FILE_NAME = 'memory.json';
const DEFAULT_MAX_CHARS = 2000;
const MIN_MAX_CHARS = 500;
const MAX_MAX_CHARS = 10000;
const MAX_NOTE_LENGTH = 200;
const MAX_LOG_LENGTH = 300;
const MAX_PROMPT_SUMMARY_LENGTH = 1200;
const DEFAULT_COMPACT_TARGET_RATIO = 0.7;

let itemSeq = 0;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function charLength(text) {
  if (typeof text !== 'string' || !text) return 0;
  let count = 0;
  for (const _ch of text) count += 1;
  return count;
}

function normalizeText(value, maxLen) {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  const limit = typeof maxLen === 'number' && maxLen > 0 ? maxLen : MAX_NOTE_LENGTH;
  if (collapsed.length <= limit) return collapsed;
  return collapsed.slice(0, limit).trim();
}

function clampMaxChars(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MAX_CHARS;
  return Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.round(num)));
}

function makeId(prefix) {
  itemSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${itemSeq.toString(36)}-${Math.floor(Math.random() * 0x1000).toString(36)}`;
}

function normalizeItems(list, prefix, maxLen, nowIso) {
  const out = [];
  if (!Array.isArray(list)) return out;
  const seen = new Set();
  for (const raw of list) {
    let text = '';
    let id = '';
    let createdAt = '';
    let updatedAt = '';
    if (typeof raw === 'string') {
      text = normalizeText(raw, maxLen);
    } else if (isPlainObject(raw)) {
      text = normalizeText(raw.text, maxLen);
      if (typeof raw.id === 'string' && raw.id.trim()) id = raw.id.trim().slice(0, 80);
      if (typeof raw.createdAt === 'string' && raw.createdAt.trim()) createdAt = raw.createdAt.trim();
      if (typeof raw.updatedAt === 'string' && raw.updatedAt.trim()) updatedAt = raw.updatedAt.trim();
    }
    if (!text) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    const item = {
      id: id || makeId(prefix),
      text,
      createdAt: createdAt || nowIso,
    };
    if (updatedAt) item.updatedAt = updatedAt;
    out.push(item);
  }
  return out;
}

function totalCharsOf(notes, logs) {
  let count = 0;
  if (Array.isArray(notes)) {
    for (const item of notes) count += charLength(isPlainObject(item) ? item.text : item);
  }
  if (Array.isArray(logs)) {
    for (const item of logs) count += charLength(isPlainObject(item) ? item.text : item);
  }
  return count;
}

function normalizeCollections(raw, nowIso) {
  const notes = normalizeItems(raw && raw.importantNotes, 'note', MAX_NOTE_LENGTH, nowIso);
  // 底层键名保持 recentStudyLogs 以兼容旧存档与第三阶段接口；同时平滑兼容 shortTermLogs 旧别名
  const rawLogs =
    raw && Array.isArray(raw.recentStudyLogs)
      ? raw.recentStudyLogs
      : raw && Array.isArray(raw.shortTermLogs)
      ? raw.shortTermLogs
      : raw && raw.recentStudyLogs;
  const logs = normalizeItems(rawLogs, 'log', MAX_LOG_LENGTH, nowIso);
  return { importantNotes: notes, recentStudyLogs: logs };
}

function normalizeDraft(raw, nowIso) {
  if (!isPlainObject(raw) || !isPlainObject(raw.after)) return null;
  const before = normalizeCollections(isPlainObject(raw.before) ? raw.before : {}, nowIso);
  const after = normalizeCollections(raw.after, nowIso);
  const beforeChars = totalCharsOf(before.importantNotes, before.recentStudyLogs);
  const afterChars = totalCharsOf(after.importantNotes, after.recentStudyLogs);
  return {
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso,
    engine: raw.engine === 'ai' ? 'ai' : 'local',
    beforeChars,
    afterChars,
    before,
    after,
  };
}

function normalizeMemory(raw, nowIso) {
  const src = isPlainObject(raw) ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : true;
  const maxChars = clampMaxChars(src.maxChars);
  const collections = normalizeCollections(src, nowIso);
  return {
    version: 1,
    enabled,
    maxChars,
    importantNotes: collections.importantNotes,
    recentStudyLogs: collections.recentStudyLogs,
    pendingCompaction: normalizeDraft(src.pendingCompaction, nowIso),
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : '',
  };
}

function emptyMemory() {
  return {
    version: 1,
    enabled: true,
    maxChars: DEFAULT_MAX_CHARS,
    importantNotes: [],
    recentStudyLogs: [],
    pendingCompaction: null,
    updatedAt: '',
  };
}

function computeStats(memory) {
  const m = isPlainObject(memory) ? memory : emptyMemory();
  const maxChars = clampMaxChars(m.maxChars);
  const chars = totalCharsOf(m.importantNotes, m.recentStudyLogs);
  const percent = maxChars > 0 ? Math.round((chars / maxChars) * 1000) / 10 : 0;
  return {
    chars,
    maxChars,
    remaining: Math.max(0, maxChars - chars),
    percent,
    overLimit: chars >= maxChars,
  };
}

/**
 * 从用户消息中提取「记住…… / 帮我记一下…… / 记下来……」的备忘正文。
 * 疑问句（记得吗 / 还记得 / 记住了吗等）不算指令，返回 ''。
 * @param {*} input
 * @returns {string}
 */
function extractMemoryNote(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return '';
  if (/记得吗|记住了吗|还记得|有没有记住|记不记得|记着吗/.test(raw)) return '';
  const re = /(?:^|[，,。.！!？?\s])(?:帮我|请你?|麻烦你?|给我)?(?:记一下|记下来|记住|记下|记着|记录一下)[：:，,\s]*(.*)$/;
  const match = re.exec(raw);
  if (!match) return '';
  let note = match[1].trim();
  note = note.replace(/^(?:哦|啊|喔|呀|吧|一下|这个|这件事|这件|：|:|，|,|\s)+/, '').trim();
  note = note.replace(/[。.！!？?~～…]+$/, '').trim();
  if (!note) return '';
  return normalizeText(note, MAX_NOTE_LENGTH);
}

/**
 * 拼装注入大模型的记忆摘要文本（未开启/为空返回 ''）。
 */
function formatMemorySummary(memory, maxLen) {
  if (!isPlainObject(memory) || memory.enabled === false) return '';
  const limit =
    typeof maxLen === 'number' && maxLen > 0 ? maxLen : MAX_PROMPT_SUMMARY_LENGTH;
  const notes = Array.isArray(memory.importantNotes) ? memory.importantNotes : [];
  const logs = Array.isArray(memory.recentStudyLogs) ? memory.recentStudyLogs : [];
  if (!notes.length && !logs.length) return '';
  const lines = [];
  const pushItem = (label, item) => {
    const t = isPlainObject(item) ? item.text : String(item || '');
    if (!t) return;
    lines.push(`- ${t}`);
  };
  if (notes.length) {
    lines.push('【重要备忘】');
    for (const item of notes) pushItem('note', item);
  }
  if (logs.length) {
    lines.push('【短期记忆栏】');
    for (const item of logs) pushItem('log', item);
  }
  const joined = lines.join('\n');
  if (charLength(joined) <= limit) return joined;
  return `${joined.slice(0, Math.max(0, limit - 1))}…`;
}

/** 本地去重精简规则：保留全部重要备忘（去重），学习记录去重并从最旧开始裁剪到目标字数内。 */
function buildLocalDraft(before, maxChars, nowIso) {
  const notes = normalizeItems(before && before.importantNotes, 'note', MAX_NOTE_LENGTH, nowIso);
  let logs = normalizeItems(before && before.recentStudyLogs, 'log', MAX_LOG_LENGTH, nowIso);
  const notesChars = totalCharsOf(notes, []);
  const budget = Math.max(0, Math.floor(clampMaxChars(maxChars) * DEFAULT_COMPACT_TARGET_RATIO) - notesChars);
  let logsChars = totalCharsOf([], logs);
  while (logs.length > 0 && logsChars > budget) {
    const removed = logs.shift();
    logsChars -= charLength(removed.text);
  }
  return { importantNotes: notes, recentStudyLogs: logs };
}

function tryParseJsonLoose(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  let s = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(s);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch (err) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch (err2) {
        return null;
      }
    }
    return null;
  }
}

function toTextArray(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
    else if (isPlainObject(item) && typeof item.text === 'string' && item.text.trim()) out.push(item.text.trim());
  }
  return out;
}

/**
 * 构造 AI 浓缩回调：调用聊天大模型合并久远流水账、保留重要备忘；失败返回 { ok:false } 让 store 走本地规则兜底。
 * @param {{aiClient?: object, getConfig?: Function, warn?: Function, now?: Function}} deps
 */
function createAiSummarizer(deps) {
  const d = isPlainObject(deps) ? deps : {};
  function logWarn(msg, err) {
    try {
      if (typeof d.warn === 'function') d.warn(`[Hakimi] ${msg}${err ? '：' + (err.message || err) : ''}`);
    } catch (e) {
      // ignore
    }
  }
  return async function summarize(input) {
    try {
      if (!d.aiClient || typeof d.aiClient.sendChatMessage !== 'function' || typeof d.getConfig !== 'function') {
        return { ok: false, reason: 'unavailable' };
      }
      const config = d.getConfig();
      if (!config) return { ok: false, reason: 'unavailable' };
      const notes = Array.isArray(input && input.importantNotes) ? input.importantNotes : [];
      const logs = Array.isArray(input && input.recentStudyLogs) ? input.recentStudyLogs : [];
      const maxChars = clampMaxChars(input && input.maxChars);
      const payload = {
        maxChars,
        importantNotes: notes.map((x) => (isPlainObject(x) ? x.text : String(x || ''))),
        recentStudyLogs: logs.map((x) => (isPlainObject(x) ? x.text : String(x || ''))),
      };
      const systemPrompt = [
        '你是桌宠「基米奈」的长期记忆整理助手。',
        '请把老板的双栏长期记忆浓缩瘦身，只输出一个 JSON 对象，不要输出任何解释或 Markdown 围栏。',
        'JSON 格式：{"importantNotes":["..."],"recentStudyLogs":["..."]}。',
        '规则：1) 重要备忘必须全部保留原意，可合并重复项，绝不丢弃；2) 短期记忆栏（近期日常聊天、近况状态、临时安排与学习表现）合并重复/相近的流水账，保留最近且关键的内容；',
        `3) 浓缩后总字数尽量不超过 maxChars 的 70%（约 ${Math.floor(maxChars * 0.7)} 字）；4) 每条精炼、中文、不要编造新事实。`,
      ].join('\n');
      const res = await d.aiClient.sendChatMessage({
        config,
        systemPrompt,
        history: [],
        text: JSON.stringify(payload),
        maxTokens: 1200,
      });
      if (!res || res.ok !== true) {
        logWarn('AI 浓缩记忆失败，改用本地规则');
        return { ok: false, reason: res && res.code ? res.code : 'ai-failed' };
      }
      const parsed = tryParseJsonLoose(res.content || res.reply);
      if (!isPlainObject(parsed)) {
        logWarn('AI 浓缩记忆返回内容无法解析，改用本地规则');
        return { ok: false, reason: 'parse-failed' };
      }
      return {
        ok: true,
        importantNotes: toTextArray(parsed.importantNotes),
        recentStudyLogs: toTextArray(parsed.recentStudyLogs),
      };
    } catch (err) {
      logWarn('AI 浓缩记忆异常，改用本地规则', err);
      return { ok: false, reason: 'exception' };
    }
  };
}

/**
 * 创建记忆存储。
 * @param {{dataDir?: string, warn?: (message: string) => void, now?: (() => Date|string|number|Date)}} [options]
 */
function createMemoryStore(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir = path.resolve(
    typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? opts.dataDir.trim()
      : path.join(__dirname, '..', '..', 'data')
  );
  const memoryPath = path.join(dataDir, MEMORY_FILE_NAME);
  const paths = Object.freeze({ dataDir, memoryPath });
  const warn = typeof opts.warn === 'function' ? opts.warn : (message) => console.warn(message);
  const nowOption = opts.now;

  function logWarn(message) {
    try {
      warn(message);
    } catch (err) {
      // ignore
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
      // fall through
    }
    return new Date().toISOString();
  }

  let memory = null; // 内存缓存的归一化记忆

  function writeMemoryFile(record) {
    const json = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      // ignore
    }
    const tmpPath = `${memoryPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, memoryPath);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        // ignore
      }
      logWarn(`[Hakimi] 原子写入记忆本失败（${err && err.message}），回退为直接写入`);
      try {
        fs.writeFileSync(memoryPath, json, 'utf8');
        return true;
      } catch (err2) {
        logWarn(`[Hakimi] 保存记忆本失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function loadMemory() {
    let text;
    try {
      text = fs.readFileSync(memoryPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        memory = emptyMemory();
        return memory;
      }
      logWarn(`[Hakimi] 读取记忆本失败（${memoryPath}）：${err && err.message}，已使用空记忆`);
      memory = emptyMemory();
      return memory;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      logWarn(`[Hakimi] 记忆本格式损坏（${memoryPath}）：${err && err.message}，已忽略并回落空记忆`);
      memory = emptyMemory();
      return memory;
    }
    if (!isPlainObject(parsed)) {
      logWarn(`[Hakimi] 记忆本格式非法（${memoryPath}）：顶层必须为对象，已忽略并回落空记忆`);
      memory = emptyMemory();
      return memory;
    }
    memory = normalizeMemory(parsed, isoNow());
    return memory;
  }

  function ensureLoaded() {
    if (!memory) loadMemory();
    return memory;
  }

  /** 持久化当前内存快照（不修改入参）。 */
  function persist(next) {
    const record = Object.assign({}, next, { updatedAt: isoNow() });
    memory = record;
    const persisted = writeMemoryFile(record);
    return persisted;
  }

  function getMemory() {
    return clone(ensureLoaded());
  }

  function getStats() {
    return computeStats(ensureLoaded());
  }

  /**
   * 保存记忆（部分 patch）：enabled / maxChars / importantNotes / recentStudyLogs。
   * 手动编辑双栏内容时清除过期待审草稿（避免旧草稿批准时覆盖新内容）；仅改开关/警戒线则保留草稿。
   */
  function saveMemory(patch) {
    const current = ensureLoaded();
    const p = isPlainObject(patch) ? patch : {};
    const nowIso = isoNow();
    const merged = {
      version: 1,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
      maxChars: p.maxChars !== undefined ? clampMaxChars(p.maxChars) : current.maxChars,
      importantNotes: current.importantNotes,
      recentStudyLogs: current.recentStudyLogs,
      pendingCompaction: current.pendingCompaction,
      updatedAt: current.updatedAt,
    };
    const contentEdited =
      Array.isArray(p.importantNotes) || Array.isArray(p.recentStudyLogs) || Array.isArray(p.shortTermLogs);
    if (Array.isArray(p.importantNotes)) {
      merged.importantNotes = normalizeItems(p.importantNotes, 'note', MAX_NOTE_LENGTH, nowIso);
    }
    const logsPatch = Array.isArray(p.recentStudyLogs)
      ? p.recentStudyLogs
      : Array.isArray(p.shortTermLogs)
      ? p.shortTermLogs
      : null;
    if (logsPatch) {
      merged.recentStudyLogs = normalizeItems(logsPatch, 'log', MAX_LOG_LENGTH, nowIso);
    }
    if (contentEdited) merged.pendingCompaction = null;
    const persisted = persist(merged);
    return { ok: true, persisted, memory: getMemory(), stats: getStats() };
  }

  function setEnabled(enabled) {
    return saveMemory({ enabled: !!enabled });
  }

  function setMaxChars(value) {
    return saveMemory({ maxChars: clampMaxChars(value) });
  }

  /**
   * 自动追加重要备忘。记忆关闭时跳过；重复文本不重复写入。
   * @returns {{ok:boolean, added?:boolean, duplicate?:boolean, disabled?:boolean, error?:string, id?:string, memory?:object}}
   */
  function addNote(text, meta) {
    const current = ensureLoaded();
    const clean = normalizeText(text, MAX_NOTE_LENGTH);
    if (!clean) return { ok: false, error: 'empty', memory: getMemory() };
    if (current.enabled === false) return { ok: false, disabled: true, error: 'disabled', memory: getMemory() };
    const exists = current.importantNotes.find((x) => x.text === clean);
    if (exists) return { ok: true, added: false, duplicate: true, id: exists.id, memory: getMemory() };
    const nowIso = isoNow();
    const item = { id: makeId('note'), text: clean, createdAt: nowIso };
    if (isPlainObject(meta) && typeof meta.source === 'string' && meta.source) item.source = meta.source;
    const next = Object.assign({}, current, {
      importantNotes: current.importantNotes.concat([item]),
      updatedAt: nowIso,
    });
    const persisted = persist(next);
    if (!persisted) logWarn('[Hakimi] 自动记录备忘落盘失败，已暂存内存');
    return { ok: true, added: true, id: item.id, persisted, memory: getMemory(), stats: getStats() };
  }

  /** 写入【短期记忆栏】（底层仍用 recentStudyLogs 字段，同时对外暴露给第三阶段调用）。 */
  function addRecentStudyLog(text, meta) {
    const current = ensureLoaded();
    const clean = normalizeText(text, MAX_LOG_LENGTH);
    if (!clean) return { ok: false, error: 'empty', memory: getMemory() };
    if (current.enabled === false) return { ok: false, disabled: true, error: 'disabled', memory: getMemory() };
    const exists = current.recentStudyLogs.find((x) => x.text === clean);
    if (exists) return { ok: true, added: false, duplicate: true, id: exists.id, memory: getMemory() };
    const nowIso = isoNow();
    const item = { id: makeId('log'), text: clean, createdAt: nowIso };
    if (isPlainObject(meta) && typeof meta.source === 'string' && meta.source) item.source = meta.source;
    const next = Object.assign({}, current, {
      recentStudyLogs: current.recentStudyLogs.concat([item]),
      updatedAt: nowIso,
    });
    const persisted = persist(next);
    if (!persisted) logWarn('[Hakimi] 学习记录落盘失败，已暂存内存');
    return { ok: true, added: true, id: item.id, persisted, memory: getMemory(), stats: getStats() };
  }

  function updateItem(listKey, id, text) {
    const current = ensureLoaded();
    const list = current[listKey];
    const idx = list.findIndex((x) => x.id === id);
    if (idx === -1) return { ok: false, error: 'not-found', memory: getMemory() };
    const clean = normalizeText(text, listKey === 'importantNotes' ? MAX_NOTE_LENGTH : MAX_LOG_LENGTH);
    if (!clean) return { ok: false, error: 'empty', memory: getMemory() };
    const nowIso = isoNow();
    const nextList = list.slice();
    nextList[idx] = Object.assign({}, list[idx], { text: clean, updatedAt: nowIso });
    const next = Object.assign({}, current, { [listKey]: nextList, updatedAt: nowIso });
    const persisted = persist(next);
    return { ok: true, persisted, memory: getMemory(), stats: getStats() };
  }

  function deleteItem(listKey, id) {
    const current = ensureLoaded();
    const list = current[listKey];
    const nextList = list.filter((x) => x.id !== id);
    if (nextList.length === list.length) return { ok: false, error: 'not-found', memory: getMemory() };
    const next = Object.assign({}, current, { [listKey]: nextList, updatedAt: isoNow() });
    const persisted = persist(next);
    return { ok: true, persisted, memory: getMemory(), stats: getStats() };
  }

  function updateNote(id, text) {
    return updateItem('importantNotes', id, text);
  }

  function deleteNote(id) {
    return deleteItem('importantNotes', id);
  }

  function updateStudyLog(id, text) {
    return updateItem('recentStudyLogs', id, text);
  }

  function deleteStudyLog(id) {
    return deleteItem('recentStudyLogs', id);
  }

  /**
   * 生成浓缩瘦身草稿并暂存到 pendingCompaction（绝不修改原 importantNotes / recentStudyLogs）。
   * @param {{summarize?: Function}} [draftOptions]
   */
  async function generateCompactionDraft(draftOptions) {
    const current = ensureLoaded();
    const nowIso = isoNow();
    const before = {
      importantNotes: clone(current.importantNotes),
      recentStudyLogs: clone(current.recentStudyLogs),
    };
    const beforeChars = totalCharsOf(before.importantNotes, before.recentStudyLogs);
    if (beforeChars === 0) {
      return { ok: false, error: 'empty', message: '记忆本还是空的，暂时不需要浓缩哦', memory: getMemory(), stats: getStats() };
    }
    const summarize =
      draftOptions && typeof draftOptions.summarize === 'function' ? draftOptions.summarize : null;
    let after = null;
    let engine = 'local';
    if (summarize) {
      try {
        const aiResult = await summarize({
          importantNotes: clone(before.importantNotes),
          recentStudyLogs: clone(before.recentStudyLogs),
          maxChars: current.maxChars,
          totalChars: beforeChars,
        });
        if (
          aiResult &&
          aiResult.ok === true &&
          Array.isArray(aiResult.importantNotes) &&
          Array.isArray(aiResult.recentStudyLogs)
        ) {
          const candidate = normalizeCollections(
            { importantNotes: aiResult.importantNotes, recentStudyLogs: aiResult.recentStudyLogs },
            nowIso
          );
          const candidateChars = totalCharsOf(candidate.importantNotes, candidate.recentStudyLogs);
          if (candidateChars > 0 && candidateChars < beforeChars) {
            after = candidate;
            engine = 'ai';
          }
        }
      } catch (err) {
        logWarn(`[Hakimi] 生成浓缩草稿时 AI 调用异常，改用本地规则：${err && err.message}`);
      }
    }
    if (!after) {
      after = buildLocalDraft(before, current.maxChars, nowIso);
    }
    const afterChars = totalCharsOf(after.importantNotes, after.recentStudyLogs);
    const draft = {
      createdAt: nowIso,
      engine,
      beforeChars,
      afterChars,
      before,
      after,
    };
    // 仅写入 pendingCompaction；原始双栏记忆原封不动
    const next = Object.assign({}, current, { pendingCompaction: draft, updatedAt: nowIso });
    const persisted = writeMemoryFile(next);
    memory = next;
    return { ok: true, persisted, generated: true, draft: clone(draft), memory: getMemory(), stats: getStats() };
  }

  /**
   * 达到/超过警戒线时自动拟草稿（聊天链路调用）。
   * 已有未过期的待审草稿（beforeChars ≥ 当前字数）时不重复生成。
   */
  async function maybeCreateCompactionDraft(draftOptions) {
    const current = ensureLoaded();
    if (current.enabled === false) return { ok: true, skipped: true, reason: 'disabled', memory: getMemory(), stats: getStats() };
    const stats = computeStats(current);
    if (!stats.overLimit) return { ok: true, skipped: true, reason: 'below-limit', memory: getMemory(), stats };
    const pending = current.pendingCompaction;
    if (pending && pending.beforeChars >= stats.chars) {
      return { ok: true, skipped: true, reason: 'pending-exists', memory: getMemory(), stats };
    }
    return generateCompactionDraft(draftOptions);
  }

  /** 批准草稿：将 after 真正落盘替换原双栏记忆，并清除草稿。 */
  function approveCompaction() {
    const current = ensureLoaded();
    const pending = current.pendingCompaction;
    if (!pending || !pending.after) {
      return { ok: false, error: 'no-pending-draft', message: '当前没有待审阅的浓缩草稿', memory: getMemory(), stats: getStats() };
    }
    const nowIso = isoNow();
    const next = Object.assign({}, current, {
      importantNotes: normalizeItems(pending.after.importantNotes, 'note', MAX_NOTE_LENGTH, nowIso),
      recentStudyLogs: normalizeItems(pending.after.recentStudyLogs, 'log', MAX_LOG_LENGTH, nowIso),
      pendingCompaction: null,
      updatedAt: nowIso,
    });
    const persisted = persist(next);
    return { ok: true, persisted, memory: getMemory(), stats: getStats() };
  }

  /** 取消草稿：清除 pendingCompaction，原记忆保持不变。 */
  function cancelCompaction() {
    const current = ensureLoaded();
    if (!current.pendingCompaction) {
      return { ok: true, persisted: true, memory: getMemory(), stats: getStats() };
    }
    const next = Object.assign({}, current, { pendingCompaction: null, updatedAt: isoNow() });
    const persisted = persist(next);
    return { ok: true, persisted, memory: getMemory(), stats: getStats() };
  }

  return {
    paths,
    getMemory,
    loadMemory,
    getStats,
    saveMemory,
    setEnabled,
    setMaxChars,
    addNote,
    addRecentStudyLog: addRecentStudyLog,
    addStudyLog: addRecentStudyLog,
    updateNote,
    deleteNote,
    updateStudyLog,
    deleteStudyLog,
    generateCompactionDraft,
    maybeCreateCompactionDraft,
    approveCompaction,
    cancelCompaction,
  };
}

module.exports = {
  MEMORY_FILE_NAME,
  DEFAULT_MAX_CHARS,
  MIN_MAX_CHARS,
  MAX_MAX_CHARS,
  MAX_NOTE_LENGTH,
  MAX_LOG_LENGTH,
  extractMemoryNote,
  formatMemorySummary,
  computeStats,
  normalizeMemory,
  normalizeItems,
  buildLocalDraft,
  createAiSummarizer,
  createMemoryStore,
};
