'use strict';

/**
 * Task 3.1 闹钟持久化存储与主进程调度器单测（纯 Node，不依赖 Electron）
 * 所有落盘均写入 os.tmpdir() 下的临时目录，结束即清理。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createAlarmManager,
  ALARM_IPC_CHANNELS,
  ALARMS_FILENAME,
} = require('../../src/main/alarm-manager.js');

const BASE_TIME = new Date(2026, 11, 15, 10, 0, 0).getTime(); // 2026-12-15 10:00:00 本地时间

function createHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-alarm-'));
  const alarmsPath = path.join(dir, ALARMS_FILENAME);
  const managers = [];
  const dirs = [dir];

  t.after(() => {
    for (const m of managers) {
      try { m.dispose(); } catch (_) { /* ignore */ }
    }
    for (const d of dirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });

  let clock = BASE_TIME;
  const now = () => clock;

  function make(extra = {}) {
    const sent = [];
    const wc = {
      mainFrame: { id: 'main-frame' },
      send(channel, payload) { sent.push({ channel, payload }); },
    };
    const showPetCalls = [];
    const petStates = [];
    const ringCallbacks = [];
    const manager = createAlarmManager(Object.assign({
      dataDir: dir,
      now,
      tickIntervalMs: 60000,
      getRendererWebContents: () => wc,
      showPet: () => showPetCalls.push(clock),
      setPetState: (s) => petStates.push(s),
      onRing: (info) => ringCallbacks.push(info),
    }, extra));
    managers.push(manager);
    return {
      manager,
      sent,
      wc,
      showPetCalls,
      petStates,
      ringCallbacks,
      ringEvents: () => sent.filter((e) => e.channel === ALARM_IPC_CHANNELS.event && e.payload && e.payload.type === 'ring'),
      syncEvents: () => sent.filter((e) => e.channel === ALARM_IPC_CHANNELS.event && e.payload && e.payload.type === 'sync'),
    };
  }

  return {
    dir,
    alarmsPath,
    now,
    make,
    getClock: () => clock,
    setClock: (v) => { clock = v; },
    advance: (ms) => { clock += ms; },
    addDir: (d) => { dirs.push(d); return d; },
  };
}

function readFileAlarms(alarmsPath) {
  return JSON.parse(fs.readFileSync(alarmsPath, 'utf8'));
}

function listTmpFiles(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      if (handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`);
      handlers.set(channel, fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. addAlarm 落盘结构、原子写、参数校验
// ---------------------------------------------------------------------------

test('1. addAlarm 落盘为顶层数组且字段齐全，无残留 .tmp；非法 triggerAt 拒绝；title 兜底', (t) => {
  const h = createHarness(t);
  const { manager } = h.make();

  const r1 = manager.addAlarm({
    title: '  喝水提醒  ',
    triggerAt: h.getClock() + 10 * 60 * 1000,
    sourceText: '十分钟后提醒我喝水',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.persisted, true);
  assert.equal(r1.alarm.title, '喝水提醒');
  assert.equal(r1.alarm.status, 'pending');
  assert.equal(r1.alarm.sourceText, '十分钟后提醒我喝水');
  assert.equal(r1.alarm.createdAt, h.getClock());
  assert.equal(r1.alarm.triggerAt, h.getClock() + 10 * 60 * 1000);
  assert.match(r1.alarm.id, /^alarm-[0-9a-z]+-\d+-[0-9a-z]{4}$/);

  // 落盘：顶层数组、6 字段齐全
  const disk = readFileAlarms(h.alarmsPath);
  assert.ok(Array.isArray(disk));
  assert.equal(disk.length, 1);
  for (const key of ['id', 'title', 'triggerAt', 'createdAt', 'status', 'sourceText']) {
    assert.ok(Object.prototype.hasOwnProperty.call(disk[0], key), `missing field ${key}`);
  }
  assert.deepEqual(disk[0], r1.alarm);
  // 原子写无残留 tmp
  assert.deepEqual(listTmpFiles(h.dir), []);
  // 未触碰其它约定文件
  assert.deepEqual(fs.readdirSync(h.dir).sort(), [ALARMS_FILENAME]);

  // Date / ISO 字符串 triggerAt 均可接受
  const target = new Date(h.getClock() + 5 * 60 * 1000);
  const r2 = manager.addAlarm({ title: 'Date 触发', triggerAt: target });
  assert.equal(r2.ok, true);
  assert.equal(r2.alarm.triggerAt, target.getTime());
  const iso = new Date(h.getClock() + 600000).toISOString();
  const r3 = manager.addAlarm({ title: 'ISO 触发', triggerAt: iso });
  assert.equal(r3.ok, true);
  assert.equal(r3.alarm.triggerAt, Date.parse(iso));

  // title 缺省兜底 + sourceText 非字符串归 ''
  const r4 = manager.addAlarm({ title: '   ', triggerAt: h.getClock() + 1000, sourceText: 12345 });
  assert.equal(r4.ok, true);
  assert.equal(r4.alarm.title, '时间到啦！');
  assert.equal(r4.alarm.sourceText, '');

  // 非法 triggerAt
  for (const bad of [undefined, null, '', 'not a date', NaN, Infinity, {}, true]) {
    const res = manager.addAlarm({ title: 'bad', triggerAt: bad });
    assert.deepEqual(res, { ok: false, error: 'invalid-trigger-at' });
  }
  assert.equal(manager.addAlarm(null).ok, false);
  assert.equal(manager.listAlarms().length, 4);

  // 同一毫秒连续 add，id 唯一
  const ids = new Set();
  for (let i = 0; i < 20; i += 1) {
    const r = manager.addAlarm({ title: `同毫秒 ${i}`, triggerAt: h.getClock() + 5000 });
    assert.equal(r.ok, true);
    ids.add(r.alarm.id);
  }
  assert.equal(ids.size, 20);
  assert.equal(new Set(manager.listAlarms().map((a) => a.id)).size, 24);

  // 落盘与内存一致
  assert.equal(readFileAlarms(h.alarmsPath).length, 24);
  assert.deepEqual(listTmpFiles(h.dir), []);
});

// ---------------------------------------------------------------------------
// 2. 重启恢复：未到点不响，到点触发并联动
// ---------------------------------------------------------------------------

test('2. 重启恢复：新实例 load/start 后 pending 保留且未到点不响；到点 tick 触发并联动', (t) => {
  const h = createHarness(t);
  const first = h.make();
  const triggerAt = h.getClock() + 60 * 1000;
  const added = first.manager.addAlarm({ title: '开会', triggerAt, sourceText: '一分钟后开会' });
  assert.equal(added.ok, true);

  // 模拟重启：新 manager（同路径），时钟不变
  const second = h.make();
  const loaded = second.manager.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].status, 'pending');
  assert.equal(second.showPetCalls.length, 0, 'load 不触发闹钟');
  assert.equal(second.ringEvents().length, 0, 'load 不发事件');

  const started = second.manager.start();
  assert.equal(started.ok, true);
  assert.equal(started.ringing.length, 0);
  assert.equal(second.manager.getPending().length, 1);
  assert.equal(second.showPetCalls.length, 0);
  assert.equal(second.ringEvents().length, 0);
  assert.deepEqual(second.petStates, []);

  // 差 1ms 不触发
  const t0 = second.manager.tick(triggerAt - 1);
  assert.equal(t0.triggered.length, 0);
  assert.equal(t0.ringing.length, 0);
  assert.equal(second.showPetCalls.length, 0);

  // 到点触发
  h.advance(60 * 1000);
  const t1 = second.manager.tick();
  assert.equal(t1.triggered.length, 1);
  assert.equal(t1.ringing.length, 1);
  assert.equal(t1.triggered[0].id, added.alarm.id);
  assert.equal(t1.triggered[0].status, 'ringing');
  assert.equal(typeof t1.triggered[0].ringingAt, 'string');

  assert.equal(second.showPetCalls.length, 1);
  assert.deepEqual(second.petStates, ['remind']);

  const rings = second.ringEvents();
  assert.equal(rings.length, 1);
  const payload = rings[0].payload;
  assert.equal(rings[0].channel, 'alarm:event');
  assert.equal(payload.type, 'ring');
  assert.equal(payload.alarms.length, 1);
  assert.equal(payload.alarms[0].id, added.alarm.id);
  assert.equal(payload.alarms[0].status, 'ringing');
  assert.equal(payload.newlyTriggered.length, 1);
  assert.equal(payload.newlyTriggered[0].id, added.alarm.id);
  assert.equal(payload.alarmSound, true);

  // onRing 回调收到同样信息
  assert.equal(second.ringCallbacks.length, 1);
  assert.equal(second.ringCallbacks[0].newlyTriggered.length, 1);
  assert.equal(second.ringCallbacks[0].alarmSound, true);

  // 落盘为 ringing
  const disk = readFileAlarms(h.alarmsPath);
  assert.equal(disk[0].status, 'ringing');
  assert.equal(typeof disk[0].ringingAt, 'string');

  second.manager.stop();
});

// ---------------------------------------------------------------------------
// 3. 过期补响：≤24h 立即补提醒；>24h 丢弃并标 acknowledged
// ---------------------------------------------------------------------------

test('3. start() 时关闭期间过期 ≤24h 立即补响，超过 24h 标记 acknowledged 且不响', (t) => {
  const h = createHarness(t);
  const T0 = h.getClock();
  const first = h.make();
  // 关闭期间 1 小时后到期 → 重启时已过期 1h（≤24h）→ 补响
  const recent = first.manager.addAlarm({ title: '一小时后的提醒', triggerAt: T0 + 60 * 60 * 1000 });
  // 早已过期 26h 多 → 重启时超过 24h → 丢弃
  const stale = first.manager.addAlarm({ title: '很久以前的提醒', triggerAt: T0 - 26 * 60 * 60 * 1000 });
  assert.equal(recent.ok, true);
  assert.equal(stale.ok, true);

  // 两小时后重启
  const T1 = T0 + 2 * 60 * 60 * 1000;
  h.setClock(T1);
  const second = h.make();
  const started = second.manager.start();
  assert.equal(started.ok, true);

  assert.equal(started.ringing.length, 1);
  assert.equal(started.ringing[0].id, recent.alarm.id);
  assert.equal(started.ringing[0].status, 'ringing');

  const all = second.manager.listAlarms();
  const staleAfter = all.find((a) => a.id === stale.alarm.id);
  assert.equal(staleAfter.status, 'acknowledged');
  assert.equal(typeof staleAfter.acknowledgedAt, 'string');
  assert.equal(second.manager.getPending().length, 0);

  // 联动：显示桌宠 + remind + ring 公告
  assert.equal(second.showPetCalls.length, 1);
  assert.deepEqual(second.petStates, ['remind']);
  const rings = second.ringEvents();
  assert.equal(rings.length, 1);
  assert.equal(rings[0].payload.alarms.length, 1);
  assert.equal(rings[0].payload.alarms[0].id, recent.alarm.id);
  assert.equal(rings[0].payload.newlyTriggered.length, 1);
  assert.equal(rings[0].payload.newlyTriggered[0].id, recent.alarm.id);

  // 落盘状态正确
  const disk = readFileAlarms(h.alarmsPath);
  const dRecent = disk.find((a) => a.id === recent.alarm.id);
  const dStale = disk.find((a) => a.id === stale.alarm.id);
  assert.equal(dRecent.status, 'ringing');
  assert.equal(typeof dRecent.ringingAt, 'string');
  assert.equal(dStale.status, 'acknowledged');
  assert.equal(typeof dStale.acknowledgedAt, 'string');

  // 超过 24h 的被丢弃条目不再出现在 pending / ringing
  assert.equal(second.manager.getRinging().length, 1);
  assert.equal(second.manager.getPending().length, 0);
  second.manager.stop();
});

test('3b. 恰好 24h 内（未超过）的过期 pending 仍然补响', (t) => {
  const h = createHarness(t);
  const T0 = h.getClock();
  const first = h.make();
  const a = first.manager.addAlarm({ title: '23h 前到期', triggerAt: T0 });
  assert.equal(a.ok, true);

  h.setClock(T0 + 23 * 60 * 60 * 1000);
  const second = h.make();
  const started = second.manager.start();
  assert.equal(started.ringing.length, 1);
  assert.equal(started.ringing[0].id, a.alarm.id);
  second.manager.stop();
});

// ---------------------------------------------------------------------------
// 4. 重启时已有 ringing 未确认：保持 ringing 并重新公告
// ---------------------------------------------------------------------------

test('4. 重启时已有 ringing 未确认：start 后保持 ringing，重新 showPet + remind + ring 公告（不重复触发）', (t) => {
  const h = createHarness(t);
  const first = h.make();
  const added = first.manager.addAlarm({ title: '交作业', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  const fired = first.manager.tick();
  assert.equal(fired.triggered.length, 1);
  first.manager.stop();

  // 重启：时钟再前进 5 分钟，仍未确认
  h.advance(5 * 60 * 1000);
  const second = h.make();
  const started = second.manager.start();
  assert.equal(started.ok, true);
  assert.equal(started.ringing.length, 1);
  assert.equal(started.ringing[0].id, added.alarm.id);
  assert.equal(started.ringing[0].status, 'ringing');

  // 重新公告 + 回到 remind
  assert.equal(second.showPetCalls.length, 1);
  assert.deepEqual(second.petStates, ['remind']);
  const rings = second.ringEvents();
  assert.equal(rings.length, 1);
  assert.equal(rings[0].payload.alarms.length, 1);
  assert.equal(rings[0].payload.alarms[0].id, added.alarm.id);
  assert.deepEqual(rings[0].payload.newlyTriggered, []);
  assert.equal(rings[0].payload.alarmSound, true);

  // 再次 tick 不重复触发、不重复公告
  const again = second.manager.tick();
  assert.equal(again.triggered.length, 0);
  assert.equal(again.ringing.length, 1);
  assert.equal(second.ringEvents().length, 1);
  assert.equal(second.petStates.length, 1);
  assert.equal(second.showPetCalls.length, 1);

  second.manager.stop();
});

// ---------------------------------------------------------------------------
// 5. acknowledgeAlarm
// ---------------------------------------------------------------------------

test('5. acknowledgeAlarm：单条确认落盘并恢复 idle/focus；多条保持 remind；非法返回错误', (t) => {
  const h = createHarness(t);
  let studyMode = false;

  const a = h.make({ getStudyMode: () => studyMode });
  const single = a.manager.addAlarm({ title: '单条', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  assert.equal(a.manager.tick().triggered.length, 1);

  // 不存在 / 非 ringing
  assert.deepEqual(a.manager.acknowledgeAlarm('no-such-id'), { ok: false, error: 'not-found' });
  assert.deepEqual(a.manager.acknowledgeAlarm(null), { ok: false, error: 'not-found' });
  const pendingAlarm = a.manager.addAlarm({ title: '还没响', triggerAt: h.getClock() + 999999 });
  assert.deepEqual(a.manager.acknowledgeAlarm(pendingAlarm.alarm.id), { ok: false, error: 'not-ringing' });

  // 单条确认（非学习模式 → idle）
  const ack = a.manager.acknowledgeAlarm(single.alarm.id);
  assert.equal(ack.ok, true);
  assert.equal(ack.alarm.id, single.alarm.id);
  assert.equal(ack.alarm.status, 'acknowledged');
  assert.equal(typeof ack.alarm.acknowledgedAt, 'string');
  assert.deepEqual(ack.remainingRinging, []);
  assert.equal(ack.restoredState, 'idle');
  assert.equal(ack.petState, 'idle');
  assert.equal(a.petStates[a.petStates.length - 1], 'idle');
  // 幂等：再次 ack 返回 not-ringing
  assert.deepEqual(a.manager.acknowledgeAlarm(single.alarm.id), { ok: false, error: 'not-ringing' });
  // 落盘
  let disk = readFileAlarms(h.alarmsPath);
  assert.equal(disk.find((x) => x.id === single.alarm.id).status, 'acknowledged');
  assert.equal(typeof disk.find((x) => x.id === single.alarm.id).acknowledgedAt, 'string');
  // 最后一次 sync 事件
  const lastSync = a.syncEvents()[a.syncEvents().length - 1];
  assert.equal(lastSync.payload.type, 'sync');
  assert.deepEqual(lastSync.payload.alarms, []);
  assert.equal(lastSync.payload.alarmSound, true);
  a.manager.stop();

  // 学习模式：单条确认 → focus
  studyMode = true;
  const b = h.make({ getStudyMode: () => studyMode });
  const focusAlarm = b.manager.addAlarm({ title: '学习提醒', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  b.manager.tick();
  const ackFocus = b.manager.acknowledgeAlarm(focusAlarm.alarm.id);
  assert.equal(ackFocus.ok, true);
  assert.equal(ackFocus.restoredState, 'focus');
  assert.equal(ackFocus.petState, 'focus');
  assert.equal(b.petStates[b.petStates.length - 1], 'focus');
  b.manager.stop();

  // 多条同时 ringing：ack 一条仍保持 remind，restoredState=null
  const c = h.make({ getStudyMode: () => false });
  const m1 = c.manager.addAlarm({ title: '多条第 1 条', triggerAt: h.getClock() + 1000 });
  const m2 = c.manager.addAlarm({ title: '多条第 2 条', triggerAt: h.getClock() + 2000 });
  h.advance(2000);
  const fired = c.manager.tick();
  assert.equal(fired.triggered.length, 2);
  assert.deepEqual(c.petStates, ['remind']);

  const firstAck = c.manager.acknowledgeAlarm(m1.alarm.id);
  assert.equal(firstAck.ok, true);
  assert.equal(firstAck.restoredState, null);
  assert.equal(firstAck.petState, 'remind');
  assert.equal(firstAck.remainingRinging.length, 1);
  assert.equal(firstAck.remainingRinging[0].id, m2.alarm.id);
  assert.deepEqual(c.petStates, ['remind'], '仍有 ringing 时不切换桌宠状态');

  const secondAck = c.manager.acknowledgeAlarm(m2.alarm.id);
  assert.equal(secondAck.ok, true);
  assert.equal(secondAck.restoredState, 'idle');
  assert.equal(secondAck.petState, 'idle');
  assert.deepEqual(secondAck.remainingRinging, []);
  assert.deepEqual(c.petStates, ['remind', 'idle']);
  c.manager.stop();
});

// ---------------------------------------------------------------------------
// 6. cancelAlarm
// ---------------------------------------------------------------------------

test('6. cancelAlarm：删除 pending；删除 ringing 且无其它时恢复状态，仍有 ringing 保持 remind', (t) => {
  const h = createHarness(t);
  const env = h.make({ getStudyMode: () => false });
  const pending = env.manager.addAlarm({ title: '待取消', triggerAt: h.getClock() + 50000 });

  const cancelPending = env.manager.cancelAlarm(pending.alarm.id);
  assert.equal(cancelPending.ok, true);
  assert.equal(cancelPending.removed, true);
  assert.equal(cancelPending.alarm.id, pending.alarm.id);
  assert.deepEqual(cancelPending.remainingRinging, []);
  assert.equal(cancelPending.restoredState, null);
  assert.equal(readFileAlarms(h.alarmsPath).length, 0);
  assert.equal(env.manager.getAlarm(pending.alarm.id), null);
  assert.deepEqual(env.manager.cancelAlarm(pending.alarm.id), { ok: false, error: 'not-found' });
  assert.deepEqual(env.manager.cancelAlarm('nope'), { ok: false, error: 'not-found' });

  // 两条 ringing：取消一条 → 仍 remind，不恢复
  const r1 = env.manager.addAlarm({ title: '响铃 1', triggerAt: h.getClock() + 1000 });
  const r2 = env.manager.addAlarm({ title: '响铃 2', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  env.manager.tick();
  assert.deepEqual(env.petStates, ['remind']);

  const cancelFirst = env.manager.cancelAlarm(r1.alarm.id);
  assert.equal(cancelFirst.ok, true);
  assert.equal(cancelFirst.restoredState, null);
  assert.equal(cancelFirst.remainingRinging.length, 1);
  assert.equal(cancelFirst.remainingRinging[0].id, r2.alarm.id);
  assert.deepEqual(env.petStates, ['remind']);

  // 取消最后一条 ringing → 恢复 idle
  const cancelLast = env.manager.cancelAlarm(r2.alarm.id);
  assert.equal(cancelLast.ok, true);
  assert.equal(cancelLast.restoredState, 'idle');
  assert.deepEqual(cancelLast.remainingRinging, []);
  assert.deepEqual(env.petStates, ['remind', 'idle']);
  const disk = readFileAlarms(h.alarmsPath);
  assert.equal(disk.length, 0);
  env.manager.stop();

  // 学习模式下取消最后一条 ringing → focus
  const studyEnv = h.make({ getStudyMode: () => true });
  const r3 = studyEnv.manager.addAlarm({ title: '学习响铃', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  studyEnv.manager.tick();
  const cancelStudy = studyEnv.manager.cancelAlarm(r3.alarm.id);
  assert.equal(cancelStudy.restoredState, 'focus');
  assert.equal(studyEnv.petStates[studyEnv.petStates.length - 1], 'focus');
  studyEnv.manager.stop();
});

// ---------------------------------------------------------------------------
// 7. 同一 tick 不重复触发；定时器 start/stop 幂等
// ---------------------------------------------------------------------------

test('7. 同一 tick 不重复触发；start 幂等、stop 后不再触发', async (t) => {
  const h = createHarness(t);
  const env = h.make({ tickIntervalMs: 10 });
  const added = env.manager.addAlarm({ title: '只响一次', triggerAt: h.getClock() + 1000 });

  h.advance(1000);
  const first = env.manager.tick();
  assert.equal(first.triggered.length, 1);
  assert.equal(first.ringing.length, 1);
  for (let i = 0; i < 5; i += 1) {
    const again = env.manager.tick();
    assert.equal(again.triggered.length, 0);
    assert.equal(again.ringing.length, 1);
  }
  assert.equal(env.ringEvents().length, 1);
  assert.equal(env.showPetCalls.length, 1);
  assert.deepEqual(env.petStates, ['remind']);
  assert.equal(added.ok, true);

  // 定时器端到端：重复 start 不叠加，到点只触发一次（独立数据目录，避免读到上一个实例的 ringing）
  const timerDir = h.addDir(fs.mkdtempSync(path.join(os.tmpdir(), 'hk-alarm-')));
  const timerEnv = h.make({ dataDir: timerDir, tickIntervalMs: 10 });
  const started1 = timerEnv.manager.start();
  const started2 = timerEnv.manager.start();
  assert.equal(started1.ok, true);
  assert.equal(started2.ok, true);

  const timerAlarm = timerEnv.manager.addAlarm({ title: '定时器触发', triggerAt: h.getClock() + 500 });
  h.advance(600);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(timerEnv.ringEvents().length, 1, '定时器只触发并公告一次');
  assert.equal(timerEnv.manager.getRinging().length, 1);
  assert.equal(timerEnv.manager.getRinging()[0].id, timerAlarm.alarm.id);

  // 仍在响时再过几轮也不重复公告
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(timerEnv.ringEvents().length, 1);

  // stop 后不再 tick
  timerEnv.manager.stop();
  const afterStop = timerEnv.manager.addAlarm({ title: '停止后到期', triggerAt: h.getClock() + 100 });
  h.advance(200);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(timerEnv.manager.getAlarm(afterStop.alarm.id).status, 'pending');
  assert.equal(timerEnv.ringEvents().length, 1);

  // stop 可重复调用、dispose 后也安全
  timerEnv.manager.stop();
  timerEnv.manager.dispose();
  timerEnv.manager.dispose();
});

// ---------------------------------------------------------------------------
// 8. settingsStore 提示音开关
// ---------------------------------------------------------------------------

test('8. 提示音开关：缺省 settingsStore 默认 true；提供时委托 updateAlarmSound 并持久化', (t) => {
  const h = createHarness(t);

  // 缺省 settingsStore
  const plain = h.make();
  assert.equal(plain.manager.getAlarmSound(), true);
  const setDefault = plain.manager.setAlarmSound(false);
  assert.deepEqual(setDefault, { ok: true, persisted: false, alarmSound: false });
  assert.equal(plain.manager.getAlarmSound(), false);
  assert.equal(plain.manager.getState().alarmSound, false);
  // 记忆化到后续事件中
  plain.manager.setAlarmSound(true);
  const a = plain.manager.addAlarm({ title: 'x', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  plain.manager.tick();
  assert.equal(plain.ringEvents()[0].payload.alarmSound, true);
  assert.equal(a.ok, true);
  plain.manager.stop();

  // 提供 settingsStore
  const store = {
    sound: true,
    updateCalls: [],
    getAlarmSound() { return this.sound; },
    updateAlarmSound(enabled) {
      this.updateCalls.push(enabled);
      this.sound = Boolean(enabled);
      return { ok: true, persisted: true, alarmSound: this.sound };
    },
  };
  const withStore = h.make({ settingsStore: store });
  assert.equal(withStore.manager.getAlarmSound(), true);

  const off = withStore.manager.setAlarmSound(false);
  assert.deepEqual(off, { ok: true, persisted: true, alarmSound: false });
  assert.deepEqual(store.updateCalls, [false]);
  assert.equal(store.sound, false);
  assert.equal(withStore.manager.getAlarmSound(), false);
  const sync = withStore.syncEvents()[withStore.syncEvents().length - 1];
  assert.equal(sync.payload.type, 'sync');
  assert.equal(sync.payload.alarmSound, false);

  const on = withStore.manager.setAlarmSound(1);
  assert.deepEqual(on, { ok: true, persisted: true, alarmSound: true });
  assert.deepEqual(store.updateCalls, [false, true]);
  assert.equal(withStore.manager.getAlarmSound(), true);

  // 到点事件携带当前开关
  withStore.manager.setAlarmSound(false);
  withStore.manager.addAlarm({ title: '静音响铃', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  withStore.manager.tick();
  assert.equal(withStore.ringEvents()[0].payload.alarmSound, false);

  // settingsStore 抛错时不外抛
  const brokenStore = {
    getAlarmSound() { throw new Error('boom'); },
    updateAlarmSound() { throw new Error('boom'); },
  };
  const broken = h.make({ settingsStore: brokenStore });
  assert.equal(broken.manager.getAlarmSound(), true);
  const brokenRes = broken.manager.setAlarmSound(false);
  assert.equal(brokenRes.ok, true);
  assert.equal(brokenRes.persisted, false);
  assert.equal(brokenRes.alarmSound, false);
});

// ---------------------------------------------------------------------------
// 9. IPC：仅主窗口主 frame 可调用；dispose 移除 handler
// ---------------------------------------------------------------------------

test('9. IPC：alarm:get-state / alarm:ack 仅授权主 frame 可用，未授权返回 unauthorized，dispose 移除 handler', (t) => {
  const h = createHarness(t);
  const ipcMain = createFakeIpcMain();
  const win = {
    webContents: {
      mainFrame: { id: 'main-frame' },
      send() {},
    },
  };
  const manager = createAlarmManager({
    dataDir: h.dir,
    now: h.now,
    tickIntervalMs: 60000,
    ipcMain,
    getWindow: () => win,
  });
  t.after(() => manager.dispose());

  assert.equal(ipcMain.handlers.has(ALARM_IPC_CHANNELS.getState), true);
  assert.equal(ipcMain.handlers.has(ALARM_IPC_CHANNELS.ack), true);
  assert.equal(ipcMain.handlers.has(ALARM_IPC_CHANNELS.event), false);
  assert.equal(ALARM_IPC_CHANNELS.getState, 'alarm:get-state');
  assert.equal(ALARM_IPC_CHANNELS.ack, 'alarm:ack');
  assert.equal(ALARM_IPC_CHANNELS.event, 'alarm:event');

  const authorizedEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const evilWc = { mainFrame: { id: 'evil' }, send() {} };
  const unauthorizedSender = { sender: evilWc, senderFrame: evilWc.mainFrame };
  const unauthorizedFrame = { sender: win.webContents, senderFrame: { id: 'sub-frame' } };

  const getStateHandler = ipcMain.handlers.get(ALARM_IPC_CHANNELS.getState);
  const ackHandler = ipcMain.handlers.get(ALARM_IPC_CHANNELS.ack);

  // 未授权
  assert.deepEqual(getStateHandler(unauthorizedSender), { ok: false, error: 'unauthorized' });
  assert.deepEqual(getStateHandler(unauthorizedFrame), { ok: false, error: 'unauthorized' });
  assert.deepEqual(getStateHandler(null), { ok: false, error: 'unauthorized' });
  assert.deepEqual(ackHandler(unauthorizedSender, 'x'), { ok: false, error: 'unauthorized' });
  assert.deepEqual(ackHandler(unauthorizedFrame, { id: 'x' }), { ok: false, error: 'unauthorized' });

  // 准备两条 ringing
  const a1 = manager.addAlarm({ title: 'IPC 闹钟 1', triggerAt: h.getClock() + 1000 });
  const a2 = manager.addAlarm({ title: 'IPC 闹钟 2', triggerAt: h.getClock() + 1000 });
  h.advance(1000);
  manager.tick();

  const stateRes = getStateHandler(authorizedEvent);
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.alarms.length, 2);
  assert.equal(stateRes.alarms[0].status, 'ringing');
  assert.equal(stateRes.alarmSound, true);

  // ack 支持 { id } 与裸字符串
  const ack1 = ackHandler(authorizedEvent, { id: a1.alarm.id });
  assert.equal(ack1.ok, true);
  assert.equal(ack1.restoredState, null);
  assert.equal(ack1.remainingRinging.length, 1);
  const ack2 = ackHandler(authorizedEvent, a2.alarm.id);
  assert.equal(ack2.ok, true);
  assert.equal(ack2.restoredState, 'idle');
  assert.deepEqual(ack2.remainingRinging, []);
  assert.deepEqual(ackHandler(authorizedEvent, { id: a1.alarm.id }), { ok: false, error: 'not-ringing' });
  assert.deepEqual(ackHandler(authorizedEvent, { id: 'missing' }), { ok: false, error: 'not-found' });

  assert.equal(getStateHandler(authorizedEvent).alarms.every((x) => x.status === 'acknowledged'), true);

  // dispose 移除 handler
  manager.dispose();
  assert.equal(ipcMain.handlers.size, 0);
  assert.equal(ipcMain.handlers.has(ALARM_IPC_CHANNELS.getState), false);
  assert.equal(ipcMain.handlers.has(ALARM_IPC_CHANNELS.ack), false);
  manager.dispose();
});

test('9b. 不提供 ipcMain 时跳过 IPC 注册；isLoading 时延迟到 did-finish-load 再发', (t) => {
  const h = createHarness(t);
  const plain = h.make();
  assert.equal(plain.manager.getState().ok, true);

  // isLoading → once('did-finish-load') 后发送
  const sent = [];
  const onceCallbacks = [];
  const wc = {
    loading: true,
    isLoading() { return this.loading; },
    once(evt, cb) { onceCallbacks.push({ evt, cb }); },
    send(channel, payload) { sent.push({ channel, payload }); },
  };
  const manager = createAlarmManager({
    alarmsPath: h.alarmsPath,
    now: h.now,
    tickIntervalMs: 60000,
    getRendererWebContents: () => wc,
  });
  t.after(() => manager.dispose());

  manager.addAlarm({ title: '加载中', triggerAt: h.getClock() + 1000 });
  assert.equal(sent.length, 0);
  assert.equal(onceCallbacks.length, 1);
  assert.equal(onceCallbacks[0].evt, 'did-finish-load');

  wc.loading = false;
  h.advance(1000);
  manager.tick();
  // tick 时 isLoading=false → 直接发送；之前挂起的回调触发时也会补发
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'alarm:event');
  assert.equal(sent[0].payload.type, 'ring');
  onceCallbacks[0].cb();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].payload.type, 'sync');

  // send 抛错不外抛
  const badWc = { send() { throw new Error('ipc closed'); } };
  const badManager = createAlarmManager({
    alarmsPath: path.join(h.addDir(fs.mkdtempSync(path.join(os.tmpdir(), 'hk-alarm-'))), ALARMS_FILENAME),
    now: h.now,
    getRendererWebContents: () => badWc,
  });
  t.after(() => badManager.dispose());
  assert.doesNotThrow(() => badManager.addAlarm({ title: '发送失败', triggerAt: h.getClock() + 1000 }));
  h.advance(1000);
  assert.doesNotThrow(() => badManager.tick());
});

// ---------------------------------------------------------------------------
// 10. 损坏的 alarms.json
// ---------------------------------------------------------------------------

test('10. 损坏的 alarms.json：load 返回 [] 不抛，新 add 正常覆盖；非数组/缺字段同样宽松处理', (t) => {
  const h = createHarness(t);

  // 非法 JSON
  fs.writeFileSync(h.alarmsPath, '{ this is not json', 'utf8');
  const env = h.make();
  let loaded;
  assert.doesNotThrow(() => { loaded = env.manager.load(); });
  assert.deepEqual(loaded, []);
  assert.deepEqual(env.manager.listAlarms(), []);
  assert.equal(env.manager.getState().ok, true);

  // 新 add 覆盖损坏文件
  const added = env.manager.addAlarm({ title: '覆盖后正常', triggerAt: h.getClock() + 60000 });
  assert.equal(added.ok, true);
  const disk = readFileAlarms(h.alarmsPath);
  assert.ok(Array.isArray(disk));
  assert.equal(disk.length, 1);
  assert.equal(disk[0].id, added.alarm.id);

  // 顶层非数组
  fs.writeFileSync(h.alarmsPath, JSON.stringify({ alarms: [] }), 'utf8');
  assert.deepEqual(env.manager.load(), []);

  // 数组内含非法条目与可归一化条目
  fs.writeFileSync(h.alarmsPath, JSON.stringify([
    null,
    42,
    'oops',
    { id: '', title: '缺 id', triggerAt: 123, status: 'pending' },
    { id: 'x1', title: '缺 triggerAt', status: 'pending' },
    { id: 'x2', title: '坏 triggerAt', triggerAt: 'abc', status: 'pending' },
    { id: 'x3', title: '合法但 status 非法', triggerAt: h.getClock() + 5000, status: 'weird' },
    { id: 'x4', title: '缺 status 与 sourceText', triggerAt: h.getClock() + 6000, createdAt: h.getClock() },
  ]), 'utf8');
  const normalized = env.manager.load();
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized.map((a) => a.id).sort(), ['x3', 'x4']);
  const x3 = normalized.find((a) => a.id === 'x3');
  assert.equal(x3.status, 'pending');
  assert.equal(x3.sourceText, '');
  assert.equal(typeof x3.createdAt, 'number');
  const x4 = normalized.find((a) => a.id === 'x4');
  assert.equal(x4.status, 'pending');
  assert.equal(x4.sourceText, '');

  // 损坏后 start 也不抛，且能正常调度
  fs.writeFileSync(h.alarmsPath, 'not-json-at-all', 'utf8');
  const restarted = h.make();
  assert.doesNotThrow(() => restarted.manager.start());
  assert.equal(restarted.manager.getState().alarms.length, 0);
  restarted.manager.stop();
});
