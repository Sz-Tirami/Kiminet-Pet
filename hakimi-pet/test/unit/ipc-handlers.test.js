'use strict';

/* 单元测试：src/main/ipc.js（契约 §4 IPC 契约 / §7 Bootstrap） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { CHANNELS } = require('../../src/shared/ipc.js');
const { registerIpcHandlers, buildBootstrap } = require('../../src/main/ipc.js');

const APP_ROOT = path.resolve(__dirname, '../..');
const REAL_DEFAULTS = require(path.join(APP_ROOT, 'config', 'default-settings.json'));

const ALL_CHANNELS = Object.values(CHANNELS);
// R→M invoke 通道（set-state / ping 是 M→R send，不属于 ipcMain.handle）
const INVOKE_CHANNELS = ALL_CHANNELS.filter((ch) => ch !== CHANNELS.setState && ch !== CHANNELS.ping);

function captureWarns(fn) {
  const orig = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  try {
    const result = fn();
    return { result, warns };
  } finally {
    console.warn = orig;
  }
}

function makeEnv(overrides = {}) {
  const mainFrame = { id: 'main-frame' };
  const wc = { isDestroyed: () => false, mainFrame };
  const win = { isDestroyed: () => false, webContents: wc };
  const calls = { setIgnoreMouse: [], startDrag: 0, endDrag: 0, reportState: [], quitSafely: 0, loadSkins: 0 };
  const skinMap = {};
  for (const s of ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']) skinMap[s] = null;
  const settings = JSON.parse(JSON.stringify(REAL_DEFAULTS));
  const windowManager = {
    getWindow: () => win,
    setIgnoreMouse: (v) => {
      calls.setIgnoreMouse.push(v);
      return { ignore: !!v, changed: true };
    },
    startDrag: () => {
      calls.startDrag += 1;
      return { x: 10.6, y: 20.4 };
    },
    endDrag: () => {
      calls.endDrag += 1;
      return { x: 30.2, y: 40.8 };
    },
    reportState: (s) => {
      calls.reportState.push(s);
      return s === 'praise' ? 'praise' : 'idle';
    },
    quitSafely: () => {
      calls.quitSafely += 1;
    },
    getCurrentState: () => 'idle',
    isDev: false,
    isSelfTest: true,
    ...overrides.windowManager,
  };
  const settingsStore = {
    getSettings: () => JSON.parse(JSON.stringify(settings)),
    paths: { dataDir: 'X:\\tmp\\data' },
    ...overrides.settingsStore,
  };
  const skinLoader = {
    loadSkins: () => {
      calls.loadSkins += 1;
      return { skins: { ...skinMap }, skinDir: 'X:\\tmp\\skins', ignored: [], overridden: [], warnings: [] };
    },
    getSkinDir: () => 'X:\\tmp\\skins',
    ...overrides.skinLoader,
  };
  const app = { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0', ...overrides.app };
  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  const env = { ipcMain, windowManager, settingsStore, skinLoader, app, isDev: false, isSelfTest: true, ...overrides.env };
  const handle = registerIpcHandlers(env);
  return {
    env,
    calls,
    handlers,
    wc,
    mainFrame,
    win,
    handle,
    authEvent: { sender: wc, senderFrame: mainFrame },
    invoke: (channel, ...args) => handlers.get(channel)({ sender: wc, senderFrame: mainFrame }, ...args),
  };
}

function bareBootstrapDeps(overrides = {}) {
  return {
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    windowManager: { isDev: false, isSelfTest: true },
    settingsStore: { getSettings: () => JSON.parse(JSON.stringify(REAL_DEFAULTS)), paths: { dataDir: 'X:\\data' } },
    skinLoader: {
      loadSkins: () => ({ skins: { idle: null, chatting: null, focus: null, praise: null, hiss: null, remind: null }, skinDir: 'X:\\skins' }),
      getSkinDir: () => 'X:\\skins',
    },
    isDev: false,
    isSelfTest: true,
    ...overrides,
  };
}

test('registerIpcHandlers：注册全部 14 个 invoke 通道（16 通道中 2 个为 M→R send），dispose 清理', () => {
  const { handlers, handle } = makeEnv();
  assert.equal(ALL_CHANNELS.length, 16, 'CHANNELS 应有 16 个通道（14 个 invoke + 2 个 M→R send）');
  assert.deepEqual([...handlers.keys()].sort(), [...INVOKE_CHANNELS].sort());
  assert.deepEqual(handle.channels.slice().sort(), [...INVOKE_CHANNELS].sort());
  handle.dispose();
  assert.equal(handlers.size, 0);
  // 重复注册/释放安全
  const env = {
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), removeHandler: (ch) => handlers.delete(ch) },
    windowManager: { getWindow: () => null },
    settingsStore: { getSettings: () => REAL_DEFAULTS, paths: {} },
    skinLoader: { loadSkins: () => ({}), getSkinDir: () => '' },
    app: {},
  };
  const h1 = registerIpcHandlers(env);
  const h2 = registerIpcHandlers(env);
  assert.equal(h1.channels.length, INVOKE_CHANNELS.length);
  assert.equal(h2.channels.length, INVOKE_CHANNELS.length);
  assert.equal(handlers.size, INVOKE_CHANNELS.length);
});

test('registerIpcHandlers：缺少必需依赖抛 TypeError', () => {
  const base = {
    ipcMain: { handle() {}, removeHandler() {} },
    windowManager: { getWindow: () => null },
    settingsStore: { getSettings: () => REAL_DEFAULTS, paths: {} },
    skinLoader: { loadSkins: () => ({}), getSkinDir: () => '' },
  };
  assert.throws(() => registerIpcHandlers({ ...base, ipcMain: null }), TypeError);
  assert.throws(() => registerIpcHandlers({ ...base, windowManager: null }), TypeError);
  assert.throws(() => registerIpcHandlers({ ...base, settingsStore: null }), TypeError);
  assert.throws(() => registerIpcHandlers({ ...base, skinLoader: null }), TypeError);
});

test('所有通道强制校验 sender：非本窗口/子 frame 一律 unauthorized', async () => {
  const { handlers, wc, mainFrame } = makeEnv();
  const otherWc = { isDestroyed: () => false, mainFrame };
  const subFrame = { id: 'sub-frame' };
  for (const [channel, fn] of handlers) {
    const r1 = await fn({ sender: otherWc, senderFrame: mainFrame }, 'x');
    assert.deepEqual(r1, { ok: false, error: 'unauthorized' }, `${channel} 非本窗口`);
    const r2 = await fn({ sender: wc, senderFrame: subFrame }, 'x');
    assert.deepEqual(r2, { ok: false, error: 'unauthorized' }, `${channel} 子 frame`);
    const r3 = await fn(null, 'x');
    assert.deepEqual(r3, { ok: false, error: 'unauthorized' }, `${channel} 空 event`);
  }
});

test('未授权请求不产生副作用（不移动窗口、不保存、不退出、不切穿透）', async () => {
  const { handlers, calls, wc } = makeEnv();
  const otherWc = { isDestroyed: () => false, mainFrame: { id: 'main-frame' } };
  const badEvent = { sender: otherWc, senderFrame: { id: 'main-frame' } };
  for (const ch of INVOKE_CHANNELS) {
    await handlers.get(ch)(badEvent, true);
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls.setIgnoreMouse, []);
  assert.equal(calls.startDrag, 0);
  assert.equal(calls.endDrag, 0);
  assert.deepEqual(calls.reportState, []);
  assert.equal(calls.quitSafely, 0);
});

test('pet:bootstrap → 契约 §7 结构、默认配置/皮肤/状态/flags 正确', async () => {
  const { invoke, calls } = makeEnv();
  const b = await invoke(CHANNELS.bootstrap);
  assert.equal(calls.loadSkins, 1, 'bootstrap 应重新扫描皮肤');
  assert.deepEqual(Object.keys(b).sort(), ['app', 'dataDir', 'labels', 'settings', 'skinDir', 'skins', 'state', 'states'].sort());
  assert.deepEqual(b.app, { name: 'Hakimi 桌宠', version: '0.1.0', platform: process.platform, isDev: false, isSelfTest: true });
  assert.deepEqual(b.states, ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']);
  assert.equal(b.state, 'idle');
  assert.deepEqual(b.labels, { idle: '待机', chatting: '思考回话', focus: '监督专注', praise: '开心夸夸', hiss: '炸毛哈气', remind: '闹钟提醒' });
  assert.deepEqual(b.settings, REAL_DEFAULTS);
  assert.deepEqual(b.skins, { idle: null, chatting: null, focus: null, praise: null, hiss: null, remind: null });
  assert.equal(b.skinDir, 'X:\\tmp\\skins');
  assert.equal(b.dataDir, 'X:\\tmp\\data');
});

test('pet:bootstrap：非法 defaultState 归一化为 idle；皮肤映射與 isDev 标记透传', async () => {
  const settings = JSON.parse(JSON.stringify(REAL_DEFAULTS));
  settings.pet.defaultState = 'bogus';
  const skins = { idle: { url: 'hakimi://pet/skin/idle.png', filename: 'idle.png', ext: 'png', mime: 'image/png', source: 'external' }, chatting: null, focus: null, praise: null, hiss: null, remind: null };
  const { invoke } = makeEnv({
    settingsStore: { getSettings: () => settings, paths: { dataDir: 'X:\\d' } },
    skinLoader: { loadSkins: () => ({ skins, skinDir: 'X:\\s' }), getSkinDir: () => 'X:\\s' },
    env: { isDev: true, isSelfTest: true },
  });
  const b = await invoke(CHANNELS.bootstrap);
  assert.equal(b.state, 'idle');
  assert.equal(b.app.isDev, true);
  assert.equal(b.app.isSelfTest, true);
  assert.equal(b.skins.idle.filename, 'idle.png');
});

test('buildBootstrap：app 缺失时回落名称/版本；flags 缺省时取 windowManager 标记', () => {
  const b1 = buildBootstrap({
    app: {},
    windowManager: { isDev: true, isSelfTest: false },
    settingsStore: { getSettings: () => REAL_DEFAULTS, paths: { dataDir: 'D' } },
    skinLoader: { loadSkins: () => ({ skins: {} }), getSkinDir: () => 'S' },
  });
  assert.equal(b1.app.name, 'Kiminet Pet');
  assert.equal(b1.app.version, '0.0.0');
  assert.equal(b1.app.isDev, true);
  assert.equal(b1.app.isSelfTest, false);
  assert.equal(b1.config, undefined);

  const b2 = buildBootstrap(bareBootstrapDeps({ isDev: true, isSelfTest: false }));
  assert.equal(b2.app.isDev, true);
  assert.equal(b2.app.isSelfTest, false);
  assert.equal(b2.skinDir, 'X:\\skins');
  assert.equal(b2.dataDir, 'X:\\data');
});

test('pet:set-ignore-mouse：布尔透传、非布尔按 true、返回 {ok,ignore,changed}', async () => {
  const { invoke, calls } = makeEnv();
  let r = await invoke(CHANNELS.setIgnoreMouse, false);
  assert.deepEqual(r, { ok: true, ignore: false, changed: true });
  r = await invoke(CHANNELS.setIgnoreMouse, true);
  assert.deepEqual(r, { ok: true, ignore: true, changed: true });
  assert.deepEqual(calls.setIgnoreMouse, [false, true]);

  for (const bad of [undefined, null, 'false', 0, 1, {}, []]) {
    calls.setIgnoreMouse.length = 0;
    r = await invoke(CHANNELS.setIgnoreMouse, bad);
    assert.equal(r.ok, true, JSON.stringify(bad));
    assert.equal(r.ignore, true, `非布尔 ${JSON.stringify(bad)} 应按 true 处理`);
    assert.deepEqual(calls.setIgnoreMouse, [true], `非布尔 ${JSON.stringify(bad)} 传给 windowManager 的应为 true`);
  }
});

test('pet:drag-begin / pet:drag-end：返回取整坐标并委托 windowManager', async () => {
  const { invoke, calls } = makeEnv();
  let r = await invoke(CHANNELS.dragBegin);
  assert.deepEqual(r, { ok: true, position: { x: 11, y: 20 } });
  r = await invoke(CHANNELS.dragEnd);
  assert.deepEqual(r, { ok: true, position: { x: 30, y: 41 } });
  assert.equal(calls.startDrag, 1);
  assert.equal(calls.endDrag, 1);
});

test('pet:report-state：透传并返回归一化状态', async () => {
  const { invoke, calls } = makeEnv();
  let r = await invoke(CHANNELS.reportState, 'praise');
  assert.deepEqual(r, { ok: true, state: 'praise' });
  r = await invoke(CHANNELS.reportState, 'bogus');
  assert.deepEqual(r, { ok: true, state: 'idle' });
  r = await invoke(CHANNELS.reportState, undefined);
  assert.deepEqual(r, { ok: true, state: 'idle' });
  assert.deepEqual(calls.reportState, ['praise', 'bogus', undefined]);
});

test('pet:reload-skins：返回最新 skins 与 skinDir', async () => {
  const skins = { idle: { url: 'hakimi://pet/skin/idle.png', filename: 'idle.png', ext: 'png', mime: 'image/png', source: 'external' }, chatting: null, focus: null, praise: null, hiss: null, remind: null };
  let loadCount = 0;
  const { invoke, calls } = makeEnv({
    skinLoader: {
      loadSkins: () => {
        loadCount += 1;
        return { skins, skinDir: 'Y:\\skins' };
      },
      getSkinDir: () => 'Y:\\skins',
    },
  });
  const r = await invoke(CHANNELS.reloadSkins);
  assert.deepEqual(r, { ok: true, skins, skinDir: 'Y:\\skins' });
  assert.equal(loadCount, 1);
});

test('pet:quit：立即返回 {ok:true}，随后异步保存并退出（quitSafely）', async () => {
  const { invoke, calls } = makeEnv();
  const r = await invoke(CHANNELS.quit);
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.quitSafely, 0, '返回前不应阻塞执行 quitSafely');
  await new Promise((res) => setTimeout(res, 40));
  assert.equal(calls.quitSafely, 1);
});

test('handler 内部异常：返回 {ok:false,error} 并 warn，不让异常穿透', async () => {
  const { invoke } = makeEnv({
    windowManager: {
      startDrag: () => {
        throw new Error('boom-start');
      },
    },
  });
  // 异步 handler 的 console.warn 发生在 await 之后，需在等待期间保持拦截
  const orig = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  let r;
  try {
    r = await invoke(CHANNELS.dragBegin);
  } finally {
    console.warn = orig;
  }
  assert.deepEqual(r, { ok: false, error: 'boom-start' });
  assert.ok(warns.some((w) => w.includes('pet:drag-begin') && w.includes('boom-start')), warns.join('|'));
});

test('Task 1.2 通道：get-user-settings / update-user-settings / send-chat / focus-window', async () => {
  const updates = [];
  const chatPayloads = [];
  let focusCalls = 0;
  const petControls = {
    getState: () => ({ alwaysOnTop: false, studyMode: true, visible: true, currentState: 'focus' }),
    updateUserSettings: async (patch) => {
      updates.push(patch);
      return { ok: true, persisted: true, userSettings: { alwaysOnTop: true, studyMode: false } };
    },
  };
  const chatService = {
    sendMessage: async (payload) => {
      chatPayloads.push(payload);
      return { ok: true, reply: '哼，才不是特意回你呢', meta: { engine: 'local-mock' } };
    },
  };
  const { invoke } = makeEnv({
    windowManager: {
      focusWindow: () => {
        focusCalls += 1;
        return true;
      },
    },
    env: { petControls, chatService },
  });

  assert.deepEqual(await invoke(CHANNELS.getUserSettings), {
    ok: true,
    userSettings: { alwaysOnTop: false, studyMode: true },
  });
  assert.deepEqual(await invoke(CHANNELS.updateUserSettings, { alwaysOnTop: true }), {
    ok: true,
    persisted: true,
    userSettings: { alwaysOnTop: true, studyMode: false },
  });
  assert.deepEqual(updates, [{ alwaysOnTop: true }]);
  assert.deepEqual(await invoke(CHANNELS.sendChat, { text: '你好' }), {
    ok: true,
    reply: '哼，才不是特意回你呢',
    meta: { engine: 'local-mock' },
  });
  assert.deepEqual(chatPayloads, [{ text: '你好' }]);
  assert.deepEqual(await invoke(CHANNELS.focusWindow), { ok: true, focused: true });
  assert.equal(focusCalls, 1);

  // 依赖缺失时的安全兜底（不抛异常）
  const bare = makeEnv();
  assert.deepEqual(await bare.invoke(CHANNELS.updateUserSettings, { studyMode: true }), {
    ok: false,
    error: 'unavailable',
  });
  assert.deepEqual(await bare.invoke(CHANNELS.focusWindow), { ok: true, focused: false });
  const settings = await bare.invoke(CHANNELS.getUserSettings);
  assert.equal(settings.ok, true);
  assert.equal(settings.userSettings.alwaysOnTop, true);
  assert.equal(settings.userSettings.studyMode, false);
  const chat = await bare.invoke(CHANNELS.sendChat, { text: '你好' });
  assert.equal(chat.ok, true);
  assert.equal(typeof chat.reply, 'string');
  assert.ok(chat.reply.length > 0);
});

test('窗口已销毁时所有通道返回 unauthorized（无窗口即拒绝）', async () => {
  const { handlers } = makeEnv({ windowManager: { getWindow: () => null } });
  for (const [channel, fn] of handlers) {
    const r = await fn({ sender: {}, senderFrame: null }, 'x');
    assert.deepEqual(r, { ok: false, error: 'unauthorized' }, channel);
  }
});
