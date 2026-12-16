'use strict';

/**
 * Hakimi 桌宠 · 聊天回复服务（模块 B · Task 2.1 升级）
 *
 * 纯 Node CommonJS 模块（主进程使用，不依赖 DOM / Electron）：
 *  - 已配置可用 AI 大脑（任意 OpenAI 兼容接口，或本地免密预设）时：
 *    调用 src/main/ai-client.js 走主进程内置 fetch（无跨域问题），注入基米奈傲娇猫娘伴学人设，
 *    并自动携带最近 10 轮短期多轮对话上下文；提供 clearHistory() 清空对话接口。
 *  - 未配置（缺 Base URL / 模型名 / API Key 且非本地免密预设）时：
 *    优雅返回傲娇猫娘中文提示（引导右键托盘 → 基础设置 → AI 大脑配置），绝不抛错、不阻塞本地功能。
 *  - 调用失败（超时 / 密钥无效 / 额度不足 / 地址不可达等）：
 *    返回 ok:true + 带友好原因的傲娇回复（meta.engine = 'ai-error'），聊天框照常展示，不崩溃。
 *  - 日志绝不输出明文 API Key。
 *
 * 契约：
 *  - 空白输入 → { ok:false, error:'empty' }
 *  - 成功 → { ok:true, reply, meta:{ engine, model?, at: ISO 时间 } }
 *  - 永不向调用方抛异常（内部全部捕获）。
 */

const aiClientMod = require('./ai-client.js');
const { DEFAULT_PERSONA_TEXT } = require('./persona-store.js');
const {
  extractMemoryNote,
  formatMemorySummary,
  createAiSummarizer,
} = require('./memory-store.js');

const MAX_CHAT_TEXT_LENGTH = 500;
const MAX_QUOTE_LENGTH = 18;
const DEFAULT_MAX_HISTORY_TURNS = 10;
const ENGINE_AI = 'ai';
const ENGINE_VISION = 'vision';
const ENGINE_UNCONFIGURED = 'ai-unconfigured';
const ENGINE_ERROR = 'ai-error';
const NOTE_HINT_TEXT = '✨已记下';
const MEMORY_ALERT_TEXT =
  '📌 记忆本字数已到警戒线，本喵已拟好浓缩瘦身草稿，请去「基础设置 → 可视化双栏记忆本」审阅并点「批准替换」（不批准不会改动原记忆）';

/** 基米奈（Hakimi）傲娇猫娘伴学系统提示词（与默认 data/persona.json 同源）。 */
const KIMINA_SYSTEM_PROMPT = DEFAULT_PERSONA_TEXT;

/** 看屏幕识图（Task 2.2 复用）时的补充提示词。 */
const KIMINA_VISION_ADDENDUM =
  '现在老板给你看了一张屏幕截图：请先快速看清题目/界面关键信息，再用精炼的傲娇猫娘口吻给出结论或解题思路，适合桌宠气泡阅读。';
const KIMINA_VISION_SYSTEM_PROMPT = [
  KIMINA_SYSTEM_PROMPT,
  '',
  KIMINA_VISION_ADDENDUM,
].join('\n');

const SETUP_HINT =
  '哼，本喵的大脑还没接通呢！请右键托盘图标 →「基础设置」→「AI 大脑配置」，填好接口地址、API Key 和模型名并保存，再来找本喵说话嘛。……才、才不是本喵在催你呢！';

const SETUP_HINT_WITH_REASON =
  '哼，本喵的大脑还没接通呢！请右键托盘图标 →「基础设置」→「AI 大脑配置」检查一下（{reason}），填好保存再来找本喵说话嘛。……才、才不是本喵在催你呢！';

// ------------------------------------------------------------------ 本地傲娇模板（降级 / 兼容保留）

const REPLY_TEMPLATES = Object.freeze({
  greeting: [
    '哼，听到「{quote}」……本喵才没有在等你呢，只是刚好醒着而已。',
    '你、你总算来啦？「{quote}」什么的，本喵就勉强回你一句好了。',
    '哼！「{quote}」？听见了听见了，别以为这样本喵就会高兴。',
  ],
  praise: [
    '哼，听到「{quote}」这种话……本喵、本喵才不会脸红呢！',
    '你、你的眼光还不错嘛，「{quote}」本喵就勉强收下了。',
    '「{quote}」？才、才不是因为你这么说本喵才开心的呢，笨蛋。',
  ],
  thanks: [
    '哼，算你还有点良心，「{quote}」本喵就勉为其难地收下吧。',
    '谢、谢什么呀，本喵只是顺手而已，才不是特意帮你的呢！',
    '「{quote}」？……好啦好啦，本喵知道了，下次也记得谢谢本喵哦。',
  ],
  farewell: [
    '哼，这么快就要走？「{quote}」本喵听见了啦，要记得回来找本喵哦。',
    '拜拜就拜拜嘛，本喵才、才不会想你的呢！',
    '「{quote}」……那、那本喵就勉强祝你做个好梦吧，不许梦到别的猫！',
  ],
  question: [
    '「{quote}」？这种问题也要问本喵，真是拿你没办法呢。',
    '哼，你问「{quote}」是想考本喵吗？本喵才没有不知道呢！',
    '「{quote}」……唔，本喵现在只负责陪你聊天，太难的等下次再问嘛。',
  ],
  default: [
    '哼，听到「{quote}」了啦，本喵只是在想要怎么回你而已。',
    '「{quote}」？唔……本喵勉强听懂一点点，你再多说几句嘛。',
    '别、别以为随便说点什么本喵就会理你！「{quote}」什么的，本喵勉强记下了。',
  ],
});

const EMPTY_REPLY = '哼，什么都不说就想让本喵理你？……才、才没有在等你开口呢，笨蛋。';
const NO_QUOTE_REPLY = '哼，只发标点符号的话本喵可看不懂，笨蛋。';

const CATEGORY_RULES = [
  {
    category: 'farewell',
    keywords: ['晚安', '再见', '拜拜', '回头见', '先走了', '我走了', '去睡', '睡觉去', 'bye', 'goodbye', 'good night', 'see you'],
  },
  {
    category: 'thanks',
    keywords: ['谢谢', '多谢', '感谢', '辛苦了', '谢啦', 'thanks', 'thank you', 'thx'],
  },
  {
    category: 'praise',
    keywords: ['可爱', '真棒', '好棒', '漂亮', '好看', '喜欢你', '喜欢', '厉害', '优秀', '天才', '聪明', '乖', '萌', '好听', '帅气', 'nice', 'good job', 'awesome', 'cute'],
  },
  {
    category: 'greeting',
    keywords: ['你好', '您好', '早上好', '上午好', '中午好', '下午好', '晚上好', '早安', '嗨', '哈喽', '在吗', '在不在', 'hello', 'hi', 'hey'],
  },
  {
    category: 'question',
    keywords: ['怎么', '为什么', '为啥', '如何', '什么', '能不能', '可不可以', '是不是', '有没有', '哪里', '哪儿', '几点', '谁', '吗', '呢', 'what', 'why', 'how', 'when', 'where', 'who'],
  },
];

let rotationCounter = 0;

function isFiniteNumber(value) {
  return typeof value === 'number' && isFinite(value);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isAsciiKeyword(keyword) {
  return /^[\x20-\x7e]+$/.test(keyword);
}

function containsKeyword(lowerText, keyword) {
  if (!keyword) return false;
  if (isAsciiKeyword(keyword)) {
    let idx = lowerText.indexOf(keyword);
    while (idx !== -1) {
      const before = idx === 0 ? '' : lowerText.charAt(idx - 1);
      const after = idx + keyword.length >= lowerText.length ? '' : lowerText.charAt(idx + keyword.length);
      const beforeOk = before === '' || !/[a-z0-9]/.test(before);
      const afterOk = after === '' || !/[a-z0-9]/.test(after);
      if (beforeOk && afterOk) return true;
      idx = lowerText.indexOf(keyword, idx + 1);
    }
    return false;
  }
  return lowerText.indexOf(keyword) !== -1;
}

function classifyText(text) {
  const lower = text.toLowerCase();
  for (let i = 0; i < CATEGORY_RULES.length; i += 1) {
    const rule = CATEGORY_RULES[i];
    for (let j = 0; j < rule.keywords.length; j += 1) {
      if (containsKeyword(lower, rule.keywords[j])) return rule.category;
    }
  }
  if (/[?？]/.test(text)) return 'question';
  return 'default';
}

/**
 * 规范化聊天文本：接受字符串或 { text }；非字符串返回 ''；
 * 压缩连续空白、首尾 trim；超过 MAX_CHAT_TEXT_LENGTH 截断（不劈开代理对）。
 */
function normalizeChatText(input) {
  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else if (input && typeof input === 'object' && typeof input.text === 'string') {
    raw = input.text;
  } else {
    return '';
  }
  const compressed = raw.replace(/\s+/g, ' ').trim();
  if (!compressed) return '';
  if (compressed.length <= MAX_CHAT_TEXT_LENGTH) return compressed;
  let out = compressed.slice(0, MAX_CHAT_TEXT_LENGTH);
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out.replace(/\s+$/, '');
}

function makeQuote(text) {
  let clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  clean = clean.replace(/[!！?？。.,，、~～…;；:：]+$/, '');
  if (!clean) return '';
  const chars = Array.from(clean);
  if (chars.length > MAX_QUOTE_LENGTH) {
    return chars.slice(0, MAX_QUOTE_LENGTH).join('') + '…';
  }
  return clean;
}

function fillTemplate(template, quote) {
  return template.split('{quote}').join(quote);
}

/** 本地傲娇猫娘短回复（离线模板；保留导出作极端降级与兼容）。 */
function generateLocalReply(text, options) {
  const normalized = normalizeChatText(text);
  if (!normalized) return EMPTY_REPLY;
  const quote = makeQuote(normalized);
  if (!quote) return NO_QUOTE_REPLY;

  const category = classifyText(normalized);
  const templates = REPLY_TEMPLATES[category] || REPLY_TEMPLATES.default;

  let index;
  if (options && isFiniteNumber(options.index)) {
    index = Math.abs(Math.floor(options.index));
  } else {
    index = rotationCounter;
    rotationCounter = (rotationCounter + 1) % 100000;
  }
  const template = templates[index % templates.length];
  const reply = fillTemplate(template, quote).trim();
  return reply || EMPTY_REPLY;
}

function defaultWarn(text) {
  try {
    if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      console.warn(text);
    }
  } catch (err) {
    /* ignore */
  }
}

function readIsoTime(nowFn) {
  try {
    const value = typeof nowFn === 'function' ? nowFn() : new Date();
    if (typeof value === 'string' && value.trim()) return value.trim();
    const date = value instanceof Date ? value : new Date(value);
    if (!isNaN(date.getTime())) return date.toISOString();
  } catch (err) {
    /* fall through */
  }
  try {
    return new Date().toISOString();
  } catch (err2) {
    return '';
  }
}

function trimAssistantReply(reply) {
  if (typeof reply !== 'string') return '';
  let out = reply.trim();
  if (!out) return '';
  // 桌宠气泡阅读保护：超长回复截断到 1800 字以内（不劈开代理对）
  const MAX_REPLY_LENGTH = 1800;
  if (out.length > MAX_REPLY_LENGTH) {
    out = out.slice(0, MAX_REPLY_LENGTH);
    if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
    out = out.replace(/\s+$/, '') + '…';
  }
  return out;
}

/**
 * 创建聊天服务实例。
 * @param {{
 *   aiClient?: { sendChatMessage: Function, sendVisionMessage?: Function, isReady?: Function, ownsApiKey?: Function },
 *   aiConfigStore?: { getConfig: Function },
 *   getConfig?: Function,
 *   config?: object,
 *   systemPrompt?: string,
 *   maxHistoryTurns?: number,
 *   now?: Function,
 *   warn?: Function
 * }} [options]
 * @returns {{ sendMessage: Function, sendVisionMessage: Function, clearHistory: Function, getHistory: Function }}
 */
function createChatService(options) {
  const opts = isPlainObject(options) ? options : {};
  const warnFn = typeof opts.warn === 'function' ? opts.warn : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  const systemPrompt =
    typeof opts.systemPrompt === 'string' && opts.systemPrompt.trim()
      ? opts.systemPrompt.trim()
      : KIMINA_SYSTEM_PROMPT;
  const configuredTurns = Number(opts.maxHistoryTurns);
  const maxHistoryTurns =
    Number.isFinite(configuredTurns) && configuredTurns > 0
      ? Math.floor(configuredTurns)
      : DEFAULT_MAX_HISTORY_TURNS;
  const maxHistoryMessages = maxHistoryTurns * 2;

  const aiClient =
    opts.aiClient &&
    (typeof opts.aiClient.sendChatMessage === 'function' ||
      typeof opts.aiClient.sendVisionMessage === 'function')
      ? opts.aiClient
      : aiClientMod.createAiClient({ warn: warnFn || undefined });

  // 人设存储（data/persona.json）与双栏长期记忆存储（data/memory.json）：均可选注入，缺失时保持 Task 2.1 行为
  const personaStore =
    opts.personaStore &&
    (typeof opts.personaStore.getPersona === 'function' || typeof opts.personaStore.getText === 'function')
      ? opts.personaStore
      : null;
  const memoryStore =
    opts.memoryStore &&
    (typeof opts.memoryStore.getMemory === 'function' ||
      typeof opts.memoryStore.addNote === 'function')
      ? opts.memoryStore
      : null;

  /** 短期多轮对话上下文：[{role:'user'|'assistant', content:string}]，仅内存保存。 */
  const history = [];

  function logWarn(message, err) {
    const detail =
      err !== undefined && err !== null ? '：' + (err && err.message ? err.message : String(err)) : '';
    const text = '[Hakimi] ' + message + detail;
    if (warnFn) {
      try {
        warnFn(text, err);
        return;
      } catch (e) {
        /* fall through */
      }
    }
    defaultWarn(text);
  }

  function readConfig() {
    try {
      if (typeof opts.getConfig === 'function') {
        const c = opts.getConfig();
        return isPlainObject(c) ? c : null;
      }
      if (opts.aiConfigStore && typeof opts.aiConfigStore.getConfig === 'function') {
        const c = opts.aiConfigStore.getConfig();
        return isPlainObject(c) ? c : null;
      }
      if (isPlainObject(opts.config)) return opts.config;
    } catch (err) {
      logWarn('读取 AI 配置失败', err);
    }
    return null;
  }

  function buildSetupHint(detail) {
    const d = typeof detail === 'string' ? detail.trim() : '';
    if (!d) return SETUP_HINT;
    return SETUP_HINT_WITH_REASON.split('{reason}').join(d);
  }

  // ---------------------------------------------------------------- 人设 + 长期记忆注入（Task 2.2）

  /** 读取当前生效的人设：优先 personaStore（data/persona.json），否则用构造参数/默认人设。 */
  function readBaseSystemPrompt() {
    if (personaStore) {
      try {
        let text = '';
        if (typeof personaStore.getPersona === 'function') {
          const p = personaStore.getPersona();
          if (p && typeof p.text === 'string') text = p.text;
        } else if (typeof personaStore.getText === 'function') {
          const t = personaStore.getText();
          if (typeof t === 'string') text = t;
        }
        if (text.trim()) return text.trim();
      } catch (err) {
        logWarn('读取自定义人设失败，使用默认人设', err);
      }
    }
    return systemPrompt;
  }

  function readMemorySnapshot() {
    if (!memoryStore) return null;
    try {
      const m = memoryStore.getMemory();
      return isPlainObject(m) ? m : null;
    } catch (err) {
      logWarn('读取长期记忆失败', err);
      return null;
    }
  }

  /** 已开启且有内容时拼接双栏记忆摘要；否则返回 ''。 */
  function buildMemoryContext() {
    const m = readMemorySnapshot();
    if (!m || m.enabled === false) return '';
    let summary = '';
    try {
      summary = formatMemorySummary(m);
    } catch (err) {
      summary = '';
    }
    if (!summary) return '';
    return ['', '【长期记忆（老板的长期备忘与短期记忆栏内容：近期日常聊天、近况、临时安排与学习表现，自然参考即可，不要生硬逐条复述）】', summary].join('\n');
  }

  /** 读取主人（User）设定；仅当非空时拼接【关于主人（User）的设定】段落，为空不追加任何文字。 */
  function readUserPersona() {
    if (!personaStore) return '';
    try {
      if (typeof personaStore.getPersona === 'function') {
        const p = personaStore.getPersona();
        if (p && typeof p.userPersona === 'string' && p.userPersona.trim()) return p.userPersona.trim();
        return '';
      }
      if (typeof personaStore.getUserPersona === 'function') {
        const u = personaStore.getUserPersona();
        if (typeof u === 'string' && u.trim()) return u.trim();
      }
    } catch (err) {
      logWarn('读取主人设定失败', err);
    }
    return '';
  }

  function buildUserPersonaContext() {
    const userPersona = readUserPersona();
    if (!userPersona) return '';
    return ['', '【关于主人（User）的设定】', userPersona].join('\n');
  }

  function buildChatSystemPrompt() {
    return readBaseSystemPrompt() + buildUserPersonaContext() + buildMemoryContext();
  }

  function buildVisionSystemPrompt(overridePrompt) {
    const override = typeof overridePrompt === 'string' && overridePrompt.trim() ? overridePrompt.trim() : '';
    if (override) return override + buildMemoryContext();
    if (personaStore) {
      return [readBaseSystemPrompt(), '', KIMINA_VISION_ADDENDUM].join('\n') + buildUserPersonaContext() + buildMemoryContext();
    }
    return KIMINA_VISION_SYSTEM_PROMPT + buildMemoryContext();
  }

  /** 识别「记住…/帮我记一下…/记下来…」并写入重要备忘栏；返回是否已记下。 */
  function recordMemoryNoteIfAny(text) {
    if (!memoryStore) return false;
    let note = '';
    try {
      note = extractMemoryNote(text);
    } catch (err) {
      note = '';
    }
    if (!note) return false;
    try {
      const m = readMemorySnapshot();
      if (m && m.enabled === false) return false;
      if (typeof memoryStore.addNote === 'function') {
        const res = memoryStore.addNote(note, { source: 'chat' });
        return !!(res && res.ok === true);
      }
      if (typeof memoryStore.saveMemory === 'function') {
        const notes = m && Array.isArray(m.importantNotes) ? m.importantNotes.slice() : [];
        notes.push({ text: note, createdAt: readIsoTime(nowFn) });
        const saved = memoryStore.saveMemory({ importantNotes: notes });
        return !!(saved && saved.ok === true);
      }
    } catch (err) {
      logWarn('自动记录长期备忘失败', err);
    }
    return false;
  }

  /**
   * 达到/超过警戒线时自动生成浓缩草稿（若尚未生成）并返回提醒文案；否则返回 ''。
   * 草稿仅暂存 pendingCompaction，绝不会自动覆盖原记忆。
   */
  async function evaluateMemoryAlert() {
    if (!memoryStore) return '';
    try {
      if (typeof memoryStore.getStats !== 'function' || typeof memoryStore.maybeCreateCompactionDraft !== 'function') {
        return '';
      }
      const stats = memoryStore.getStats();
      if (!stats || !stats.overLimit) return '';
      const summarizer = createAiSummarizer({
        aiClient,
        getConfig: readConfig,
        warn: (message) => logWarn(message),
      });
      await memoryStore.maybeCreateCompactionDraft({ summarize: summarizer });
      const m = readMemorySnapshot();
      if (m && m.pendingCompaction) return MEMORY_ALERT_TEXT;
      return '';
    } catch (err) {
      logWarn('生成/检查浓缩草稿失败', err);
      return '';
    }
  }

  /** 在气泡回复末尾附带轻提示（✨已记下 / 草稿提醒）；无提示时原样返回。 */
  function appendMemoryLines(reply, noteRecorded, memoryAlert) {
    const extras = [];
    if (noteRecorded) extras.push(NOTE_HINT_TEXT);
    if (memoryAlert) extras.push(memoryAlert);
    if (!extras.length) return reply;
    return `${reply}\n${extras.join('\n')}`;
  }

  function pushTurn(userText, assistantText) {
    history.push({ role: 'user', content: userText });
    history.push({ role: 'assistant', content: assistantText });
    while (history.length > maxHistoryMessages) history.shift();
  }

  function clearHistory() {
    history.length = 0;
    return { ok: true };
  }

  function getHistory() {
    return history.map((m) => ({ role: m.role, content: m.content }));
  }

  function snapshotHistory() {
    return history.map((m) => ({ role: m.role, content: m.content }));
  }

  /**
   * 发送一条聊天消息：配置可用时调用真实大模型，否则返回傲娇提示。永不抛异常。
   * - 人设优先读取 data/persona.json，其后拼接已开启的双栏记忆摘要；
   * - 用户说「记住…/帮我记一下…/记下来…」自动写入【重要备忘栏】并在回复末尾附带 ✨已记下；
   * - 双栏字数达到警戒线时自动拟浓缩草稿（仅暂存待批准），并在回复末尾提醒去设置中心审阅。
   * @param {string|{text:string}} payload
   */
  async function sendMessage(payload) {
    const text = normalizeChatText(payload);
    if (!text) return { ok: false, error: 'empty' };

    const noteRecorded = recordMemoryNoteIfAny(text);
    const memoryAlert = await evaluateMemoryAlert();

    const config = readConfig();
    if (!config) {
      return {
        ok: true,
        reply: appendMemoryLines(SETUP_HINT, noteRecorded, memoryAlert),
        meta: { engine: ENGINE_UNCONFIGURED, at: readIsoTime(nowFn), needsConfig: true },
      };
    }

    let ready = { ready: true };
    if (typeof aiClient.isReady === 'function') {
      try {
        ready = aiClient.isReady(config, 'chat') || { ready: true };
      } catch (err) {
        logWarn('AI 配置校验失败', err);
        ready = { ready: false, code: 'config-check-failed', message: '配置校验失败' };
      }
    }
    if (!ready || ready.ready !== true) {
      const code = ready && typeof ready.code === 'string' ? ready.code : 'unconfigured';
      const reason = ready && typeof ready.message === 'string' ? ready.message : '';
      return {
        ok: true,
        reply: appendMemoryLines(buildSetupHint(reason), noteRecorded, memoryAlert),
        meta: { engine: ENGINE_UNCONFIGURED, at: readIsoTime(nowFn), needsConfig: true, code },
      };
    }

    let result = null;
    try {
      result = await aiClient.sendChatMessage({
        config,
        systemPrompt: buildChatSystemPrompt(),
        history: snapshotHistory(),
        text,
      });
    } catch (err) {
      logWarn('调用大模型异常', err);
      result = { ok: false, code: 'client-exception', message: '调用大模型时发生未知异常' };
    }

    if (result && result.ok === true) {
      const reply = trimAssistantReply(result.content || result.reply);
      if (reply) {
        pushTurn(text, reply);
        const meta = { engine: ENGINE_AI, at: readIsoTime(nowFn) };
        if (typeof result.model === 'string' && result.model) meta.model = result.model;
        if (isFiniteNumber(result.latencyMs)) meta.latencyMs = Math.round(result.latencyMs);
        return { ok: true, reply: appendMemoryLines(reply, noteRecorded, memoryAlert), meta };
      }
      result = { ok: false, code: 'empty-response', message: '模型没有返回内容' };
    }

    const code = result && typeof result.code === 'string' ? result.code : 'request-failed';
    const message =
      result && typeof result.message === 'string' && result.message
        ? result.message
        : '大模型暂时没有回应';
    logWarn(`大模型回复失败（${code}）`);
    return {
      ok: true,
      reply: appendMemoryLines(
        `哼……本喵这会儿脑袋有点卡：${message}。去右键托盘图标 →「基础设置」→「AI 大脑配置」检查一下，再跟本喵说话嘛。`,
        noteRecorded,
        memoryAlert
      ),
      meta: { engine: ENGINE_ERROR, at: readIsoTime(nowFn), error: code },
    };
  }

  /**
   * 多模态识图入口：支持文本 + data:image/...;base64,... 图片。
   * 统一调用 OpenAI 兼容 content 数组结构，使用「识图模型」配置（未单独配置时沿用聊天配置）。
   * @param {{text?: string, images?: string[], systemPrompt?: string, timeoutMs?: number}|string} payload
   */
  async function sendVisionMessage(payload) {
    const p = isPlainObject(payload) ? payload : { text: typeof payload === 'string' ? payload : '' };
    const text = typeof p.text === 'string' ? p.text.trim() : '';
    const images = Array.isArray(p.images)
      ? p.images.filter((x) => typeof x === 'string' && x)
      : typeof p.image === 'string' && p.image
      ? [p.image]
      : [];
    const config = readConfig();
    if (!config) {
      return { ok: false, code: 'missing-config', message: '尚未配置 AI 大脑' };
    }
    if (typeof aiClient.sendVisionMessage !== 'function') {
      return { ok: false, code: 'vision-unavailable', message: '当前 AI 客户端不支持识图调用' };
    }
    try {
      return await aiClient.sendVisionMessage({
        config,
        systemPrompt: buildVisionSystemPrompt(p.systemPrompt),
        history: Array.isArray(p.history) ? p.history : [],
        text,
        images,
        timeoutMs: p.timeoutMs,
      });
    } catch (err) {
      logWarn('调用识图模型异常', err);
      return { ok: false, code: 'client-exception', message: '调用识图模型时发生未知异常' };
    }
  }

  /** 当前配置是否具备识图调用条件（供主进程在截屏前预检，避免无密钥时白闪一下）。 */
  async function canUseVision() {
    const config = readConfig();
    if (!config) return { ready: false, code: 'missing-config', message: '尚未配置 AI 大脑' };
    if (typeof aiClient.isReady === 'function') {
      try {
        const r = aiClient.isReady(config, 'vision');
        if (r && r.ready === true) return { ready: true };
        return {
          ready: false,
          code: r && typeof r.code === 'string' ? r.code : 'unconfigured',
          message: r && typeof r.message === 'string' ? r.message : '',
        };
      } catch (err) {
        logWarn('识图配置校验失败', err);
        return { ready: false, code: 'config-check-failed', message: '配置校验失败' };
      }
    }
    return { ready: true };
  }

  /**
   * 看屏幕识图聊天入口（高层封装）：把截图 data URL 与问题一并发给识图模型，
   * 返回与 sendMessage 同构的 `{ ok:true, reply, meta }`，并写入多轮历史 / 自动记事。
   * @param {{text?: string, images?: string[], image?: string, timeoutMs?: number}|string} payload
   */
  async function sendScreenMessage(payload) {
    const p = isPlainObject(payload) ? payload : { text: typeof payload === 'string' ? payload : '' };
    const rawText = typeof p.text === 'string' ? p.text.trim() : '';
    const text = normalizeChatText(rawText || '帮我看看屏幕') || '帮我看看屏幕';
    const images = [];
    if (Array.isArray(p.images)) {
      for (const item of p.images) {
        if (typeof item === 'string' && /^data:image\//i.test(item.trim())) images.push(item.trim());
      }
    }
    if (!images.length && typeof p.image === 'string' && /^data:image\//i.test(p.image.trim())) {
      images.push(p.image.trim());
    }

    const noteRecorded = recordMemoryNoteIfAny(rawText);
    const memoryAlert = await evaluateMemoryAlert();

    if (!images.length) {
      return {
        ok: true,
        reply: appendMemoryLines('哼…本喵没收到屏幕截图啦，这样可没办法帮你看屏幕呢。', noteRecorded, memoryAlert),
        meta: { engine: ENGINE_ERROR, at: readIsoTime(nowFn), error: 'missing-image' },
      };
    }

    const config = readConfig();
    if (!config) {
      return {
        ok: true,
        reply: appendMemoryLines(SETUP_HINT, noteRecorded, memoryAlert),
        meta: { engine: ENGINE_UNCONFIGURED, at: readIsoTime(nowFn), needsConfig: true },
      };
    }
    if (typeof aiClient.sendVisionMessage !== 'function') {
      return {
        ok: true,
        reply: appendMemoryLines('哼……本喵这会儿没法看屏幕，当前 AI 客户端不支持识图调用呢。', noteRecorded, memoryAlert),
        meta: { engine: ENGINE_ERROR, at: readIsoTime(nowFn), error: 'vision-unavailable' },
      };
    }
    const ready = await canUseVision();
    if (!ready.ready) {
      return {
        ok: true,
        reply: appendMemoryLines(buildSetupHint(ready.message || ''), noteRecorded, memoryAlert),
        meta: {
          engine: ENGINE_UNCONFIGURED,
          at: readIsoTime(nowFn),
          needsConfig: true,
          code: ready.code || 'unconfigured',
        },
      };
    }

    let result = null;
    try {
      result = await aiClient.sendVisionMessage({
        config,
        systemPrompt: buildVisionSystemPrompt(undefined),
        history: snapshotHistory(),
        text,
        images,
        timeoutMs: p.timeoutMs,
      });
    } catch (err) {
      logWarn('调用识图模型异常', err);
      result = { ok: false, code: 'client-exception', message: '调用识图模型时发生未知异常' };
    }

    if (result && result.ok === true) {
      const reply = trimAssistantReply(result.content || result.reply);
      if (reply) {
        pushTurn(text, reply);
        const meta = { engine: ENGINE_VISION, at: readIsoTime(nowFn) };
        if (typeof result.model === 'string' && result.model) meta.model = result.model;
        if (isFiniteNumber(result.latencyMs)) meta.latencyMs = Math.round(result.latencyMs);
        return { ok: true, reply: appendMemoryLines(reply, noteRecorded, memoryAlert), meta };
      }
      result = { ok: false, code: 'empty-response', message: '模型没有返回内容' };
    }

    const code = result && typeof result.code === 'string' ? result.code : 'request-failed';
    const message =
      result && typeof result.message === 'string' && result.message
        ? result.message
        : '识图模型暂时没有回应';
    logWarn(`识图模型回复失败（${code}）`);
    return {
      ok: true,
      reply: appendMemoryLines(
        `哼……本喵眯着眼也没看清屏幕上的内容：${message}。去右键托盘图标 →「基础设置」→「AI 大脑配置」检查一下识图模型嘛。`,
        noteRecorded,
        memoryAlert
      ),
      meta: { engine: ENGINE_ERROR, at: readIsoTime(nowFn), error: code },
    };
  }

  return {
    sendMessage,
    sendVisionMessage,
    sendScreenMessage,
    canUseVision,
    clearHistory,
    getHistory,
  };
}

module.exports = {
  createChatService,
  generateLocalReply,
  normalizeChatText,
  KIMINA_SYSTEM_PROMPT,
  KIMINA_VISION_SYSTEM_PROMPT,
  SETUP_HINT,
  SETUP_HINT_WITH_REASON,
  NOTE_HINT_TEXT,
  MEMORY_ALERT_TEXT,
  ENGINE_AI,
  ENGINE_VISION,
  ENGINE_UNCONFIGURED,
  ENGINE_ERROR,
  DEFAULT_MAX_HISTORY_TURNS,
  MAX_CHAT_TEXT_LENGTH,
  MAX_QUOTE_LENGTH,
  REPLY_TEMPLATES,
};
