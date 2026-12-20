'use strict';

/**
 * Hakimi 桌宠 · 学习计划引擎（Task 3.3 模块 A + Task 5.2 模块 A 升级）
 *
 * - 配置与任务持久化到 data/study-plan.json（.tmp → rename 原子写，失败回退直写；不碰 default-settings.json）
 * - 纯本地自然语言解析（0 API 费用）：多任务建计划 / 口语打卡完成 / 口语商量延期 / 未来日期预约
 * - 三段式反馈状态机：按时完成 praise / 到点未汇报 remind / 超时仍未完成 hiss
 * - Task 5.2：无截止时间任务（deadlineAt: null，不触发到点/超时/哈气）、手动增删改、多步撤销栈（上限 15）、
 *   AI 文本/文件/记忆库提取计划、scheduledFuture 每日 0 接口费合并、学习成就档案自动归档、免打扰队列联动
 * - 所有依赖（时钟/定时器/IPC/状态回调/记忆本/AI/档案/免打扰）均可注入，纯 Node 可单测
 */

const fs = require('fs');
const path = require('path');

const STUDY_PLAN_FILENAME = 'study-plan.json';
const STUDY_PLAN_IPC_CHANNELS = Object.freeze({
  getState: 'study-plan:get-state',
  action: 'study-plan:action',
  event: 'study-plan:event',
});
const OVERDUE_MINUTES_DEFAULT = 15;
const OVERDUE_MINUTES_MIN = 1;
const OVERDUE_MINUTES_MAX = 120;
const DEFAULT_TICK_INTERVAL_MS = 15000;
const VALID_STATUSES = Object.freeze(['pending', 'reminded', 'overdue', 'done']);
const MAX_UNDO_STEPS = 15;
const AI_PLAN_TIMEOUT_MS = 25000;
const MAX_FUTURE_ITEMS = 200;
const MAX_IMPORT_TEXT_CHARS = 6000;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function normalizeOverdueMinutes(value) {
  return clampInt(value, OVERDUE_MINUTES_MIN, OVERDUE_MINUTES_MAX, OVERDUE_MINUTES_DEFAULT);
}

function dateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${y}-${m < 10 ? '0' + m : m}-${day < 10 ? '0' + day : day}`;
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatClock(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatTime(ms) {
  const d = new Date(ms);
  return `${dateKey(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// ------------------------------------------------------------------ 文本解析

const CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function parseChineseNumber(raw) {
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === '十') return 10;
  if (raw.indexOf('十') !== -1) {
    const parts = raw.split('十');
    const tens = parts[0] ? CN_DIGITS[parts[0]] : 1;
    const ones = parts[1] ? CN_DIGITS[parts[1]] : 0;
    if (tens === undefined || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (raw.length === 1 && CN_DIGITS[raw] !== undefined) return CN_DIGITS[raw];
  return null;
}

/**
 * 从一段文本中识别截止时间（绝对时间点或相对时长）。
 * @returns {{deadlineAt:number, matchedText:string, kind:'absolute'|'relative', minutes?:number}|null}
 */
function extractDeadline(text, baseMs) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const base = Number.isFinite(baseMs) ? baseMs : Date.now();

  // 1) 相对时长：「半小时内」「20分钟内」「1小时内」「一个半小时」
  const relRe = /(?:在|于)?\s*(?:(\d+(?:\.\d+)?)\s*(?:个)?\s*(分钟|分|小时|钟头)|(半)\s*个?\s*小时|半小时)\s*(?:内|之内|以内)/;
  const rel = relRe.exec(text);
  if (rel) {
    let minutes = 0;
    if (rel[3]) minutes = 30;
    else if (rel[1]) {
      const n = Number(rel[1]);
      minutes = rel[2] === '小时' || rel[2] === '钟头' ? n * 60 : n;
    }
    if (minutes > 0 && Number.isFinite(minutes)) {
      const rounded = Math.round(minutes);
      return { deadlineAt: base + rounded * 60000, matchedText: rel[0], kind: 'relative', minutes: rounded };
    }
  }

  // 2) 绝对时间点：HH:MM 或 X点(半)
  const absRe = /(?:在|于)?\s*(上午|早上|凌晨|中午|下午|晚上|傍晚)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:(?:点|时)\s*(半|一刻|三刻)?|[:：]\s*(\d{1,2}))\s*(?:前|之前|以前|之内|以内|内)?/;
  const abs = absRe.exec(text);
  if (!abs) return null;
  const period = abs[1] || '';
  const hourNum = parseChineseNumber(abs[2]);
  if (hourNum === null || hourNum < 0 || hourNum > 24) return null;
  let hh = hourNum;
  let mm = 0;
  if (abs[3] === '半') mm = 30;
  else if (abs[3] === '一刻') mm = 15;
  else if (abs[3] === '三刻') mm = 45;
  else if (abs[4] !== undefined) {
    mm = Number(abs[4]);
    if (!Number.isFinite(mm) || mm < 0 || mm > 59) return null;
  }
  if (hh === 24) hh = 0;

  if (period === '下午' || period === '晚上' || period === '傍晚') {
    if (hh < 12) hh += 12;
  } else if (period === '中午') {
    if (hh < 11) hh += 12;
  } else if (period === '上午' || period === '早上' || period === '凌晨') {
    if (hh === 12) hh = 0;
  }

  const baseDate = new Date(base);
  let candidate = new Date(
    baseDate.getFullYear(),
    baseDate.getMonth(),
    baseDate.getDate(),
    hh,
    mm,
    0,
    0
  ).getTime();

  if (candidate <= base) {
    if (!period && hh < 12) {
      const afternoon = new Date(
        baseDate.getFullYear(),
        baseDate.getMonth(),
        baseDate.getDate(),
        hh + 12,
        mm,
        0,
        0
      ).getTime();
      if (afternoon > base) candidate = afternoon;
      else {
        candidate = new Date(
          baseDate.getFullYear(),
          baseDate.getMonth(),
          baseDate.getDate() + 1,
          hh + 12,
          mm,
          0,
          0
        ).getTime();
      }
    } else {
      candidate = new Date(
        baseDate.getFullYear(),
        baseDate.getMonth(),
        baseDate.getDate() + 1,
        hh,
        mm,
        0,
        0
      ).getTime();
    }
  }
  return { deadlineAt: candidate, matchedText: abs[0], kind: 'absolute' };
}

const PLAN_INTENT_RE = /学习|计划|学完|背完|做完|看完|写完|复习|整理|笔记|单词|高数|英语|算法|习题|论文|课程|网课|卷子|作业|打卡/;
const LEADING_FILLER_RE = /^(?:[，,。；;：:\s]+|今天|今日|计划|学习计划|开启学习模式|进入学习模式|学习模式|帮我|请你?|麻烦你?|安排|记得|要|先|然后|还有|并且|以及|和|、)+/;
const LEADING_VERB_RE = /^(?:把|将)?(?:学完|背完|做完|看完|写完|复习完|整理完|完成|搞定|复习|预习)/;

function stripTimeExpressions(segment) {
  return segment
    .replace(/(?:在|于)?\s*(?:(\d+(?:\.\d+)?)\s*(?:个)?\s*(分钟|分|小时|钟头)|(半)\s*个?\s*小时|半小时)\s*(?:内|之内|以内)/g, ' ')
    .replace(/(?:在|于)?\s*(?:上午|早上|凌晨|中午|下午|晚上|傍晚)?\s*(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:(?:点|时)\s*(?:半|一刻|三刻)?|[:：]\s*\d{1,2})\s*(?:前|之前|以前|之内|以内|内)?/g, ' ');
}

function cleanTitle(segment) {
  let t = stripTimeExpressions(segment);
  t = t.replace(/^[，,。；;：:\s]+/, '').trim();
  let prev = '';
  while (prev !== t) {
    prev = t;
    t = t.replace(LEADING_FILLER_RE, '').trim();
  }
  t = t.replace(/[，,。；;：:\s]+$/, '').trim();
  t = t.replace(/^(?:在|于)\s*/, '').trim();
  // 去掉「学完/背完/做完…」等动作提示词，保留任务对象
  t = t.replace(/^(?:把|将)?(?:学完|背完|做完|看完|写完|复习完|整理完|完成|搞定)\s*/, '').trim();
  t = t.replace(/^[的了]\s*/, '').trim();
  t = t.replace(/[，,。；;、\s]+$/, '').trim();
  if (t.length > 80) t = t.slice(0, 80).trim();
  return t;
}

/**
 * 解析建计划语句，返回任务数组；未识别返回 null。
 * 仅当确实包含时间表达式且具备学习意图时才认定。
 * @returns {{tasks: Array<{title:string, deadlineAt:number}>, hadIntent:boolean}|null}
 */
function parseStudyPlanText(text, baseMs) {
  if (typeof text !== 'string') return null;
  const raw = text.replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  if (!PLAN_INTENT_RE.test(raw)) return null;
  const segments = raw
    .replace(/^(?:开启学习模式|进入学习模式|学习模式|今天计划|今日计划|学习计划|今日学习计划|帮我安排|安排一下)[，,：:。\s]*/g, '')
    .split(/[，,；;。\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tasks = [];
  for (const seg of segments) {
    const dl = extractDeadline(seg, baseMs);
    if (!dl) continue;
    const title = cleanTitle(seg) || `学习任务${tasks.length + 1}`;
    tasks.push({ title, deadlineAt: dl.deadlineAt });
  }
  if (!tasks.length) return null;
  return { tasks, hadIntent: true };
}

const COMPLETION_RE = /(?:学完|背完|做完|看完|写完|复习完|整理完|完成|搞定|打卡|结束)(?:了|啦|咯|喽|$|\s|[!！。.])|了[!！。.\s]*$/;

function coreTitle(title) {
  if (typeof title !== 'string') return '';
  return title
    .replace(/^[的了把将]/, '')
    .replace(/(?:高数|英语|单词|笔记|作业|卷子|论文|算法|习题)/, (m) => m)
    .trim();
}

function matchTaskByText(text, tasks, includeDone) {
  if (!Array.isArray(tasks) || !tasks.length) return null;
  const pool = tasks.filter((t) => t && (includeDone || t.status !== 'done'));
  if (!pool.length) return null;
  const lower = text.toLowerCase();

  // 1) 标题包含匹配优先（最长标题优先，避免「高数第三章学完了」里的「第三」被误当成清单第 3 项序号）
  let best = null;
  let bestLen = 0;
  for (const task of pool) {
    const title = typeof task.title === 'string' ? task.title.trim() : '';
    if (!title) continue;
    if (lower.indexOf(title.toLowerCase()) !== -1 && title.length > bestLen) {
      best = task;
      bestLen = title.length;
    }
  }
  if (best) return { task: best, matchedBy: 'title' };

  // 2) 明确序号：第一项 / 第1个 / 第二条（必须带量词，不误伤「第三章 / 第二节 / 第一课」）
  const ord = /第\s*([一二两三四五六七八九十\d]+)\s*(?:项|个|条|件)/.exec(text);
  if (ord) {
    const idx = parseChineseNumber(ord[1]);
    if (idx !== null && idx >= 1) {
      const target = pool[idx - 1];
      if (target) return { task: target, matchedBy: 'ordinal' };
    }
  }

  // 3) 关键词包含：标题去掉修饰后关键词反向出现在句子里
  for (const task of pool) {
    const title = typeof task.title === 'string' ? task.title.trim() : '';
    if (!title) continue;
    const core = title.replace(/^(?:一套|一章|一节|一份|一张|一篇|一个|一项)/, '');
    if (core.length >= 2 && lower.indexOf(core.toLowerCase()) !== -1) {
      return { task, matchedBy: 'core' };
    }
    // 任务标题包含句中关键词（如标题「一套英语卷子」句子「英语卷子写完了」）
    const words = core.match(/[\u4e00-\u9fa5A-Za-z]{2,}/g) || [];
    for (const w of words) {
      if (w.length >= 2 && lower.indexOf(w.toLowerCase()) !== -1) {
        return { task, matchedBy: 'keyword' };
      }
    }
  }
  return null;
}

/**
 * 口语打卡完成识别（需有完成语气词/完成词，且不像建计划/延期）。
 * @returns {{task:object, matchedBy:string}|null}
 */
function parseCompletionText(text, tasks) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw || !Array.isArray(tasks) || !tasks.length) return null;
  if (/计划[:：]|学习模式|推迟|延迟|延后|延期|商量|推迟到/.test(raw)) return null;
  if (!COMPLETION_RE.test(raw)) return null;
  return matchTaskByText(raw, tasks, false);
}

/**
 * 口语商量延期识别。
 * @returns {{task:object, deadlineAt:number, minutes:number, matchedBy:string, kind:string}|null}
 */
function parseDelayText(text, tasks, baseMs) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw || !Array.isArray(tasks) || !tasks.length) return null;
  const hasDelayIntent = /推迟|延迟|延后|延期|往后推|宽限|多给|再给/.test(raw);
  if (!hasDelayIntent) return null;
  const matched = matchTaskByText(raw, tasks, false);
  if (!matched) return null;
  const nowMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const task = matched.task;

  // 相对延长：延迟20分钟 / 再给半小时 / 推迟一个钟头
  const rel = /(?:推迟|延迟|延后|往后推|宽限|多给|再给(?:我)?)\s*(?:(\d+(?:\.\d+)?)\s*(?:个)?\s*(分钟|分|小时|钟头)|(半)\s*个?\s*小时|半小时|(一|两|二|三)\s*个?\s*(小时|钟头))/.exec(raw);
  if (rel) {
    let minutes = 0;
    if (rel[3] || /半小时/.test(rel[0])) minutes = 30;
    else if (rel[1]) {
      const n = Number(rel[1]);
      minutes = rel[2] === '小时' || rel[2] === '钟头' ? n * 60 : n;
    } else if (rel[4]) {
      const n = parseChineseNumber(rel[4]) || 1;
      minutes = n * 60;
    }
    if (minutes > 0) {
      const rounded = Math.round(minutes);
      const base = Math.max(Number(task.deadlineAt) || 0, nowMs);
      return {
        task,
        deadlineAt: base + rounded * 60000,
        minutes: rounded,
        matchedBy: matched.matchedBy,
        kind: 'relative',
      };
    }
  }

  // 绝对推迟到某时间点：推迟到6点 / 改到下午5点半
  const absPart = raw.replace(/^.*?(?:推迟|延迟|延后|改|延)\s*(?:到|至)\s*/, '');
  const dl = extractDeadline(absPart, nowMs);
  if (dl && dl.kind === 'absolute') {
    const minutes = Math.max(0, Math.round((dl.deadlineAt - (Number(task.deadlineAt) || nowMs)) / 60000));
    return {
      task,
      deadlineAt: dl.deadlineAt,
      minutes,
      matchedBy: matched.matchedBy,
      kind: 'absolute',
    };
  }
  return null;
}

// ------------------------------------------------------------------ 未来日期预约识别（纯本地 0 API）

const WEEKDAY_MAP = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const FUTURE_INTENT_RE = /作业|考试|测验|小测|汇报|pre(?:sentation)?|复习|预习|学习|背|写|交|提交|论文|报告|实验|课|期中考|期末|答辩|面试|deadline|截止|任务|打卡|练习|刷题|整理|读完|看完|开会|会议/i;
const CLOCK_RE = /(上午|早上|早晨|凌晨|中午|下午|晚上|傍晚)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:(?:点|时)\s*(半|一刻|三刻|\d{1,2})?|[:：]\s*(\d{1,2}))/;

/** 识别句子中的日期表达，返回 { date: Date, matchedText: string } 或 null。 */
function resolveFutureDate(seg, baseMs) {
  const base = new Date(baseMs);
  const y = base.getFullYear();
  const m = base.getMonth();
  const d = base.getDate();
  const startToday = new Date(y, m, d).getTime();
  let mt;

  // YYYY-MM-DD
  mt = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(seg);
  if (mt) {
    const yy = Number(mt[1]);
    const mo = Number(mt[2]) - 1;
    const dd = Number(mt[3]);
    if (mo >= 0 && mo <= 11 && dd >= 1 && dd <= 31) {
      return { date: new Date(yy, mo, dd), matchedText: mt[0] };
    }
  }

  // M月D号/日
  mt = /(\d{1,2})月(\d{1,2})[号日]/.exec(seg);
  if (mt) {
    const mo = Number(mt[1]) - 1;
    const dd = Number(mt[2]);
    if (mo >= 0 && mo <= 11 && dd >= 1 && dd <= 31) {
      let dt = new Date(y, mo, dd);
      if (dt.getTime() < startToday) dt = new Date(y + 1, mo, dd);
      return { date: dt, matchedText: mt[0] };
    }
  }

  // 大后天 / 后天 / 明天
  mt = /大后天/.exec(seg);
  if (mt) return { date: new Date(y, m, d + 3), matchedText: mt[0] };
  mt = /后天/.exec(seg);
  if (mt) return { date: new Date(y, m, d + 2), matchedText: mt[0] };
  mt = /明天|明日/.exec(seg);
  if (mt) return { date: new Date(y, m, d + 1), matchedText: mt[0] };

  if (/上周/.test(seg)) return null;

  // 下周X / 下星期X / 下礼拜X
  mt = /下(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(seg);
  if (mt) {
    const target = WEEKDAY_MAP[mt[1]];
    const curDow = base.getDay();
    const toNextMon = (8 - curDow) % 7 || 7;
    const nextMon = new Date(y, m, d + toNextMon);
    const offset = (target + 6) % 7;
    return {
      date: new Date(nextMon.getFullYear(), nextMon.getMonth(), nextMon.getDate() + offset),
      matchedText: mt[0],
    };
  }

  // 这周X / 本周X / 周X / 星期X / 礼拜X
  mt = /(?:这|本)?(?:周|星期|礼拜)([一二三四五六日天])/.exec(seg);
  if (mt) {
    const target = WEEKDAY_MAP[mt[1]];
    const curDow = base.getDay();
    const diff = (target - curDow + 7) % 7;
    return { date: new Date(y, m, d + diff), matchedText: mt[0] };
  }
  return null;
}

/** 从句子中提取钟点（可选时段），返回 { hh, mm, matchedText } 或 null。 */
function extractClockTime(seg) {
  if (typeof seg !== 'string' || !seg) return null;
  const m = CLOCK_RE.exec(seg);
  if (!m) return null;
  const period = m[1] || '';
  const hhRaw = parseChineseNumber(m[2]);
  if (hhRaw === null || hhRaw < 0 || hhRaw > 24) return null;
  let hh = hhRaw;
  let mm = 0;
  if (m[3] === '半') mm = 30;
  else if (m[3] === '一刻') mm = 15;
  else if (m[3] === '三刻') mm = 45;
  else if (m[4] !== undefined) {
    mm = Number(m[4]);
    if (!Number.isFinite(mm) || mm < 0 || mm > 59) return null;
  }
  if (hh === 24) hh = 0;
  if (period === '下午' || period === '晚上' || period === '傍晚') {
    if (hh < 12) hh += 12;
  } else if (period === '中午') {
    if (hh < 11) hh += 12;
  } else if (period === '上午' || period === '早上' || period === '早晨' || period === '凌晨') {
    if (hh === 12) hh = 0;
  }
  return { hh, mm, matchedText: m[0] };
}

/**
 * 纯本地解析未来日期预约（不调用 AI、不花接口费）。
 * @returns {Array<{title:string, dateKey:string, time:string|null, deadlineAt:number|null}>}
 */
function parseFutureScheduleText(text, baseMs) {
  if (typeof text !== 'string') return [];
  const base = Number.isFinite(baseMs) ? baseMs : Date.now();
  const raw = text.replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const todayKey = dateKey(base);
  const segments = raw
    .split(/[，,；;。！!？?\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const seg of segments) {
    if (!FUTURE_INTENT_RE.test(seg)) continue;
    const dateInfo = resolveFutureDate(seg, base);
    if (!dateInfo) continue;
    const dk = dateKey(dateInfo.date.getTime());
    if (dk < todayKey) continue;
    let rest = seg.replace(dateInfo.matchedText, ' ');
    const clock = extractClockTime(rest);
    let time = null;
    let deadlineAt = null;
    if (clock) {
      time = `${pad2(clock.hh)}:${pad2(clock.mm)}`;
      deadlineAt = new Date(
        dateInfo.date.getFullYear(),
        dateInfo.date.getMonth(),
        dateInfo.date.getDate(),
        clock.hh,
        clock.mm,
        0,
        0
      ).getTime();
      rest = rest.replace(clock.matchedText, ' ');
    }
    let title = rest
      .replace(/(?:上午|早上|早晨|凌晨|中午|下午|晚上|傍晚)/g, ' ')
      .replace(/[，,。；;：:\s]+/g, ' ')
      .trim();
    title = title.replace(/(?:之前|以前|之内|以内|前)\s*$/, '').trim();
    title = title
      .replace(/^(?:帮我|请|麻烦你?|记得|提醒我|别忘了?|要|去|有|安排|登记|预约|我|的|把|将|在|于|是)+/g, '')
      .trim();
    title = title.replace(/^[的\s]+/, '').replace(/[，,。；;：:\s]+$/, '').trim();
    if (!title) title = '待办事项';
    if (title.length > 60) title = title.slice(0, 60).trim();
    const key = `${dk}|${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title, dateKey: dk, time, deadlineAt });
  }
  return out;
}

// ------------------------------------------------------------------ 状态归一化

function normalizeTask(raw, nowMs, index) {
  if (!isPlainObject(raw)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 80) : '';
  if (!title) return null;
  const hasDeadline =
    raw.deadlineAt !== null &&
    raw.deadlineAt !== undefined &&
    Number.isFinite(Number(raw.deadlineAt)) &&
    Number(raw.deadlineAt) > 0;
  const deadlineAt = hasDeadline ? Number(raw.deadlineAt) : null;
  const status = VALID_STATUSES.indexOf(raw.status) !== -1 ? raw.status : 'pending';
  const task = {
    id:
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 80)
        : `task-${nowMs.toString(36)}-${index}`,
    title,
    deadlineAt,
    status,
    createdAt: Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : nowMs,
  };
  if (Number.isFinite(Number(raw.remindedAt)) && Number(raw.remindedAt) > 0) task.remindedAt = Number(raw.remindedAt);
  if (Number.isFinite(Number(raw.overdueAt)) && Number(raw.overdueAt) > 0) task.overdueAt = Number(raw.overdueAt);
  if (Number.isFinite(Number(raw.completedAt)) && Number(raw.completedAt) > 0) task.completedAt = Number(raw.completedAt);
  if (typeof raw.source === 'string' && raw.source.trim()) task.source = raw.source.trim().slice(0, 20);
  if (typeof raw.sourceFutureId === 'string' && raw.sourceFutureId.trim()) {
    task.sourceFutureId = raw.sourceFutureId.trim().slice(0, 80);
  }
  return task;
}

function normalizeFutureItem(raw, nowMs, index) {
  if (!isPlainObject(raw)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 80) : '';
  if (!title) return null;
  const dk = typeof raw.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.dateKey) ? raw.dateKey : null;
  if (!dk) return null;
  let time = typeof raw.time === 'string' && /^\d{2}:\d{2}$/.test(raw.time) ? raw.time : null;
  let deadlineAt = null;
  if (time) {
    const parts = dk.split('-').map(Number);
    const tp = time.split(':').map(Number);
    const built = new Date(parts[0], parts[1] - 1, parts[2], tp[0], tp[1], 0, 0).getTime();
    deadlineAt = Number.isFinite(built) ? built : null;
  } else if (Number.isFinite(Number(raw.deadlineAt)) && Number(raw.deadlineAt) > 0) {
    deadlineAt = Number(raw.deadlineAt);
    const d = new Date(deadlineAt);
    time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return {
    id:
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 80)
        : `future-${nowMs.toString(36)}-${index}`,
    title,
    dateKey: dk,
    time,
    deadlineAt,
    createdAt: Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : nowMs,
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 20) : 'chat',
  };
}

function normalizePlan(raw, nowMs) {
  const src = isPlainObject(raw) ? raw : {};
  const tasks = [];
  if (Array.isArray(src.tasks)) {
    for (let i = 0; i < src.tasks.length && tasks.length < 100; i += 1) {
      const t = normalizeTask(src.tasks[i], nowMs, i);
      if (t) tasks.push(t);
    }
  }
  const scheduledFuture = [];
  if (Array.isArray(src.scheduledFuture)) {
    for (let i = 0; i < src.scheduledFuture.length && scheduledFuture.length < MAX_FUTURE_ITEMS; i += 1) {
      const f = normalizeFutureItem(src.scheduledFuture[i], nowMs, i);
      if (f) scheduledFuture.push(f);
    }
  }
  const hasOpen = tasks.some((t) => t.status !== 'done');
  const lastRolloverDateKey =
    typeof src.lastRolloverDateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(src.lastRolloverDateKey)
      ? src.lastRolloverDateKey
      : '';
  const out = {
    active: typeof src.active === 'boolean' ? src.active && (hasOpen || tasks.length === 0) : hasOpen,
    overdueMinutes: normalizeOverdueMinutes(src.overdueMinutes),
    tasks,
    scheduledFuture,
  };
  if (lastRolloverDateKey) out.lastRolloverDateKey = lastRolloverDateKey;
  return out;
}

function clonePlan(plan) {
  return JSON.parse(JSON.stringify(plan));
}

function emptyPlan() {
  return { active: false, overdueMinutes: OVERDUE_MINUTES_DEFAULT, tasks: [], scheduledFuture: [] };
}

// ------------------------------------------------------------------ AI 计划抽取辅助

function parseAiPlanContent(content, nowMs) {
  let txt = typeof content === 'string' ? content.trim() : '';
  if (!txt) return [];
  txt = txt
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  let arr = null;
  const first = txt.indexOf('[');
  const last = txt.lastIndexOf(']');
  if (first !== -1 && last > first) {
    try {
      arr = JSON.parse(txt.slice(first, last + 1));
    } catch (err) {
      arr = null;
    }
  }
  if (!Array.isArray(arr)) {
    const f2 = txt.indexOf('{');
    const l2 = txt.lastIndexOf('}');
    if (f2 !== -1 && l2 > f2) {
      try {
        const obj = JSON.parse(txt.slice(f2, l2 + 1));
        if (obj && Array.isArray(obj.tasks)) arr = obj.tasks;
        else if (obj && Array.isArray(obj.items)) arr = obj.items;
        else if (obj && typeof obj.title === 'string') arr = [obj];
      } catch (err) {
        arr = null;
      }
    }
  }
  if (!Array.isArray(arr)) return [];
  const base = new Date(nowMs);
  const out = [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const title = typeof it.title === 'string' ? it.title.trim().slice(0, 80) : '';
    if (!title) continue;
    let deadlineAt = null;
    const t = it.time !== undefined ? it.time : it.deadlineAt !== undefined ? it.deadlineAt : it.deadline;
    if (typeof t === 'string') {
      const s = t.trim();
      const m = /^(\d{1,2})[:：](\d{1,2})$/.exec(s);
      if (m) {
        const hh = Number(m[1]);
        const mm = Number(m[2]);
        if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
          deadlineAt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hh, mm, 0, 0).getTime();
        }
      } else if (s) {
        const parsed = Date.parse(s);
        if (Number.isFinite(parsed) && parsed > 0) deadlineAt = parsed;
      }
    } else if (typeof t === 'number' && Number.isFinite(t) && t > 0) {
      deadlineAt = Math.round(t);
    }
    out.push({ title, deadlineAt });
  }
  return out;
}

// ------------------------------------------------------------------ 引擎

/**
 * @param {{
 *   dataDir?: string, configPath?: string, now?: () => number, setInterval?: Function, clearInterval?: Function,
 *   tickIntervalMs?: number, setPetState?: (state:string)=>void, showPet?: ()=>void,
 *   setStudyMode?: (on:boolean)=>void, memoryStore?: object, getTodayFishCount?: ()=>number,
 *   getRendererWebContents?: ()=>object, ipcMain?: object, getWindow?: ()=>object, onEvent?: Function, warn?: Function,
 *   aiClient?: object, aiConfigStore?: object, getAiConfig?: Function, archive?: object, dndManager?: object
 * }} options
 */
function createStudyPlan(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir
      ? opts.dataDir
      : path.join(__dirname, '..', '..', 'data');
  const configPath =
    typeof opts.configPath === 'string' && opts.configPath
      ? opts.configPath
      : path.join(dataDir, STUDY_PLAN_FILENAME);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setIntervalFn = typeof opts.setInterval === 'function' ? opts.setInterval : setInterval;
  const clearIntervalFn = typeof opts.clearInterval === 'function' ? opts.clearInterval : clearInterval;
  const tickIntervalMs =
    typeof opts.tickIntervalMs === 'number' && Number.isFinite(opts.tickIntervalMs) && opts.tickIntervalMs > 0
      ? opts.tickIntervalMs
      : DEFAULT_TICK_INTERVAL_MS;
  const setPetState = typeof opts.setPetState === 'function' ? opts.setPetState : null;
  const showPet = typeof opts.showPet === 'function' ? opts.showPet : null;
  const setStudyMode = typeof opts.setStudyMode === 'function' ? opts.setStudyMode : null;
  const memoryStore = opts.memoryStore && typeof opts.memoryStore === 'object' ? opts.memoryStore : null;
  const getTodayFishCount = typeof opts.getTodayFishCount === 'function' ? opts.getTodayFishCount : null;
  const getHissSoundEnabled = typeof opts.getHissSoundEnabled === 'function' ? opts.getHissSoundEnabled : null;
  const praiseDurationMs =
    typeof opts.praiseDurationMs === 'number' && Number.isFinite(opts.praiseDurationMs) && opts.praiseDurationMs >= 0
      ? opts.praiseDurationMs
      : 1800;
  const getRendererWebContents =
    typeof opts.getRendererWebContents === 'function' ? opts.getRendererWebContents : null;
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
  const warn = typeof opts.warn === 'function' ? opts.warn : (m) => {
    try {
      console.warn(m);
    } catch (err) {
      /* ignore */
    }
  };
  const ipcMain = opts.ipcMain && typeof opts.ipcMain === 'object' ? opts.ipcMain : null;
  const getWindow = typeof opts.getWindow === 'function' ? opts.getWindow : null;
  const injectedDndManager = opts.dndManager && typeof opts.dndManager === 'object' ? opts.dndManager : null;

  function resolveDndManager() {
    if (injectedDndManager) return injectedDndManager;
    if (typeof opts.getDndManager === 'function') {
      try {
        const m = opts.getDndManager();
        if (m && typeof m === 'object') return m;
      } catch (err) {
        /* ignore */
      }
    }
    return null;
  }

  let archive = opts.archive && typeof opts.archive === 'object' ? opts.archive : null;
  if (!archive) {
    try {
      const mod = require('./study-archive');
      archive = mod.createStudyArchive({ dataDir, now: nowFn, warn });
    } catch (err) {
      warn(`[study-plan] 初始化学习成就档案失败：${err && err.message}`);
      archive = null;
    }
  }

  let plan = emptyPlan();
  let loaded = false;
  let persisted = false;
  let timer = null;
  let praiseRestoreTimer = null;
  let disposed = false;
  let idSeq = 0;
  const undoStack = [];
  const registeredChannels = [];

  function clearPraiseRestoreTimer() {
    if (!praiseRestoreTimer) return;
    try {
      clearTimeout(praiseRestoreTimer);
    } catch (err) {
      /* ignore */
    }
    praiseRestoreTimer = null;
  }

  function resolveOpenState() {
    if (!plan.active || !plan.tasks.some((t) => t.status !== 'done')) return 'idle';
    if (plan.tasks.some((t) => t.status === 'overdue')) return 'hiss';
    if (plan.tasks.some((t) => t.status === 'reminded')) return 'remind';
    return 'focus';
  }

  function schedulePraiseRestore() {
    clearPraiseRestoreTimer();
    if (disposed || praiseDurationMs <= 0) return;
    try {
      praiseRestoreTimer = setTimeout(() => {
        praiseRestoreTimer = null;
        if (disposed) return;
        safeSetPetState(resolveOpenState());
      }, praiseDurationMs);
      if (praiseRestoreTimer && typeof praiseRestoreTimer.unref === 'function') {
        praiseRestoreTimer.unref();
      }
    } catch (err) {
      praiseRestoreTimer = null;
    }
  }

  function isHissSoundEnabled() {
    if (!getHissSoundEnabled) return true;
    try {
      return getHissSoundEnabled() !== false;
    } catch (err) {
      return true;
    }
  }

  function taskDayKey(task, fallbackMs) {
    if (task && typeof task.deadlineAt === 'number' && Number.isFinite(task.deadlineAt) && task.deadlineAt > 0) {
      return dateKey(task.deadlineAt);
    }
    if (task && typeof task.createdAt === 'number' && Number.isFinite(task.createdAt) && task.createdAt > 0) {
      return dateKey(task.createdAt);
    }
    return dateKey(fallbackMs);
  }

  /**
   * 跨天自动翻篇：将早于今日（taskDayKey < todayKey）的陈旧任务归档清理出「今日清单」；
   * 若前一天存在拖延未完成任务，自动向短期记忆栏写入一条拖延表现小结（同一天绝不重复记）。
   */
  function rolloverPreviousDays(nowMs) {
    if (!Array.isArray(plan.tasks) || !plan.tasks.length) return { rolledOver: 0, unfinishedLogged: 0 };
    const todayKey = dateKey(nowMs);
    const stale = [];
    const current = [];
    for (const t of plan.tasks) {
      if (taskDayKey(t, nowMs) < todayKey) stale.push(t);
      else current.push(t);
    }
    if (!stale.length) return { rolledOver: 0, unfinishedLogged: 0 };

    const unfinished = stale.filter((t) => t.status !== 'done');
    const finished = stale.filter((t) => t.status === 'done');
    let unfinishedLogged = 0;
    if (unfinished.length && memoryStore && typeof memoryStore.addRecentStudyLog === 'function') {
      const summaryDay = taskDayKey(unfinished[unfinished.length - 1], nowMs);
      if (plan.lastRolloverDateKey !== summaryDay) {
        const undoneTitles = unfinished.map((t) => t.title).join('、');
        const donePart = finished.length ? `完成 ${finished.length} 项，` : '';
        const text = `学习计划跨天小结（${summaryDay}）：${donePart}拖延未完成 ${unfinished.length} 项（${undoneTitles}）`;
        try {
          memoryStore.addRecentStudyLog(text, { source: 'study-plan-rollover' });
          plan.lastRolloverDateKey = summaryDay;
          unfinishedLogged = unfinished.length;
        } catch (err) {
          warn(`[study-plan] 写入跨天拖延小结失败：${err && err.message}`);
        }
      }
    }

    plan.tasks = current;
    const hasOpen = plan.tasks.some((t) => t.status !== 'done');
    if (!hasOpen && plan.active) {
      plan.active = false;
      safeSetStudyMode(false);
    }
    save();
    emit('day-rollover', {
      today: todayKey,
      removedCount: stale.length,
      unfinishedCount: unfinished.length,
    });
    return { rolledOver: stale.length, unfinishedLogged };
  }

  function currentNow(input) {
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    if (input instanceof Date && Number.isFinite(input.getTime())) return input.getTime();
    try {
      const v = Number(nowFn());
      if (Number.isFinite(v)) return v;
    } catch (err) {
      warn(`[study-plan] 读取时间失败：${err && err.message}`);
    }
    return Date.now();
  }

  function load() {
    loaded = true;
    persisted = false;
    try {
      if (!fs.existsSync(configPath)) {
        plan = emptyPlan();
        return { ok: true, exists: false, plan: clonePlan(plan) };
      }
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      plan = normalizePlan(raw, currentNow());
      persisted = true;
      return { ok: true, exists: true, plan: clonePlan(plan) };
    } catch (err) {
      warn(`[study-plan] 读取 study-plan.json 失败，使用默认空计划：${err && err.message}`);
      plan = emptyPlan();
      return { ok: false, exists: true, plan: clonePlan(plan) };
    }
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function save() {
    const json = `${JSON.stringify(plan, null, 2)}\n`;
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
    } catch (err) {
      warn(`[study-plan] 创建目录失败：${err && err.message}`);
      return false;
    }
    const tmpPath = `${configPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, configPath);
      persisted = true;
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (e) {
        /* ignore */
      }
      try {
        fs.writeFileSync(configPath, json, 'utf8');
        persisted = true;
        return true;
      } catch (err2) {
        warn(`[study-plan] 写入 study-plan.json 失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function safeSetPetState(state) {
    if (!setPetState) return;
    try {
      setPetState(state);
    } catch (err) {
      warn(`[study-plan] setPetState(${state}) 失败：${err && err.message}`);
    }
  }

  function callShowPet() {
    if (!showPet) return;
    try {
      showPet();
    } catch (err) {
      warn(`[study-plan] showPet 失败：${err && err.message}`);
    }
  }

  function safeSetStudyMode(on) {
    if (!setStudyMode) return;
    try {
      setStudyMode(!!on);
    } catch (err) {
      warn(`[study-plan] setStudyMode 失败：${err && err.message}`);
    }
  }

  function safeSend(wc, payload) {
    if (!wc) return;
    try {
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
      if (typeof wc.send === 'function') wc.send(STUDY_PLAN_IPC_CHANNELS.event, payload);
    } catch (err) {
      warn(`[study-plan] 发送事件失败：${err && err.message}`);
    }
  }

  function emit(type, extra) {
    const payload = Object.assign({ type, state: getState() }, extra || {});
    try {
      if (getRendererWebContents) {
        const wc = getRendererWebContents();
        if (wc) {
          if (typeof wc.isLoading === 'function' && wc.isLoading() && typeof wc.once === 'function') {
            wc.once('did-finish-load', () => safeSend(wc, payload));
          } else safeSend(wc, payload);
        }
      }
    } catch (err) {
      warn(`[study-plan] 推送事件失败：${err && err.message}`);
    }
    if (onEvent) {
      try {
        onEvent(payload);
      } catch (err) {
        warn(`[study-plan] onEvent 失败：${err && err.message}`);
      }
    }
    return payload;
  }

  function counts() {
    const out = { total: plan.tasks.length, done: 0, pending: 0, reminded: 0, overdue: 0, untimed: 0 };
    for (const t of plan.tasks) {
      if (t.status === 'done') out.done += 1;
      else if (t.status === 'overdue') out.overdue += 1;
      else if (t.status === 'reminded') out.reminded += 1;
      else out.pending += 1;
      if (t.deadlineAt === null || t.deadlineAt === undefined) out.untimed += 1;
    }
    return out;
  }

  // ---------------------------------------------------------------- 撤销栈

  function pushUndo() {
    undoStack.push(clonePlan({ tasks: plan.tasks, active: plan.active }));
    while (undoStack.length > MAX_UNDO_STEPS) undoStack.shift();
  }

  function uniqueTaskId(nowMs) {
    let candidate;
    do {
      idSeq += 1;
      candidate = `task-${nowMs.toString(36)}-${idSeq}`;
    } while (plan.tasks.some((t) => t && t.id === candidate));
    return candidate;
  }

  function getState(input) {
    ensureLoaded();
    const nowMs = currentNow(input);
    const pending = plan.tasks.filter((t) => t.status !== 'done' && typeof t.deadlineAt === 'number' && t.deadlineAt > 0);
    const nextDeadlineAt = pending.length ? Math.min.apply(null, pending.map((t) => t.deadlineAt)) : null;
    return {
      ok: true,
      active: !!plan.active,
      overdueMinutes: plan.overdueMinutes,
      tasks: clonePlan(plan.tasks),
      counts: counts(),
      nextDeadlineAt,
      today: dateKey(nowMs),
      canUndo: undoStack.length > 0,
      undoDepth: undoStack.length,
      scheduledFuture: clonePlan(plan.scheduledFuture || []),
      persisted,
    };
  }

  function applyStudyModeOn() {
    clearPraiseRestoreTimer();
    safeSetStudyMode(true);
    safeSetPetState('focus');
  }

  function recordFinishToMemory(nowMs) {
    if (!memoryStore || typeof memoryStore.addRecentStudyLog !== 'function') return null;
    let fish = 0;
    if (getTodayFishCount) {
      try {
        fish = Number(getTodayFishCount()) || 0;
      } catch (err) {
        fish = 0;
      }
    }
    const titles = plan.tasks.map((t) => t.title).join('、');
    const text = `学习计划全部完成（${dateKey(nowMs)}）：${titles}；今日防摸鱼抓到 ${fish} 次`;
    try {
      return memoryStore.addRecentStudyLog(text, { source: 'study-plan' });
    } catch (err) {
      warn(`[study-plan] 写入短期记忆失败：${err && err.message}`);
      return null;
    }
  }

  function checkAllDone(nowMs) {
    if (!plan.tasks.length) return false;
    const allDone = plan.tasks.every((t) => t.status === 'done');
    if (!allDone) return false;
    const wasActive = plan.active;
    plan.active = false;
    save();
    safeSetStudyMode(false);
    const logged = recordFinishToMemory(nowMs);
    emit('plan-complete', { allDone: true, memoryLogged: !!(logged && logged.ok !== false), wasActive });
    return true;
  }

  function createFromText(text, nowMs) {
    const parsed = parseStudyPlanText(text, nowMs);
    if (!parsed || !parsed.tasks.length) return null;
    pushUndo();
    const created = [];
    for (const item of parsed.tasks) {
      const task = {
        id: uniqueTaskId(nowMs),
        title: item.title,
        deadlineAt: item.deadlineAt,
        status: 'pending',
        createdAt: nowMs,
        source: 'chat',
      };
      plan.tasks.push(task);
      created.push(task);
    }
    plan.active = true;
    save();
    applyStudyModeOn();
    emit('created', { tasks: clonePlan(created) });
    const list = created.map((t, i) => `${i + 1}. ${formatClock(t.deadlineAt)} 前 ${t.title}`).join('；');
    return {
      handled: true,
      action: 'create',
      reply: `哼，学习计划本喵记下啦：${list}。到点没完成可别怪本喵不客气！`,
      tasks: clonePlan(created),
      state: getState(nowMs),
    };
  }

  function completeTask(task, nowMs, via) {
    pushUndo();
    const deadlineAt = task.deadlineAt === null || task.deadlineAt === undefined ? null : task.deadlineAt;
    task.status = 'done';
    task.completedAt = nowMs;
    delete task.remindedAt;
    delete task.overdueAt;
    let archiveRes = null;
    if (archive && typeof archive.archiveTask === 'function') {
      try {
        archiveRes = archive.archiveTask(task, { overdueMinutes: plan.overdueMinutes, now: nowMs });
      } catch (err) {
        warn(`[study-plan] 归档学习成就失败：${err && err.message}`);
      }
    }
    save();
    callShowPet();
    safeSetPetState('praise');
    const onTime = deadlineAt === null ? true : nowMs <= deadlineAt;
    const allDone = checkAllDone(nowMs);
    schedulePraiseRestore();
    const remainingCount = plan.tasks.filter((t) => t.status !== 'done').length;
    const replyText = allDone
      ? `太棒啦「${task.title}」按时搞定，今日学习计划全部完成！本喵勉强夸你一句，才、才没有很开心呢！`
      : `哼，「${task.title}」完成啦${deadlineAt === null ? '' : onTime ? '，还算准时' : '，虽然晚了点'}。剩下 ${remainingCount} 项，继续加油！`;
    emit('praise', {
      task: clonePlan(task),
      onTime,
      allDone,
      via: via || 'chat',
      archived: !!(archiveRes && archiveRes.added),
      bubbleText: replyText,
    });
    return {
      handled: true,
      action: 'complete',
      task: clonePlan(task),
      onTime,
      archived: !!(archiveRes && archiveRes.added),
      allDone,
      reply: replyText,
      state: getState(nowMs),
    };
  }

  function delayTask(task, deadlineAt, minutes, nowMs, via) {
    pushUndo();
    task.deadlineAt = deadlineAt;
    task.status = 'pending';
    delete task.remindedAt;
    delete task.overdueAt;
    save();
    safeSetPetState('focus');
    emit('delayed', { task: clonePlan(task), minutes, deadlineAt, via: via || 'chat' });
    return {
      handled: true,
      action: 'delay',
      task: clonePlan(task),
      minutes,
      deadlineAt,
      reply: `啧，这次就通融你一下，「${task.title}」延到 ${formatClock(deadlineAt)} 前完成哦，可别再拖啦！`,
      state: getState(nowMs),
    };
  }

  function clearPlan(nowMs) {
    pushUndo();
    plan.tasks = [];
    plan.active = false;
    save();
    safeSetStudyMode(false);
    emit('cleared', {});
    return { ok: true, action: 'clear', reply: '今日学习计划已清空，学习监督也先关掉啦。', state: getState(nowMs) };
  }

  // ---------------------------------------------------------------- 手动增删改

  function parseDeadlineInput(value, nowMs) {
    if (value === null || value === undefined || value === '') return { ok: true, value: null };
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) return { ok: false };
      return { ok: true, value: Math.round(value) };
    }
    if (value instanceof Date) {
      if (!Number.isFinite(value.getTime())) return { ok: false };
      return { ok: true, value: value.getTime() };
    }
    if (typeof value === 'string') {
      const s = value.trim();
      if (!s) return { ok: true, value: null };
      const tm = /^(\d{1,2})[:：](\d{1,2})$/.exec(s);
      if (tm) {
        const hh = Number(tm[1]);
        const mm = Number(tm[2]);
        if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return { ok: false };
        const d = new Date(nowMs);
        return { ok: true, value: new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0).getTime() };
      }
      const parsed = Date.parse(s);
      if (Number.isFinite(parsed) && parsed > 0) return { ok: true, value: parsed };
      return { ok: false };
    }
    return { ok: false };
  }

  function addTask(input, nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const src = isPlainObject(input) ? input : {};
    const title = typeof src.title === 'string' ? src.title.trim().slice(0, 80) : '';
    if (!title) {
      return { ok: false, error: 'invalid-title', message: '请填写任务标题哦。', state: getState(nowMs) };
    }
    const dl = parseDeadlineInput(src.deadlineAt, nowMs);
    if (!dl.ok) {
      return { ok: false, error: 'invalid-deadline', message: '截止时间格式不太对哦。', state: getState(nowMs) };
    }
    pushUndo();
    const task = {
      id: uniqueTaskId(nowMs),
      title,
      deadlineAt: dl.value,
      status: 'pending',
      createdAt: nowMs,
      source: 'manual',
    };
    plan.tasks.push(task);
    plan.active = true;
    save();
    if (task.deadlineAt !== null) applyStudyModeOn();
    emit('task-added', { task: clonePlan(task) });
    return { ok: true, action: 'add-task', task: clonePlan(task), state: getState(nowMs) };
  }

  function updateTask(id, patch, nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const taskId = typeof id === 'string' ? id.trim() : '';
    const src = isPlainObject(patch) ? patch : {};
    const task = plan.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, error: 'task-not-found', state: getState(nowMs) };
    const hasTitleKey = Object.prototype.hasOwnProperty.call(src, 'title');
    const nextTitle = hasTitleKey
      ? typeof src.title === 'string'
        ? src.title.trim().slice(0, 80)
        : ''
      : task.title;
    if (!nextTitle) {
      return { ok: false, error: 'invalid-title', message: '任务标题不能为空哦。', state: getState(nowMs) };
    }
    const hasDeadlineKey = Object.prototype.hasOwnProperty.call(src, 'deadlineAt');
    let nextDeadline = task.deadlineAt === undefined ? null : task.deadlineAt;
    if (hasDeadlineKey) {
      const dl = parseDeadlineInput(src.deadlineAt, nowMs);
      if (!dl.ok) {
        return { ok: false, error: 'invalid-deadline', message: '截止时间格式不太对哦。', state: getState(nowMs) };
      }
      nextDeadline = dl.value;
    }
    pushUndo();
    task.title = nextTitle;
    if (hasDeadlineKey) {
      task.deadlineAt = nextDeadline;
      if (task.status !== 'done') {
        task.status = 'pending';
        delete task.remindedAt;
        delete task.overdueAt;
      }
    }
    save();
    emit('task-updated', { task: clonePlan(task) });
    return { ok: true, action: 'update-task', task: clonePlan(task), state: getState(nowMs) };
  }

  function removeTask(id, nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const taskId = typeof id === 'string' ? id.trim() : '';
    const idx = plan.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) return { ok: false, error: 'task-not-found', state: getState(nowMs) };
    pushUndo();
    const removed = plan.tasks.splice(idx, 1)[0];
    const hasOpen = plan.tasks.some((t) => t.status !== 'done');
    if (!hasOpen) {
      plan.active = false;
      safeSetStudyMode(false);
    }
    save();
    emit('task-removed', { task: clonePlan(removed) });
    return { ok: true, action: 'remove-task', task: clonePlan(removed), state: getState(nowMs) };
  }

  function undo(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    if (!undoStack.length) {
      return { ok: false, error: 'nothing-to-undo', message: '没有可以撤销的操作啦。', state: getState(nowMs) };
    }
    const snap = undoStack.pop();
    plan.tasks = clonePlan(snap.tasks || []);
    plan.active = !!snap.active;
    save();
    if (plan.active) applyStudyModeOn();
    else safeSetStudyMode(false);
    emit('undo', { undoDepth: undoStack.length });
    return {
      ok: true,
      action: 'undo',
      undoDepth: undoStack.length,
      canUndo: undoStack.length > 0,
      state: getState(nowMs),
    };
  }

  // ---------------------------------------------------------------- 未来预约（scheduledFuture）

  function registerFutureFromMessage(text, nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const parsed = parseFutureScheduleText(text, nowMs);
    if (!parsed.length) return [];
    if (!Array.isArray(plan.scheduledFuture)) plan.scheduledFuture = [];
    const added = [];
    for (const item of parsed) {
      const dup = plan.scheduledFuture.some(
        (f) => f && f.dateKey === item.dateKey && f.title === item.title && (f.time || null) === (item.time || null)
      );
      if (dup) continue;
      let fid;
      do {
        idSeq += 1;
        fid = `future-${nowMs.toString(36)}-${idSeq}`;
      } while (plan.scheduledFuture.some((f) => f && f.id === fid));
      const entry = {
        id: fid,
        title: item.title,
        dateKey: item.dateKey,
        time: item.time,
        deadlineAt: item.deadlineAt,
        createdAt: nowMs,
        source: 'chat',
      };
      plan.scheduledFuture.push(entry);
      if (plan.scheduledFuture.length > MAX_FUTURE_ITEMS) {
        plan.scheduledFuture = plan.scheduledFuture.slice(plan.scheduledFuture.length - MAX_FUTURE_ITEMS);
      }
      added.push(entry);
    }
    if (added.length) {
      save();
      emit('future-scheduled', { items: clonePlan(added) });
    }
    return clonePlan(added);
  }

  function syncScheduledFuture(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const todayKey = dateKey(nowMs);
    if (!Array.isArray(plan.scheduledFuture) || !plan.scheduledFuture.length) {
      return { ok: true, merged: 0, tasks: [], state: getState(nowMs) };
    }
    const due = plan.scheduledFuture.filter((f) => f && f.dateKey === todayKey);
    if (!due.length) {
      return { ok: true, merged: 0, tasks: [], state: getState(nowMs) };
    }
    const existingTitles = new Set();
    for (const t of plan.tasks) {
      if (t && typeof t.title === 'string') existingTitles.add(t.title.trim());
    }
    const toMerge = due.filter((f) => !existingTitles.has(f.title));
    if (!toMerge.length) {
      plan.scheduledFuture = plan.scheduledFuture.filter((f) => !(f && f.dateKey === todayKey));
      save();
      return { ok: true, merged: 0, tasks: [], state: getState(nowMs) };
    }
    pushUndo();
    const created = [];
    for (const f of toMerge) {
      const task = {
        id: uniqueTaskId(nowMs),
        title: f.title,
        deadlineAt: f.deadlineAt === null || f.deadlineAt === undefined ? null : f.deadlineAt,
        status: 'pending',
        createdAt: nowMs,
        source: 'future',
        sourceFutureId: f.id,
      };
      plan.tasks.push(task);
      created.push(task);
    }
    plan.scheduledFuture = plan.scheduledFuture.filter((f) => !(f && f.dateKey === todayKey));
    plan.active = true;
    save();
    if (created.some((t) => t.deadlineAt !== null)) applyStudyModeOn();
    emit('future-merged', { tasks: clonePlan(created), merged: created.length });
    return { ok: true, merged: created.length, tasks: clonePlan(created), state: getState(nowMs) };
  }

  // ---------------------------------------------------------------- AI 提取计划

  function pickAiClient(candidate) {
    if (typeof candidate === 'function') {
      return { sendChatMessage: (input) => candidate(input) };
    }
    if (candidate && typeof candidate.sendChatMessage === 'function') return candidate;
    if (typeof opts.aiClient === 'function') {
      return { sendChatMessage: (input) => opts.aiClient(input) };
    }
    if (opts.aiClient && typeof opts.aiClient.sendChatMessage === 'function') return opts.aiClient;
    return null;
  }

  function resolveAiConfig() {
    try {
      if (typeof opts.getAiConfig === 'function') return opts.getAiConfig();
      if (opts.aiConfigStore && typeof opts.aiConfigStore.getConfig === 'function') {
        return opts.aiConfigStore.getConfig();
      }
    } catch (err) {
      /* ignore */
    }
    return null;
  }

  async function callAiForPlan(client, text, nowMs) {
    const nowDate = new Date(nowMs);
    const systemPrompt = [
      '你是中文学习计划整理助手。',
      `当前本地日期是 ${dateKey(nowMs)}，当前时间 ${pad2(nowDate.getHours())}:${pad2(nowDate.getMinutes())}。`,
      '请从用户提供的文字中提取「今天要完成的学习计划」，只返回一个 JSON 数组，不要任何解释或 Markdown 围栏。',
      '格式：[{"title":"任务名称（去掉时间词，简洁中文，不超过20字）","time":"HH:MM" 或 null}]。',
      '规则：1) 文字里明确写了截止时间就换算成 24 小时制 "HH:MM"，没写时间则 time 为 null；',
      '2) 只提取学习/作业/复习/考试/待办相关事项，不要编造文字里没有的任务；3) 没有可提取的任务返回 []。',
    ].join('\n');
    let res;
    try {
      res = await client.sendChatMessage({
        config: resolveAiConfig(),
        systemPrompt,
        text: String(text || '').slice(0, MAX_IMPORT_TEXT_CHARS),
        stream: false,
        timeoutMs: AI_PLAN_TIMEOUT_MS,
      });
    } catch (err) {
      warn(`[study-plan] AI 提取计划异常：${err && err.message}`);
      return { ok: false, error: 'ai-error', message: 'AI 开小差了，稍后再试试吧，原计划保持不变。' };
    }
    if (!res || res.ok === false) {
      return { ok: false, error: 'ai-error', message: 'AI 暂时没有响应，原计划保持不变，稍后再试试吧。' };
    }
    const content =
      typeof res.content === 'string' && res.content.trim()
        ? res.content
        : typeof res.reply === 'string'
          ? res.reply
          : '';
    const tasks = parseAiPlanContent(content, nowMs);
    return { ok: true, tasks };
  }

  function mergeImportedTasks(parsedTasks, nowMs, source, emitType) {
    pushUndo();
    const created = [];
    for (const it of parsedTasks) {
      const task = {
        id: uniqueTaskId(nowMs),
        title: it.title,
        deadlineAt: it.deadlineAt === undefined ? null : it.deadlineAt,
        status: 'pending',
        createdAt: nowMs,
        source,
      };
      plan.tasks.push(task);
      created.push(task);
    }
    plan.active = true;
    save();
    const hasTimed = created.some((t) => t.deadlineAt !== null && t.deadlineAt !== undefined);
    if (hasTimed) applyStudyModeOn();
    emit(emitType, { tasks: clonePlan(created), source });
    return created;
  }

  async function extractPlanFromText(text, callOpts) {
    ensureLoaded();
    const o = isPlainObject(callOpts) ? callOpts : {};
    const nowMs = currentNow(o.now);
    const rawText = typeof text === 'string' ? text.trim() : '';
    if (!rawText) {
      return { ok: false, error: 'empty-text', message: '先粘贴一段文字或导入文件，再让本喵提取吧。', state: getState(nowMs) };
    }
    const client = pickAiClient(o.aiClient);
    if (!client) {
      return { ok: false, error: 'ai-unavailable', message: 'AI 服务还没配置好，暂时没法智能提取哦。', state: getState(nowMs) };
    }
    const aiRes = await callAiForPlan(client, rawText, nowMs);
    if (!aiRes.ok) {
      return { ok: false, error: aiRes.error, message: aiRes.message, state: getState(nowMs) };
    }
    if (!aiRes.tasks.length) {
      return {
        ok: false,
        error: 'no-tasks',
        message: 'AI 没能从这段文字里提取出明确的学习计划，原计划保持不变。',
        state: getState(nowMs),
      };
    }
    const created = mergeImportedTasks(aiRes.tasks, nowMs, o.source === 'file' ? 'file' : 'ai', 'ai-imported');
    return {
      ok: true,
      action: 'extract-text',
      added: created.length,
      tasks: clonePlan(created),
      reply: `本喵从文字里整理出 ${created.length} 项学习计划，已经加进今日清单啦！`,
      state: getState(nowMs),
    };
  }

  function readPlanFileText(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (['.txt', '.md', '.docx', '.pdf'].indexOf(ext) === -1) {
      return { ok: false, error: 'unsupported-type', message: '暂时只支持 .txt / .md / .docx / .pdf 文件哦。' };
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      return { ok: false, error: 'file-not-found', message: '没有找到这个文件哦。' };
    }
    if (!stat.isFile()) return { ok: false, error: 'not-a-file', message: '这个路径不是文件。' };
    if (stat.size > 5 * 1024 * 1024) {
      return { ok: false, error: 'file-too-large', message: '文件有点大，先精简一下再导入吧。' };
    }
    let content = '';
    try {
      if (ext === '.txt' || ext === '.md') {
        content = fs.readFileSync(filePath, 'utf8');
      } else {
        const folder = require('./study-folder');
        const buf = fs.readFileSync(filePath);
        content = ext === '.docx' ? folder.extractDocxText(buf) : folder.extractPdfText(buf);
      }
    } catch (err) {
      return { ok: false, error: 'read-failed', message: '读取文件失败，请稍后再试。' };
    }
    content = typeof content === 'string' ? content.trim() : '';
    if (!content) return { ok: false, error: 'empty-file', message: '这个文件里没有读到文字哦。' };
    if (content.length > MAX_IMPORT_TEXT_CHARS) content = content.slice(0, MAX_IMPORT_TEXT_CHARS);
    return { ok: true, text: content, name: path.basename(filePath) };
  }

  async function extractPlanFromFile(filePath, callOpts) {
    ensureLoaded();
    const o = isPlainObject(callOpts) ? callOpts : {};
    const nowMs = currentNow(o.now);
    const p = typeof filePath === 'string' ? filePath.trim() : '';
    if (!p) {
      return { ok: false, error: 'invalid-path', message: '没有选择文件哦。', state: getState(nowMs) };
    }
    const fileRes = readPlanFileText(p);
    if (!fileRes.ok) {
      return { ok: false, error: fileRes.error, message: fileRes.message, state: getState(nowMs) };
    }
    const res = await extractPlanFromText(fileRes.text, { aiClient: o.aiClient, now: nowMs, source: 'file' });
    if (res && res.ok) {
      res.fileName = fileRes.name;
      res.action = 'extract-file';
    }
    return res;
  }

  async function extractPlanFromMemory(callOpts) {
    ensureLoaded();
    const o = isPlainObject(callOpts) ? callOpts : {};
    const nowMs = currentNow(o.now);
    const store = o.memoryStore && typeof o.memoryStore === 'object' ? o.memoryStore : memoryStore;
    if (!store || typeof store.getMemory !== 'function') {
      return { ok: false, error: 'memory-unavailable', message: '记忆本暂时不可用，稍后再试试吧。', state: getState(nowMs) };
    }
    let mem = null;
    try {
      mem = store.getMemory();
    } catch (err) {
      mem = null;
    }
    if (!mem || typeof mem !== 'object') {
      return { ok: false, error: 'memory-unavailable', message: '记忆本暂时读不出来，稍后再试试吧。', state: getState(nowMs) };
    }
    const notes = Array.isArray(mem.importantNotes)
      ? mem.importantNotes.map((x) => (isPlainObject(x) ? x.text : String(x || '')))
      : [];
    const logs = Array.isArray(mem.recentStudyLogs)
      ? mem.recentStudyLogs.map((x) => (isPlainObject(x) ? x.text : String(x || '')))
      : [];
    const joined = notes
      .concat(logs)
      .filter((x) => typeof x === 'string' && x.trim())
      .join('\n')
      .trim();
    if (!joined) {
      return {
        ok: false,
        error: 'empty-memory',
        message: '记忆本里还没有可扫描的内容，先聊几句或记点笔记吧。',
        state: getState(nowMs),
      };
    }
    const client = pickAiClient(o.aiClient);
    if (!client) {
      return { ok: false, error: 'ai-unavailable', message: 'AI 服务还没配置好，暂时没法扫描记忆本哦。', state: getState(nowMs) };
    }
    const aiRes = await callAiForPlan(client, joined.slice(0, 8000), nowMs);
    if (!aiRes.ok) {
      return { ok: false, error: aiRes.error, message: aiRes.message, state: getState(nowMs) };
    }
    if (!aiRes.tasks.length) {
      return {
        ok: false,
        error: 'no-tasks',
        message: 'AI 在记忆本里没找到新的今日学习待办，原计划保持不变。',
        state: getState(nowMs),
      };
    }
    const created = mergeImportedTasks(aiRes.tasks, nowMs, 'memory', 'memory-imported');
    return {
      ok: true,
      action: 'extract-memory',
      added: created.length,
      tasks: clonePlan(created),
      reply: `本喵扫描了记忆本，补全了 ${created.length} 项今日学习计划！`,
      state: getState(nowMs),
    };
  }

  // ---------------------------------------------------------------- 成就档案透传

  function getArchiveSummary() {
    if (!archive || typeof archive.getArchiveSummary !== 'function') {
      return { ok: false, error: 'archive-unavailable', totalCompleted: 0, onTimeRate: 0, entries: [], records: [] };
    }
    try {
      return archive.getArchiveSummary();
    } catch (err) {
      warn(`[study-plan] 读取学习成就档案失败：${err && err.message}`);
      return { ok: false, error: 'archive-error', totalCompleted: 0, onTimeRate: 0, entries: [], records: [] };
    }
  }

  function deleteArchiveEntry(id) {
    if (!archive || typeof archive.deleteArchiveEntry !== 'function') {
      return { ok: false, error: 'archive-unavailable', summary: getArchiveSummary() };
    }
    try {
      return archive.deleteArchiveEntry(id);
    } catch (err) {
      warn(`[study-plan] 删除成就记录失败：${err && err.message}`);
      return { ok: false, error: 'archive-error', summary: getArchiveSummary() };
    }
  }

  function clearArchive() {
    if (!archive || typeof archive.clearArchive !== 'function') {
      return { ok: false, error: 'archive-unavailable', summary: getArchiveSummary() };
    }
    try {
      return archive.clearArchive();
    } catch (err) {
      warn(`[study-plan] 清空成就档案失败：${err && err.message}`);
      return { ok: false, error: 'archive-error', summary: getArchiveSummary() };
    }
  }

  // ---------------------------------------------------------------- 免打扰联动

  function dndIsActive() {
    const dndManager = resolveDndManager();
    if (!dndManager || typeof dndManager.isActive !== 'function') return false;
    try {
      return !!dndManager.isActive();
    } catch (err) {
      return false;
    }
  }

  function enqueueToDnd(payload) {
    const dndManager = resolveDndManager();
    if (!dndManager || typeof dndManager.enqueueReminder !== 'function') return false;
    try {
      const res = dndManager.enqueueReminder(payload);
      return !(res && res.ok === false);
    } catch (err) {
      warn(`[study-plan] 免打扰入队失败：${err && err.message}`);
      return false;
    }
  }

  // ---------------------------------------------------------------- 聊天与动作

  /** 处理聊天文本：完成/延期/未来预约/建计划；未命中返回 null（继续普通聊天）。 */
  function handleMessage(text, nowInput) {
    ensureLoaded();
    if (typeof text !== 'string' || !text.trim()) return null;
    const raw = text.trim();
    const nowMs = currentNow(nowInput);
    const notPlanCreate = !/计划[:：]|学习模式/.test(raw);

    if (notPlanCreate) {
      const completion = parseCompletionText(raw, plan.tasks);
      if (completion) return completeTask(completion.task, nowMs, 'chat');
      const delay = parseDelayText(raw, plan.tasks, nowMs);
      if (delay) return delayTask(delay.task, delay.deadlineAt, delay.minutes, nowMs, 'chat');
    }
    // 未来日期预约：纯本地识别，静默登记，不拦截正常聊天
    if (notPlanCreate) {
      const futureItems = registerFutureFromMessage(raw, nowMs);
      if (futureItems.length) {
        syncScheduledFuture(nowMs);
        return null;
      }
    }
    const created = createFromText(raw, nowMs);
    if (created) return created;
    return null;
  }

  function handleAction(payload, nowInput) {
    ensureLoaded();
    const p = isPlainObject(payload) ? payload : {};
    const action = typeof p.action === 'string' ? p.action : '';
    const nowMs = currentNow(nowInput);
    const id = typeof p.id === 'string' ? p.id : '';
    if (action === 'clear') return clearPlan(nowMs);
    if (action === 'undo') return undo(nowMs);
    if (action === 'add-task') return addTask(p, nowMs);
    if (action === 'update-task') return updateTask(id, p, nowMs);
    if (action === 'remove-task') return removeTask(id, nowMs);
    if (action === 'complete') {
      const task = plan.tasks.find((t) => t.id === id && t.status !== 'done');
      if (!task) return { ok: false, error: 'task-not-found', state: getState(nowMs) };
      const res = completeTask(task, nowMs, 'ui');
      return Object.assign({ ok: true }, res);
    }
    if (action === 'delay') {
      const task = plan.tasks.find((t) => t.id === id && t.status !== 'done');
      if (!task) return { ok: false, error: 'task-not-found', state: getState(nowMs) };
      const minutes = clampInt(Number(p.minutes), 1, 240, 15);
      const base = Math.max(Number(task.deadlineAt) || 0, nowMs);
      const res = delayTask(task, base + minutes * 60000, minutes, nowMs, 'ui');
      return Object.assign({ ok: true }, res);
    }
    if (action === 'extract-text') {
      return extractPlanFromText(p.text, { aiClient: p.aiClient, now: nowMs, source: 'text' });
    }
    if (action === 'extract-file') {
      return extractPlanFromFile(p.filePath, { aiClient: p.aiClient, now: nowMs });
    }
    if (action === 'extract-memory') {
      return extractPlanFromMemory({ aiClient: p.aiClient, memoryStore: p.memoryStore, now: nowMs });
    }
    if (action === 'sync-future') return syncScheduledFuture(nowMs);
    if (action === 'schedule-future') return { ok: true, action: 'schedule-future', items: registerFutureFromMessage(p.text, nowMs), state: getState(nowMs) };
    if (action === 'archive-summary') return getArchiveSummary();
    if (action === 'archive-delete') return deleteArchiveEntry(p.entryId || p.archiveId || id);
    if (action === 'archive-clear') return clearArchive();
    return { ok: false, error: 'invalid-action', state: getState(nowMs) };
  }

  /** 定时检查三段式状态机：跨天翻篇 + 预约合并 + 到点 remind / 超时 hiss（只对本次新变化触发反馈）。 */
  function tick(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    try {
      rolloverPreviousDays(nowMs);
    } catch (err) {
      warn(`[study-plan] 跨天翻篇失败：${err && err.message}`);
    }
    try {
      syncScheduledFuture(nowMs);
    } catch (err) {
      warn(`[study-plan] 跨零点预约合并失败：${err && err.message}`);
    }
    if (!plan.tasks.length) return getState(nowMs);
    const overdueMs = plan.overdueMinutes * 60000;
    const newlyReminded = [];
    const newlyOverdue = [];
    let changed = false;
    for (const task of plan.tasks) {
      if (task.status === 'done' || task.status === 'overdue') continue;
      if (task.deadlineAt === null || task.deadlineAt === undefined) continue;
      if (nowMs > task.deadlineAt + overdueMs) {
        task.status = 'overdue';
        task.overdueAt = nowMs;
        if (!task.remindedAt) task.remindedAt = task.deadlineAt;
        newlyOverdue.push(task);
        changed = true;
      } else if (task.status === 'pending' && nowMs >= task.deadlineAt) {
        task.status = 'reminded';
        task.remindedAt = nowMs;
        newlyReminded.push(task);
        changed = true;
      }
    }
    if (changed) save();
    if (newlyOverdue.length) {
      clearPraiseRestoreTimer();
      const titles = newlyOverdue.map((t) => `「${t.title}」`).join('、');
      const bubbleText = `哈？！${titles}已经超时 ${plan.overdueMinutes} 分钟还没打卡！不许再拖延啦喵！(╬◣д◢)`;
      if (dndIsActive()) {
        for (const t of newlyOverdue) {
          enqueueToDnd({
            source: 'study-plan',
            title: '学习计划超时提醒',
            message: `「${t.title}」超时还没完成，快回来学习啦！`,
            level: 'hiss',
            createdAt: nowMs,
          });
        }
        emit('dnd-queued', { kind: 'hiss', tasks: clonePlan(newlyOverdue) });
      } else {
        callShowPet();
        safeSetPetState('hiss');
        emit('hiss', {
          tasks: clonePlan(newlyOverdue),
          bubbleText,
          playSound: isHissSoundEnabled(),
        });
      }
    } else if (newlyReminded.length) {
      clearPraiseRestoreTimer();
      const titles = newlyReminded.map((t) => `「${t.title}」`).join('、');
      const bubbleText = `喂！${titles}到点啦，学完没？快跟本喵汇报打卡喵！(｀・ω・´)`;
      if (dndIsActive()) {
        for (const t of newlyReminded) {
          enqueueToDnd({
            source: 'study-plan',
            title: '学习计划到点提醒',
            message: `「${t.title}」到点啦，记得打卡哦！`,
            level: 'remind',
            createdAt: nowMs,
          });
        }
        emit('dnd-queued', { kind: 'remind', tasks: clonePlan(newlyReminded) });
      } else {
        callShowPet();
        safeSetPetState('remind');
        emit('remind', {
          tasks: clonePlan(newlyReminded),
          bubbleText,
          playSound: false,
        });
      }
    }
    return getState(nowMs);
  }

  function setOverdueMinutes(value) {
    ensureLoaded();
    const num = Number(value);
    if (!Number.isFinite(num)) return { ok: false, error: 'invalid-minutes', state: getState() };
    plan.overdueMinutes = normalizeOverdueMinutes(num);
    save();
    emit('config', { overdueMinutes: plan.overdueMinutes });
    return { ok: true, persisted, overdueMinutes: plan.overdueMinutes, state: getState() };
  }

  function startTimer() {
    if (timer || disposed) return;
    try {
      timer = setIntervalFn(() => {
        try {
          tick();
        } catch (err) {
          warn(`[study-plan] 定时检查失败：${err && err.message}`);
        }
      }, tickIntervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch (err) {
      warn(`[study-plan] 启动定时器失败：${err && err.message}`);
      timer = null;
    }
  }

  function stopTimer() {
    if (!timer) return;
    try {
      clearIntervalFn(timer);
    } catch (err) {
      /* ignore */
    }
    timer = null;
  }

  // ---------------------------------------------------------------- IPC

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
      return false;
    }
  }

  function registerIpc() {
    if (!ipcMain || typeof ipcMain.handle !== 'function' || !getWindow) return;
    const reg = (channel, handler) => {
      try {
        if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (err) {
        /* ignore */
      }
      try {
        ipcMain.handle(channel, handler);
        registeredChannels.push(channel);
      } catch (err) {
        warn(`[study-plan] 注册 IPC ${channel} 失败：${err && err.message}`);
      }
    };
    reg(STUDY_PLAN_IPC_CHANNELS.getState, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return getState();
      } catch (err) {
        return { ok: false, error: 'internal-error' };
      }
    });
    reg(STUDY_PLAN_IPC_CHANNELS.action, (event, payload) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return handleAction(payload);
      } catch (err) {
        warn(`[study-plan] 处理 action 失败：${err && err.message}`);
        return { ok: false, error: 'internal-error' };
      }
    });
  }

  function dispose() {
    disposed = true;
    clearPraiseRestoreTimer();
    stopTimer();
    while (registeredChannels.length) {
      const ch = registeredChannels.pop();
      try {
        if (ipcMain && typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(ch);
      } catch (err) {
        /* ignore */
      }
    }
  }

  load();
  try {
    rolloverPreviousDays(currentNow());
  } catch (err) {
    warn(`[study-plan] 启动时跨天翻篇失败：${err && err.message}`);
  }
  try {
    syncScheduledFuture();
  } catch (err) {
    warn(`[study-plan] 启动时合并预约失败：${err && err.message}`);
  }
  registerIpc();
  startTimer();

  return {
    load,
    save,
    getState,
    handleMessage,
    handleAction,
    tick,
    setOverdueMinutes,
    clearPlan,
    addTask,
    updateTask,
    removeTask,
    undo,
    canUndo: () => undoStack.length > 0,
    getUndoDepth: () => undoStack.length,
    extractPlanFromText,
    extractPlanFromFile,
    extractPlanFromMemory,
    registerFutureFromMessage,
    syncScheduledFuture,
    getArchiveSummary,
    deleteArchiveEntry,
    clearArchive,
    getArchive: () => archive,
    stopTimer,
    dispose,
    isActive: () => !!plan.active,
  };
}

module.exports = {
  createStudyPlan,
  STUDY_PLAN_FILENAME,
  STUDY_PLAN_IPC_CHANNELS,
  OVERDUE_MINUTES_DEFAULT,
  OVERDUE_MINUTES_MIN,
  OVERDUE_MINUTES_MAX,
  DEFAULT_TICK_INTERVAL_MS,
  MAX_UNDO_STEPS,
  normalizeOverdueMinutes,
  normalizePlan,
  extractDeadline,
  extractClockTime,
  parseStudyPlanText,
  parseCompletionText,
  parseDelayText,
  parseFutureScheduleText,
  resolveFutureDate,
  parseAiPlanContent,
  dateKey,
  formatClock,
};
