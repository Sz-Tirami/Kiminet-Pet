'use strict';

/**
 * Hakimi 桌宠 · 学习成就档案（Task 5.2 模块 A）
 *
 * - 落盘 data/study-archive.json（.tmp → rename 原子写，失败回退直写；不碰 config/default-settings.json）
 * - 任一任务标记 done 时自动归档（按 taskId 去重），绝不因清空今日计划而丢失已归档战绩
 * - 记录 { id, taskId, title, dateKey, completedAt, deadlineAt, outcome }
 *   outcome: 'on-time' 按时 | 'delayed' 超时但在宽限期内完成 | 'overdue' 超时过久 | 'untimed' 无截止时间
 * - 提供 getArchiveSummary() / deleteArchiveEntry(id) / clearArchive()（想删随时可删）
 * - 纯 Node，可注入时钟/路径，零污染真实 data/
 */

const fs = require('fs');
const path = require('path');

const STUDY_ARCHIVE_FILENAME = 'study-archive.json';
const VALID_OUTCOMES = Object.freeze(['on-time', 'delayed', 'overdue', 'untimed']);
const DEFAULT_OVERDUE_MINUTES = 15;
const MAX_ENTRIES = 2000;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function dateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${y}-${m < 10 ? '0' + m : m}-${day < 10 ? '0' + day : day}`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeEntry(raw, index) {
  if (!isPlainObject(raw)) return null;
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim().slice(0, 80) : '';
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 120) : '';
  if (!taskId || !title) return null;
  const completedAt = Number(raw.completedAt);
  if (!Number.isFinite(completedAt) || completedAt <= 0) return null;
  const deadlineAt =
    raw.deadlineAt === null || raw.deadlineAt === undefined || !Number.isFinite(Number(raw.deadlineAt)) || Number(raw.deadlineAt) <= 0
      ? null
      : Number(raw.deadlineAt);
  const outcome = VALID_OUTCOMES.indexOf(raw.outcome) !== -1 ? raw.outcome : deadlineAt === null ? 'untimed' : 'on-time';
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : `arch-${completedAt.toString(36)}-${index}`,
    taskId,
    title,
    dateKey: typeof raw.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.dateKey) ? raw.dateKey : dateKey(completedAt),
    completedAt,
    deadlineAt,
    outcome,
  };
}

/**
 * 计算单次完成的结果徽章。
 * @param {{deadlineAt?: number|null, completedAt: number}} input
 * @param {number} [overdueMinutes]
 */
function computeOutcome(input, overdueMinutes) {
  const src = isPlainObject(input) ? input : {};
  const completedAt = Number(src.completedAt);
  const deadlineAt =
    src.deadlineAt === null || src.deadlineAt === undefined || !Number.isFinite(Number(src.deadlineAt)) || Number(src.deadlineAt) <= 0
      ? null
      : Number(src.deadlineAt);
  if (deadlineAt === null) return 'untimed';
  if (!Number.isFinite(completedAt)) return 'on-time';
  if (completedAt <= deadlineAt) return 'on-time';
  const grace = (Number.isFinite(Number(overdueMinutes)) ? Math.max(0, Number(overdueMinutes)) : DEFAULT_OVERDUE_MINUTES) * 60000;
  if (completedAt <= deadlineAt + grace) return 'delayed';
  return 'overdue';
}

/**
 * @param {{dataDir?: string, archivePath?: string, now?: () => number, warn?: Function}} [options]
 */
function createStudyArchive(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir ? opts.dataDir : path.join(__dirname, '..', '..', 'data');
  const archivePath =
    typeof opts.archivePath === 'string' && opts.archivePath
      ? opts.archivePath
      : path.join(dataDir, STUDY_ARCHIVE_FILENAME);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const warn =
    typeof opts.warn === 'function'
      ? opts.warn
      : (message) => {
          try {
            console.warn(`[study-archive] ${message}`);
          } catch (err) {
            /* ignore */
          }
        };

  let entries = [];
  let loaded = false;
  let persisted = false;
  let seq = 0;

  function currentNow(input) {
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    if (input instanceof Date && Number.isFinite(input.getTime())) return input.getTime();
    try {
      const v = Number(nowFn());
      if (Number.isFinite(v)) return v;
    } catch (err) {
      /* ignore */
    }
    return Date.now();
  }

  function load() {
    loaded = true;
    persisted = false;
    try {
      if (!fs.existsSync(archivePath)) {
        entries = [];
        return { ok: true, exists: false, entries: clone(entries) };
      }
      const raw = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
      const list = Array.isArray(raw) ? raw : isPlainObject(raw) && Array.isArray(raw.entries) ? raw.entries : [];
      const out = [];
      for (let i = 0; i < list.length && out.length < MAX_ENTRIES; i += 1) {
        const e = normalizeEntry(list[i], i);
        if (e) out.push(e);
      }
      entries = out;
      persisted = true;
      return { ok: true, exists: true, entries: clone(entries) };
    } catch (err) {
      warn(`读取 study-archive.json 失败，使用空档案：${err && err.message}`);
      entries = [];
      return { ok: false, exists: true, entries: clone(entries) };
    }
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function save() {
    const json = `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
    try {
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
    } catch (err) {
      warn(`创建档案目录失败：${err && err.message}`);
      return false;
    }
    const tmpPath = `${archivePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, archivePath);
      persisted = true;
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (e) {
        /* ignore */
      }
      try {
        fs.writeFileSync(archivePath, json, 'utf8');
        persisted = true;
        return true;
      } catch (err2) {
        warn(`写入 study-archive.json 失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function findIndexByTaskId(taskId) {
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].taskId === taskId) return i;
    }
    return -1;
  }

  function findIndexById(id) {
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i].id === id) return i;
    }
    return -1;
  }

  /**
   * 归档一条已完成任务；按 taskId 去重（重复完成同一任务不重复记账）。
   * @param {{id?:string, title?:string, deadlineAt?:number|null, completedAt?:number}} task
   * @param {{overdueMinutes?: number, now?: number}} [meta]
   */
  function archiveTask(task, meta) {
    ensureLoaded();
    const src = isPlainObject(task) ? task : {};
    const m = isPlainObject(meta) ? meta : {};
    const taskId = typeof src.id === 'string' && src.id.trim() ? src.id.trim().slice(0, 80) : '';
    const title = typeof src.title === 'string' ? src.title.trim().slice(0, 120) : '';
    if (!taskId || !title) return { ok: false, error: 'invalid-task', added: false };
    const existingIdx = findIndexByTaskId(taskId);
    if (existingIdx !== -1) {
      return { ok: true, added: false, duplicate: true, entry: clone(entries[existingIdx]), persisted };
    }
    const completedAt = Number.isFinite(Number(src.completedAt))
      ? Number(src.completedAt)
      : Number.isFinite(Number(m.now))
        ? Number(m.now)
        : currentNow();
    const deadlineAt =
      src.deadlineAt === null || src.deadlineAt === undefined || !Number.isFinite(Number(src.deadlineAt)) || Number(src.deadlineAt) <= 0
        ? null
        : Number(src.deadlineAt);
    seq += 1;
    const entry = {
      id: `arch-${completedAt.toString(36)}-${seq}`,
      taskId,
      title,
      dateKey: dateKey(completedAt),
      completedAt,
      deadlineAt,
      outcome: computeOutcome({ deadlineAt, completedAt }, m.overdueMinutes),
    };
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries = entries.slice(entries.length - MAX_ENTRIES);
    const ok = save();
    return { ok: true, added: true, entry: clone(entry), persisted: ok };
  }

  /** 汇总：totalCompleted、带截止时间任务的按时率 onTimeRate（0~100 整数百分比）、按 dateKey 倒序分组 entries[]。 */
  function getArchiveSummary() {
    ensureLoaded();
    const sorted = entries.slice().sort((a, b) => b.completedAt - a.completedAt);
    let timed = 0;
    let onTime = 0;
    let delayed = 0;
    let overdue = 0;
    let untimed = 0;
    for (const e of sorted) {
      if (e.outcome === 'untimed' || e.deadlineAt === null) {
        untimed += 1;
      } else {
        timed += 1;
        if (e.outcome === 'on-time') onTime += 1;
        else if (e.outcome === 'delayed') delayed += 1;
        else overdue += 1;
      }
    }
    const groupMap = new Map();
    for (const e of sorted) {
      if (!groupMap.has(e.dateKey)) groupMap.set(e.dateKey, []);
      groupMap.get(e.dateKey).push(clone(e));
    }
    const groups = Array.from(groupMap.keys())
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
      .map((key) => ({ dateKey: key, items: groupMap.get(key) }));
    return {
      ok: true,
      totalCompleted: sorted.length,
      timedCount: timed,
      onTimeCount: onTime,
      delayedCount: delayed,
      overdueCount: overdue,
      untimedCount: untimed,
      onTimeRate: timed > 0 ? Math.round((onTime / timed) * 100) : 0,
      entries: groups,
      records: sorted,
      persisted,
    };
  }

  function deleteArchiveEntry(id) {
    ensureLoaded();
    const target = typeof id === 'string' ? id.trim() : '';
    if (!target) return { ok: false, error: 'invalid-id', summary: getArchiveSummary() };
    const idx = findIndexById(target);
    if (idx === -1) return { ok: false, error: 'not-found', summary: getArchiveSummary() };
    const removed = entries.splice(idx, 1)[0];
    const persistedNow = save();
    return { ok: true, removed: clone(removed), persisted: persistedNow, summary: getArchiveSummary() };
  }

  function clearArchive() {
    ensureLoaded();
    const count = entries.length;
    entries = [];
    const persistedNow = save();
    return { ok: true, cleared: count, persisted: persistedNow, summary: getArchiveSummary() };
  }

  load();

  return {
    load,
    save,
    archiveTask,
    getArchiveSummary,
    deleteArchiveEntry,
    clearArchive,
    getEntries: () => clone(entries),
  };
}

module.exports = {
  createStudyArchive,
  STUDY_ARCHIVE_FILENAME,
  VALID_OUTCOMES,
  computeOutcome,
  dateKey,
};
