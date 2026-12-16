'use strict';

/**
 * Task 5.2 模块 B 单测：免打扰模式 + 恢复后逐条提醒队列
 * 覆盖：开启隐藏桌宠/对话窗并暂停防摸鱼（不篡改偏好）、时长校验与重复开启、
 *       期间闹钟与学习计划提醒全部静默入队（不弹窗/不发声/不切态）、
 *       到期/提前结束恢复显示与巡逻、恢复后逐条弹出（点一次「收到啦」出下一条直到清空）、
 *       dnd.json 持久化与重启续接/到期恢复、IPC 授权。
 * 全程 os.tmpdir() + 假时钟 + 假定时器 + 假窗口/防摸鱼，不启动 Electron。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createDndManager,
  DND_FILENAME,
  DND_IPC_CHANNELS,
  DND_QUICK_HOURS,
  normalizeDuration,
  progressText,
} = require('../../src/main/dnd-manager.js');
const { createAlarmManager } = require('../../src/main/alarm-manager.js');
const { createStudyPlan } = require('../../src/main/study-plan.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task52-dnd-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function makeTime(y, m, d, h, min, s) {
  return new Date(y, m - 1, d, h, min || 0, s || 0).getTime();
}

function createFakeTimers() {
  let seq = 0;
  const timers = new Map();
  return {
    timers,
    setTimeout(fn, delay) {
      seq += 1;
      const id = { id: seq, delay, fn, cleared: false };
      timers.set(seq, id);
      return id;
    },
    clearTimeout(handle) {
      if (!handle) return;
      const t = timers.get(handle.id);
      if (t) t.cleared = true;
      timers.delete(handle.id);
    },
    pending() {
      return Array.from(timers.values());
    },
    fireAll() {
      const list = Array.from(timers.values());
      timers.clear();
      for (const t of list) {
        if (!t.cleared) t.fn();
      }
    },
  };
}

function createFakeStudyGuard(initialActive) {
  return {
    active: initialActive === true,
    startCalls: 0,
    stopCalls: 0,
    isActive() {
      return this.active;
    },
    start() {
      this.startCalls += 1;
      this.active = true;
    },
    stop() {
      this.stopCalls += 1;
      this.active = false;
    },
  };
}

function createEnv(t, overrides) {
  const opts = overrides || {};
  const dataDir = opts.dataDir || tmpDir(t);
  let clock = typeof opts.startAt === 'number' ? opts.startAt : makeTime(2026, 12, 15, 10, 0, 0);
  const timers = createFakeTimers();
  const studyGuard = opts.studyGuard || createFakeStudyGuard(true);
  const calls = {
    hidePet: 0,
    showPet: 0,
    hideChat: 0,
    petStates: [],
    rings: [],
    events: [],
    renderer: [],
  };
  const wc = {
    isDestroyed: () => false,
    send: (channel, payload) => calls.renderer.push({ channel, payload }),
  };
  const dnd = createDndManager({
    dataDir,
    now: () => clock,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    hidePet: () => {
      calls.hidePet += 1;
    },
    showPet: () => {
      calls.showPet += 1;
    },
    hideChatWindow: () => {
      calls.hideChat += 1;
    },
    studyGuard,
    setPetState: (s) => calls.petStates.push(s),
    onRing: (p) => calls.rings.push(p),
    getRendererWebContents: () => wc,
    onEvent: (p) => calls.events.push(p),
  });
  return {
    dataDir,
    dnd,
    studyGuard,
    timers,
    calls,
    get now() {
      return clock;
    },
    setNow(ms) {
      clock = ms;
    },
    advance(ms) {
      clock += ms;
    },
  };
}

// ---------------------------------------------------------------- 1. 开启免打扰

test('开启免打扰：隐藏桌宠与对话窗、暂停防摸鱼并记录原状态；时长 0.1~24 校验、重复开启拒绝', (t) => {
  const env = createEnv(t, { studyGuard: createFakeStudyGuard(true) });
  assert.equal(env.dnd.isActive(), false);
  assert.equal(normalizeDuration(0.1), 0.1);
  assert.equal(normalizeDuration('4'), 4);
  assert.equal(normalizeDuration(0.05), null);
  assert.equal(normalizeDuration(25), null);
  assert.equal(normalizeDuration('abc'), null);
  assert.deepEqual(DND_QUICK_HOURS, [0.5, 1, 2, 4]);
  assert.equal(progressText(1, 3), '免打扰期间错过的提醒 (1/3)');

  // 非法时长不改变状态
  const bad = env.dnd.startDnd(0.01);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-duration');
  assert.equal(env.dnd.isActive(), false);
  assert.equal(env.calls.hidePet, 0);

  const res = env.dnd.startDnd(1);
  assert.equal(res.ok, true);
  assert.equal(res.active, true);
  assert.equal(res.untilAt, makeTime(2026, 12, 15, 11, 0, 0));
  assert.equal(res.durationHours, 1);

  // 隐藏窗口 + 暂停防摸鱼
  assert.equal(env.calls.hidePet, 1);
  assert.equal(env.calls.hideChat, 1);
  assert.equal(env.studyGuard.stopCalls, 1);
  assert.equal(env.studyGuard.isActive(), false);

  const st = env.dnd.getState();
  assert.equal(st.active, true);
  assert.equal(st.startedAt, makeTime(2026, 12, 15, 10, 0, 0));
  assert.equal(st.untilAt, makeTime(2026, 12, 15, 11, 0, 0));
  assert.equal(st.remainingMs, 3600000);
  assert.equal(st.remainingMinutes, 60);
  assert.equal(st.pausedStudyGuard, true);
  assert.equal(st.queuedCount, 0);
  assert.equal(st.replaying, false);
  assert.deepEqual(st.quickHours, [0.5, 1, 2, 4]);

  // 定时器按剩余时长排程
  const pending = env.timers.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].delay, 3600000);

  // 重复开启拒绝
  const again = env.dnd.startDnd(2);
  assert.equal(again.ok, false);
  assert.equal(again.error, 'already-active');
  assert.equal(env.calls.hidePet, 1, '重复开启不应再次隐藏');

  // 落盘 dnd.json
  const disk = JSON.parse(fs.readFileSync(path.join(env.dataDir, DND_FILENAME), 'utf8'));
  assert.equal(disk.active, true);
  assert.equal(disk.untilAt, res.untilAt);
  assert.deepEqual(disk.queuedReminders, []);
  assert.equal(disk.pausedStudyGuard, true);
  env.dnd.dispose();
});

test('原本未开启防摸鱼：开启免打扰不启动也不停止巡逻，结束时也不篡改偏好', (t) => {
  const guard = createFakeStudyGuard(false);
  const env = createEnv(t, { studyGuard: guard });
  const res = env.dnd.startDnd(0.5);
  assert.equal(res.ok, true);
  assert.equal(guard.stopCalls, 0, '原本未开启则不应调用 stop');
  assert.equal(guard.isActive(), false);
  assert.equal(env.dnd.getState().pausedStudyGuard, false);

  const stopped = env.dnd.stopDnd();
  assert.equal(stopped.ok, true);
  assert.equal(guard.startCalls, 0, '原本未开启则结束时也不应擅自 start');
  assert.equal(guard.isActive(), false);
  assert.equal(env.dnd.getState().active, false);
  env.dnd.dispose();
});

// ---------------------------------------------------------------- 2. 期间静默入队

test('免打扰期间：闹钟到点与学习计划到点/超时提醒全部静默入队，不弹窗不发声不切态；到期恢复并逐条回放', (t) => {
  const env = createEnv(t, { studyGuard: createFakeStudyGuard(true) });
  const clockRef = { now: env.now };
  const setNow = (ms) => {
    clockRef.now = ms;
    env.setNow(ms);
  };
  const petStates = env.calls.petStates;
  const planEvents = [];
  const plan = createStudyPlan({
    dataDir: env.dataDir,
    now: () => clockRef.now,
    setInterval: () => 1,
    clearInterval: () => {},
    setPetState: (s) => petStates.push(`plan:${s}`),
    setStudyMode: () => {},
    showPet: () => {
      env.calls.showPet += 1;
    },
    dndManager: env.dnd,
    onEvent: (p) => planEvents.push(p),
  });
  const alarmRings = [];
  const alarm = createAlarmManager({
    dataDir: env.dataDir,
    now: () => clockRef.now,
    setPetState: (s) => petStates.push(`alarm:${s}`),
    showPet: () => {
      env.calls.showPet += 1;
    },
    onRing: (p) => alarmRings.push(p),
    dndManager: env.dnd,
  });

  // 10:00 开启 1 小时免打扰
  assert.equal(env.dnd.startDnd(1).ok, true);
  assert.equal(env.calls.hidePet, 1);

  // 准备任务与闹钟
  const task = plan.addTask({ title: '写作业', deadlineAt: '10:05' }, clockRef.now);
  assert.equal(task.ok, true);
  const added = alarm.addAlarm({ title: '喝水', triggerAt: makeTime(2026, 12, 15, 10, 10, 0) });
  assert.equal(added.ok, true);
  petStates.length = 0; // 忽略创建任务时开启学习监督的 focus 反馈，下面只统计免打扰期间的提醒反馈

  // 10:06 任务到点 → 入队
  setNow(makeTime(2026, 12, 15, 10, 6, 0));
  plan.tick();
  assert.equal(env.dnd.getState().queuedCount, 1);
  assert.equal(env.dnd.getState().queuedReminders[0].source, 'study-plan');
  assert.equal(env.dnd.getState().queuedReminders[0].title, '学习计划到点提醒');
  assert.ok(env.dnd.getState().queuedReminders[0].message.includes('写作业'));

  // 10:10 闹钟到点 → 入队
  setNow(makeTime(2026, 12, 15, 10, 10, 0));
  const tickRes = alarm.tick();
  assert.equal(tickRes.queuedByDnd, 1);
  assert.equal(tickRes.ringing.length, 0, '免打扰期间不应有 ringing 闹钟');
  assert.equal(alarm.listAlarms()[0].status, 'acknowledged');
  assert.equal(env.dnd.getState().queuedCount, 2);
  assert.equal(env.dnd.getState().queuedReminders[1].source, 'alarm');
  assert.ok(env.dnd.getState().queuedReminders[1].message.includes('喝水'));

  // 10:21 任务超时 → 入队
  setNow(makeTime(2026, 12, 15, 10, 21, 0));
  plan.tick();
  assert.equal(env.dnd.getState().queuedCount, 3);
  assert.equal(env.dnd.getState().queuedReminders[2].title, '学习计划超时提醒');
  assert.equal(env.dnd.getState().queuedReminders[2].level, 'hiss');

  // 整个免打扰期间：不发声、不切态、不弹桌宠
  assert.deepEqual(petStates, [], '免打扰期间不应切换任何宠物状态');
  assert.equal(alarmRings.length, 0, '免打扰期间不应响铃');
  assert.equal(env.calls.showPet, 0, '免打扰期间不应显示桌宠');
  assert.equal(env.calls.rings.length, 0);

  // 11:00 到期：恢复显示与防摸鱼，并进入逐条回放
  setNow(makeTime(2026, 12, 15, 11, 0, 0));
  const stopRes = env.dnd.tick();
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.active, false);
  assert.equal(env.dnd.getState().active, false);
  assert.ok(env.calls.showPet >= 1, '到期应恢复显示桌宠');
  assert.equal(env.studyGuard.startCalls, 1, '到期应恢复原防摸鱼巡逻');
  assert.equal(env.studyGuard.isActive(), true);

  let st = env.dnd.getState();
  assert.equal(st.replaying, true);
  assert.equal(st.queuedCount, 3);
  assert.equal(st.currentReminder.title, '学习计划到点提醒');
  assert.equal(st.progressText, '免打扰期间错过的提醒 (1/3)');
  assert.deepEqual(petStates, ['remind'], '回放第一条应切 remind 态');
  assert.equal(env.calls.rings.length, 1, '回放第一条应响铃一次');
  assert.equal(env.calls.rings[0].progressText, '免打扰期间错过的提醒 (1/3)');
  assert.ok(env.calls.renderer.some((e) => e.payload && e.payload.type === 'dnd-reminder'), '应推送 dnd-reminder 给渲染层');

  // 不点「收到啦」不会自动出下一条
  assert.equal(env.dnd.getState().currentReminder.title, '学习计划到点提醒');
  assert.equal(env.calls.rings.length, 1);

  // 点一次「收到啦」→ 出下一条（闹钟）
  const ack1 = env.dnd.ackNextQueuedReminder();
  assert.equal(ack1.ok, true);
  assert.equal(ack1.hasNext, true);
  assert.equal(ack1.reminder.title, '喝水');
  assert.equal(ack1.progressText, '免打扰期间错过的提醒 (1/2)');
  assert.equal(env.calls.rings.length, 2);
  assert.equal(petStates[petStates.length - 1], 'remind');

  // 再点一次 → 出第三条（超时）
  const ack2 = env.dnd.ackNextQueuedReminder();
  assert.equal(ack2.hasNext, true);
  assert.equal(ack2.reminder.title, '学习计划超时提醒');
  assert.equal(ack2.progressText, '免打扰期间错过的提醒 (1/1)');
  assert.equal(env.calls.rings.length, 3);

  // 最后点一次 → 清空并恢复待机
  const ack3 = env.dnd.ackNextQueuedReminder();
  assert.equal(ack3.ok, true);
  assert.equal(ack3.hasNext, false);
  assert.equal(ack3.queuedCount, 0);
  assert.equal(petStates[petStates.length - 1], 'idle', '全部确认后应恢复待机态');
  st = env.dnd.getState();
  assert.equal(st.replaying, false);
  assert.equal(st.currentReminder, null);
  assert.equal(st.progressText, '');

  // 队列已空再确认 → no-reminder
  assert.equal(env.dnd.ackNextQueuedReminder().error, 'no-reminder');
  env.dnd.dispose();
  plan.dispose();
  alarm.dispose();
});

test('入队排序与校验：非免打扰期间不入队、空提醒拒绝、按 createdAt 升序持久化', (t) => {
  const env = createEnv(t);
  const inactive = env.dnd.enqueueReminder({ source: 'alarm', title: 'x', message: 'y', createdAt: env.now });
  assert.equal(inactive.ok, false);
  assert.equal(inactive.error, 'not-active');
  assert.equal(env.dnd.getState().queuedCount, 0);

  env.dnd.startDnd(0.5);
  const invalid = env.dnd.enqueueReminder({ source: 'alarm', title: ' ', message: '' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'invalid-reminder');

  env.dnd.enqueueReminder({ source: 'alarm', title: '晚', message: 'm3', createdAt: env.now + 3000 });
  env.dnd.enqueueReminder({ source: 'study-plan', title: '早', message: 'm1', createdAt: env.now + 1000 });
  env.dnd.enqueueReminder({ source: 'alarm', title: '中', message: 'm2', createdAt: env.now + 2000 });
  const st = env.dnd.getState();
  assert.equal(st.queuedCount, 3);
  assert.deepEqual(st.queuedReminders.map((q) => q.title), ['早', '中', '晚']);
  assert.deepEqual(st.queuedReminders.map((q) => q.source), ['study-plan', 'alarm', 'alarm']);

  const disk = JSON.parse(fs.readFileSync(path.join(env.dataDir, DND_FILENAME), 'utf8'));
  assert.equal(disk.active, true);
  assert.equal(disk.queuedReminders.length, 3);
  assert.equal(disk.queuedReminders[0].title, '早');
  env.dnd.dispose();
});

// ---------------------------------------------------------------- 3. 提前结束

test('提前结束免打扰：立即恢复显示与巡逻；有积压则进入回放，无积压直接待机', (t) => {
  const env = createEnv(t, { studyGuard: createFakeStudyGuard(true) });
  env.dnd.startDnd(4);
  env.dnd.enqueueReminder({ source: 'alarm', title: '取快递', message: '取快递到点啦', createdAt: env.now });
  const stopped = env.dnd.stopDnd();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.active, false);
  assert.equal(stopped.replaying, true);
  assert.equal(stopped.reminder.title, '取快递');
  assert.ok(env.calls.showPet >= 1);
  assert.equal(env.studyGuard.startCalls, 1);
  assert.equal(env.dnd.getState().active, false);
  assert.equal(env.dnd.getState().currentReminder.title, '取快递');

  // 确认后清空
  const ack = env.dnd.ackNextQueuedReminder();
  assert.equal(ack.hasNext, false);
  assert.equal(env.dnd.getState().replaying, false);
  assert.equal(env.dnd.getState().queuedCount, 0);

  // 未开启时提前结束返回 not-active
  assert.equal(env.dnd.stopDnd().error, 'not-active');

  // 无积压场景：直接待机，不响铃
  const env2 = createEnv(t, { studyGuard: createFakeStudyGuard(true) });
  env2.dnd.startDnd(0.5);
  const stop2 = env2.dnd.stopDnd();
  assert.equal(stop2.ok, true);
  assert.equal(stop2.replaying, false);
  assert.equal(stop2.reminder, null);
  assert.equal(env2.dnd.getState().replaying, false);
  assert.equal(env2.calls.petStates[env2.calls.petStates.length - 1], 'idle');
  assert.equal(env2.calls.rings.length, 0);
  env.dnd.dispose();
  env2.dnd.dispose();
});

// ---------------------------------------------------------------- 4. 持久化与重启

test('持久化重启：仍在免打扰期内自动续接隐藏/暂停/定时器；已到期自动恢复并保留积压进入回放', (t) => {
  const dir = tmpDir(t);

  // ---- 场景 A：重启时仍在免打扰期内
  let clock = makeTime(2026, 12, 15, 10, 0, 0);
  const guardA1 = createFakeStudyGuard(true);
  const envA1 = createEnv(t, { dataDir: dir, studyGuard: guardA1 });
  envA1.setNow(clock);
  assert.equal(envA1.dnd.startDnd(2).ok, true);
  envA1.dnd.enqueueReminder({ source: 'alarm', title: '积压提醒', message: 'm', createdAt: clock });
  envA1.dnd.dispose();

  // 10:30 重启
  clock = makeTime(2026, 12, 15, 10, 30, 0);
  const guardA2 = createFakeStudyGuard(true);
  const envA2 = createEnv(t, { dataDir: dir, studyGuard: guardA2, startAt: clock });
  assert.equal(envA2.dnd.isActive(), true, '重启后仍在期内应续接免打扰');
  assert.equal(envA2.calls.hidePet, 1, '重启续接应再次隐藏桌宠');
  assert.equal(envA2.calls.hideChat, 1);
  assert.equal(guardA2.stopCalls, 1, '重启续接应暂停防摸鱼');
  assert.equal(envA2.dnd.getState().remainingMinutes, 90);
  assert.equal(envA2.dnd.getState().queuedCount, 1);
  assert.equal(envA2.timers.pending()[0].delay, 90 * 60000, '续接定时器应剩余 90 分钟');
  envA2.dnd.dispose();

  // ---- 场景 B：关闭期间已到期
  const dirB = tmpDir(t);
  clock = makeTime(2026, 12, 15, 10, 0, 0);
  const guardB1 = createFakeStudyGuard(true);
  const envB1 = createEnv(t, { dataDir: dirB, studyGuard: guardB1 });
  envB1.setNow(clock);
  envB1.dnd.startDnd(1);
  envB1.dnd.enqueueReminder({ source: 'study-plan', title: '超时任务', message: 'm', createdAt: clock });
  envB1.dnd.dispose();

  // 11:30 重启（已过期 30 分钟）
  clock = makeTime(2026, 12, 15, 11, 30, 0);
  const guardB2 = createFakeStudyGuard(false);
  const envB2 = createEnv(t, { dataDir: dirB, studyGuard: guardB2, startAt: clock });
  assert.equal(envB2.dnd.isActive(), false, '已到期应自动结束免打扰');
  assert.ok(envB2.calls.showPet >= 1, '已到期重启应恢复显示桌宠');
  assert.equal(guardB2.startCalls, 1, '应恢复原防摸鱼巡逻');
  const stB = envB2.dnd.getState();
  assert.equal(stB.active, false);
  assert.equal(stB.replaying, true, '有积压时应进入逐条回放');
  assert.equal(stB.queuedCount, 1);
  assert.equal(stB.currentReminder.title, '超时任务');
  assert.equal(stB.progressText, '免打扰期间错过的提醒 (1/1)');
  assert.equal(envB2.calls.rings.length, 1, '重启续接回放应响铃提醒');
  assert.equal(envB2.calls.petStates[envB2.calls.petStates.length - 1], 'remind');
  envB2.dnd.dispose();

  // ---- 场景 C：重启前正在回放，重启后继续逐条确认
  const envC = createEnv(t, { dataDir: dirB, studyGuard: createFakeStudyGuard(false), startAt: clock });
  assert.equal(envC.dnd.isActive(), false);
  const stC = envC.dnd.getState();
  assert.equal(stC.replaying, true, '重启前在回放中应续接回放');
  assert.equal(stC.queuedCount, 1);
  assert.equal(stC.currentReminder.title, '超时任务');
  const ackC = envC.dnd.ackNextQueuedReminder();
  assert.equal(ackC.ok, true);
  assert.equal(ackC.hasNext, false);
  assert.equal(envC.dnd.getState().queuedCount, 0);
  assert.equal(envC.dnd.getState().replaying, false);
  envC.dnd.dispose();
});

// ---------------------------------------------------------------- 5. IPC 授权

test('免打扰 IPC：仅主窗口主 frame 可调用，未授权返回 unauthorized，dispose 注销通道', (t) => {
  const env = createEnv(t);
  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  const mainFrame = { id: 'main' };
  const wc = { mainFrame, isDestroyed: () => false };
  const win = { webContents: wc };
  const ipcDnd = createDndManager({
    dataDir: env.dataDir,
    now: () => env.now,
    setTimeout: () => 1,
    clearTimeout: () => {},
    ipcMain,
    getWindow: () => win,
  });
  assert.equal(handlers.size, 4);
  assert.ok(handlers.has(DND_IPC_CHANNELS.getState));
  assert.ok(handlers.has(DND_IPC_CHANNELS.start));
  assert.ok(handlers.has(DND_IPC_CHANNELS.stop));
  assert.ok(handlers.has(DND_IPC_CHANNELS.ackNext));

  const auth = { sender: wc, senderFrame: mainFrame };
  const evil = { sender: {}, senderFrame: {} };
  assert.equal(handlers.get(DND_IPC_CHANNELS.start)(evil, { durationHours: 1 }).error, 'unauthorized');
  assert.equal(handlers.get(DND_IPC_CHANNELS.getState)(evil).error, 'unauthorized');
  assert.equal(ipcDnd.isActive(), false);

  const started = handlers.get(DND_IPC_CHANNELS.start)(auth, { durationHours: 0.5 });
  assert.equal(started.ok, true);
  assert.equal(started.state.active, true);
  assert.equal(handlers.get(DND_IPC_CHANNELS.getState)(auth).active, true);
  assert.equal(handlers.get(DND_IPC_CHANNELS.ackNext)(auth).error, 'no-reminder');
  const stopped = handlers.get(DND_IPC_CHANNELS.stop)(auth);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state.active, false);

  ipcDnd.dispose();
  assert.equal(handlers.size, 0, 'dispose 应注销全部 IPC 通道');
  env.dnd.dispose();
});
