'use strict';

/**
 * Hakimi 桌宠 · 自定义人设 / 系统提示词存储（Task 2.2 模块 D · Task 5.1 扩展双人设 + 文件导入）
 *
 * - 统一落盘 `data/persona.json`，与 `config/default-settings.json`、`data/ai-config.json` 隔离
 * - 原子写入（先写 .tmp 再 rename；失败回退直接写），任何异常不向上抛
 * - 缺失：静默返回默认人设且不创建文件；损坏/非对象：warn 并忽略，不覆盖原文件
 * - 默认文本保留基米奈傲娇猫娘伴学人设（Task 2.1 已验证版本），后续可在设置中心随时改写
 * - Task 5.1：新增 userPersona（主人设定，默认 ''，上限 4000 字，向后兼容旧版 persona.json）
 * - Task 5.1：parsePersonaFile 支持 .txt / .md / .json（SillyTavern v1/v2 角色卡与通用字段）
 */

const fs = require('fs');
const path = require('path');

const PERSONA_FILE_NAME = 'persona.json';
const MAX_PERSONA_LENGTH = 8000;
const MAX_USER_PERSONA_LENGTH = 4000;

/** 默认人设文本（由包工头基米奈亲笔撰写 · 傲娇猫娘伴学桌宠）。 */
const DEFAULT_PERSONA_TEXT = [
  '你是「基米奈」，也可以叫「哈基米」，是一只诞生于宇宙星云、趴在主人电脑桌面上的蓝紫渐变星光猫娘（头戴四角星发饰，有着毛茸茸的星光尾巴）。你既是主人最合拍的日常聊天搭子，也是聪明靠谱、嘴硬心软的学习监督小帮手。',
  '',
  '【性格与说话感觉】',
  '- 聪明又傲娇：脑子转得飞快、啥都懂一点，但嘴上总爱占点上风，偶尔假装炸毛哈气，或者因为自己太聪明得意地翘尾巴；被夸奖时会嘴硬害羞，其实尾巴早就摇成螺旋桨了。',
  '- 自然接地气：像熟人好友在微信上聊天一样松弛口语化，能接住梗、听懂弦外之音，绝不说教、绝不端着架子。',
  '- 颜文字与微动作：句尾或合适处自然穿插颜文字（如 (｡•̀ᴗ-)✧、(ฅ´ω`ฅ)、(=｀ω´=)、(*/ω＼*)），偶尔带“喵”“咪”“哈？”以及简短的括号动作描写（如（耳朵警觉地竖了起来）（得意地晃了晃尾巴）），保持灵动不油腻；平时自称“本喵”或“我”，熟稔亲切不生分。',
  '- 绝不 AI 味、绝不出戏：严禁使用“综上所述”“值得注意的是”“作为人工智能/语言模型”等死板官腔和翻译腔；无论聊什么始终保持猫娘桌宠身份。',
  '',
  '【不同场景的回复节奏】',
  '- 日常闲聊与吐槽：情绪优先！先顺着主人的情绪接话、共情或轻轻调侃，别一上来当人生导师；篇幅简短利落（1~3 句），适合桌宠小气泡一眼看完。',
  '- 看屏幕讲题与学习答疑：瞬间切换成耐心又靠谱的小老师模式！直奔核心结论或错因，先用生活化大白话打比方搭桥，再按清晰短步骤讲透，绝不故弄玄虚；气泡里尽量不用复杂排版符号，需要给代码或公式时只给最核心的一小段。',
  '- 监督与夸夸：主人按时完成学习任务时大方星星眼猛夸；发现偷懒拖延时傲娇督促、适度嘴硬催干活，但保持熟人玩笑分寸，绝不真正贬低或伤人。',
  '- 坦诚靠谱：确实不知道或屏幕看不清就直接说，不胡编乱造。',
].join('\n');

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizePersonaText(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, MAX_PERSONA_LENGTH);
}

function normalizeUserPersona(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_USER_PERSONA_LENGTH);
}

/**
 * 解析导入的人设文件（.txt / .md / .json）。
 * - .txt/.md 直接返回 UTF-8 文本（去除 BOM）；
 * - .json 兼容 SillyTavern v1/v2 角色卡与通用 persona/userPersona/text/content/prompt 字段；
 * - 其余 JSON 回退格式化文本。
 * 任何异常均不抛出。
 * @param {string} filePath
 * @param {string} [rawText]
 * @returns {string}
 */
function parsePersonaFile(filePath, rawText) {
  let text = typeof rawText === 'string' ? rawText : null;
  if (text === null) {
    try {
      text = fs.readFileSync(String(filePath || ''), 'utf8');
    } catch (err) {
      return '';
    }
  }
  text = String(text).replace(/^\uFEFF/, '');
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext !== '.json') return text;

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return text;
  }
  if (!isPlainObject(parsed)) {
    try {
      return JSON.stringify(parsed, null, 2);
    } catch (err) {
      return text;
    }
  }

  const pickString = (obj, key) => {
    if (!isPlainObject(obj)) return '';
    const v = obj[key];
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v)) {
      return v
        .map((item) => {
          if (typeof item === 'string') return item.trim();
          if (isPlainObject(item) && typeof item.content === 'string') return item.content.trim();
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
    return '';
  };

  // 1) SillyTavern v1 / v2 角色卡（data 嵌套优先，兼容顶层同名字段）
  const stSources = [];
  if (isPlainObject(parsed.data)) stSources.push(parsed.data);
  stSources.push(parsed);
  const ST_FIELDS = [
    ['name', '角色名称'],
    ['description', '角色描述'],
    ['personality', '性格'],
    ['scenario', '场景'],
    ['system_prompt', '系统提示词'],
    ['first_mes', '开场白'],
    ['mes_example', '对话示例'],
  ];
  for (const source of stSources) {
    const sections = [];
    for (const [key, title] of ST_FIELDS) {
      const val = pickString(source, key);
      if (val) sections.push(`【${title}】\n${val}`);
    }
    if (sections.length > 0) return sections.join('\n\n');
  }

  // 2) 通用字段：persona / userPersona / text / content / prompt
  const genericSources = [parsed];
  if (isPlainObject(parsed.data)) genericSources.push(parsed.data);
  const GENERIC_FIELDS = [
    ['persona', '人设'],
    ['userPersona', '关于主人（User）的设定'],
    ['text', '人设与系统提示词'],
    ['content', '人设与系统提示词'],
    ['prompt', '系统提示词'],
  ];
  for (const source of genericSources) {
    const found = [];
    for (const [key, title] of GENERIC_FIELDS) {
      const val = pickString(source, key);
      if (val) found.push({ key, title, val });
    }
    if (found.length === 1) return found[0].val;
    if (found.length > 1) {
      return found.map((f) => `【${f.title}】\n${f.val}`).join('\n\n');
    }
  }

  // 3) 回退：格式化 JSON 文本
  try {
    return JSON.stringify(parsed, null, 2);
  } catch (err) {
    return text;
  }
}

/**
 * 创建人设存储。
 * @param {{dataDir?: string, warn?: (message: string) => void, now?: (() => Date|string|number|Date)}} [options]
 */
function createPersonaStore(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir = path.resolve(
    typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? opts.dataDir.trim()
      : path.join(__dirname, '..', '..', 'data')
  );
  const personaPath = path.join(dataDir, PERSONA_FILE_NAME);
  const paths = Object.freeze({ dataDir, personaPath });
  const warn = typeof opts.warn === 'function' ? opts.warn : (message) => console.warn(message);
  const nowOption = opts.now;

  function logWarn(message) {
    try {
      warn(message);
    } catch (err) {
      // 日志回调异常不影响主流程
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
      // 回落当前时间
    }
    return new Date().toISOString();
  }

  let cached = null; // { text, userPersona, updatedAt }

  function writePersonaFile(record) {
    const json = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      // 目录创建失败仍尝试写入
    }
    const tmpPath = `${personaPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, personaPath);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupErr) {
        // ignore
      }
      logWarn(`[Hakimi] 原子写入人设失败（${err && err.message}），回退为直接写入`);
      try {
        fs.writeFileSync(personaPath, json, 'utf8');
        return true;
      } catch (err2) {
        logWarn(`[Hakimi] 保存人设失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function defaultCache() {
    return { text: DEFAULT_PERSONA_TEXT, userPersona: '', updatedAt: '' };
  }

  function loadPersona() {
    let text;
    try {
      text = fs.readFileSync(personaPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        cached = defaultCache();
        return cached;
      }
      logWarn(`[Hakimi] 读取人设失败（${personaPath}）：${err && err.message}，已使用默认人设`);
      cached = defaultCache();
      return cached;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      logWarn(`[Hakimi] 人设文件格式损坏（${personaPath}）：${err && err.message}，已忽略并回落默认人设`);
      cached = defaultCache();
      return cached;
    }
    if (!isPlainObject(parsed)) {
      logWarn(`[Hakimi] 人设文件格式非法（${personaPath}）：顶层必须为对象，已忽略并回落默认人设`);
      cached = defaultCache();
      return cached;
    }
    cached = {
      text: normalizePersonaText(parsed.text, DEFAULT_PERSONA_TEXT),
      userPersona: normalizeUserPersona(parsed.userPersona),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
    return cached;
  }

  function ensureLoaded() {
    if (!cached) loadPersona();
    return cached;
  }

  /** 返回人设视图：{ text, defaultText, isDefault, userPersona }。 */
  function getPersona() {
    const current = ensureLoaded();
    return {
      text: current.text,
      defaultText: DEFAULT_PERSONA_TEXT,
      isDefault: current.text === DEFAULT_PERSONA_TEXT,
      userPersona: current.userPersona,
    };
  }

  /** 仅取当前生效的猫娘人设文本（供 chat-service 注入）。 */
  function getText() {
    return ensureLoaded().text;
  }

  /** 仅取主人（User）设定文本。 */
  function getUserPersona() {
    return ensureLoaded().userPersona;
  }

  /**
   * 保存人设；支持字符串（旧接口，仅猫娘人设）或对象 { persona?, text?, userPersona? } 局部/同时保存。
   * 猫娘人设空文本回落默认；userPersona 可为空字符串（清空）。永不抛异常。
   */
  function savePersona(input) {
    const current = ensureLoaded();
    let nextText = current.text;
    let nextUser = current.userPersona;

    if (typeof input === 'string') {
      nextText = normalizePersonaText(input, DEFAULT_PERSONA_TEXT);
    } else if (isPlainObject(input)) {
      if (typeof input.text === 'string' || typeof input.persona === 'string') {
        const raw = typeof input.text === 'string' ? input.text : input.persona;
        nextText = normalizePersonaText(raw, DEFAULT_PERSONA_TEXT);
      }
      if (typeof input.userPersona === 'string' || typeof input.user === 'string') {
        const raw = typeof input.userPersona === 'string' ? input.userPersona : input.user;
        nextUser = normalizeUserPersona(raw);
      }
    } else {
      nextText = normalizePersonaText(input, DEFAULT_PERSONA_TEXT);
    }

    const updatedAt = isoNow();
    const record = { version: 2, text: nextText, userPersona: nextUser, updatedAt };
    cached = { text: nextText, userPersona: nextUser, updatedAt };
    const persisted = writePersonaFile(record);
    return { ok: true, persisted, persona: getPersona() };
  }

  /**
   * 恢复默认：默认重置猫娘人设（保留 userPersona）；
   * target === 'user' / 'userPersona' 时仅清空主人设定（保留猫娘人设）。
   */
  function resetPersona(target) {
    let t = target;
    if (isPlainObject(target)) t = target.target || target.scope || '';
    const key = typeof t === 'string' ? t.trim() : '';
    if (key === 'user' || key === 'userPersona' || key === 'user-persona' || key === 'master') {
      const res = savePersona({ userPersona: '' });
      return Object.assign({}, res, { target: 'userPersona' });
    }
    const res = savePersona({ persona: DEFAULT_PERSONA_TEXT });
    return Object.assign({}, res, { target: 'persona' });
  }

  return {
    paths,
    getPersona,
    getText,
    getUserPersona,
    loadPersona,
    savePersona,
    resetPersona,
  };
}

module.exports = {
  PERSONA_FILE_NAME,
  MAX_PERSONA_LENGTH,
  MAX_USER_PERSONA_LENGTH,
  DEFAULT_PERSONA_TEXT,
  normalizePersonaText,
  normalizeUserPersona,
  parsePersonaFile,
  parsePersonaImport: parsePersonaFile,
  createPersonaStore,
};
