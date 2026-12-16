'use strict';

/**
 * Hakimi 桌宠 · 纯本地中文口语闹钟时间解析器（Task 3.1 模块 A）
 *
 * 零依赖、零 API 消耗、纯函数可单测：
 *  - 相对时间：10秒后提醒我喝水 / 25分钟后提醒喝水 / 半小时后提醒休息 /
 *              1小时30分钟后交报告 / 2个半小时后开会 / 三分钟后…（阿拉伯数字 + 中文数字 + 半）
 *  - 绝对时间：今天下午3点提醒复习 / 晚上11点交作业 / 明天早上8点半背单词 / 14:30提醒开会 /
 *              下午三点提醒我交作业 / 明天上午十点开会
 *    · 当天该时刻已过且未明说“今天” → 自动顺延到明天；
 *    · 时段换算：下午/傍晚/晚上/夜里 +12，中午 1~5 点 +12，晚上12点 → 次日 0 点。
 *  - 防误拦：时间短语必须位于句首（允许礼貌/填充前缀）或全句含明确闹钟意图词，否则返回 null。
 *  - 标题：自动剥离时间短语、日期词、提醒套话与语气词，空标题兜底「时间到啦！」。
 *  - 可选 AI 回退：仅当 looksLikeAlarmIntent 为真且本地未解析出时间、且已配置可用 AI 时，
 *    才由 createAlarmAiExtractor 调用一次轻量 JSON 提取；未配置/普通聊天绝不调用。
 *
 * 导出：
 *   parseAlarmText(text, now)  -> null | { title, triggerAt (epoch ms), kind: 'relative'|'absolute' }
 *   looksLikeAlarmIntent(text) -> boolean
 *   formatAlarmTime(triggerAtMs, now) -> string（今天 18:02 / 明天 08:30 / 12月20日 08:30）
 *   buildAlarmReply(parsed, now) -> string（基米奈傲娇口吻，含准确时间与事项）
 *   createAlarmAiExtractor({ aiClient, aiConfigStore, now }) -> async (text) => parsed | null
 *   parseChineseNumber(str)    -> number | null
 */

var DEFAULT_TITLE = '时间到啦！';

var CN_DIGITS = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

var DAYPART_ALT = '凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|夜间';
var CN_NUM_CHARS = '零〇一二两三四五六七八九十';
var UNIT_PATTERN = '(?:小时|钟头|分钟|秒钟|秒|分)';
var NUMBER_PATTERN = '(?:\\d+(?:\\.\\d+)?|[' + CN_NUM_CHARS + '百]+)';
var INTEGER_PATTERN = '(?:\\d{1,2}|[' + CN_NUM_CHARS + ']{1,3})';

var UNIT_ATOM =
  '(?:半\\s*个?\\s*(?:小时|钟头|分钟)|一?刻钟|' +
  NUMBER_PATTERN +
  '\\s*个?\\s*半?\\s*' +
  UNIT_PATTERN +
  ')';
var REL_TAIL_RE = new RegExp(
  '(?:过\\s*)?((?:' + UNIT_ATOM + '|半)(?:\\s*(?:' + UNIT_ATOM + '|半))*)' +
    '\\s*(?:之?后|以后)'
);
// “过10秒提醒我喝水”：句首“过 + 时长”可省略“后”
var REL_GUO_RE = new RegExp('过\\s*((?:' + UNIT_ATOM + '|半)(?:\\s*(?:' + UNIT_ATOM + '|半))*)');
var DUR_TOKEN_RE = new RegExp(
  '\\s*(\\d+(?:\\.\\d+)?|[' + CN_NUM_CHARS + '百]+)?\\s*(个)?\\s*(半)?\\s*(个)?\\s*' +
    '(小时|钟头|分钟|秒钟|秒|分|刻钟)\\s*(半)?',
  'g'
);

var ABS_COLON_RE = new RegExp('(' + DAYPART_ALT + ')?\\s*(\\d{1,2})\\s*[:：]\\s*(\\d{2})');
var ABS_DIAN_RE = new RegExp(
  '(' +
    DAYPART_ALT +
    ')?\\s*(' +
    INTEGER_PATTERN +
    ')\\s*(?:点|时)(?:钟)?(?:\\s*(半|一刻|三刻|整)|\\s*(' +
    INTEGER_PATTERN +
    ')\\s*分(?:\\s*(' +
    INTEGER_PATTERN +
    ')\\s*秒)?)?'
);
var DAY_WORD_RE = /(今天|今日|今晚|今早|今儿|明天|明日|明早|明晚|后天)/g;

var DAY_WORD_INFO = {
  今天: { offset: 0, explicitToday: true, daypart: '' },
  今日: { offset: 0, explicitToday: true, daypart: '' },
  今儿: { offset: 0, explicitToday: true, daypart: '' },
  今晚: { offset: 0, explicitToday: true, daypart: '晚上' },
  今早: { offset: 0, explicitToday: true, daypart: '早上' },
  明天: { offset: 1, explicitToday: false, daypart: '' },
  明日: { offset: 1, explicitToday: false, daypart: '' },
  明早: { offset: 1, explicitToday: false, daypart: '早上' },
  明晚: { offset: 1, explicitToday: false, daypart: '晚上' },
  后天: { offset: 2, explicitToday: false, daypart: '' },
};

var INTENT_RE = /闹钟|提醒我|提醒一下|提醒|叫我|叫醒我|叫醒|到点叫|到点提醒|喊我/;

// 无明确闹钟意图词、且时间短语位于句首时：过滤陈述/抱怨/疑问句（如「下午3点要开会好烦」）
var STATEMENT_RE = /[?？]|吗|为什么|怎么|好烦|烦死|讨厌|是不是|能不能|会不会|可不可以|行不行|好不好|呢\s*$/;
var MODAL_START_RE = /^(要|会|得|想|应该|可能|大概|也许|估计|准备|打算|将要|就要)/;

var PREFIX_FILLER_RE = new RegExp(
  '^(?:[\\s,，。、!！?？~～:：;；"\'“”‘’]|' +
    '提醒我一下|提醒我|提醒一下|提醒|叫我一声|叫我|到点叫我|叫醒我|' +
    '定一个闹钟|定个闹钟|设一个闹钟|设个闹钟|开个闹钟|定闹钟|设闹钟|闹钟|' +
    '今天|今日|今晚|今早|今儿|明天|明日|明早|明晚|后天|' +
    '请|帮我|帮忙|麻烦|给我|给本喵|给|那个|嗯|呃|哦|喔|哎|喂|对了|记得|别忘了|别忘|' +
    '我想|我要|要|想|你|本喵|一下|把)'
);

function toDate(now) {
  if (now instanceof Date && !isNaN(now.getTime())) return now;
  if (typeof now === 'number' && isFinite(now)) {
    var d = new Date(now);
    if (!isNaN(d.getTime())) return d;
  }
  return new Date();
}

function pad2(value) {
  var n = Math.floor(Number(value) || 0);
  return n < 10 ? '0' + n : String(n);
}

/**
 * 解析阿拉伯数字或中文数字（0~999 整数，支持“十五/二十/二十五/一百零五/两”等）。
 * @param {*} input
 * @returns {number|null}
 */
function parseChineseNumber(input) {
  if (typeof input === 'number') return isFinite(input) ? input : null;
  if (typeof input !== 'string') return null;
  var s = input.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  var section = 0;
  var number = 0;
  var touched = false;
  for (var i = 0; i < s.length; i += 1) {
    var ch = s.charAt(i);
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      number = CN_DIGITS[ch];
      touched = true;
    } else if (ch === '十') {
      if (number === 0) number = 1;
      section += number * 10;
      number = 0;
      touched = true;
    } else if (ch === '百') {
      if (number === 0) number = 1;
      section += number * 100;
      number = 0;
      touched = true;
    } else if (ch === '半') {
      if (s.length === 1) return 0.5;
      return null;
    } else {
      return null;
    }
  }
  if (!touched) return null;
  return section + number;
}

/** 解析单个数字 token（中文数字 / 阿拉伯数字 / 半）。 */
function parseNumberToken(token) {
  if (token === null || token === undefined) return null;
  var s = String(token).trim();
  if (!s) return null;
  if (s === '半') return 0.5;
  return parseChineseNumber(s);
}

/** 剥离允许出现在时间短语前的礼貌/填充/意图前缀，返回剩余内容。 */
function stripAllowedPrefix(prefix) {
  var s = typeof prefix === 'string' ? prefix : '';
  var guard = 0;
  while (guard < 30) {
    var next = s.replace(PREFIX_FILLER_RE, '').trim();
    if (next === s) break;
    s = next;
    guard += 1;
  }
  return s.trim();
}

/** 清理提醒事项标题（可能返回空串）；去掉标点、提醒套话、语气词。 */
function sanitizeTitle(raw) {
  var s = typeof raw === 'string' ? raw : '';
  s = s.replace(/[，,。.、;；:：!！?？~～"'“”‘’（）()\[\]【】]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  var guard = 0;
  while (guard < 30) {
    var next = s.replace(PREFIX_FILLER_RE, '').trim();
    if (next === s) break;
    s = next;
    guard += 1;
  }
  s = s.replace(/^[\s,，。.、;；:：!！?？~～"'“”‘’]+/, '');
  s = s.replace(/[\s吧呀啊哦哈啦嘛哟呢呗~～]+$/, '').trim();
  return s;
}

/** 清理提醒事项标题：空则兜底「时间到啦！」。 */
function cleanTitle(raw) {
  return sanitizeTitle(raw) || DEFAULT_TITLE;
}

/** 无明确意图词时，句首时间后的内容是否像一条提醒事项（而非陈述/抱怨/疑问）。 */
function looksLikeReminderContent(title) {
  if (!title) return false;
  if (STATEMENT_RE.test(title)) return false;
  if (MODAL_START_RE.test(title)) return false;
  return true;
}

/**
 * 判断是否明显包含闹钟/提醒意图（本地解析失败时供可选 AI 回退使用）。
 * @param {*} text
 * @returns {boolean}
 */
function looksLikeAlarmIntent(text) {
  if (typeof text !== 'string') return false;
  return INTENT_RE.test(text.trim());
}

/** 解析相对时长串（如 1小时30分钟 / 2个半小时 / 半小时）为毫秒；非法返回 null。 */
function parseDurationTokens(segment) {
  var seg = typeof segment === 'string' ? segment.trim() : '';
  if (!seg) return null;
  DUR_TOKEN_RE.lastIndex = 0;
  var totalMs = 0;
  var tokens = 0;
  var consumed = 0;
  var m;
  while ((m = DUR_TOKEN_RE.exec(seg))) {
    if (m.index !== consumed) return null;
    var unit = m[5];
    var unitMs;
    if (unit === '小时' || unit === '钟头') unitMs = 3600000;
    else if (unit === '分钟' || unit === '分') unitMs = 60000;
    else if (unit === '秒钟' || unit === '秒') unitMs = 1000;
    else if (unit === '刻钟') unitMs = 15 * 60000;
    else return null;

    var value;
    if (unit === '刻钟') {
      value = m[1] ? parseNumberToken(m[1]) : 1;
      if (value === null || !isFinite(value)) return null;
    } else if (m[3] === '半' && !m[1]) {
      value = 0.5;
    } else {
      if (m[1]) {
        value = parseNumberToken(m[1]);
        if (value === null || !isFinite(value)) return null;
      } else {
        value = 1;
      }
      if (m[3] === '半') value += 0.5;
      if (m[6] === '半') value += 0.5;
    }
    totalMs += value * unitMs;
    tokens += 1;
    consumed = DUR_TOKEN_RE.lastIndex;
  }
  if (!tokens || consumed !== seg.length) return null;
  if (!(totalMs > 0)) return null;
  return Math.round(totalMs);
}

function tryRelative(text, nowDate) {
  var m = REL_TAIL_RE.exec(text);
  if (!m) {
    var g = REL_GUO_RE.exec(text);
    if (g) {
      var gPrefix = text.slice(0, g.index);
      // “过”前只允许空白或礼貌前缀（如“帮我过10秒提醒我…”），避免误伤“经过3分钟…”
      if (stripAllowedPrefix(gPrefix) === '' || looksLikeAlarmIntent(text)) m = g;
    }
  }
  if (!m) return null;
  var durationMs = parseDurationTokens(m[1]);
  if (durationMs === null) return null;
  var prefix = text.slice(0, m.index);
  var intent = looksLikeAlarmIntent(text);
  if (stripAllowedPrefix(prefix) !== '' && !intent) return null;
  var restAfterTime = text.slice(m.index + m[0].length).trim();
  var rawTitle = sanitizeTitle(text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length));
  if (!intent) {
    // 无明确闹钟意图词：时间后的内容必须像提醒事项（过滤陈述/抱怨/疑问）
    if (MODAL_START_RE.test(restAfterTime)) return null;
    if (!rawTitle || !looksLikeReminderContent(rawTitle)) return null;
  }
  return {
    title: rawTitle || DEFAULT_TITLE,
    triggerAt: nowDate.getTime() + durationMs,
    kind: 'relative',
  };
}

function findDayWord(text, timeIndex) {
  DAY_WORD_RE.lastIndex = 0;
  var m;
  while ((m = DAY_WORD_RE.exec(text))) {
    var info = DAY_WORD_INFO[m[1]];
    if (!info) continue;
    var dayEnd = m.index + m[0].length;
    if (dayEnd > timeIndex) break;
    var gap = text.slice(dayEnd, timeIndex);
    if (stripAllowedPrefix(gap) === '') {
      return { index: m.index, end: dayEnd, word: m[1], info: info };
    }
  }
  return null;
}

function applyDaypart(daypart, hour) {
  if (!daypart) return { hour: hour, carryDay: 0 };
  if (daypart === '下午' || daypart === '傍晚') {
    return hour < 12 ? { hour: hour + 12, carryDay: 0 } : { hour: hour, carryDay: 0 };
  }
  if (daypart === '晚上' || daypart === '夜里' || daypart === '夜间') {
    if (hour === 12) return { hour: 0, carryDay: 1 };
    if (hour < 12) return { hour: hour + 12, carryDay: 0 };
    return { hour: hour, carryDay: 0 };
  }
  if (daypart === '中午') {
    if (hour >= 1 && hour <= 5) return { hour: hour + 12, carryDay: 0 };
    return { hour: hour, carryDay: 0 };
  }
  if (daypart === '凌晨') {
    if (hour === 12) return { hour: 0, carryDay: 0 };
    return { hour: hour, carryDay: 0 };
  }
  // 早上 / 早晨 / 上午：保持
  return { hour: hour, carryDay: 0 };
}

function tryAbsolute(text, nowDate) {
  var colon = ABS_COLON_RE.exec(text);
  var dian = ABS_DIAN_RE.exec(text);
  var useColon = false;
  if (colon && (!dian || colon.index <= dian.index)) useColon = true;
  else if (!dian) return null;

  var m = useColon ? colon : dian;
  if (!useColon) {
    // 防误伤：“一点点…/一点儿…”这类程度副词不是时间
    var afterChar = text.charAt(m.index + m[0].length);
    if (afterChar === '点' || afterChar === '儿') return null;
  }
  var daypart = m[1] || '';
  var hourRaw;
  var minute = 0;
  var second = 0;

  if (useColon) {
    hourRaw = Number(m[2]);
    minute = Number(m[3]);
    if (!isFinite(hourRaw) || hourRaw < 0 || hourRaw > 23) return null;
    if (!isFinite(minute) || minute < 0 || minute > 59) return null;
  } else {
    hourRaw = parseNumberToken(m[2]);
    if (hourRaw === null || !isFinite(hourRaw) || hourRaw < 0 || hourRaw > 23) return null;
    hourRaw = Math.round(hourRaw);
    var marker = m[3];
    if (marker === '半') minute = 30;
    else if (marker === '一刻') minute = 15;
    else if (marker === '三刻') minute = 45;
    else if (marker === '整') minute = 0;
    else if (m[4]) {
      var minVal = parseNumberToken(m[4]);
      if (minVal === null || !isFinite(minVal)) return null;
      minute = Math.round(minVal);
    }
    if (m[5]) {
      var secVal = parseNumberToken(m[5]);
      if (secVal === null || !isFinite(secVal)) return null;
      second = Math.round(secVal);
    }
    if (minute < 0 || minute > 59) return null;
    if (second < 0 || second > 59) return null;
  }

  var timeIndex = m.index;
  var intent = looksLikeAlarmIntent(text);
  var prefixText = stripAllowedPrefix(text.slice(0, timeIndex));
  if (prefixText !== '' && !intent) return null;

  var dayWord = findDayWord(text, timeIndex);
  var dayInfo = dayWord ? dayWord.info : { offset: 0, explicitToday: false, daypart: '' };
  var effectiveDaypart = daypart || dayInfo.daypart || '';
  var adjusted = applyDaypart(effectiveDaypart, hourRaw);

  var y = nowDate.getFullYear();
  var mo = nowDate.getMonth();
  var da = nowDate.getDate();
  var target = new Date(
    y,
    mo,
    da + dayInfo.offset + adjusted.carryDay,
    adjusted.hour,
    minute,
    second,
    0
  );
  if (!dayInfo.explicitToday && dayInfo.offset === 0 && target.getTime() <= nowDate.getTime()) {
    // 未明说“今天”且当天该时刻已过 → 自动顺延到明天
    target = new Date(
      y,
      mo,
      da + 1 + adjusted.carryDay,
      adjusted.hour,
      minute,
      second,
      0
    );
  }
  if (!isFinite(target.getTime())) return null;

  var removeStart = dayWord ? dayWord.index : timeIndex;
  var removeEnd = timeIndex + m[0].length;
  var remaining = text.slice(0, removeStart) + ' ' + text.slice(removeEnd);
  var rawTitle = sanitizeTitle(remaining);
  if (!intent) {
    // 无明确闹钟意图词、时间位于句首：内容必须像提醒事项，过滤陈述/抱怨/疑问句
    var restAfterTime = text.slice(removeEnd).trim();
    if (MODAL_START_RE.test(restAfterTime)) return null;
    if (!rawTitle || !looksLikeReminderContent(rawTitle)) return null;
  }
  return {
    title: rawTitle || DEFAULT_TITLE,
    triggerAt: target.getTime(),
    kind: 'absolute',
  };
}

/**
 * 解析中文口语提醒句。
 * @param {string} text
 * @param {Date|number} [now]
 * @returns {{title:string, triggerAt:number, kind:'relative'|'absolute'}|null}
 */
function parseAlarmText(text, now) {
  try {
    if (typeof text !== 'string') return null;
    var trimmed = text.trim();
    if (!trimmed) return null;
    var nowDate = toDate(now);
    var rel = tryRelative(trimmed, nowDate);
    if (rel) return rel;
    return tryAbsolute(trimmed, nowDate);
  } catch (err) {
    return null;
  }
}

/**
 * 格式化响铃时间：今天 HH:MM(:SS) / 明天 HH:MM / 后天 HH:MM / M月D日 HH:MM（跨年带年份）。
 * 秒数非 0 时附带秒数（如 10 秒后提醒）。
 */
function formatAlarmTime(triggerAtMs, now) {
  var d = new Date(Number(triggerAtMs));
  if (!isFinite(d.getTime())) return '';
  var base = toDate(now);
  var hhmm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  var hhmmss = hhmm + ':' + pad2(d.getSeconds());
  var todayStart = new Date(base.getFullYear(), base.getMonth(), base.getDate()).getTime();
  var targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  var diffDays = Math.round((targetStart - todayStart) / 86400000);
  if (diffDays === 0) return '今天 ' + (d.getSeconds() !== 0 ? hhmmss : hhmm);
  if (diffDays === 1) return '明天 ' + hhmm;
  if (diffDays === 2) return '后天 ' + hhmm;
  var dateStr = d.getMonth() + 1 + '月' + d.getDate() + '日';
  if (d.getFullYear() !== base.getFullYear()) dateStr = d.getFullYear() + '年' + dateStr;
  return dateStr + ' ' + hhmm;
}

/** 把毫秒差描述为口语时长：10秒 / 25分钟 / 30分钟 / 1小时30分钟 / 2小时30分钟。 */
function describeDuration(ms) {
  var totalSeconds = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  if (totalSeconds < 60) return totalSeconds + '秒';
  var totalMinutes = Math.round(totalSeconds / 60);
  if (totalMinutes < 60) return totalMinutes + '分钟';
  var hours = Math.floor(totalMinutes / 60);
  var mins = totalMinutes % 60;
  if (mins === 0) return hours + '小时';
  return hours + '小时' + mins + '分钟';
}

/**
 * 生成基米奈傲娇口吻的定时确认文案（含准确响铃时间与事项）。
 * @param {{title?:string, triggerAt:number, kind?:string}} parsed
 * @param {Date|number} [now]
 */
function buildAlarmReply(parsed, now) {
  var p = parsed && typeof parsed === 'object' ? parsed : {};
  var base = toDate(now);
  var title = typeof p.title === 'string' && p.title.trim() ? p.title.trim() : DEFAULT_TITLE;
  var triggerAt = Number(p.triggerAt);
  var when = formatAlarmTime(triggerAt, base);
  var relativePart = '';
  if (p.kind === 'relative' && isFinite(triggerAt)) {
    relativePart = '约' + describeDuration(triggerAt - base.getTime()) + '后';
  }
  var timePart = relativePart ? relativePart + '（' + when + '）' : when;
  return (
    '哼，本喵才不是专门替你记的呢——已经帮你定好闹钟：' +
    timePart +
    '提醒你「' +
    title +
    '」。到点可要乖乖点「收到啦」哦！'
  );
}

/**
 * 构造可选 AI 回退提取器：仅当明显含闹钟意图、已配置可用 AI 时才调用一次轻量 JSON 提取。
 * 任何未配置 / 失败 / 非法结果都安全返回 null（调用方继续走普通聊天）。
 */
function hasUsableAiConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  var keys = ['baseUrl', 'apiKey', 'chatModel', 'model'];
  for (var i = 0; i < keys.length; i += 1) {
    var v = config[keys[i]];
    if (typeof v === 'string' && v.trim() !== '') return true;
  }
  return false;
}

/**
 * 构造可选 AI 回退提取器：仅当明显含闹钟意图、已配置可用 AI 时才调用一次轻量 JSON 提取。
 * 任何未配置 / 失败 / 非法结果都安全返回 null（调用方继续走普通聊天）。
 * `now` 支持 Date / 毫秒数字 / 返回时间的函数；缺省为当前时间。
 */
function createAlarmAiExtractor(options) {
  var opts = options && typeof options === 'object' ? options : {};
  var aiClient = opts.aiClient || null;
  var aiConfigStore = opts.aiConfigStore || null;
  var nowOption = opts.now;
  var resolveNowDate = function () {
    if (typeof nowOption === 'function') {
      try {
        return toDate(nowOption());
      } catch (err) {
        return new Date();
      }
    }
    if (nowOption !== undefined && nowOption !== null) return toDate(nowOption);
    return new Date();
  };

  return async function extractAlarmWithAi(text) {
    try {
      if (typeof text !== 'string' || !text.trim()) return null;
      if (!looksLikeAlarmIntent(text)) return null;
      if (!aiClient || typeof aiClient.sendChatMessage !== 'function') return null;
      if (!aiConfigStore || typeof aiConfigStore.getConfig !== 'function') return null;

      var config = null;
      try {
        config = aiConfigStore.getConfig();
      } catch (err) {
        config = null;
      }
      if (!hasUsableAiConfig(config)) return null;
      if (typeof aiClient.isReady === 'function') {
        try {
          var readyRes = aiClient.isReady(config, 'chat');
          var readyOk =
            typeof readyRes === 'boolean' ? readyRes : !!(readyRes && readyRes.ready === true);
          if (!readyOk) return null;
        } catch (err) {
          return null;
        }
      }

      var now = resolveNowDate();
      var systemPrompt =
        '你是中文口语闹钟时间解析器。当前本地时间为 ' +
        now.toString() +
        '（时间戳 ' +
        now.getTime() +
        '）。把用户的话解析成闹钟，只返回一个 JSON 对象，不要任何解释：' +
        '{"title":"提醒事项（去掉提醒我/闹钟等套话）","triggerAt":"ISO 8601 时间或毫秒时间戳"}。' +
        '无法解析时返回 {"title":"","triggerAt":""}。';

      var result = await aiClient.sendChatMessage({
        config: config,
        systemPrompt: systemPrompt,
        text: text.trim(),
        stream: false,
        timeoutMs: 12000,
      });
      if (!result || result.ok !== true) return null;
      var content =
        typeof result.content === 'string' && result.content.trim()
          ? result.content
          : typeof result.reply === 'string'
          ? result.reply
          : '';
      content = content.trim();
      if (!content) return null;

      var jsonText = content
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/, '')
        .trim();
      var first = jsonText.indexOf('{');
      var last = jsonText.lastIndexOf('}');
      if (first !== -1 && last > first) jsonText = jsonText.slice(first, last + 1);
      var obj = JSON.parse(jsonText);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

      var title =
        typeof obj.title === 'string' && obj.title.trim()
          ? cleanTitle(obj.title.trim()).slice(0, 80)
          : DEFAULT_TITLE;
      var raw = obj.triggerAt !== undefined ? obj.triggerAt : obj.time;
      var ms = NaN;
      if (typeof raw === 'number' && isFinite(raw)) {
        ms = raw;
      } else if (typeof raw === 'string' && raw.trim()) {
        var rawStr = raw.trim();
        if (/^-?\d+(?:\.\d+)?$/.test(rawStr)) ms = Number(rawStr);
        else ms = Date.parse(rawStr);
      }
      if (!isFinite(ms)) return null;
      if (ms <= now.getTime()) return null;
      if (ms - now.getTime() > 60 * 86400000) return null;
      return { title: title || DEFAULT_TITLE, triggerAt: Math.round(ms), kind: 'absolute' };
    } catch (err) {
      return null;
    }
  };
}

module.exports = {
  parseAlarmText: parseAlarmText,
  looksLikeAlarmIntent: looksLikeAlarmIntent,
  formatAlarmTime: formatAlarmTime,
  buildAlarmReply: buildAlarmReply,
  createAlarmAiExtractor: createAlarmAiExtractor,
  parseChineseNumber: parseChineseNumber,
};
