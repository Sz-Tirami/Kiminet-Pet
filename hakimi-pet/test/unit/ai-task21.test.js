'use strict';

/* 集成单测（Task 2.1）：ai-config 持久化 ↔ settings-window IPC（保存/测试连接）↔ chat-service 多轮对话，
 * 全部走本机 127.0.0.1 临时端口 Mock HTTP（OpenAI 兼容），不访问外网、不污染真实 data/ 目录。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir } = require('../fixtures/tmp-utils.js');
const aiConfig = require('../../src/main/ai-config.js');
const aiClientMod = require('../../src/main/ai-client.js');
const settingsWindowMod = require('../../src/main/settings-window.js');
const { createChatService } = require('../../src/main/chat-service.js');

const APP_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_CONFIG_PATH = path.join(APP_ROOT, 'config', 'default-settings.json');
const REAL_DEFAULTS = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));

// ---------------------------------------------------------------- Mock HTTP

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch (err) {
          body = null;
        }
        const entry = { method: req.method, url: req.url, headers: req.headers, raw, body };
        requests.push(entry);
        try {
          handler(entry, res);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock handler error' } }));
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        port,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function okCompletion(content, model) {
  return JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    model: model || 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

// ---------------------------------------------------------------- 设置窗口 harness

function createFakeElectron() {
  const registered = new Map();
  const wins = [];
  function FakeWindow() {
    const mainFrame = { id: 'main-frame' };
    const wc = {
      isDestroyed: () => false,
      mainFrame,
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => 'hakimi://pet/renderer/settings/index.html',
    };
    this.webContents = wc;
    this.destroyed = false;
    this.once = () => {};
    this.on = () => {};
    this.loadURL = () => Promise.resolve();
    this.isDestroyed = () => this.destroyed;
    this.show = () => {};
    this.focus = () => {};
    this.close = () => {
      this.destroyed = true;
    };
    this.getBounds = () => ({ x: 0, y: 0, width: 480, height: 600 });
    this.getTitle = () => 'Hakimi 桌宠 · 基础设置';
    wins.push(this);
  }
  return {
    registered,
    wins,
    electron: {
      ipcMain: {
        handle: (ch, fn) => registered.set(ch, fn),
        removeHandler: (ch) => registered.delete(ch),
      },
      BrowserWindow: FakeWindow,
    },
  };
}

function createEnv(t, dataDir, extra = {}) {
  const fake = createFakeElectron();
  const warns = [];
  const warn = (msg) => warns.push(String(msg));
  const aiConfigStore =
    extra.aiConfigStore !== undefined
      ? extra.aiConfigStore
      : aiConfig.createAiConfigStore({ dataDir, warn });
  const aiClient =
    extra.aiClient !== undefined ? extra.aiClient : aiClientMod.createAiClient({ warn, timeoutMs: 4000 });
  const controller = settingsWindowMod.createSettingsWindowController({
    electron: fake.electron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: {
      getState: () => ({ alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' }),
      getScale: () => 0.75,
      updateUserSettings: () => ({ ok: true, persisted: true }),
      setScale: (s) => ({ ok: true, persisted: true, scale: s }),
    },
    settingsStore: {
      paths: { dataDir },
      getSettings: () => JSON.parse(JSON.stringify(REAL_DEFAULTS)),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
    },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
    aiConfigStore,
    aiClient,
  });
  controller.open();
  const win = fake.wins[fake.wins.length - 1];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };

  async function invoke(channel, payload) {
    const fn = fake.registered.get(channel);
    assert.equal(typeof fn, 'function', `缺少设置 IPC 通道 ${channel}`);
    return fn(event, payload);
  }

  return { controller, invoke, warns, aiConfigStore, aiClient, fake };
}

// ---------------------------------------------------------------- 测试

test('预设模板：恰好 5 套，名称/地址/默认模型/本地免密符合任务单', () => {
  const presets = aiConfig.AI_PRESETS;
  assert.equal(presets.length, 5);
  const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
  assert.equal(byId.deepseek.label, 'DeepSeek');
  assert.equal(byId.deepseek.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(byId.deepseek.defaultModel, 'deepseek-chat');
  assert.equal(byId.gemini.label, 'Gemini（OpenAI 兼容）');
  assert.equal(byId.gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(byId.gemini.defaultModel, 'gemini-3.5-flash');
  assert.equal(byId.siliconflow.label, '硅基流动（SiliconFlow）');
  assert.equal(byId.siliconflow.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(byId.siliconflow.defaultModel, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(byId.custom.baseUrl, '');
  assert.equal(byId.custom.allowEmptyKey, false);
  assert.equal(byId.local.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(byId.local.allowEmptyKey, true);
  assert.ok(Object.isFrozen(presets));
  for (const p of presets) assert.ok(Object.isFrozen(p));
});

test('设置窗口 get-state：返回 5 套预设与默认 AI 配置，且不创建 ai-config.json、不改动 default-settings.json', async (t) => {
  const before = fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8');
  const dataDir = tmpDir(t, 'ai-state-');
  const env = createEnv(t, dataDir);
  const res = await env.invoke('settings:get-state');
  assert.equal(res.ok, true);
  assert.equal(res.ai.presets.length, 5);
  assert.deepEqual(res.ai.presets.map((p) => p.id), ['deepseek', 'gemini', 'siliconflow', 'custom', 'local']);
  assert.equal(res.ai.config.presetId, 'deepseek');
  assert.equal(res.ai.config.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(res.ai.config.chatModel, 'deepseek-chat');
  assert.equal(res.ai.config.apiKey, '');
  assert.equal(res.ai.config.visionSeparate, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'ai-config.json')), false, '仅读取状态不得写盘');
  assert.equal(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8'), before, '严禁改动出厂默认配置');
  env.controller.dispose();
});

test('data/ai-config.json 持久化：保存→原子落盘→新实例重启恢复；逐套预设可保存；保留未传字段', async (t) => {
  const dataDir = tmpDir(t, 'ai-persist-');
  const env = createEnv(t, dataDir);
  const filePath = path.join(dataDir, 'ai-config.json');

  const saveRes = await env.invoke('settings:ai-save', {
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-persist-key-001',
    chatModel: 'deepseek-chat',
    visionSeparate: true,
    visionBaseUrl: 'https://vision.example.com/v1',
    visionApiKey: 'sk-vision-key-002',
    visionModel: 'gemini-2.5-flash',
    unknownField: 'should-be-dropped',
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.persisted, true);
  assert.equal(saveRes.config.visionSeparate, true);
  assert.equal(saveRes.config.visionModel, 'gemini-2.5-flash');
  assert.equal(saveRes.ai.config.apiKey, 'sk-persist-key-001');

  assert.equal(fs.existsSync(filePath), true);
  const tmpLeft = fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(tmpLeft, [], '原子写入后不得残留 .tmp');
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(parsed.presetId, 'deepseek');
  assert.equal(parsed.apiKey, 'sk-persist-key-001');
  assert.equal(parsed.unknownField, undefined, '未知字段不得写入配置文件');
  assert.equal(typeof parsed.updatedAt, 'string');

  // 新 store + 新控制器（模拟重启）恢复全部字段
  const restarted = createEnv(t, dataDir);
  const state = await restarted.invoke('settings:get-state');
  assert.equal(state.ai.config.presetId, 'deepseek');
  assert.equal(state.ai.config.apiKey, 'sk-persist-key-001');
  assert.equal(state.ai.config.visionSeparate, true);
  assert.equal(state.ai.config.visionBaseUrl, 'https://vision.example.com/v1');
  assert.equal(state.ai.config.visionApiKey, 'sk-vision-key-002');
  assert.equal(state.ai.config.visionModel, 'gemini-2.5-flash');
  restarted.controller.dispose();

  // 5 套预设逐一保存切换（只传 presetId/baseUrl/chatModel/apiKey，未传的识图字段应保留）
  const samples = [
    ['deepseek', 'https://api.deepseek.com/v1', 'deepseek-chat', 'sk-d'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-flash', 'sk-g'],
    ['siliconflow', 'https://api.siliconflow.cn/v1', 'Qwen/Qwen2.5-7B-Instruct', 'sk-s'],
    ['custom', 'https://relay.example.com/v1', 'gpt-4o-mini', 'sk-c'],
    ['local', 'http://127.0.0.1:11434/v1', 'qwen2.5:7b', ''],
  ];
  for (const [presetId, baseUrl, chatModel, apiKey] of samples) {
    const r = await env.invoke('settings:ai-save', { presetId, baseUrl, chatModel, apiKey });
    assert.equal(r.ok, true, `保存预设 ${presetId} 应成功`);
    assert.equal(r.persisted, true);
    const disk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(disk.presetId, presetId);
    assert.equal(disk.baseUrl, baseUrl);
    assert.equal(disk.chatModel, chatModel);
    assert.equal(disk.apiKey, apiKey);
    assert.equal(disk.visionSeparate, true, '未传 visionSeparate 时应保留原值');
    assert.equal(disk.visionModel, 'gemini-2.5-flash', '未传 visionModel 时应保留原值');
  }
  env.controller.dispose();
});

test('损坏/缺失 ai-config.json：缺失静默默认且不创建；损坏 warn 并忽略、不覆盖原文件', (t) => {
  const dataDir = tmpDir(t, 'ai-corrupt-');
  const warns = [];
  const store = aiConfig.createAiConfigStore({ dataDir, warn: (m) => warns.push(m) });
  assert.equal(store.getConfig().presetId, 'deepseek');
  assert.equal(fs.existsSync(path.join(dataDir, 'ai-config.json')), false);
  assert.deepEqual(warns, []);

  const file = path.join(dataDir, 'ai-config.json');
  fs.writeFileSync(file, '{ broken json', 'utf8');
  const store2 = aiConfig.createAiConfigStore({ dataDir, warn: (m) => warns.push(m) });
  const cfg = store2.getConfig();
  assert.equal(cfg.presetId, 'deepseek');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken json', '损坏文件不得被覆盖');
  assert.ok(warns.some((w) => w.startsWith('[Hakimi]') && w.includes('损坏') || w.includes('格式')));
});

test('测试连接（成功）+ 聊天多轮上下文：走 Mock HTTP，标准 POST {baseUrl}/chat/completions，携带 system 与历史', async (t) => {
  const dataDir = tmpDir(t, 'ai-chat-');
  let turn = 0;
  const server = await startMockServer((entry, res) => {
    const lastUser = [...(entry.body.messages || [])].reverse().find((m) => m.role === 'user');
    turn += 1;
    const content = `哼，本喵收到「${lastUser ? lastUser.content : ''}」啦（第${turn}答）。`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(okCompletion(content, entry.body.model));
  });
  t.after(() => server.close());

  const warns = [];
  const env = createEnv(t, dataDir);
  const secret = 'sk-integration-SECRET-999';

  // 保存自定义地址配置
  const saved = await env.invoke('settings:ai-save', {
    presetId: 'custom',
    baseUrl: server.baseUrl,
    apiKey: secret,
    chatModel: 'mock-chat',
    visionSeparate: false,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.persisted, true);

  // 测试连接（直接用表单值，未保存也能测）
  const testRes = await env.invoke('settings:ai-test', {
    presetId: 'custom',
    baseUrl: server.baseUrl,
    apiKey: secret,
    chatModel: 'mock-chat-test',
  });
  assert.equal(testRes.ok, true, `测试连接应成功：${JSON.stringify(testRes)}`);
  assert.match(testRes.message, /连接成功/);
  assert.match(testRes.message, /mock-chat-test/);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'POST');
  assert.equal(server.requests[0].url, '/v1/chat/completions');
  assert.equal(server.requests[0].headers.authorization, `Bearer ${secret}`);
  assert.equal(server.requests[0].body.model, 'mock-chat-test');
  assert.equal(server.requests[0].body.stream, true);

  // 用同一 aiConfigStore 创建聊天服务（等价于主进程 main.js 接线）
  const chatService = createChatService({
    aiClient: aiClientMod.createAiClient({ timeoutMs: 4000, warn: (m) => warns.push(m) }),
    aiConfigStore: env.aiConfigStore,
  });

  const r1 = await chatService.sendMessage('你好，基米奈');
  assert.equal(r1.ok, true);
  assert.equal(r1.meta.engine, 'ai');
  assert.equal(r1.meta.model, 'mock-chat');
  assert.match(r1.reply, /哼，本喵收到「你好，基米奈」啦/);
  assert.match(r1.reply, /第\d+答/);

  const r2 = await chatService.sendMessage('我刚才说了什么？');
  assert.equal(r2.ok, true);
  assert.match(r2.reply, /我刚才说了什么/);
  const req2 = server.requests[2];
  assert.equal(req2.url, '/v1/chat/completions');
  assert.equal(req2.body.model, 'mock-chat');
  assert.equal(req2.body.messages.length, 4, 'system + 第1轮 user/assistant + 第2轮 user');
  assert.equal(req2.body.messages[0].role, 'system');
  assert.match(req2.body.messages[0].content, /基米奈/);
  assert.match(req2.body.messages[0].content, /傲娇/);
  assert.equal(req2.body.messages[1].role, 'user');
  assert.equal(req2.body.messages[1].content, '你好，基米奈');
  assert.equal(req2.body.messages[2].role, 'assistant');
  assert.equal(req2.body.messages[2].content, r1.reply);
  assert.equal(req2.body.messages[3].role, 'user');
  assert.equal(req2.body.messages[3].content, '我刚才说了什么？');

  // 清空对话后不再携带历史
  chatService.clearHistory();
  const r3 = await chatService.sendMessage('重新开始');
  assert.equal(r3.ok, true);
  assert.equal(server.requests[3].body.messages.length, 2);
  assert.equal(server.requests[3].body.messages[1].content, '重新开始');

  // 全程日志不含明文 Key（包括测试连接与聊天请求）
  for (const w of warns.concat(env.warns)) {
    assert.ok(!w.includes(secret), `日志不得泄露明文 Key：${w}`);
  }
  env.controller.dispose();
});

test('测试连接失败（401 密钥无效 / 网络不可达）：返回友好中文提示且不泄露明文 Key', async (t) => {
  const dataDir = tmpDir(t, 'ai-fail-');
  const secret = 'sk-bad-SECRET-KEY-777';
  const server = await startMockServer((entry, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}` } }));
  });
  t.after(() => server.close());

  const consoleWarns = [];
  const origWarn = console.warn;
  console.warn = (...args) => consoleWarns.push(args.map(String).join(' '));
  try {
    const env = createEnv(t, dataDir);
    const res = await env.invoke('settings:ai-test', {
      presetId: 'custom',
      baseUrl: server.baseUrl,
      apiKey: secret,
      chatModel: 'mock-chat',
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'invalid-api-key');
    assert.match(res.message, /API Key 无效|没有访问权限/);
    assert.ok(!res.message.includes(secret), `错误文案不得包含明文 Key：${res.message}`);
    for (const w of consoleWarns.concat(env.warns)) {
      assert.ok(!w.includes(secret), `告警日志不得包含明文 Key：${w}`);
    }

    // 聊天服务走同一失败路径 → 仍是友好傲娇提示，不抛错
    const chatService = createChatService({
      aiClient: aiClientMod.createAiClient({ timeoutMs: 4000 }),
      aiConfigStore: env.aiConfigStore,
    });
    await env.invoke('settings:ai-save', {
      presetId: 'custom',
      baseUrl: server.baseUrl,
      apiKey: secret,
      chatModel: 'mock-chat',
    });
    const reply = await chatService.sendMessage('在吗');
    assert.equal(reply.ok, true);
    assert.equal(reply.meta.engine, 'ai-error');
    assert.equal(reply.meta.error, 'invalid-api-key');
    assert.match(reply.reply, /哼/);
    assert.match(reply.reply, /API Key 无效|没有访问权限/);
    assert.match(reply.reply, /AI 大脑配置/);
    assert.ok(!reply.reply.includes(secret), '聊天回复不得包含明文 Key');
    env.controller.dispose();
  } finally {
    console.warn = origWarn;
  }
});

test('未填 Key 经设置保存后聊天：返回傲娇提示引导填写，不发任何 HTTP 请求', async (t) => {
  const dataDir = tmpDir(t, 'ai-nokey-');
  const server = await startMockServer((entry, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(okCompletion('不该被调用'));
  });
  t.after(() => server.close());

  const env = createEnv(t, dataDir);
  await env.invoke('settings:ai-save', {
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    chatModel: 'deepseek-chat',
  });
  const chatService = createChatService({
    aiClient: aiClientMod.createAiClient({ timeoutMs: 4000 }),
    aiConfigStore: env.aiConfigStore,
  });
  const res = await chatService.sendMessage('你好');
  assert.equal(res.ok, true);
  assert.equal(res.meta.engine, 'ai-unconfigured');
  assert.match(res.reply, /基础设置/);
  assert.match(res.reply, /AI 大脑配置/);
  assert.match(res.reply, /本喵|哼/);
  assert.equal(server.requests.length, 0, '未填 Key 不得发出外部请求');
  env.controller.dispose();
});

test('本地免密预设（local）：空 Key 也可通过设置测试连接并聊天', async (t) => {
  const dataDir = tmpDir(t, 'ai-local-');
  const server = await startMockServer((entry, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(okCompletion('哼，本喵是本地模型在回你啦。'));
  });
  t.after(() => server.close());

  const env = createEnv(t, dataDir);
  const res = await env.invoke('settings:ai-test', {
    presetId: 'local',
    baseUrl: server.baseUrl,
    apiKey: '',
    chatModel: 'qwen2.5:7b',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(server.requests[0].headers.authorization, undefined, '本地免密不应带 Authorization 头');

  await env.invoke('settings:ai-save', {
    presetId: 'local',
    baseUrl: server.baseUrl,
    apiKey: '',
    chatModel: 'qwen2.5:7b',
  });
  const chatService = createChatService({
    aiClient: aiClientMod.createAiClient({ timeoutMs: 4000 }),
    aiConfigStore: env.aiConfigStore,
  });
  const reply = await chatService.sendMessage('你是谁');
  assert.equal(reply.ok, true);
  assert.equal(reply.meta.engine, 'ai');
  assert.match(reply.reply, /本地模型/);
  env.controller.dispose();
});
