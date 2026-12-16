'use strict';

/**
 * 闹钟持久化存储与主进程调度器（Task 3.1，重启不丢）
 *
 * 职责：
 * - 把闹钟持久化到 data/alarms.json（顶层 JSON 数组，原子写入：.tmp → rename，失败回退直写）
 * - 主进程内调度：pending →（到点）ringing →（ack）acknowledged；
 *   关闭期间错过 ≤24h 的 pending 在 start() 后立即补响，超过 24h 的标记 acknowledged 丢弃
 * - 状态联动：到点 remind；全部确认/取消后按学习模式回 focus / idle
 * - 与渲染层通信：优先通过注入的 getRendererWebContents 发送 alarm:event；
 *   若同时提供 ipcMain + getWindow，则注册仅限桌宠主窗口主 frame 的 alarm:get-state / alarm:ack
 *
 * 本模块只依赖 Node 内置模块，可就脱离 Electron 单测（ipcMain / window / 时钟 / 定时器均可注入）。
 * 所有公开方法防御式执行：IO / IPC / 回调异常只 console.warn，不向上抛。
 *
 * 导出：{ createAlarmManager, ALARM_IPC_CHANNELS, ALARMS_FILENAME }
 */

const fs = require('fs');
const path = require('path');

const ALARMS_FILENAME = 'alarms.json';
const ALARM_IPC_CHANNELS = Object.freeze({
  getState: 'alarm:get-state',
  ack: 'alarm:ack',
  event: 'alarm:event',
});

const VALID_STATUS = ['pending', 'ringing', 'acknowledged'];
const DEFAULT_TITLE = '时间到啦！';
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TICK_MS = 1000;

function warn(message, err) {
  try {
    const detail = err && err.message ? err.message : (err === undefined ? '' : String(err));
    console.warn(`[alarm-manager] ${message}${detail ? `: ${detail}` : ''}`);
  } catch (_) {
    // ignore
  }
}

/** 宽松地把 number / Date / 可解析字符串归一化为 epoch 毫秒；非法返回 null */
function toMs(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    const t = Date.parse(text);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function cloneAlarm(alarm) {
  return Object.assign({}, alarm);
}

function createAlarmManager(options) {
  const opts = options && typeof options === 'object' ? options : {};

  const dataDir = typeof opts.dataDir === 'string' && opts.dataDir
    ? opts.dataDir
    : path.join(__dirname, '..', '..', 'data');
  const alarmsPath = typeof opts.alarmsPath === 'string' && opts.alarmsPath
    ? opts.alarmsPath
    : path.join(dataDir, ALARMS_FILENAME);

  const settingsStore = opts.settingsStore && typeof opts.settingsStore === 'object' ? opts.settingsStore : null;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const tickIntervalMs = typeof opts.tickIntervalMs === 'number' && Number.isFinite(opts.tickIntervalMs) && opts.tickIntervalMs > 0
    ? opts.tickIntervalMs
    : DEFAULT_TICK_MS;

  const setPetState = typeof opts.setPetState === 'function' ? opts.setPetState : null;
  const showPet = typeof opts.showPet === 'function' ? opts.showPet : null;
  const getStudyMode = typeof opts.getStudyMode === 'function' ? opts.getStudyMode : null;
  const getRendererWebContents = typeof opts.getRendererWebContents === 'function' ? opts.getRendererWebContents : null;
  const onRing = typeof opts.onRing === 'function' ? opts.onRing : null;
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

  function dndIsActive() {
    const dnd = resolveDndManager();
    if (!dnd || typeof dnd.isActive !== 'function') return false;
    try {
      return !!dnd.isActive();
    } catch (err) {
      return false;
    }
  }

  function enqueueToDnd(payload) {
    const dnd = resolveDndManager();
    if (!dnd || typeof dnd.enqueueReminder !== 'function') return false;
    try {
      const res = dnd.enqueueReminder(payload);
      return !(res && res.ok === false);
    } catch (err) {
      warn('免打扰入队失败', err);
      return false;
    }
  }

  /** @type {Array<object>} 内存中的全部闹钟 */
  let alarms = [];
  let internalAlarmSound = true;
  let seq = 0;
  let timer = null;
  const registeredChannels = [];

  // ---------- 基础工具 ----------

  function currentMs() {
    try {
      const ms = toMs(nowFn());
      return ms === null ? Date.now() : ms;
    } catch (err) {
      warn('读取当前时间失败，回退 Date.now()', err);
      return Date.now();
    }
  }

  function resolveTickMs(nowInput) {
    if (nowInput === undefined || nowInput === null) return currentMs();
    const ms = toMs(nowInput);
    return ms === null ? currentMs() : ms;
  }

  function sortAlarms(list) {
    return list.slice().sort((a, b) => {
      if (a.triggerAt !== b.triggerAt) return a.triggerAt - b.triggerAt;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return String(a.id).localeCompare(String(b.id));
    });
  }

  function indexOf(id) {
    if (typeof id !== 'string' || !id) return -1;
    for (let i = 0; i < alarms.length; i += 1) {
      if (alarms[i].id === id) return i;
    }
    return -1;
  }

  function generateId(ms) {
    let id = '';
    for (let attempt = 0; attempt < 100; attempt += 1) {
      seq += 1;
      const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
      id = `alarm-${Math.trunc(ms).toString(36)}-${seq}-${rand}`;
      if (indexOf(id) === -1) break;
    }
    return id;
  }

  // ---------- 归一化 / 持久化 ----------

  function normalizeEntry(raw, refMs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!id || !title) return null;
    if (typeof raw.triggerAt !== 'number' || !Number.isFinite(raw.triggerAt)) return null;

    let status = VALID_STATUS.indexOf(raw.status) !== -1 ? raw.status : 'pending';
    const createdAt = (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) ? raw.createdAt : refMs;

    const entry = {
      id,
      title,
      triggerAt: raw.triggerAt,
      createdAt,
      status,
      sourceText: typeof raw.sourceText === 'string' ? raw.sourceText : '',
    };

    if (status === 'ringing') {
      entry.ringingAt = (typeof raw.ringingAt === 'string' && raw.ringingAt) ? raw.ringingAt : new Date(refMs).toISOString();
    } else if (status === 'acknowledged') {
      entry.acknowledgedAt = (typeof raw.acknowledgedAt === 'string' && raw.acknowledgedAt) ? raw.acknowledgedAt : new Date(refMs).toISOString();
    }
    return entry;
  }

  /**
   * 读取 alarms.json 并宽松归一化；缺失/损坏/非数组 → warn 并得到 []；不触发闹钟。
   * @returns {Array<object>} 内存中闹钟的副本数组
   */
  function load() {
    let rawText = null;
    try {
      if (!fs.existsSync(alarmsPath)) {
        alarms = [];
        return [];
      }
      rawText = fs.readFileSync(alarmsPath, 'utf8');
    } catch (err) {
      warn('读取 alarms.json 失败，按空列表处理', err);
      alarms = [];
      return [];
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      warn('alarms.json 不是合法 JSON，按空列表处理', err);
      alarms = [];
      return [];
    }

    if (!Array.isArray(parsed)) {
      warn('alarms.json 顶层不是数组，按空列表处理');
      alarms = [];
      return [];
    }

    const refMs = currentMs();
    const next = [];
    for (let i = 0; i < parsed.length; i += 1) {
      const entry = normalizeEntry(parsed[i], refMs);
      if (entry) next.push(entry);
    }
    alarms = next;
    return alarms.map(cloneAlarm);
  }

  /**
   * 原子写入内存中的全部闹钟（写 .tmp → rename；失败清理 tmp 并回退直接写）。
   * @returns {boolean} 是否落盘成功
   */
  function save() {
    let json;
    try {
      json = JSON.stringify(alarms, null, 2);
    } catch (err) {
      warn('序列化闹钟数据失败', err);
      return false;
    }

    const tmpPath = `${alarmsPath}.tmp`;
    try {
      fs.mkdirSync(path.dirname(alarmsPath), { recursive: true });
    } catch (err) {
      warn('创建闹钟数据目录失败', err);
      return false;
    }

    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, alarmsPath);
      return true;
    } catch (err) {
      warn('原子写入 alarms.json 失败，尝试回退直接写入', err);
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {
        // ignore
      }
      try {
        fs.writeFileSync(alarmsPath, json, 'utf8');
        return true;
      } catch (err2) {
        warn('直接写入 alarms.json 失败，本次变更未持久化', err2);
        return false;
      }
    }
  }

  // ---------- 外部协作（全部防御式） ----------

  function safeSend(wc, payload) {
    try {
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      if (typeof wc.send !== 'function') return false;
      wc.send(ALARM_IPC_CHANNELS.event, payload);
      return true;
    } catch (err) {
      warn('发送 alarm:event 失败', err);
      return false;
    }
  }

  function notifyRenderer(payload) {
    try {
      if (!getRendererWebContents) return false;
      const wc = getRendererWebContents();
      if (!wc) return false;
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
      const isLoading = typeof wc.isLoading === 'function' && wc.isLoading();
      if (isLoading && typeof wc.once === 'function') {
        wc.once('did-finish-load', () => {
          safeSend(wc, payload);
        });
        return true;
      }
      return safeSend(wc, payload);
    } catch (err) {
      warn('notifyRenderer 失败', err);
      return false;
    }
  }

  function applyPetState(state) {
    if (!setPetState) return;
    try {
      setPetState(state);
    } catch (err) {
      warn(`setPetState(${state}) 失败`, err);
    }
  }

  function callShowPet() {
    if (!showPet) return;
    try {
      showPet();
    } catch (err) {
      warn('showPet 失败', err);
    }
  }

  function isStudyModeOn() {
    if (!getStudyMode) return false;
    try {
      return Boolean(getStudyMode());
    } catch (err) {
      warn('getStudyMode 失败，按非学习模式处理', err);
      return false;
    }
  }

  function restoredStateValue() {
    return isStudyModeOn() ? 'focus' : 'idle';
  }

  // ---------- 提示音开关 ----------

  function getAlarmSound() {
    if (settingsStore && typeof settingsStore.getAlarmSound === 'function') {
      try {
        return Boolean(settingsStore.getAlarmSound());
      } catch (err) {
        warn('读取提示音开关失败，使用内存兜底值', err);
      }
    }
    return Boolean(internalAlarmSound);
  }

  function setAlarmSound(enabled) {
    const value = Boolean(enabled);
    let persisted = false;
    let alarmSound = value;

    if (settingsStore && typeof settingsStore.updateAlarmSound === 'function') {
      try {
        const res = settingsStore.updateAlarmSound(value);
        persisted = Boolean(res && res.persisted);
        if (res && typeof res.alarmSound === 'boolean') alarmSound = res.alarmSound;
        internalAlarmSound = alarmSound;
      } catch (err) {
        warn('写入提示音开关失败，仅更新内存值', err);
        persisted = false;
        alarmSound = value;
        internalAlarmSound = value;
      }
    } else {
      internalAlarmSound = value;
      alarmSound = value;
      persisted = false;
    }

    notifyRenderer({ type: 'sync', alarms: getRinging(), alarmSound });
    return { ok: true, persisted, alarmSound: Boolean(alarmSound) };
  }

  // ---------- 查询 ----------

  function listAlarms() {
    return sortAlarms(alarms).map(cloneAlarm);
  }

  function getPending() {
    return sortAlarms(alarms.filter((a) => a.status === 'pending')).map(cloneAlarm);
  }

  function getRinging() {
    return sortAlarms(alarms.filter((a) => a.status === 'ringing')).map(cloneAlarm);
  }

  function getAlarm(id) {
    const idx = indexOf(id);
    return idx === -1 ? null : cloneAlarm(alarms[idx]);
  }

  function getState() {
    return {
      ok: true,
      ringing: getRinging(),
      pending: getPending(),
      alarms: listAlarms(),
      alarmSound: getAlarmSound(),
    };
  }

  // ---------- 变更 ----------

  function addAlarm(input) {
    const data = input && typeof input === 'object' ? input : {};
    const triggerMs = toMs(data.triggerAt);
    if (triggerMs === null) {
      return { ok: false, error: 'invalid-trigger-at' };
    }
    const title = (typeof data.title === 'string' && data.title.trim()) ? data.title.trim() : DEFAULT_TITLE;
    const sourceText = typeof data.sourceText === 'string' ? data.sourceText : '';
    const nowMs = currentMs();

    const alarm = {
      id: generateId(nowMs),
      title,
      triggerAt: triggerMs,
      createdAt: nowMs,
      status: 'pending',
      sourceText,
    };
    alarms.push(alarm);

    const persisted = save();
    notifyRenderer({ type: 'sync', alarms: getRinging(), alarmSound: getAlarmSound() });
    return { ok: true, persisted, alarm: cloneAlarm(alarm) };
  }

  /**
   * 纯检查函数：把到点的 pending 置为 ringing 并广播；同一闹钟不会重复触发。
   */
  function tick(nowInput) {
    const nowMs = resolveTickMs(nowInput);
    const newlyTriggered = [];
    const iso = new Date(nowMs).toISOString();

    for (let i = 0; i < alarms.length; i += 1) {
      const a = alarms[i];
      if (a.status === 'pending' && a.triggerAt <= nowMs) {
        a.status = 'ringing';
        a.ringingAt = iso;
        newlyTriggered.push(cloneAlarm(a));
      }
    }

    if (newlyTriggered.length > 0) {
      if (dndIsActive()) {
        // Task 5.2：免打扰期间静默入队（不弹窗、不发声、不切态），并把闹钟标记为已处理避免重复触发
        for (let i = 0; i < newlyTriggered.length; i += 1) {
          const item = newlyTriggered[i];
          const idx = indexOf(item.id);
          if (idx !== -1) {
            alarms[idx].status = 'acknowledged';
            alarms[idx].acknowledgedAt = iso;
            alarms[idx].dndQueuedAt = iso;
          }
          enqueueToDnd({
            source: 'alarm',
            title: item.title || '闹钟提醒',
            message: `闹钟「${item.title || '提醒'}」到点啦！`,
            level: 'remind',
            createdAt: nowMs,
            alarmId: item.id,
          });
        }
        save();
        return { triggered: newlyTriggered, ringing: getRinging(), queuedByDnd: newlyTriggered.length };
      }
      save();
      callShowPet();
      applyPetState('remind');
      const ringing = getRinging();
      const alarmSound = getAlarmSound();
      notifyRenderer({ type: 'ring', alarms: ringing, newlyTriggered, alarmSound });
      if (onRing) {
        try {
          onRing({ alarms: ringing, newlyTriggered, alarmSound });
        } catch (err) {
          warn('onRing 回调失败', err);
        }
      }
    }

    return { triggered: newlyTriggered, ringing: getRinging() };
  }

  function acknowledgeAlarm(id) {
    const idx = indexOf(id);
    if (idx === -1) return { ok: false, error: 'not-found' };
    const alarm = alarms[idx];
    if (alarm.status !== 'ringing') return { ok: false, error: 'not-ringing' };

    const nowMs = currentMs();
    alarm.status = 'acknowledged';
    alarm.acknowledgedAt = new Date(nowMs).toISOString();
    save();

    const remainingRinging = getRinging();
    let restoredState = null;
    let petState = 'remind';
    if (remainingRinging.length === 0) {
      restoredState = restoredStateValue();
      petState = restoredState;
      applyPetState(restoredState);
    }

    notifyRenderer({ type: 'sync', alarms: remainingRinging, alarmSound: getAlarmSound() });
    return { ok: true, alarm: cloneAlarm(alarm), remainingRinging, restoredState, petState };
  }

  function cancelAlarm(id) {
    const idx = indexOf(id);
    if (idx === -1) return { ok: false, error: 'not-found' };

    const removed = cloneAlarm(alarms[idx]);
    alarms.splice(idx, 1);
    save();

    const remainingRinging = getRinging();
    let restoredState = null;
    if (removed.status === 'ringing' && remainingRinging.length === 0) {
      restoredState = restoredStateValue();
      applyPetState(restoredState);
    }

    notifyRenderer({ type: 'sync', alarms: remainingRinging, alarmSound: getAlarmSound() });
    return { ok: true, removed: true, alarm: removed, remainingRinging, restoredState };
  }

  // ---------- 调度生命周期 ----------

  function stop() {
    if (timer) {
      try {
        clearInterval(timer);
      } catch (err) {
        warn('清除定时器失败', err);
      }
      timer = null;
    }
  }

  /**
   * 幂等启动：load → 丢弃过期超过 24h 的 pending → 首次 tick（补响 24h 内错过的）→
   * 若仍有 ringing 则补发一次 ring 公告（避免重启后气泡丢失）→ 启动定时器。
   */
  function start() {
    if (timer) {
      return { ok: true, alarms: listAlarms(), ringing: getRinging() };
    }

    load();

    const nowMs = currentMs();
    let staleChanged = false;
    for (let i = 0; i < alarms.length; i += 1) {
      const a = alarms[i];
      if (a.status === 'pending' && (nowMs - a.triggerAt) > STALE_AFTER_MS) {
        a.status = 'acknowledged';
        a.acknowledgedAt = new Date(nowMs).toISOString();
        staleChanged = true;
      }
    }
    if (staleChanged) save();

    const tickResult = tick(nowMs);
    const ringingNow = getRinging();

    // 本轮没有新触发但磁盘上已有未确认的 ringing：重新公告并确保桌宠回到提醒态
    if (ringingNow.length > 0 && tickResult.triggered.length === 0) {
      if (dndIsActive()) {
        // 免打扰续接期间：把未确认的 ringing 也静默转入队列
        const isoNow = new Date(nowMs).toISOString();
        for (let i = 0; i < ringingNow.length; i += 1) {
          const item = ringingNow[i];
          const idx = indexOf(item.id);
          if (idx !== -1) {
            alarms[idx].status = 'acknowledged';
            alarms[idx].acknowledgedAt = isoNow;
            alarms[idx].dndQueuedAt = isoNow;
          }
          enqueueToDnd({
            source: 'alarm',
            title: item.title || '闹钟提醒',
            message: `闹钟「${item.title || '提醒'}」到点啦！`,
            level: 'remind',
            createdAt: nowMs,
            alarmId: item.id,
          });
        }
        save();
      } else {
        callShowPet();
        applyPetState('remind');
        notifyRenderer({
          type: 'ring',
          alarms: ringingNow,
          newlyTriggered: [],
          alarmSound: getAlarmSound(),
        });
      }
    }

    try {
      timer = setInterval(() => {
        try {
          tick();
        } catch (err) {
          warn('定时 tick 失败', err);
        }
      }, tickIntervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    } catch (err) {
      warn('启动闹钟定时器失败', err);
      timer = null;
    }

    return { ok: true, alarms: listAlarms(), ringing: getRinging() };
  }

  // ---------- IPC ----------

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
      warn('IPC 授权检查失败', err);
      return false;
    }
  }

  function registerIpc() {
    if (!ipcMain || !getWindow) return;
    if (typeof ipcMain.handle !== 'function') return;

    const register = (channel, handler) => {
      try {
        if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (_) {
        // ignore
      }
      try {
        ipcMain.handle(channel, handler);
        registeredChannels.push(channel);
      } catch (err) {
        warn(`注册 IPC ${channel} 失败`, err);
      }
    };

    register(ALARM_IPC_CHANNELS.getState, (event) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        return getState();
      } catch (err) {
        warn('处理 alarm:get-state 失败', err);
        return { ok: false, error: 'internal-error' };
      }
    });

    register(ALARM_IPC_CHANNELS.ack, (event, payload) => {
      if (!isAuthorized(event)) return { ok: false, error: 'unauthorized' };
      try {
        const id = typeof payload === 'string'
          ? payload
          : (payload && typeof payload === 'object' ? payload.id : undefined);
        return acknowledgeAlarm(id);
      } catch (err) {
        warn('处理 alarm:ack 失败', err);
        return { ok: false, error: 'internal-error' };
      }
    });
  }

  function dispose() {
    stop();
    while (registeredChannels.length > 0) {
      const channel = registeredChannels.pop();
      try {
        if (ipcMain && typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(channel);
      } catch (err) {
        warn(`注销 IPC ${channel} 失败`, err);
      }
    }
  }

  registerIpc();

  const manager = {
    // 存储
    load,
    save,
    // 查询
    listAlarms,
    getPending,
    getRinging,
    getAlarm,
    getAlarmSound,
    getState,
    // 变更
    addAlarm,
    setAlarmSound,
    tick,
    acknowledgeAlarm,
    cancelAlarm,
    // 生命周期
    start,
    stop,
    dispose,
  };

  if (opts.autoStart === true) {
    start();
  }

  return manager;
}

module.exports = { createAlarmManager, ALARM_IPC_CHANNELS, ALARMS_FILENAME };
