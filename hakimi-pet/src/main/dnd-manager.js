'use strict';

/**
 * Hakimi 桌宠 · 免打扰模式（Task 5.2 模块 B）
 *
 * - 状态原子落盘 data/dnd.json：{ active, startedAt, untilAt, queuedReminders, pausedStudyGuard, replaying }
 * - startDnd(durationHours)（0.1 ~ 24 小时）：隐藏桌宠主窗与对话窗、暂停防摸鱼巡逻（记录原状态，不篡改用户偏好）、
 *   启动到期定时器（时钟 / 定时器 / 窗口 / 防摸鱼均可注入，纯 Node 可单测）
 * - 免打扰期间由 alarm-manager / study-plan 调用 enqueueReminder(...)：静默入队（不弹窗、不发声、不切态）
 * - 到期或 stopDnd()：恢复显示桌宠、恢复原防摸鱼巡逻；若队列非空自动进入逐条回放：
 *   每次只推送第 1 条（文案「免打扰期间错过的提醒 (1/3)」，切 remind 态 + 响铃），
 *   必须用户点「收到啦」调用 ackNextQueuedReminder() 才出下一条，清空后恢复待机态。
 * - 支持重启续接：仍在免打扰期内自动续接隐藏与暂停；重启前在回放中则继续逐条回放。
 */

const fs = require('fs');
const path = require('path');

const DND_FILENAME = 'dnd.json';
const DND_IPC_CHANNELS = Object.freeze({
  getState: 'dnd:get-state',
  start: 'dnd:start',
  stop: 'dnd:stop',
  ackNext: 'dnd:ack-next',
  event: 'dnd:event',
});
const DND_DURATION_MIN_HOURS = 0.1;
const DND_DURATION_MAX_HOURS = 24;
const DND_QUICK_HOURS = Object.freeze([0.5, 1, 2, 4]);
const MAX_QUEUED_REMINDERS = 200;
const VALID_SOURCES = Object.freeze(['alarm', 'study-plan']);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeDuration(value) {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num)) return null;
  if (num < DND_DURATION_MIN_HOURS || num > DND_DURATION_MAX_HOURS) return null;
  return Math.round(num * 100) / 100;
}

function normalizeQueued(raw, nowMs, index) {
  if (!isPlainObject(raw)) return null;
  const source = VALID_SOURCES.indexOf(raw.source) !== -1 ? raw.source : 'alarm';
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 80) : '';
  const message = typeof raw.message === 'string' ? raw.message.trim().slice(0, 300) : '';
  if (!title && !message) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0 ? Number(raw.createdAt) : nowMs;
  const item = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : `dndq-${createdAt.toString(36)}-${index}`,
    source,
    title: title || (source === 'alarm' ? '闹钟提醒' : '学习计划提醒'),
    message: message || title,
    createdAt,
  };
  if (typeof raw.level === 'string' && raw.level.trim()) item.level = raw.level.trim().slice(0, 20);
  if (typeof raw.alarmId === 'string' && raw.alarmId.trim()) item.alarmId = raw.alarmId.trim().slice(0, 80);
  return item;
}

function sortQueue(list) {
  return list
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      if (a.item.createdAt !== b.item.createdAt) return a.item.createdAt - b.item.createdAt;
      return a.idx - b.idx;
    })
    .map((x) => x.item);
}

function progressText(index, total) {
  return `免打扰期间错过的提醒 (${index}/${total})`;
}

/**
 * @param {{
 *   dataDir?: string, configPath?: string, now?: () => number,
 *   setTimeout?: Function, clearTimeout?: Function,
 *   hidePet?: Function, showPet?: Function, hideChatWindow?: Function, showChatWindow?: Function,
 *   studyGuard?: object, setPetState?: (state: string) => void, onRing?: Function,
 *   getRendererWebContents?: () => object, ipcMain?: object, getWindow?: () => object,
 *   onEvent?: Function, warn?: Function
 * }} [options]
 */
function createDndManager(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir ? opts.dataDir : path.join(__dirname, '..', '..', 'data');
  const configPath =
    typeof opts.configPath === 'string' && opts.configPath ? opts.configPath : path.join(dataDir, DND_FILENAME);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
  const clearTimeoutFn = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;
  const hidePet = typeof opts.hidePet === 'function' ? opts.hidePet : null;
  const showPet = typeof opts.showPet === 'function' ? opts.showPet : null;
  const hideChatWindow = typeof opts.hideChatWindow === 'function' ? opts.hideChatWindow : null;
  const showChatWindow = typeof opts.showChatWindow === 'function' ? opts.showChatWindow : null;
  const studyGuard = opts.studyGuard && typeof opts.studyGuard === 'object' ? opts.studyGuard : null;
  const setPetState = typeof opts.setPetState === 'function' ? opts.setPetState : null;
  const onRing = typeof opts.onRing === 'function' ? opts.onRing : null;
  const getRendererWebContents =
    typeof opts.getRendererWebContents === 'function' ? opts.getRendererWebContents : null;
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
  const ipcMain = opts.ipcMain && typeof opts.ipcMain === 'object' ? opts.ipcMain : null;
  const getWindow = typeof opts.getWindow === 'function' ? opts.getWindow : null;
  const warn =
    typeof opts.warn === 'function'
      ? opts.warn
      : (m) => {
          try {
            console.warn(`[dnd] ${m}`);
          } catch (err) {
            /* ignore */
          }
        };

  let state = {
    active: false,
    startedAt: null,
    untilAt: null,
    queuedReminders: [],
    pausedStudyGuard: false,
    replaying: false,
  };
  let loaded = false;
  let persisted = false;
  let timer = null;
  let seq = 0;
  let disposed = false;
  const registeredChannels = [];

  function currentNow(input) {
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    if (input instanceof Date && Number.isFinite(input.getTime())) return input.getTime();
    try {
      const v = Number(nowFn());
      if (Number.isFinite(v)) return v;
    } catch (err) {
      warn(`读取时间失败：${err && err.message}`);
    }
    return Date.now();
  }

  function load() {
    loaded = true;
    persisted = false;
    try {
      if (!fs.existsSync(configPath)) {
        state = { active: false, startedAt: null, untilAt: null, queuedReminders: [], pausedStudyGuard: false, replaying: false };
        return { ok: true, exists: false };
      }
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const src = isPlainObject(raw) ? raw : {};
      const nowMs = currentNow();
      const queued = [];
      if (Array.isArray(src.queuedReminders)) {
        for (let i = 0; i < src.queuedReminders.length && queued.length < MAX_QUEUED_REMINDERS; i += 1) {
          const item = normalizeQueued(src.queuedReminders[i], nowMs, i);
          if (item) queued.push(item);
        }
      }
      const active = src.active === true;
      const startedAt = Number.isFinite(Number(src.startedAt)) && Number(src.startedAt) > 0 ? Number(src.startedAt) : null;
      const untilAt = Number.isFinite(Number(src.untilAt)) && Number(src.untilAt) > 0 ? Number(src.untilAt) : null;
      state = {
        active: active && startedAt !== null && untilAt !== null,
        startedAt: active ? startedAt : null,
        untilAt: active ? untilAt : null,
        queuedReminders: queued,
        pausedStudyGuard: src.pausedStudyGuard === true,
        replaying: src.replaying === true && queued.length > 0,
      };
      persisted = true;
      return { ok: true, exists: true };
    } catch (err) {
      warn(`读取 dnd.json 失败，使用默认状态：${err && err.message}`);
      state = { active: false, startedAt: null, untilAt: null, queuedReminders: [], pausedStudyGuard: false, replaying: false };
      return { ok: false, exists: true };
    }
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function save() {
    const json = `${JSON.stringify(state, null, 2)}\n`;
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
    } catch (err) {
      warn(`创建目录失败：${err && err.message}`);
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
        warn(`写入 dnd.json 失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function safeCall(fn, label, arg) {
    if (typeof fn !== 'function') return;
    try {
      fn(arg);
    } catch (err) {
      warn(`${label} 失败：${err && err.message}`);
    }
  }

  function applyPetState(value) {
    if (!setPetState) return;
    try {
      setPetState(value);
    } catch (err) {
      warn(`setPetState(${value}) 失败：${err && err.message}`);
    }
  }

  function notifyRenderer(payload) {
    try {
      if (!getRendererWebContents) return;
      const wc = getRendererWebContents();
      if (!wc) return;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
      if (typeof wc.send !== 'function') return;
      wc.send(DND_IPC_CHANNELS.event, payload);
    } catch (err) {
      warn(`推送 dnd 事件失败：${err && err.message}`);
    }
  }

  function emit(type, extra) {
    const payload = Object.assign({ type, state: getState() }, extra || {});
    notifyRenderer(payload);
    if (onEvent) {
      try {
        onEvent(payload);
      } catch (err) {
        warn(`onEvent 失败：${err && err.message}`);
      }
    }
    return payload;
  }

  function clearTimer() {
    if (!timer) return;
    try {
      clearTimeoutFn(timer);
    } catch (err) {
      /* ignore */
    }
    timer = null;
  }

  function scheduleTimer() {
    clearTimer();
    if (disposed || !state.active || !state.untilAt) return;
    const delay = Math.max(0, state.untilAt - currentNow());
    try {
      timer = setTimeoutFn(() => {
        timer = null;
        try {
          tick();
        } catch (err) {
          warn(`免打扰到期处理失败：${err && err.message}`);
        }
      }, delay);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch (err) {
      warn(`启动免打扰定时器失败：${err && err.message}`);
      timer = null;
    }
  }

  function guardIsActive() {
    if (!studyGuard || typeof studyGuard.isActive !== 'function') return false;
    try {
      return !!studyGuard.isActive();
    } catch (err) {
      return false;
    }
  }

  function pauseStudyGuard() {
    if (!studyGuard) return false;
    const wasActive = guardIsActive();
    if (wasActive && typeof studyGuard.stop === 'function') {
      try {
        studyGuard.stop();
      } catch (err) {
        warn(`暂停防摸鱼巡逻失败：${err && err.message}`);
      }
    }
    return wasActive;
  }

  function resumeStudyGuard() {
    if (!studyGuard || !state.pausedStudyGuard) return;
    if (typeof studyGuard.start === 'function' && !guardIsActive()) {
      try {
        studyGuard.start();
      } catch (err) {
        warn(`恢复防摸鱼巡逻失败：${err && err.message}`);
      }
    }
  }

  function hideWindows() {
    safeCall(hidePet, 'hidePet');
    safeCall(hideChatWindow, 'hideChatWindow');
  }

  function showWindows() {
    safeCall(showPet, 'showPet');
  }

  function currentReminder() {
    if (!state.replaying || !state.queuedReminders.length) return null;
    return state.queuedReminders[0];
  }

  function deliverCurrent(nowMs) {
    const item = currentReminder();
    if (!item) return null;
    const total = state.queuedReminders.length;
    const text = progressText(1, total);
    safeCall(showPet, 'showPet');
    applyPetState('remind');
    const payload = {
      reminder: clone(item),
      progressText: text,
      index: 1,
      total,
      queuedCount: total,
    };
    notifyRenderer(Object.assign({ type: 'dnd-reminder', state: getState(nowMs) }, payload));
    if (onRing) {
      try {
        onRing(Object.assign({ now: nowMs }, payload));
      } catch (err) {
        warn(`onRing 失败：${err && err.message}`);
      }
    }
    return payload;
  }

  function beginReplay(nowMs) {
    if (!state.queuedReminders.length) {
      state.replaying = false;
      return null;
    }
    state.replaying = true;
    save();
    const payload = deliverCurrent(nowMs);
    emit('dnd-reminder', payload || {});
    return payload;
  }

  function getState(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const remainingMs = state.active && state.untilAt ? Math.max(0, state.untilAt - nowMs) : 0;
    const item = currentReminder();
    const total = state.queuedReminders.length;
    return {
      ok: true,
      active: !!state.active,
      startedAt: state.startedAt,
      untilAt: state.untilAt,
      remainingMs,
      remainingMinutes: state.active ? Math.ceil(remainingMs / 60000) : 0,
      queuedCount: total,
      queuedReminders: clone(state.queuedReminders),
      replaying: !!state.replaying && total > 0,
      currentReminder: item ? clone(item) : null,
      progressText: item ? progressText(1, total) : '',
      pausedStudyGuard: !!state.pausedStudyGuard,
      persisted,
      quickHours: DND_QUICK_HOURS.slice(),
    };
  }

  function isActive() {
    ensureLoaded();
    return !!state.active;
  }

  /**
   * 开启免打扰。
   * @param {number|string} durationHours 0.1 ~ 24
   */
  function startDnd(durationHours, nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    const hours = normalizeDuration(durationHours);
    if (hours === null) {
      return {
        ok: false,
        error: 'invalid-duration',
        message: `免打扰时长需要在 ${DND_DURATION_MIN_HOURS} ~ ${DND_DURATION_MAX_HOURS} 小时之间哦。`,
        state: getState(nowMs),
      };
    }
    if (state.active) {
      return { ok: false, error: 'already-active', message: '免打扰模式已经在进行中啦。', state: getState(nowMs) };
    }
    // 若上一轮回放未清空，先保持队列，避免丢提醒
    const wasGuardActive = pauseStudyGuard();
    state.active = true;
    state.startedAt = nowMs;
    state.untilAt = nowMs + Math.round(hours * 3600 * 1000);
    state.pausedStudyGuard = wasGuardActive;
    state.replaying = false;
    save();
    hideWindows();
    scheduleTimer();
    emit('dnd-started', { durationHours: hours, untilAt: state.untilAt });
    return {
      ok: true,
      active: true,
      startedAt: state.startedAt,
      untilAt: state.untilAt,
      durationHours: hours,
      remainingMs: state.untilAt - nowMs,
      state: getState(nowMs),
    };
  }

  /** 免打扰期间拦截提醒：仅 active 时静默入队并持久化。 */
  function enqueueReminder(payload, nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    if (!state.active) {
      return { ok: false, error: 'not-active', queued: false, state: getState(nowMs) };
    }
    const src = isPlainObject(payload) ? payload : {};
    const source = VALID_SOURCES.indexOf(src.source) !== -1 ? src.source : 'alarm';
    const title = typeof src.title === 'string' ? src.title.trim().slice(0, 80) : '';
    const message = typeof src.message === 'string' ? src.message.trim().slice(0, 300) : '';
    if (!title && !message) {
      return { ok: false, error: 'invalid-reminder', queued: false, state: getState(nowMs) };
    }
    const createdAt = Number.isFinite(Number(src.createdAt)) && Number(src.createdAt) > 0 ? Number(src.createdAt) : nowMs;
    let id;
    do {
      seq += 1;
      id = `dndq-${createdAt.toString(36)}-${seq}`;
    } while (state.queuedReminders.some((q) => q && q.id === id));
    const item = {
      id,
      source,
      title: title || (source === 'alarm' ? '闹钟提醒' : '学习计划提醒'),
      message: message || title,
      createdAt,
    };
    if (typeof src.level === 'string' && src.level.trim()) item.level = src.level.trim().slice(0, 20);
    if (typeof src.alarmId === 'string' && src.alarmId.trim()) item.alarmId = src.alarmId.trim().slice(0, 80);
    state.queuedReminders.push(item);
    state.queuedReminders = sortQueue(state.queuedReminders);
    if (state.queuedReminders.length > MAX_QUEUED_REMINDERS) {
      state.queuedReminders = state.queuedReminders.slice(state.queuedReminders.length - MAX_QUEUED_REMINDERS);
    }
    save();
    emit('dnd-queued', { item: clone(item), queuedCount: state.queuedReminders.length });
    return { ok: true, queued: true, item: clone(item), queuedCount: state.queuedReminders.length, state: getState(nowMs) };
  }

  /** 结束免打扰（到期或提前结束）：恢复显示与巡逻；队列非空则进入逐条回放。 */
  function stopDnd(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    if (!state.active) {
      return { ok: false, error: 'not-active', message: '当前没有在进行免打扰哦。', state: getState(nowMs) };
    }
    clearTimer();
    state.active = false;
    state.startedAt = null;
    state.untilAt = null;
    save();
    showWindows();
    resumeStudyGuard();
    state.pausedStudyGuard = false;
    save();
    let payload = null;
    if (state.queuedReminders.length) {
      payload = beginReplay(nowMs);
    } else {
      state.replaying = false;
      applyPetState('idle');
      emit('dnd-stopped', {});
    }
    return {
      ok: true,
      active: false,
      replaying: !!state.replaying,
      reminder: payload ? payload.reminder : null,
      progressText: payload ? payload.progressText : '',
      queuedCount: state.queuedReminders.length,
      state: getState(nowMs),
    };
  }

  /** 用户点「收到啦」：确认当前提醒并弹出下一条；全部确认后恢复待机态。 */
  function ackNextQueuedReminder(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    if (!state.replaying || !state.queuedReminders.length) {
      state.replaying = false;
      return { ok: false, error: 'no-reminder', hasNext: false, state: getState(nowMs) };
    }
    const acked = state.queuedReminders.shift();
    save();
    if (state.queuedReminders.length) {
      const payload = deliverCurrent(nowMs);
      emit('dnd-reminder', payload || {});
      return {
        ok: true,
        hasNext: true,
        acked: clone(acked),
        reminder: payload ? payload.reminder : null,
        progressText: payload ? payload.progressText : '',
        index: payload ? payload.index : 0,
        total: payload ? payload.total : state.queuedReminders.length,
        queuedCount: state.queuedReminders.length,
        state: getState(nowMs),
      };
    }
    state.replaying = false;
    save();
    applyPetState('idle');
    emit('dnd-replay-done', { acked: clone(acked) });
    return {
      ok: true,
      hasNext: false,
      acked: clone(acked),
      reminder: null,
      progressText: '',
      queuedCount: 0,
      state: getState(nowMs),
    };
  }

  /** 轻量到期检查（定时器回调与单测直接调用）。 */
  function tick(nowInput) {
    ensureLoaded();
    const nowMs = currentNow(nowInput);
    if (state.active && state.untilAt && nowMs >= state.untilAt) {
      return stopDnd(nowMs);
    }
    return { ok: true, active: !!state.active, state: getState(nowMs) };
  }

  // ---------------------------------------------------------------- IPC（仅主窗口主 frame）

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
        warn(`注册 IPC ${channel} 失败：${err && err.message}`);
      }
    };
    reg(DND_IPC_CHANNELS.getState, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return getState();
      } catch (err) {
        return { ok: false, error: 'internal-error' };
      }
    });
    reg(DND_IPC_CHANNELS.start, (event, payload) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        const p = isPlainObject(payload) ? payload : {};
        return startDnd(p.durationHours !== undefined ? p.durationHours : p.hours);
      } catch (err) {
        return { ok: false, error: 'internal-error' };
      }
    });
    reg(DND_IPC_CHANNELS.stop, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return stopDnd();
      } catch (err) {
        return { ok: false, error: 'internal-error' };
      }
    });
    reg(DND_IPC_CHANNELS.ackNext, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return ackNextQueuedReminder();
      } catch (err) {
        return { ok: false, error: 'internal-error' };
      }
    });
  }

  function dispose() {
    disposed = true;
    clearTimer();
    while (registeredChannels.length) {
      const ch = registeredChannels.pop();
      try {
        if (ipcMain && typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(ch);
      } catch (err) {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------------- 初始化 / 重启续接

  load();
  function resumeOnStartup(nowInput) {
    const nowMs = currentNow(nowInput);
    if (state.active) {
      if (state.untilAt && state.untilAt > nowMs) {
        // 仍在免打扰期内：续接隐藏与暂停（窗口创建前后均可安全重复调用）
        if ((state.pausedStudyGuard || guardIsActive()) && guardIsActive()) {
          state.pausedStudyGuard = true;
          pauseStudyGuard();
          save();
        }
        hideWindows();
        scheduleTimer();
      } else {
        // 关闭期间已到期：结束免打扰并恢复，若有积压则进入回放
        state.active = false;
        state.startedAt = null;
        state.untilAt = null;
        save();
        showWindows();
        resumeStudyGuard();
        state.pausedStudyGuard = false;
        save();
        if (state.queuedReminders.length) {
          state.replaying = true;
          save();
          const payload = deliverCurrent(nowMs);
          emit('dnd-reminder', payload || {});
        }
      }
    } else if (state.queuedReminders.length && state.replaying) {
      // 重启前正在回放（或启动早期已转入回放、待窗口创建后补投递）：续接并推送当前这条
      save();
      showWindows();
      const payload = deliverCurrent(nowMs);
      emit('dnd-reminder', payload || {});
    }
    return getState(nowMs);
  }

  function reload(nowInput) {
    clearTimer();
    load();
    if (!state.active) {
      showWindows();
    }
    const next = resumeOnStartup(nowInput);
    emit('dnd-reloaded', {});
    return next;
  }

  resumeOnStartup();
  registerIpc();

  return {
    load,
    reload,
    resumeOnStartup,
    save,
    getState,
    isActive,
    startDnd,
    stopDnd,
    enqueueReminder,
    ackNextQueuedReminder,
    tick,
    getCurrentReminder: () => {
      const item = currentReminder();
      return item ? clone(item) : null;
    },
    getProgressText: () => {
      const item = currentReminder();
      return item ? progressText(1, state.queuedReminders.length) : '';
    },
    dispose,
  };
}

module.exports = {
  createDndManager,
  DND_FILENAME,
  DND_IPC_CHANNELS,
  DND_DURATION_MIN_HOURS,
  DND_DURATION_MAX_HOURS,
  DND_QUICK_HOURS,
  normalizeDuration,
  progressText,
};
