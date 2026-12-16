'use strict';

/**
 * 单元测试：Task 2.2-polish2 收尾精修单
 *  A. ai-config 多套配置方案（profiles + activeProfileId）：旧版平滑升级 / 新建 / 切换 / 保存改名 / 删除 / 至少保留 1 套 / 原子落盘
 *  B. 设置窗口配置方案 IPC 与设置页控件/精简文案
 *  C. 微信风对话窗自由缩放：边界夹紧 / 缩放期间禁止自动收起 / 松手防抖持久化 / 重启恢复 / 夹紧工作区
 *  D. settings-store 记住 chatWindow 尺寸并与既有设置字段互不覆盖
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const aiConfigMod = require('../../src/main/ai-config.js');
const chatWindowMod = require('../../src/main/chat-window.js');
const settingsStoreMod = require('../../src/main/settings-store.js');
const settingsWindowMod = require('../../src/main/settings-window.js');

const {
  createAiConfigStore,
  normalizeProfilesState,
  normalizeAiConfig,
} = aiConfigMod;
const {
  createChatWindowController,
  buildChatWindowOptions,
  normalizeChatWindowSize,
  computeChatWindowPosition,
  CHAT_WINDOW_MIN_WIDTH,
  CHAT_WINDOW_MIN_HEIGHT,
  CHAT_WINDOW_MAX_WIDTH,
  CHAT_WINDOW_MAX_HEIGHT,
  CHAT_WINDOW_WIDTH,
  CHAT_WINDOW_HEIGHT,
  CHAT_IPC_CHANNELS,
} = chatWindowMod;
const { createSettingsStore } = settingsStoreMod;

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // ignore
    }
  });
  return dir;
}

function readJSON(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ================================================================ A. 多套配置方案存储

test('A1 旧版单配置读取：自动升级为第 1 套方案，getConfig 仍返回扁平配置且不创建文件/不改默认配置', (t) => {
  const realConfig = path.join(APP_ROOT, 'config', 'default-settings.json');
  const before = fs.readFileSync(realConfig, 'utf8');
  const dir = tmpDir(t, 'p2-legacy-');
  writeFile(
    path.join(dir, 'ai-config.json'),
    JSON.stringify({
      version: 1,
      presetId: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'sk-legacy-001',
      chatModel: 'Qwen/Qwen2.5-7B-Instruct',
      reasoningEffort: 'medium',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  );
  const store = createAiConfigStore({ dataDir: dir });
  const cfg = store.getConfig();
  assert.deepEqual(cfg, normalizeAiConfig({
    presetId: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-legacy-001',
    chatModel: 'Qwen/Qwen2.5-7B-Instruct',
    reasoningEffort: 'medium',
  }));
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, 'id'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, 'name'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cfg, 'profiles'), false);

  const st = store.getProfilesState();
  assert.equal(st.profiles.length, 1);
  assert.equal(st.activeProfileId, st.profiles[0].id);
  assert.equal(st.profiles[0].name, '硅基流动（SiliconFlow）');
  assert.equal(st.profiles[0].apiKey, 'sk-legacy-001');
  assert.equal(st.profiles[0].reasoningEffort, 'medium');

  // 缺失文件：不创建文件、默认单方案
  const emptyDir = tmpDir(t, 'p2-empty-');
  const emptyStore = createAiConfigStore({ dataDir: emptyDir });
  const emptyState = emptyStore.getProfilesState();
  assert.equal(emptyState.profiles.length, 1);
  assert.equal(emptyState.activeProfileId, emptyState.profiles[0].id);
  assert.equal(emptyState.profiles[0].presetId, 'deepseek');
  assert.equal(emptyState.profiles[0].name, 'DeepSeek');
  assert.equal(fs.existsSync(path.join(emptyDir, 'ai-config.json')), false);
  assert.equal(fs.readFileSync(realConfig, 'utf8'), before, '默认配置不得被改写');
});

test('A2 新建 / 切换 / 保存改名 / 删除 / 至少保留 1 套 / 重启恢复 / 原子落盘', (t) => {
  const dir = tmpDir(t, 'p2-profiles-');
  const warns = [];
  const store = createAiConfigStore({ dataDir: dir, warn: (m) => warns.push(String(m)) });
  const first = store.getProfilesState();
  const firstId = first.activeProfileId;
  assert.equal(first.profiles.length, 1);

  // 新建第 2 套（中转站 A）并自动切换
  const created = store.createProfile('中转站 A', {
    presetId: 'custom',
    baseUrl: 'https://relay-a.example/v1',
    apiKey: 'sk-relay-a',
    chatModel: 'relay-chat',
    reasoningEffort: 'default',
    visionSeparate: true,
    visionBaseUrl: 'https://vision.example/v1',
    visionApiKey: 'sk-vision',
    visionModel: 'vision-1',
  });
  assert.equal(created.ok, true);
  assert.equal(created.persisted, true);
  assert.equal(created.profile.name, '中转站 A');
  assert.equal(created.profileState.profiles.length, 2);
  const relayId = created.profile.id;
  assert.equal(created.profileState.activeProfileId, relayId);
  assert.equal(store.getConfig().baseUrl, 'https://relay-a.example/v1');
  assert.equal(store.getConfig().apiKey, 'sk-relay-a');
  assert.equal(store.getConfig().visionSeparate, true);
  assert.equal(store.getConfig().reasoningEffort, 'default');

  // 空名称自动生成「方案 N」
  const autoNamed = store.createProfile('', { presetId: 'local', baseUrl: 'http://127.0.0.1:11434/v1', chatModel: 'qwen2.5:7b' });
  assert.equal(autoNamed.ok, true);
  assert.equal(autoNamed.profile.name, '方案 3');
  assert.equal(autoNamed.profileState.profiles.length, 3);

  // 保存当前方案的参数与备注名
  const saved = store.saveConfig({ apiKey: 'sk-local-new', chatModel: 'qwen3:8b', name: '  本地 Ollama  ' });
  assert.equal(saved.ok, true);
  assert.equal(saved.persisted, true);
  assert.equal(saved.config.apiKey, 'sk-local-new');
  assert.equal(saved.config.chatModel, 'qwen3:8b');
  assert.deepEqual(Object.keys(saved).sort(), ['config', 'ok', 'persisted']);
  const afterSave = store.getProfilesState();
  const activeNow = afterSave.profiles.find((p) => p.id === afterSave.activeProfileId);
  assert.equal(activeNow.name, '本地 Ollama');
  assert.equal(activeNow.apiKey, 'sk-local-new');

  // 切换回第 1 套
  const switched = store.switchProfile(firstId);
  assert.equal(switched.ok, true);
  assert.equal(switched.profileState.activeProfileId, firstId);
  assert.equal(store.getConfig().presetId, 'deepseek');
  assert.equal(store.getConfig().apiKey, '');
  assert.equal(store.getProfilesState().profiles.length, 3, '切换不得丢失其他方案');

  // 切换不存在的方案
  const missing = store.switchProfile('not-exist');
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'not-found');
  assert.equal(store.getProfilesState().activeProfileId, firstId);

  // 删除当前启用方案 → 自动切到剩余第 1 套
  const del = store.deleteProfile(firstId);
  assert.equal(del.ok, true);
  assert.equal(del.profileState.profiles.length, 2);
  assert.equal(del.profileState.activeProfileId, relayId);
  assert.equal(store.getConfig().apiKey, 'sk-relay-a');

  // 删除不存在的方案
  const delMissing = store.deleteProfile('nope');
  assert.equal(delMissing.ok, false);
  assert.equal(delMissing.error, 'not-found');

  // 再删一套，剩最后 1 套；最后 1 套禁止删除
  const delRelay = store.deleteProfile(relayId);
  assert.equal(delRelay.ok, true);
  assert.equal(delRelay.profileState.profiles.length, 1);
  const lastId = delRelay.profileState.activeProfileId;
  const deleteLast = store.deleteProfile(lastId);
  assert.equal(deleteLast.ok, false);
  assert.equal(deleteLast.error, 'last-profile');
  assert.equal(store.getProfilesState().profiles.length, 1);

  // 落盘文件结构：profiles + activeProfileId + 顶层扁平字段（兼容旧读取）、无 .tmp、无明文日志
  const configPath = path.join(dir, 'ai-config.json');
  const disk = readJSON(configPath);
  assert.ok(Array.isArray(disk.profiles));
  assert.equal(disk.profiles.length, 1);
  assert.equal(disk.activeProfileId, lastId);
  assert.equal(disk.presetId, disk.profiles[0].presetId);
  assert.equal(disk.apiKey, disk.profiles[0].apiKey);
  assert.equal(disk.version, 1);
  assert.equal(typeof disk.updatedAt, 'string');
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0);
  assert.equal(warns.some((w) => w.includes('sk-')), false, '日志不得出现明文密钥');

  // 模拟重启：新 store 恢复
  const store2 = createAiConfigStore({ dataDir: dir });
  const st2 = store2.getProfilesState();
  assert.equal(st2.profiles.length, 1);
  assert.equal(st2.activeProfileId, lastId);
  assert.equal(st2.profiles[0].name, '本地 Ollama');
  assert.equal(st2.profiles[0].apiKey, 'sk-local-new');
  assert.equal(store2.getConfig().chatModel, 'qwen3:8b');
});

test('A3 normalizeProfilesState 容错：重复/缺失 id 去重、非法 active 回落首套、非法 profiles 回落单套、备注名限长', () => {
  const st = normalizeProfilesState({
    activeProfileId: 'missing',
    profiles: [
      { id: 'dup', name: '  第一套  ', presetId: 'deepseek', apiKey: 'k1' },
      { id: 'dup', name: '', presetId: 'custom', baseUrl: 'https://x.test/v1', apiKey: 'k2' },
      { name: 'x'.repeat(100), presetId: 'local' },
      'not-object',
    ],
  });
  assert.equal(st.profiles.length, 3);
  assert.equal(st.profiles[0].id, 'dup');
  const ids = st.profiles.map((p) => p.id);
  assert.equal(new Set(ids).size, 3, 'id 必须唯一');
  assert.equal(st.profiles[0].name, '第一套');
  assert.equal(st.profiles[1].name, '方案 2');
  assert.equal(st.profiles[2].name.length, aiConfigMod.PROFILE_NAME_MAX_LENGTH);
  assert.equal(st.activeProfileId, ids[0], 'active 非法回落第 1 套');

  const fallback = normalizeProfilesState({ profiles: [], presetId: 'gemini', apiKey: 'kk' });
  assert.equal(fallback.profiles.length, 1);
  assert.equal(fallback.profiles[0].presetId, 'gemini');
  assert.equal(fallback.profiles[0].apiKey, 'kk');
  assert.equal(fallback.activeProfileId, fallback.profiles[0].id);
});

// ================================================================ B. 设置窗口 IPC 与设置页

function createSettingsEnv(t, dataDir) {
  const registered = new Map();
  const wins = [];
  function FakeWindow() {
    const mainFrame = { id: 'settings-main-frame' };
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
    settingsStore: {
      paths: { dataDir },
      getSettings: () => ({ window: { alwaysOnTop: true }, pet: {}, shortcuts: {} }),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
    },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
    aiConfigStore: createAiConfigStore({ dataDir }),
  });
  controller.open();
  const win = wins[wins.length - 1];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return {
    controller,
    async invoke(channel, payload) {
      const fn = registered.get(channel);
      assert.equal(typeof fn, 'function', `缺少设置 IPC 通道 ${channel}`);
      return fn(event, payload);
    },
  };
}

test('B1 设置窗口 IPC：aiProfiles 新建 / 切换 / 删除 / 保存改名，state.ai 返回 profiles 与 activeProfileId', async (t) => {
  const dataDir = tmpDir(t, 'p2-ipc-');
  const env = createSettingsEnv(t, dataDir);
  try {
    const initial = await env.invoke('settings:get-state');
    assert.equal(initial.ok, true);
    assert.ok(Array.isArray(initial.ai.profiles));
    assert.equal(initial.ai.profiles.length, 1);
    assert.equal(initial.ai.activeProfileId, initial.ai.profiles[0].id);
    assert.equal(initial.ai.profiles[0].name, 'DeepSeek');
    const firstId = initial.ai.activeProfileId;

    // 新建方案（基于当前预设/表单配置）
    const created = await env.invoke('settings:ai-profiles', {
      action: 'create',
      name: '',
      config: {
        presetId: 'custom',
        baseUrl: 'https://relay.example/v1',
        apiKey: 'sk-relay-001',
        chatModel: 'relay-model',
        reasoningEffort: 'default',
      },
    });
    assert.equal(created.ok, true);
    assert.equal(created.ai.profiles.length, 2);
    assert.equal(created.ai.profiles[1].name, '方案 2');
    assert.equal(created.ai.config.apiKey, 'sk-relay-001');
    assert.equal(created.ai.activeProfileId, created.ai.profiles[1].id);
    assert.equal(created.config.apiKey, 'sk-relay-001');
    const secondId = created.ai.activeProfileId;

    // 保存当前方案：参数 + 备注名
    const saved = await env.invoke('settings:ai-save', {
      presetId: 'custom',
      baseUrl: 'https://relay.example/v1',
      apiKey: 'sk-relay-002',
      chatModel: 'relay-model-2',
      reasoningEffort: 'medium',
      name: '中转站 A',
    });
    assert.equal(saved.ok, true);
    const activeProfile = saved.ai.profiles.find((p) => p.id === secondId);
    assert.equal(activeProfile.name, '中转站 A');
    assert.equal(activeProfile.apiKey, 'sk-relay-002');
    assert.equal(activeProfile.reasoningEffort, 'medium');
    assert.equal(saved.config.apiKey, 'sk-relay-002');

    // 切回第 1 套
    const switched = await env.invoke('settings:ai-profiles', { action: 'switch', id: firstId });
    assert.equal(switched.ok, true);
    assert.equal(switched.ai.activeProfileId, firstId);
    assert.equal(switched.ai.config.presetId, 'deepseek');
    assert.equal(switched.ai.profiles.length, 2);

    // 删除当前启用方案 → 剩下「中转站 A」成为启用方案
    const deleted = await env.invoke('settings:ai-profiles', { action: 'delete', id: firstId });
    assert.equal(deleted.ok, true);
    assert.equal(deleted.ai.profiles.length, 1);
    assert.equal(deleted.ai.activeProfileId, secondId);
    assert.equal(deleted.ai.config.apiKey, 'sk-relay-002');
    assert.equal(deleted.ai.profiles[0].name, '中转站 A');

    // 删除最后一套 → 拒绝
    const last = await env.invoke('settings:ai-profiles', { action: 'delete', id: secondId });
    assert.equal(last.ok, false);
    assert.equal(last.error, 'last-profile');
    assert.equal(last.ai.profiles.length, 1);

    // 非法 action
    const bad = await env.invoke('settings:ai-profiles', { action: 'bogus' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid-action');

    // 落盘与重启恢复
    const disk = readJSON(path.join(dataDir, 'ai-config.json'));
    assert.equal(disk.profiles.length, 1);
    assert.equal(disk.activeProfileId, secondId);
    assert.equal(disk.profiles[0].name, '中转站 A');

    const env2 = createSettingsEnv(t, dataDir);
    const restarted = await env2.invoke('settings:get-state');
    env2.controller.dispose();
    assert.equal(restarted.ai.profiles.length, 1);
    assert.equal(restarted.ai.profiles[0].name, '中转站 A');
    assert.equal(restarted.ai.config.apiKey, 'sk-relay-002');
  } finally {
    env.controller.dispose();
  }
});

test('B2 设置页配置方案管理控件齐全，已移除 Gemini 3.8 / 4.x 提示文案，preload 暴露 aiProfiles 通道', () => {
  const html = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/settings.js'), 'utf8');
  const css = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/settings.css'), 'utf8');
  const preload = fs.readFileSync(path.join(APP_ROOT, 'src/preload/settings-preload.js'), 'utf8');
  const settingsWindow = fs.readFileSync(path.join(APP_ROOT, 'src/main/settings-window.js'), 'utf8');

  for (const needle of [
    'id="ai-profiles-bar"',
    '配置方案管理',
    'id="ai-profile-select"',
    'id="ai-profile-name"',
    'id="ai-profile-new-btn"',
    'id="ai-profile-save-btn"',
    'id="ai-profile-delete-btn"',
    '新建方案',
    '保存配置',
    '删除方案',
  ]) {
    assert.ok(html.includes(needle), `settings/index.html 缺少：${needle}`);
  }
  assert.ok(html.includes('id="ai-profile-save-btn"'));
  assert.ok(!html.includes('Gemini 3.8'), '不得保留 Gemini 3.8 提示文案');
  assert.ok(!html.includes('4.x'), '不得保留 4.x 思考模型提示文案');
  assert.ok(!html.includes('新款思考模型'), '不得保留旧思考模型说明文案');

  assert.ok(js.includes('bridge.aiProfiles'), 'settings.js 应调用 bridge.aiProfiles');
  assert.ok(js.includes('ai-profile-select'));
  assert.ok(js.includes('ai-profile-name'));
  assert.ok(js.includes('ai-profile-delete-btn'));
  assert.ok(js.includes('action: \'create\''));
  assert.ok(js.includes('action: \'switch\''));
  assert.ok(js.includes('action: \'delete\''));
  assert.ok(js.includes('name: submittedName') || js.includes('name: collectAiProfileName()'));

  assert.ok(css.includes('.ai-profiles'));
  assert.ok(css.includes('.ai-btn-danger'));

  assert.ok(preload.includes('settings:ai-profiles'));
  assert.ok(preload.includes('aiProfiles('));
  assert.ok(settingsWindow.includes("aiProfiles: 'settings:ai-profiles'"));
});

// ================================================================ C. 对话窗自由缩放

test('C1 对话窗可缩放选项与尺寸边界：min 260×300 / max 760×820 / thickFrame 保证无边框透明窗边缘可命中', () => {
  const def = buildChatWindowOptions('C:\\tmp\\chat-preload.js', false);
  assert.equal(def.resizable, true);
  assert.equal(def.thickFrame, true);
  assert.equal(def.minWidth, CHAT_WINDOW_MIN_WIDTH);
  assert.equal(def.minHeight, CHAT_WINDOW_MIN_HEIGHT);
  assert.equal(def.maxWidth, CHAT_WINDOW_MAX_WIDTH);
  assert.equal(def.maxHeight, CHAT_WINDOW_MAX_HEIGHT);
  assert.equal(def.width, 320);
  assert.equal(def.height, 420);

  const sized = buildChatWindowOptions('C:\\tmp\\chat-preload.js', false, { width: 560, height: 700 });
  assert.equal(sized.width, 560);
  assert.equal(sized.height, 700);

  assert.deepEqual(normalizeChatWindowSize(null), { width: CHAT_WINDOW_WIDTH, height: CHAT_WINDOW_HEIGHT });
  assert.deepEqual(normalizeChatWindowSize({ width: 50, height: 99999 }), {
    width: CHAT_WINDOW_MIN_WIDTH,
    height: CHAT_WINDOW_MAX_HEIGHT,
  });
  assert.deepEqual(normalizeChatWindowSize({ width: 99999, height: 50 }), {
    width: CHAT_WINDOW_MAX_WIDTH,
    height: CHAT_WINDOW_MIN_HEIGHT,
  });
  assert.deepEqual(normalizeChatWindowSize({ width: 'x', height: NaN }), { width: 320, height: 420 });
  assert.deepEqual(normalizeChatWindowSize({ width: 512.6, height: 600.2 }), { width: 513, height: 600 });
});

test('C2 记住的尺寸生效且锚定定位严格夹紧在屏幕工作区内（大尺寸/小屏幕也不跑出屏幕）', () => {
  // 记住 500×600，靠右 → 翻转到左侧且不超出 1920 工作区
  const placed = computeChatWindowPosition(
    { x: 1700, y: 100, width: 320, height: 380 },
    { width: 500, height: 600 },
    { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    10
  );
  assert.equal(placed.side, 'left');
  assert.equal(placed.x, 1700 - 500 - 10);
  assert.equal(placed.y, 0);
  assert.ok(placed.x >= 0 && placed.x + 500 <= 1920);
  assert.ok(placed.y >= 0 && placed.y + 600 <= 1080);

  // 1024×900 工作区 + 大尺寸 700×800 → 夹紧在可视工作区内
  const small = { workArea: { x: 0, y: 0, width: 1024, height: 900 } };
  const clamped = computeChatWindowPosition(
    { x: 900, y: 300, width: 320, height: 380 },
    { width: 700, height: 800 },
    small,
    10
  );
  assert.ok(clamped.x >= 0 && clamped.x + 700 <= 1024, `x=${clamped.x}`);
  assert.ok(clamped.y >= 0 && clamped.y + 800 <= 900, `y=${clamped.y}`);
  assert.equal(clamped.side, 'left');
  assert.equal(clamped.x, 900 - 700 - 10);
  assert.equal(clamped.y, 90);
});

function makeEmittingWindow() {
  const handlers = new Map();
  const calls = { setBounds: [], showInactive: 0, hide: 0, setAlwaysOnTop: [] };
  const mainFrame = { id: 'chat-main-frame' };
  const wc = {
    isDestroyed: () => false,
    mainFrame,
    setWindowOpenHandler() {},
    on() {},
  };
  let bounds = { x: 0, y: 0, width: CHAT_WINDOW_WIDTH, height: CHAT_WINDOW_HEIGHT };
  const win = {
    calls,
    webContents: wc,
    options: null,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    emit(event, ...args) {
      for (const fn of handlers.get(event) || []) fn(...args);
    },
    loadURL(url) {
      calls.url = url;
      return Promise.resolve();
    },
    setAlwaysOnTop(...args) {
      calls.setAlwaysOnTop.push(args);
    },
    setBounds(next) {
      bounds = { ...next };
      calls.setBounds.push({ ...next });
    },
    getBounds() {
      return { ...bounds };
    },
    simulateUserResize(width, height) {
      const next = { x: bounds.x, y: bounds.y, width, height };
      win.emit('will-resize', null, next);
      bounds = next;
      win.emit('resize');
      win.emit('resized');
      return next;
    },
    showInactive() {
      calls.showInactive += 1;
    },
    hide() {
      calls.hide += 1;
    },
    isDestroyed: () => false,
  };
  return win;
}

function makeFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(ch, fn) {
      handlers.set(ch, fn);
    },
    removeHandler(ch) {
      handlers.delete(ch);
    },
    invoke(ch, event, payload) {
      const fn = handlers.get(ch);
      if (!fn) throw new Error(`no handler: ${ch}`);
      return fn(event, payload);
    },
  };
}

function makeChatEnv(overrides = {}) {
  const created = [];
  const ipc = makeFakeIpc();
  let anchor = overrides.anchor || { x: 100, y: 100, width: 320, height: 380 };
  const displays = overrides.displays || [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
  ];
  const chatService = {
    history: [],
    async sendMessage(payload) {
      const text = typeof payload === 'string' ? payload : payload && payload.text;
      return { ok: true, reply: `回复:${text}` };
    },
    clearHistory() {
      this.history = [];
    },
    getHistory() {
      return this.history.slice();
    },
  };
  const controller = createChatWindowController({
    ipcMain: ipc,
    createBrowserWindow(options) {
      const win = makeEmittingWindow();
      win.options = options;
      created.push(win);
      return win;
    },
    chatService,
    getAnchorBounds: () => anchor,
    getDisplays: () => displays,
    settingsStore: overrides.settingsStore,
    hoverOpenDelayMs: overrides.hoverOpenDelayMs ?? 10,
    autoHideDelayMs: overrides.autoHideDelayMs ?? 20,
    resizeSaveDelayMs: overrides.resizeSaveDelayMs ?? 25,
  });
  return {
    controller,
    ipc,
    created,
    getWin: () => created[created.length - 1],
    setAnchor(next) {
      anchor = next;
    },
    authEvent(win) {
      return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    },
  };
}

test('C3 缩放期间禁止自动收起；松手后防抖持久化最新宽高到 settings.json，重新弹出/重启按记住尺寸打开', async (t) => {
  const dataDir = tmpDir(t, 'p2-chat-resize-');
  const settingsStore = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  settingsStore.loadSettings();
  const env = makeChatEnv({ settingsStore, autoHideDelayMs: 20, resizeSaveDelayMs: 30 });
  try {
    env.controller.show();
    const win = env.getWin();
    assert.equal(win.options.resizable, true);
    assert.deepEqual(win.calls.setBounds[0], { x: 430, y: 80, width: 320, height: 420 });
    assert.deepEqual(settingsStore.getChatWindowSize(), { width: 320, height: 420 });

    // 用户正在拖拽缩放：即使鼠标已离开桌宠与对话窗，也不得自动收起
    win.emit('will-resize', null, { x: 430, y: 80, width: 520, height: 640 });
    assert.equal(env.controller.getDebugInfo().resizing, true);
    env.controller.setPetHover(true);
    env.controller.setPetHover(false);
    await delay(60);
    assert.equal(env.controller.isVisible(), true, '缩放期间不得触发自动收起');
    assert.equal(win.calls.hide, 0);

    // 松手：resize / resized 事件后防抖落盘
    win.simulateUserResize(520, 640);
    await delay(15);
    assert.equal(env.controller.isVisible(), true, '松手后尚未过防抖期，不应立刻收起或重定位');
    await delay(120);
    assert.equal(env.controller.getDebugInfo().resizing, false);
    assert.deepEqual(settingsStore.getChatWindowSize(), { width: 520, height: 640 });
    const disk = readJSON(path.join(dataDir, 'settings.json'));
    assert.deepEqual(disk.chatWindow, { width: 520, height: 640 });
    // 松手且防抖结束、鼠标不在窗口/桌宠上 → 恢复自动收起
    assert.equal(env.controller.isVisible(), false, '缩放结束后应恢复自动收起');
    assert.equal(win.calls.hide, 1);

    // 下次弹出按记住尺寸打开并仍夹紧工作区
    env.setAnchor({ x: 1700, y: 100, width: 320, height: 380 });
    env.controller.toggle();
    assert.equal(env.controller.isVisible(), true);
    const lastBounds = win.calls.setBounds[win.calls.setBounds.length - 1];
    assert.equal(lastBounds.width, 520);
    assert.equal(lastBounds.height, 640);
    assert.equal(lastBounds.x, 1700 - 520 - 10);
    assert.ok(lastBounds.x >= 0 && lastBounds.x + lastBounds.width <= 1920);
    assert.ok(lastBounds.y >= 0 && lastBounds.y + lastBounds.height <= 1080);
    env.controller.hide('test');

    // 模拟重启：新控制器恢复记住的尺寸
    const env2 = makeChatEnv({ settingsStore });
    try {
      env2.controller.show();
      const win2 = env2.getWin();
      assert.equal(win2.options.width, 520);
      assert.equal(win2.options.height, 640);
      assert.equal(win2.options.minWidth, 260);
      assert.equal(win2.options.minHeight, 300);
      assert.deepEqual(win2.calls.setBounds[0], { x: 430, y: 0, width: 520, height: 640 });
    } finally {
      env2.controller.dispose();
    }
  } finally {
    env.controller.dispose();
  }
});

test('C4 缩放事件宽高越界时夹紧，dispose 时立即落盘未持久化的挂起尺寸', async (t) => {
  const dataDir = tmpDir(t, 'p2-chat-dispose-');
  const settingsStore = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  settingsStore.loadSettings();
  const env = makeChatEnv({ settingsStore, resizeSaveDelayMs: 500 });
  env.controller.show();
  const win = env.getWin();
  win.simulateUserResize(9999, 10);
  assert.deepEqual(env.controller.getDebugInfo().size, {
    width: CHAT_WINDOW_MAX_WIDTH,
    height: CHAT_WINDOW_MIN_HEIGHT,
  });
  env.controller.dispose();
  assert.deepEqual(settingsStore.getChatWindowSize(), {
    width: CHAT_WINDOW_MAX_WIDTH,
    height: CHAT_WINDOW_MIN_HEIGHT,
  });
  const disk = readJSON(path.join(dataDir, 'settings.json'));
  assert.deepEqual(disk.chatWindow, { width: 760, height: 300 });
});

// ================================================================ D. settings-store chatWindow 持久化

test('D1 settings-store：getChatWindowSize 默认 320×420；updateChatWindowSize 夹紧落盘；非法输入拒绝', (t) => {
  const dataDir = tmpDir(t, 'p2-store-chat-');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  store.loadSettings();
  assert.deepEqual(store.getChatWindowSize(), { width: 320, height: 420 });
  assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), false, '未设置前不写盘');

  const bad = store.updateChatWindowSize(null);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-size');
  assert.deepEqual(bad.size, { width: 320, height: 420 });
  assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), false, '非法输入不得写盘');

  const bad2 = store.updateChatWindowSize({ width: 'x', height: NaN });
  assert.equal(bad2.ok, false);
  assert.equal(bad2.error, 'invalid-size');

  const ok = store.updateChatWindowSize({ width: 1200, height: 100 });
  assert.equal(ok.ok, true);
  assert.equal(ok.persisted, true);
  assert.deepEqual(ok.size, { width: 760, height: 300 });
  assert.deepEqual(store.getChatWindowSize(), { width: 760, height: 300 });

  const disk = readJSON(path.join(dataDir, 'settings.json'));
  assert.deepEqual(disk.chatWindow, { width: 760, height: 300 });
  assert.equal(disk.window.alwaysOnTop, true);
  assert.equal(disk.pet.studyMode, false);
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);

  // 只改一维：另一维沿用当前记住的值
  const half = store.updateChatWindowSize({ width: 480 });
  assert.equal(half.ok, true);
  assert.deepEqual(half.size, { width: 480, height: 300 });

  // 重启恢复
  const store2 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  assert.deepEqual(store2.getChatWindowSize(), { width: 480, height: 300 });
  // 损坏的 chatWindow 字段夹紧/回落
  writeFile(
    path.join(dataDir, 'settings.json'),
    JSON.stringify({ window: { alwaysOnTop: false }, pet: { studyMode: true }, chatWindow: { width: 99999, height: 'bad' } })
  );
  const store3 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  assert.deepEqual(store3.getChatWindowSize(), { width: 760, height: 420 });
  assert.equal(store3.getUserSettings().alwaysOnTop, false);
  assert.equal(store3.getUserSettings().studyMode, true);
});

test('D2 保存 chatWindow 尺寸后，切换置顶 / 学习模式 / 缩放均不会丢失已记住的对话窗尺寸', (t) => {
  const dataDir = tmpDir(t, 'p2-store-keep-');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  store.loadSettings();
  store.updateChatWindowSize({ width: 500, height: 620 });
  store.updateUserSettings({ alwaysOnTop: false, studyMode: true });
  let disk = readJSON(path.join(dataDir, 'settings.json'));
  assert.deepEqual(disk.chatWindow, { width: 500, height: 620 });
  assert.equal(disk.window.alwaysOnTop, false);
  assert.equal(disk.pet.studyMode, true);

  store.updateScale(1.25);
  disk = readJSON(path.join(dataDir, 'settings.json'));
  assert.deepEqual(disk.chatWindow, { width: 500, height: 620 });
  assert.equal(disk.window.scale, 1.25);

  store.updateUserSettings({ alwaysOnTop: true });
  store.updateChatWindowSize({ width: 600, height: 700 });
  disk = readJSON(path.join(dataDir, 'settings.json'));
  assert.deepEqual(disk.chatWindow, { width: 600, height: 700 });
  assert.equal(disk.window.alwaysOnTop, true);
  assert.equal(disk.window.scale, 1.25);
  assert.equal(disk.pet.studyMode, true);

  const store2 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  assert.deepEqual(store2.getChatWindowSize(), { width: 600, height: 700 });
  assert.equal(store2.getScale(), 1.25);
  assert.equal(store2.getUserSettings().studyMode, true);
});
