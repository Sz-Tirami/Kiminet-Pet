'use strict';

/**
 * Task 3.1 集成与验收测试：
 * 口语闹钟解析 → 聊天入口 0 秒创建（零 AI 消耗） → 持久化 → 到点切 remind + 常驻气泡事件 →
 * 「收到啦」才恢复（学习模式 focus / 普通 idle） → 设置页管理（列表/取消/提示音开关）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '../..');
const { createSettingsStore } = require('../../src/main/settings-store.js');
const { createAlarmManager, ALARM_IPC_CHANNELS } = require('../../src/main/alarm-manager.js');
const { dispatchChatMessage } = require('../../src/main/chat-dispatch.js');
const alarmParser = require('../../src/main/alarm-parser.js');
const alarmUI = require('../../src/renderer/js/alarm-ui.js');
const settingsWindowMod = require('../../src/main/settings-window.js');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'hk-task31-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function read(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
}

function makeNow(year, month, day, h, m, s) {
  return new Date(year, month - 1, day, h, m || 0, s || 0);
}

// ---------------------------------------------------------------- 1. settings-store: alarmSound

test('settings-store：alarmSound 默认 true，显式更新持久化且不破坏其它用户设置', (t) => {
  const dataDir = tmpDir(t);
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  store.loadSettings();
  assert.equal(store.getAlarmSound(), true, '默认应开启提示音');
  assert.equal(store.getUserSettings().alwaysOnTop, true);

  const off = store.updateAlarmSound(false);
  assert.equal(off.ok, true);
  assert.equal(off.persisted, true);
  assert.equal(off.alarmSound, false);
  assert.equal(store.getAlarmSound(), false);

  const file = JSON.parse(fs.readFileSync(store.paths.userSettingsPath, 'utf8'));
  assert.equal(file.alarmSound, false);
  assert.equal(file.window.alwaysOnTop, true);

  // 非法值拒绝且不改变当前值
  const bad = store.updateAlarmSound('nope');
  assert.equal(bad.ok, false);
  assert.equal(store.getAlarmSound(), false);

  // 其它用户设置写入时保留 alarmSound
  store.updateUserSettings({ alwaysOnTop: false });
  const file2 = JSON.parse(fs.readFileSync(store.paths.userSettingsPath, 'utf8'));
  assert.equal(file2.alarmSound, false);
  assert.equal(file2.window.alwaysOnTop, false);

  // 重启（新 store 实例）后仍记忆
  const store2 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  store2.loadSettings();
  assert.equal(store2.getAlarmSound(), false);
  assert.equal(store2.getUserSettings().alwaysOnTop, false);
});

// ---------------------------------------------------------------- 2. chat-dispatch 口语定闹钟

test('chat-dispatch：本地口语解析命中 → 0 秒创建闹钟、不调用大模型、返回含时间与事项的确认文案', async (t) => {
  const dataDir = tmpDir(t);
  const fixedNow = makeNow(2026, 12, 15, 10, 0, 0);
  const manager = createAlarmManager({ dataDir, now: () => fixedNow });
  const calls = [];
  const chatService = {
    sendMessage: (payload) => {
      calls.push(payload);
      return { ok: true, reply: 'AI回复', meta: { engine: 'ai' } };
    },
  };
  const deps = { chatService, alarmManager: manager, now: () => fixedNow };

  const res = await dispatchChatMessage(deps, '10秒后提醒我喝水');
  assert.equal(res.ok, true);
  assert.equal(res.meta.engine, 'alarm-local', '应由本地解析命中');
  assert.equal(calls.length, 0, '不得调用大模型接口');
  assert.ok(res.reply.includes('喝水'), '确认文案应包含事项');
  assert.ok(res.reply.includes('10:00:10') || res.reply.includes('10:00'), '确认文案应包含响铃时间');
  assert.ok(res.reply.includes('收到啦'), '确认文案应提示点收到啦');

  const alarms = manager.listAlarms();
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].title, '喝水');
  assert.equal(alarms[0].sourceText, '10秒后提醒我喝水');
  assert.equal(alarms[0].status, 'pending');
  assert.equal(alarms[0].triggerAt, fixedNow.getTime() + 10000);
  assert.ok(alarms[0].id && alarms[0].createdAt === fixedNow.getTime());

  // 绝对时间
  const res2 = await dispatchChatMessage(deps, '晚上11点交作业');
  assert.equal(res2.meta.engine, 'alarm-local');
  const alarms2 = manager.listAlarms();
  assert.equal(alarms2.length, 2);
  const job = alarms2.find((a) => a.title === '交作业');
  assert.ok(job, '应创建「交作业」闹钟');
  const expected = makeNow(2026, 12, 15, 23, 0, 0).getTime();
  assert.equal(job.triggerAt, expected);
  assert.ok(res2.reply.includes('交作业'));
  assert.ok(res2.reply.includes('23:00'));

  // 普通聊天绝不误拦
  const res3 = await dispatchChatMessage(deps, '今天天气真好呀');
  assert.equal(res3.reply, 'AI回复');
  assert.equal(calls.length, 1);
  assert.equal(manager.listAlarms().length, 2);
  assert.equal(calls[0], '今天天气真好呀');
});

test('chat-dispatch：含闹钟意图但本地未解析时，才可选调用 AI 回退；普通聊天不调用提取器', async (t) => {
  const dataDir = tmpDir(t);
  const fixedNow = makeNow(2026, 12, 15, 10, 0, 0);
  const manager = createAlarmManager({ dataDir, now: () => fixedNow });
  let aiCalls = 0;
  let chatCalls = 0;
  const chatService = {
    sendMessage: () => {
      chatCalls += 1;
      return { ok: true, reply: '普通回复', meta: { engine: 'ai' } };
    },
  };
  const extractor = async (text) => {
    aiCalls += 1;
    if (text.includes('交报告')) {
      return { title: '交报告', triggerAt: fixedNow.getTime() + 3600000, kind: 'absolute' };
    }
    return null;
  };
  const deps = { chatService, alarmManager: manager, alarmAiExtractor: extractor, now: () => fixedNow };

  // 本地可直接解析的句子不走 AI
  const r1 = await dispatchChatMessage(deps, '25分钟后提醒我喝水');
  assert.equal(r1.meta.engine, 'alarm-local');
  assert.equal(aiCalls, 0);

  // 有意图但本地解析失败 → 调用一次 AI 回退并创建
  const r2 = await dispatchChatMessage(deps, '提醒我明儿晌午交报告');
  assert.equal(aiCalls, 1);
  assert.equal(r2.meta.engine, 'alarm-ai');
  assert.equal(r2.ok, true);
  assert.equal(chatCalls, 0, 'AI 提到闹钟后不应再调普通聊天');
  const created = manager.listAlarms().find((a) => a.title === '交报告');
  assert.ok(created);

  // 有意图但 AI 也提取失败 → 继续普通聊天，不创建
  const r3 = await dispatchChatMessage(deps, '提醒我为什么要学习');
  assert.equal(aiCalls, 2);
  assert.equal(r3.reply, '普通回复');
  assert.equal(chatCalls, 1);

  // 普通聊天（无意图、无时间）→ 提取器不调用
  const r4 = await dispatchChatMessage(deps, '今天天气真好呀');
  assert.equal(aiCalls, 2);
  assert.equal(r4.reply, '普通回复');
  assert.equal(chatCalls, 2);
});

test('闹钟解析器契约可用（直接调用导出函数）', () => {
  const now = makeNow(2026, 12, 15, 10, 0, 0);
  const p = alarmParser.parseAlarmText('2个半小时后开会', now);
  assert.ok(p);
  assert.equal(p.kind, 'relative');
  assert.equal(p.triggerAt, now.getTime() + 150 * 60000);
  assert.equal(p.title, '开会');
  assert.equal(alarmParser.parseAlarmText('今天天气真好', now), null);
  assert.equal(typeof alarmParser.buildAlarmReply, 'function');
  assert.equal(typeof alarmParser.createAlarmAiExtractor, 'function');
});

// ---------------------------------------------------------------- 3. 主流程：到点 remind + 收到啦恢复

function createFlowEnv(t, initialStudyMode) {
  const dataDir = tmpDir(t);
  let clock = makeNow(2026, 12, 15, 10, 0, 0).getTime();
  let studyMode = !!initialStudyMode;
  const log = { petStates: [], showPet: 0, events: [] };
  const fakeWc = {
    isLoading: () => false,
    send: (channel, payload) => log.events.push({ channel, payload }),
  };
  const manager = createAlarmManager({
    dataDir,
    now: () => clock,
    getRendererWebContents: () => fakeWc,
    setPetState: (s) => log.petStates.push(s),
    showPet: () => {
      log.showPet += 1;
    },
    getStudyMode: () => studyMode,
  });
  return {
    dataDir,
    manager,
    log,
    getClock: () => clock,
    setClock: (v) => {
      clock = v;
    },
    advance: (ms) => {
      clock += ms;
    },
    setStudyMode: (v) => {
      studyMode = !!v;
    },
  };
}

test('全链路：到点切 remind + 显示桌宠 + 广播 ring 事件；点「收到啦」才恢复（普通 idle / 学习 focus）', (t) => {
  const env = createFlowEnv(t, false);
  const { manager, log } = env;
  const created = manager.addAlarm({ title: '喝水', triggerAt: env.getClock() + 10000, sourceText: '10秒后提醒我喝水' });
  assert.equal(created.ok, true);

  // 未到点不响
  env.advance(5000);
  let tick = manager.tick();
  assert.equal(tick.triggered.length, 0);
  assert.equal(log.petStates.length, 0);

  // 到点
  env.advance(5000);
  tick = manager.tick();
  assert.equal(tick.triggered.length, 1);
  assert.equal(log.showPet, 1, '到点应自动显示并置前桌宠');
  assert.ok(log.petStates.includes('remind'), '到点应切换 remind 态');
  const ringEvent = log.events.find((e) => e.channel === ALARM_IPC_CHANNELS.event && e.payload.type === 'ring');
  assert.ok(ringEvent, '应广播 ring 事件给渲染层弹常驻气泡');
  assert.equal(ringEvent.payload.alarms.length, 1);
  assert.equal(ringEvent.payload.alarms[0].title, '喝水');
  assert.equal(ringEvent.payload.alarmSound, true);

  // 重复 tick 不重复响
  const again = manager.tick();
  assert.equal(again.triggered.length, 0);

  // 点「收到啦」：无学习模式 → idle
  const ack = manager.acknowledgeAlarm(created.alarm.id);
  assert.equal(ack.ok, true);
  assert.equal(ack.restoredState, 'idle');
  assert.deepEqual(ack.remainingRinging, []);
  assert.equal(log.petStates[log.petStates.length - 1], 'idle');
  const syncEvent = log.events.filter((e) => e.payload.type === 'sync').pop();
  assert.ok(syncEvent);
  assert.deepEqual(syncEvent.payload.alarms, []);
  assert.equal(manager.getRinging().length, 0);

  // 磁盘状态为 acknowledged
  const saved = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'alarms.json'), 'utf8'));
  assert.equal(saved[0].status, 'acknowledged');
});

test('学习模式开启：点「收到啦」后恢复 focus；多条同时到点需逐条确认', (t) => {
  const env = createFlowEnv(t, true);
  const { manager, log } = env;
  const a1 = manager.addAlarm({ title: '背单词', triggerAt: env.getClock() + 1000 });
  const a2 = manager.addAlarm({ title: '交报告', triggerAt: env.getClock() + 2000 });
  env.advance(3000);
  const tick = manager.tick();
  assert.equal(tick.triggered.length, 2, '两条同时到点');
  assert.equal(manager.getRinging().length, 2);

  const acks = log.petStates.slice();
  const first = manager.acknowledgeAlarm(a1.alarm.id);
  assert.equal(first.ok, true);
  assert.equal(first.remainingRinging.length, 1, '还有一条响铃中');
  assert.equal(first.restoredState, null);
  assert.equal(first.petState, 'remind');
  assert.deepEqual(log.petStates, acks, '仍有响铃时不应改动桌宠状态');

  const second = manager.acknowledgeAlarm(a2.alarm.id);
  assert.equal(second.ok, true);
  assert.equal(second.remainingRinging.length, 0);
  assert.equal(second.restoredState, 'focus', '学习模式开着应回 focus');
  assert.equal(log.petStates[log.petStates.length - 1], 'focus');
});

test('重启不丢：新实例加载 pending 且到点触发；关闭期间 24h 内错过的 pending 启动即补响', (t) => {
  const dataDir = tmpDir(t);
  let clock = makeNow(2026, 12, 15, 10, 0, 0).getTime();
  const m1 = createAlarmManager({ dataDir, now: () => clock });
  const future = m1.addAlarm({ title: '开会', triggerAt: clock + 2 * 3600000 });
  const missed = m1.addAlarm({ title: '喝水', triggerAt: clock + 3600000 });
  assert.equal(future.ok && missed.ok, true);

  // 模拟关闭 1 小时后重启（错过 1 小时，< 24h）
  clock += 3600000;
  const states = [];
  const events = [];
  const m2 = createAlarmManager({
    dataDir,
    now: () => clock,
    setPetState: (s) => states.push(s),
    showPet: () => {},
    getStudyMode: () => false,
    getRendererWebContents: () => ({ isLoading: () => false, send: (ch, p) => events.push(p) }),
  });
  const started = m2.start();
  try {
    assert.equal(started.ok, true);
    const ringing = m2.getRinging();
    assert.equal(ringing.length, 1, '错过的「喝水」应启动即补响');
    assert.equal(ringing[0].title, '喝水');
    assert.equal(m2.getPending().length, 1);
    assert.equal(m2.getPending()[0].title, '开会');
    assert.ok(states.includes('remind'));
    const ring = events.find((p) => p.type === 'ring');
    assert.ok(ring && ring.alarms.length === 1 && ring.alarms[0].title === '喝水');

    // 再前进到「开会」时间 → 触发
    clock += 3600000;
    const res = m2.tick();
    assert.equal(res.triggered.length, 1);
    assert.equal(res.triggered[0].title, '开会');
    assert.equal(m2.getRinging().length, 2, '未确认的补响闹钟仍在 ringing');
  } finally {
    m2.stop();
    m2.dispose();
  }
});

// ---------------------------------------------------------------- 4. IPC 与预加载接线

test('主进程 alarm:* IPC：授权校验、get-state / ack 返回正确', async (t) => {
  const dataDir = tmpDir(t);
  const now = makeNow(2026, 12, 15, 10, 0, 0).getTime();
  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  const mainFrame = { id: 'main' };
  const wc = { isDestroyed: () => false, mainFrame };
  const win = { isDestroyed: () => false, webContents: wc };
  const states = [];
  let clock = now;
  const manager = createAlarmManager({
    dataDir,
    ipcMain,
    getWindow: () => win,
    now: () => clock,
    setPetState: (s) => states.push(s),
    getStudyMode: () => false,
  });
  try {
    assert.ok(handlers.has(ALARM_IPC_CHANNELS.getState));
    assert.ok(handlers.has(ALARM_IPC_CHANNELS.ack));
    const authEvent = { sender: wc, senderFrame: mainFrame };
    const bad = await handlers.get(ALARM_IPC_CHANNELS.getState)({ sender: {}, senderFrame: {} });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'unauthorized');

    const a = manager.addAlarm({ title: '喝水', triggerAt: now + 1000 });
    clock += 2000;
    manager.tick();
    const st = await handlers.get(ALARM_IPC_CHANNELS.getState)(authEvent);
    assert.equal(st.ok, true);
    assert.equal(st.alarms.length, 1);
    assert.equal(st.alarms[0].title, '喝水');
    assert.equal(st.alarmSound, true);

    const ack = await handlers.get(ALARM_IPC_CHANNELS.ack)(authEvent, a.alarm.id);
    assert.equal(ack.ok, true);
    assert.equal(ack.remainingRinging.length, 0);
    assert.equal(ack.restoredState, 'idle');
  } finally {
    manager.dispose();
  }
  assert.equal(handlers.size, 0, 'dispose 应注销闹钟 IPC');
});

// ---------------------------------------------------------------- 5. 设置窗口接入

test('设置窗口：展示待响闹钟、切换提示音持久化、取消待响闹钟', async (t) => {
  const dataDir = tmpDir(t);
  const settingsStore = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  settingsStore.loadSettings();
  let clock = makeNow(2026, 12, 15, 10, 0, 0).getTime();
  const manager = createAlarmManager({ dataDir, settingsStore, now: () => clock });
  const created = manager.addAlarm({ title: '喝水', triggerAt: clock + 60000, sourceText: '1分钟后提醒我喝水' });
  manager.addAlarm({ title: '开会', triggerAt: clock + 120000 });

  const registered = new Map();
  const wins = [];
  function FakeWindow() {
    const mainFrame = { id: 'settings-main' };
    this.webContents = {
      isDestroyed: () => false,
      mainFrame,
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => 'hakimi://pet/renderer/settings/index.html',
    };
    this.once = () => {};
    this.on = () => {};
    this.loadURL = () => Promise.resolve();
    this.isDestroyed = () => false;
    this.show = () => {};
    this.focus = () => {};
    this.close = () => {};
    this.getBounds = () => ({ x: 0, y: 0, width: 480, height: 600 });
    this.getTitle = () => 'Hakimi 桌宠 · 基础设置';
    wins.push(this);
  }
  const electron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: FakeWindow,
  };
  const controller = settingsWindowMod.createSettingsWindowController({
    electron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: {
      getState: () => ({ alwaysOnTop: true, studyMode: false }),
      getScale: () => 0.75,
      updateUserSettings: () => ({ ok: true, persisted: true }),
      setScale: (s) => ({ ok: true, persisted: true, scale: s }),
    },
    settingsStore,
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
    alarmManager: manager,
  });
  try {
    controller.open();
    const win = wins[wins.length - 1];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const invoke = (channel, payload) => {
      const fn = registered.get(channel);
      assert.equal(typeof fn, 'function', `缺少设置 IPC ${channel}`);
      return fn(event, payload);
    };

    const initial = await invoke('settings:get-state');
    assert.equal(initial.ok, true);
    assert.equal(initial.alarms.items.length, 2);
    assert.equal(initial.alarms.items[0].title, '喝水');
    assert.equal(initial.alarms.items[0].status, 'pending');
    assert.equal(initial.alarms.alarmSound, true);

    // 关闭提示音
    const off = await invoke('settings:update', { alarmSound: false });
    assert.equal(off.ok, true);
    assert.equal(off.result.alarmSound, false);
    assert.equal(off.state.alarms.alarmSound, false);
    assert.equal(settingsStore.getAlarmSound(), false);
    assert.equal(manager.getAlarmSound(), false);

    // 打开提示音
    const on = await invoke('settings:update', { alarmSound: true });
    assert.equal(on.ok, true);
    assert.equal(on.state.alarms.alarmSound, true);

    // 取消第一条
    const cancelled = await invoke('settings:alarm-cancel', { id: created.alarm.id });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.removed, true);
    assert.equal(cancelled.state.alarms.items.length, 1);
    assert.equal(cancelled.state.alarms.items[0].title, '开会');
    assert.equal(manager.listAlarms().length, 1);

    // 取消不存在的
    const missing = await invoke('settings:alarm-cancel', { id: 'no-such-id' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'not-found');

    // 非法 patch
    const invalid = await invoke('settings:update', {});
    assert.equal(invalid.ok, false);
  } finally {
    controller.dispose();
    manager.dispose();
  }
});

// ---------------------------------------------------------------- 6. 渲染层与静态验收

test('渲染层浮层：index.html 声明 data-ui-interactive 常驻提醒卡片，alarm-ui 提供收到啦与 WebAudio 风铃', () => {
  const html = read('src/renderer/index.html');
  assert.match(html, /id="alarm-banner"[^>]*data-ui-interactive/);
  assert.match(html, /id="alarm-list"/);
  assert.ok(html.includes('js/alarm-ui.js'), '应加载闹钟浮层脚本');
  assert.ok(
    html.indexOf('js/alarm-ui.js') < html.indexOf('js/app.js'),
    'alarm-ui.js 应在 app.js 之前加载'
  );

  const ui = read('src/renderer/js/alarm-ui.js');
  assert.ok(ui.includes('收到啦'), '按钮文案应为「收到啦」');
  assert.ok(ui.includes('acknowledgeAlarm'), '点击后应调用主进程确认接口');
  assert.ok(ui.includes('AudioContext') && ui.includes('createOscillator'), '应用纯 Web Audio 合成提示音');
  assert.ok(ui.includes('onAlarmEvent'), '应订阅主进程闹钟事件');
  assert.ok(!/setInterval|autoHide|setTimeout\([^)]*hidden\s*=\s*true/.test(ui), '提醒气泡不得自动消失');

  const css = read('src/renderer/styles/chat.css');
  assert.ok(css.includes('.alarm-layer') && css.includes('.alarm-banner'), '应包含闹钟浮层样式');
  assert.ok(css.includes('.alarm-ack-btn'), '应包含收到啦按钮样式');
  assert.match(css, /\.alarm-layer\s*\{[^}]*pointer-events:\s*none/);
  assert.match(css, /\.alarm-banner\s*\{[^}]*pointer-events|\[data-ui-interactive\]\s*\{[^}]*pointer-events:\s*auto/);

  const app = read('src/renderer/js/app.js');
  assert.ok(app.includes('HakimiAlarmUI'), 'app.js 应装配闹钟浮层模块');

  // 纯逻辑单测
  assert.equal(alarmUI.formatClock(new Date(2026, 11, 15, 8, 5, 0).getTime()), '08:05');
  assert.equal(
    alarmUI.formatTrigger(
      new Date(2026, 11, 16, 9, 30, 0).getTime(),
      new Date(2026, 11, 15, 8, 0, 0)
    ),
    '12月16日 09:30'
  );
  assert.equal(alarmUI.formatTrigger('bad', new Date(2026, 11, 15)), '--:--');
  assert.equal(alarmUI.playChime({}), false, '无 AudioContext 时安全返回 false');
  let started = 0;
  const fakeCtx = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createOscillator: () => ({
      type: '',
      frequency: { setValueAtTime: () => {} },
      connect: () => {},
      start: () => {
        started += 1;
      },
      stop: () => {},
    }),
    createGain: () => ({
      gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      connect: () => {},
    }),
    close: () => {},
  };
  const fakeWin = {
    AudioContext: function FakeAudioContext() {
      return fakeCtx;
    },
  };
  assert.equal(alarmUI.playChime(fakeWin), true);
  assert.equal(started, 3, '应合成三音柔和风铃');
});

test('预加载与设置页：闹钟通道、管理卡片控件与脚本接线齐全', () => {
  const preload = read('src/preload/preload.js');
  for (const needle of ["'alarm:get-state'", "'alarm:ack'", "'alarm:event'", 'getAlarmState(', 'acknowledgeAlarm(', 'onAlarmEvent(']) {
    assert.ok(preload.includes(needle), `preload 缺少 ${needle}`);
  }
  const settingsPreload = read('src/preload/settings-preload.js');
  assert.ok(settingsPreload.includes('settings:alarm-cancel'));
  assert.ok(settingsPreload.includes('alarmCancel('));

  const settingsHtml = read('src/renderer/settings/index.html');
  for (const needle of ['id="card-alarm"', 'id="toggle-alarm-sound"', 'id="alarm-manage-list"', 'id="alarm-empty"', 'id="alarm-test-btn"', 'id="alarm-status"', '口语闹钟']) {
    assert.ok(settingsHtml.includes(needle), `设置页缺少 ${needle}`);
  }
  const settingsJs = read('src/renderer/settings/settings.js');
  for (const needle of ['alarmCancel(', 'AudioContext', 'handleAlarmSoundToggle', 'handleAlarmListClick', 'playAlarmTestChime', 'formatAlarmClock']) {
    assert.ok(settingsJs.includes(needle), `设置页脚本缺少 ${needle}`);
  }
  const settingsCss = read('src/renderer/settings/settings.css');
  assert.ok(settingsCss.includes('.alarm-manage-item'));
  assert.ok(settingsCss.includes('.alarm-manage-list'));

  const chatWindowSrc = read('src/main/chat-window.js');
  assert.ok(chatWindowSrc.includes('alarmManager'), '对话窗应透传 alarmManager');
  const ipcSrc = read('src/main/ipc.js');
  assert.ok(ipcSrc.includes('alarmManager'), 'pet:send-chat 入口应透传 alarmManager');
  const mainSrc = read('src/main/main.js');
  assert.ok(mainSrc.includes('createAlarmManager') && mainSrc.includes('alarmManager.start()'));
  assert.ok(mainSrc.includes('alarmAiExtractor'));
});
