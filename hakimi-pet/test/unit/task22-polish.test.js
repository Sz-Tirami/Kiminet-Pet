'use strict';

/*
 * 单元测试：Task 2.2-polish 三项升级
 *  A. 思考模型兼容：reasoning_effort 附加规则 / HTTP 400 自动回退重试 / testConnection 放宽 / SSE 思考片段跳过计数
 *  B. 微信风对话窗控制器：显隐（悬停 180ms / 离开 500ms / 钉住 / 输入聚焦防误关）、定位翻转、清空历史、拖拽暂隐重定位
 *  C. 截屏同时隐身桌宠主窗 + 对话窗，并在 finally 一并恢复透明度
 *  D. 「短期记忆栏」更名与文案/兼容读取校验
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, writeFile, readJSON } = require('../fixtures/tmp-utils.js');

const aiConfigMod = require('../../src/main/ai-config.js');
const clientMod = require('../../src/main/ai-client.js');
const memoryMod = require('../../src/main/memory-store.js');
const {
  createChatWindowController,
  computeChatWindowPosition,
  pickDisplayForAnchor,
  buildChatWindowOptions,
  CHAT_WINDOW_URL,
  CHAT_WINDOW_WIDTH,
  CHAT_WINDOW_HEIGHT,
  CHAT_IPC_CHANNELS,
} = require('../../src/main/chat-window.js');
const { createScreenCapture } = require('../../src/main/screen-capture.js');

const APP_ROOT = path.resolve(__dirname, '../..');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startMockServer(t, handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.on('error', () => {});
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        let body = null;
        try {
          body = raw ? JSON.parse(raw) : null;
        } catch (err) {
          body = null;
        }
        try {
          handler({ req, res, body, raw });
        } catch (err) {
          try {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'mock-handler-error' } }));
          } catch (e) {
            // ignore
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
    if (t && typeof t.after === 'function') {
      t.after(() => new Promise((r) => server.close(() => r())));
    }
  });
}

function jsonReply(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
}

function chatOkBody(content) {
  return {
    model: 'mock-model',
    choices: [{ message: { role: 'assistant', content } }],
  };
}

// ================================================================ A. 思考模型兼容

test('A1 reasoningEffort 配置：默认 low，支持 medium / high / default，非法值回落 low', () => {
  assert.equal(aiConfigMod.DEFAULT_REASONING_EFFORT, 'low');
  assert.deepEqual([...aiConfigMod.REASONING_EFFORT_VALUES], ['low', 'medium', 'high', 'default']);
  assert.equal(aiConfigMod.normalizeReasoningEffort(undefined), 'low');
  assert.equal(aiConfigMod.normalizeReasoningEffort('low'), 'low');
  assert.equal(aiConfigMod.normalizeReasoningEffort('MEDIUM'), 'medium');
  assert.equal(aiConfigMod.normalizeReasoningEffort('HIGH'), 'high');
  assert.equal(aiConfigMod.normalizeReasoningEffort('default'), 'default');
  assert.equal(aiConfigMod.normalizeReasoningEffort('none'), 'default');
  assert.equal(aiConfigMod.normalizeReasoningEffort('off'), 'default');
  assert.equal(aiConfigMod.normalizeReasoningEffort(''), 'default');
  assert.equal(aiConfigMod.normalizeReasoningEffort('bogus'), 'low');
  assert.equal(aiConfigMod.normalizeAiConfig(null).reasoningEffort, 'low');
  assert.equal(aiConfigMod.normalizeAiConfig({ reasoningEffort: 'medium' }).reasoningEffort, 'medium');
  assert.equal(aiConfigMod.normalizeAiConfig({ reasoningEffort: 'high' }).reasoningEffort, 'high');
  assert.equal(aiConfigMod.normalizeAiConfig({ reasoningEffort: 'default' }).reasoningEffort, 'default');
});

test('A2 resolveRequestReasoningEffort：显式 low/medium/high 原样附加，模型默认不指定时一律返回 null（含谷歌），未传时仅谷歌兜底 low', () => {
  const google = 'https://generativelanguage.googleapis.com/v1beta/openai';
  const relay = 'http://127.0.0.1:1/v1';
  assert.equal(clientMod.isGoogleOfficialEndpoint(google), true);
  assert.equal(clientMod.isGoogleOfficialEndpoint(relay), false);
  assert.equal(clientMod.isGoogleOfficialEndpoint('not-a-url'), false);

  assert.equal(clientMod.resolveRequestReasoningEffort(google, 'low'), 'low');
  assert.equal(clientMod.resolveRequestReasoningEffort(google, 'medium'), 'medium');
  assert.equal(clientMod.resolveRequestReasoningEffort(google, 'high'), 'high');
  assert.equal(clientMod.resolveRequestReasoningEffort(google, 'default'), null);
  assert.equal(clientMod.resolveRequestReasoningEffort(google, undefined), 'low');

  assert.equal(clientMod.resolveRequestReasoningEffort(relay, 'low'), 'low');
  assert.equal(clientMod.resolveRequestReasoningEffort(relay, 'medium'), 'medium');
  assert.equal(clientMod.resolveRequestReasoningEffort(relay, 'high'), 'high');
  assert.equal(clientMod.resolveRequestReasoningEffort(relay, 'default'), null);
  assert.equal(clientMod.resolveRequestReasoningEffort(relay, undefined), null);
});

test('A3 chatCompletion：显式 low/medium 附带 reasoning_effort；模型默认不指定时不附带', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ res, body }) => {
    requests.push(body);
    jsonReply(res, 200, chatOkBody('ok'));
  });
  const client = clientMod.createAiClient();

  const r1 = await client.sendChatMessage({
    config: { presetId: 'deepseek', baseUrl: srv.baseUrl, apiKey: 'k', chatModel: 'm', reasoningEffort: 'low' },
    text: 'hi',
  });
  assert.equal(r1.ok, true);
  assert.equal(requests[0].reasoning_effort, 'low');

  const r2 = await client.sendChatMessage({
    config: { presetId: 'deepseek', baseUrl: srv.baseUrl, apiKey: 'k', chatModel: 'm', reasoningEffort: 'medium' },
    text: 'hi',
  });
  assert.equal(r2.ok, true);
  assert.equal(requests[1].reasoning_effort, 'medium');

  const r3 = await client.sendChatMessage({
    config: { presetId: 'deepseek', baseUrl: srv.baseUrl, apiKey: 'k', chatModel: 'm', reasoningEffort: 'default' },
    text: 'hi',
  });
  assert.equal(r3.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[2], 'reasoning_effort'), false);
});

test('A4 HTTP 400 自动回退：去掉 reasoning_effort 重试一次并成功', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ res, body }) => {
    requests.push(body);
    if (Object.prototype.hasOwnProperty.call(body, 'reasoning_effort')) {
      jsonReply(res, 400, { error: { message: 'Unknown field reasoning_effort' } });
      return;
    }
    jsonReply(res, 200, chatOkBody('retry-ok'));
  });
  const client = clientMod.createAiClient();
  const result = await client.sendChatMessage({
    config: { presetId: 'deepseek', baseUrl: srv.baseUrl, apiKey: 'k', chatModel: 'm', reasoningEffort: 'low' },
    text: '你好',
  });
  assert.equal(result.ok, true);
  assert.equal(result.content, 'retry-ok');
  assert.equal(requests.length, 2, '应先带 reasoning_effort 请求一次，400 后去掉字段重试一次');
  assert.equal(requests[0].reasoning_effort, 'low');
  assert.equal(Object.prototype.hasOwnProperty.call(requests[1], 'reasoning_effort'), false);
});

test('A5 testConnection：max_tokens 放宽到 2048、超时 60000ms，并附带 reasoning_effort', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ res, body }) => {
    requests.push(body);
    jsonReply(res, 200, chatOkBody('OK'));
  });
  const client = clientMod.createAiClient();
  const result = await client.testConnection({
    presetId: 'deepseek',
    baseUrl: srv.baseUrl,
    apiKey: 'k',
    chatModel: 'm',
  });
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].max_tokens, 2048);
  assert.equal(requests[0].reasoning_effort, 'low');
  assert.equal(clientMod.TEST_CONNECTION_TIMEOUT_MS, 60000);
  assert.equal(clientMod.TEST_CONNECTION_MAX_TOKENS, 2048);
});

test('A6 SSE 解析：跳过并计数 reasoning_content / thought，只拼接正文 delta.content', async (t) => {
  const sse = [
    'data: {"model":"think-m","choices":[{"delta":{"reasoning_content":"先想想题意"}}]}',
    'data: {"choices":[{"delta":{"thought":"再检查一步"}}]}',
    'data: {"choices":[{"delta":{"content":"你好"}}]}',
    'data: {"choices":[{"delta":{"reasoning":"中间思路"}}]}',
    'data: {"choices":[{"delta":{"content":"呀"}}]}',
    'data: [DONE]',
  ].join('\n');
  const parsed = clientMod.parseSseText(sse);
  assert.equal(parsed.content, '你好呀');
  assert.equal(parsed.model, 'think-m');
  assert.equal(parsed.reasoningChars, '先想想题意'.length + '再检查一步'.length + '中间思路'.length);

  const srv = await startMockServer(t, ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(sse);
  });
  const client = clientMod.createAiClient();
  const result = await client.sendChatMessage({
    config: { presetId: 'deepseek', baseUrl: srv.baseUrl, apiKey: 'k', chatModel: 'm', reasoningEffort: 'low' },
    text: 'hi',
  });
  assert.equal(result.ok, true);
  assert.equal(result.content, '你好呀');
});

// ================================================================ B. 对话窗控制器

const DISPLAY_PRIMARY = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
};

function makeFakeWindow() {
  const calls = { setBounds: [], showInactive: 0, hide: 0, setAlwaysOnTop: [], closed: [] };
  const mainFrame = { id: 'chat-main-frame' };
  const wc = {
    isDestroyed: () => false,
    mainFrame,
    setWindowOpenHandler() {},
    on() {},
  };
  const win = {
    calls,
    webContents: wc,
    on(event, fn) {
      if (event === 'closed') calls.closed.push(fn);
    },
    loadURL(url) {
      calls.url = url;
      return Promise.resolve();
    },
    setAlwaysOnTop(...args) {
      calls.setAlwaysOnTop.push(args);
    },
    setBounds(bounds) {
      calls.setBounds.push({ ...bounds });
    },
    showInactive() {
      calls.showInactive += 1;
    },
    hide() {
      calls.hide += 1;
    },
    isDestroyed() {
      return false;
    },
    getBounds() {
      return calls.setBounds.length ? { ...calls.setBounds[calls.setBounds.length - 1] } : null;
    },
  };
  return win;
}

function makeFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
    invoke(channel, event, payload) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler: ${channel}`);
      return fn(event, payload);
    },
  };
}

function makeFakeChatService() {
  return {
    history: [],
    cleared: 0,
    visionCalls: 0,
    async sendMessage(payload) {
      const text = typeof payload === 'string' ? payload : payload && payload.text;
      this.history.push({ role: 'user', content: text });
      this.history.push({ role: 'assistant', content: `回复:${text}` });
      return { ok: true, reply: `回复:${text}`, meta: { engine: 'ai', at: '2026-01-01T00:00:00.000Z' } };
    },
    async sendScreenMessage(payload) {
      this.visionCalls += 1;
      return { ok: true, reply: `看见屏幕了:${payload.text}`, meta: { engine: 'vision', at: '2026-01-01T00:00:00.000Z' } };
    },
    async canUseVision() {
      return { ready: true };
    },
    clearHistory() {
      this.history = [];
      this.cleared += 1;
      return { ok: true };
    },
    getHistory() {
      return this.history.map((m) => ({ ...m }));
    },
  };
}

function makeControllerEnv(overrides = {}) {
  let anchor = overrides.anchor || { x: 100, y: 100, width: 320, height: 380 };
  const created = [];
  const ipc = makeFakeIpc();
  const chatService = overrides.chatService || makeFakeChatService();
  const controller = createChatWindowController({
    ipcMain: ipc,
    createBrowserWindow(options) {
      const win = makeFakeWindow();
      win.options = options;
      created.push(win);
      return win;
    },
    chatService,
    screenCapture: overrides.screenCapture || null,
    getAnchorBounds: () => anchor,
    getDisplays: () => [DISPLAY_PRIMARY],
    hoverOpenDelayMs: overrides.hoverOpenDelayMs ?? 20,
    autoHideDelayMs: overrides.autoHideDelayMs ?? 25,
  });
  return {
    controller,
    ipc,
    chatService,
    created,
    setAnchor(next) {
      anchor = next;
    },
    getWin: () => created[created.length - 1],
    authEvent(win) {
      return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    },
  };
}

test('B1 computeChatWindowPosition：默认贴右、贴右边缘翻到左侧、垂直夹紧、无锚点回落右下角', () => {
  const size = { width: CHAT_WINDOW_WIDTH, height: CHAT_WINDOW_HEIGHT };
  const right = computeChatWindowPosition({ x: 100, y: 100, width: 320, height: 380 }, size, DISPLAY_PRIMARY, 10);
  assert.equal(right.side, 'right');
  assert.equal(right.x, 430);
  assert.equal(right.y, 80);

  const flip = computeChatWindowPosition({ x: 1600, y: 100, width: 320, height: 380 }, size, DISPLAY_PRIMARY, 10);
  assert.equal(flip.side, 'left');
  assert.equal(flip.x, 1600 - 320 - 10);
  assert.equal(flip.y, 80);

  const clampedY = computeChatWindowPosition({ x: 0, y: 0, width: 320, height: 380 }, size, DISPLAY_PRIMARY, 10);
  assert.equal(clampedY.side, 'right');
  assert.equal(clampedY.y, 0);

  const narrow = computeChatWindowPosition(
    { x: 10, y: 10, width: 320, height: 380 },
    size,
    { workArea: { x: 0, y: 0, width: 400, height: 300 } },
    10
  );
  assert.equal(narrow.x >= 0 && narrow.x + size.width <= 400, true);
  assert.equal(narrow.y >= 0, true);

  const noAnchor = computeChatWindowPosition(null, size, DISPLAY_PRIMARY, 10);
  assert.equal(noAnchor.x, 1920 - CHAT_WINDOW_WIDTH - 16);
  assert.equal(noAnchor.y, 1080 - CHAT_WINDOW_HEIGHT - 16);
});

test('B2 pickDisplayForAnchor：锚点所在显示器优先，跨屏取最近显示器', () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 1280, height: 1024 } },
  ];
  assert.equal(pickDisplayForAnchor({ x: 100, y: 100, width: 320, height: 380 }, displays).id, 1);
  assert.equal(pickDisplayForAnchor({ x: 2000, y: 100, width: 320, height: 380 }, displays).id, 2);
  assert.equal(pickDisplayForAnchor({ x: -500, y: 100, width: 320, height: 380 }, displays).id, 1);
});

test('B3 对话窗窗口选项：320×420 无边框透明置顶不占任务栏、可缩放且有最小/最大边界、安全 webPreferences', () => {
  const opts = buildChatWindowOptions('C:\\tmp\\chat-preload.js', false);
  assert.equal(opts.width, 320);
  assert.equal(opts.height, 420);
  assert.equal(opts.frame, false);
  assert.equal(opts.transparent, true);
  assert.equal(opts.backgroundColor, '#00000000');
  assert.equal(opts.alwaysOnTop, true);
  assert.equal(opts.skipTaskbar, true);
  assert.equal(opts.resizable, true);
  assert.equal(opts.minWidth, 260);
  assert.equal(opts.minHeight, 300);
  assert.equal(opts.maxWidth, 760);
  assert.equal(opts.maxHeight, 820);
  assert.equal(opts.thickFrame, true);
  assert.equal(opts.show, false);
  assert.equal(opts.webPreferences.preload, 'C:\\tmp\\chat-preload.js');
  assert.equal(opts.webPreferences.contextIsolation, true);
  assert.equal(opts.webPreferences.nodeIntegration, false);
  assert.equal(opts.webPreferences.sandbox, true);
  assert.equal(opts.webPreferences.webSecurity, true);
});

test('B4 悬停不再自动弹出（Task 5.2 改为左键单击）；离开小猫且离开对话窗超过约 500ms 自动收起', async () => {
  const env = makeControllerEnv({ hoverOpenDelayMs: 25, autoHideDelayMs: 30 });
  try {
    assert.equal(env.controller.isVisible(), false);
    env.controller.setPetHover(true);
    await delay(60);
    assert.equal(env.controller.isVisible(), false, '悬停不应再自动弹出对话窗');
    assert.ok(!env.getWin(), '悬停不应创建对话窗');

    // 左键单击（主进程显式 show/toggle）才弹出
    env.controller.show();
    const win = env.getWin();
    assert.ok(win, '应创建对话窗');
    assert.equal(win.options.webPreferences.preload.endsWith('chat-preload.js'), true);
    assert.equal(win.calls.url, CHAT_WINDOW_URL);
    assert.equal(win.calls.showInactive, 1);
    assert.deepEqual(win.calls.setBounds[0], { x: 430, y: 80, width: 320, height: 420 });

    env.controller.setPetHover(false);
    await delay(10);
    assert.equal(env.controller.isVisible(), true, '刚离开不应立刻收起');
    await delay(50);
    assert.equal(env.controller.isVisible(), false, '离开超过 500ms 应自动收起');
    assert.equal(win.calls.hide, 1);
  } finally {
    env.controller.dispose();
  }
});

test('B5 智能防误关：钉住 / 输入聚焦 / 鼠标在对话窗内 / 等待回复时都不自动收起', async () => {
  const env = makeControllerEnv({ hoverOpenDelayMs: 10, autoHideDelayMs: 20 });
  try {
    env.controller.show();
    const win = env.getWin();
    const event = env.authEvent(win);

    await env.ipc.invoke(CHAT_IPC_CHANNELS.setUiState, event, { pinned: true });
    env.controller.setPetHover(false);
    await delay(50);
    assert.equal(env.controller.isVisible(), true, '钉住时不应自动收起');

    await env.ipc.invoke(CHAT_IPC_CHANNELS.setUiState, event, { pinned: false, pointerInside: true });
    env.controller.setPetHover(false);
    await delay(50);
    assert.equal(env.controller.isVisible(), true, '鼠标在对话窗内不应收起');

    await env.ipc.invoke(CHAT_IPC_CHANNELS.setUiState, event, { pointerInside: false, inputFocused: true });
    await delay(50);
    assert.equal(env.controller.isVisible(), true, '输入框聚焦打字时不应收起');

    await env.ipc.invoke(CHAT_IPC_CHANNELS.setUiState, event, { inputFocused: false });
    await delay(50);
    assert.equal(env.controller.isVisible(), false, '全部放开后应自动收起');
    assert.equal(win.calls.hide, 1);
  } finally {
    env.controller.dispose();
  }
});

test('B6 双击切换 toggle：打开后再次切换收起，不重复创建窗口', () => {
  const env = makeControllerEnv();
  try {
    const r1 = env.controller.toggle();
    assert.equal(r1.visible, true);
    assert.equal(env.controller.isVisible(), true);
    const r2 = env.controller.toggle();
    assert.equal(r2.visible, false);
    assert.equal(env.controller.isVisible(), false);
    const r3 = env.controller.toggle();
    assert.equal(r3.visible, true);
    assert.equal(env.created.length, 1, '隐藏应复用同一对话窗，仅创建一次');
    assert.equal(env.getWin().calls.hide, 1);
  } finally {
    env.controller.dispose();
  }
});

test('B7 拖拽暂隐与松手重定位：拖拽期间不操作窗口位置，松手后按新坐标恢复', async () => {
  const env = makeControllerEnv();
  try {
    env.controller.show();
    const win = env.getWin();
    const boundsBefore = win.calls.setBounds.length;

    env.controller.handleDragStart();
    assert.equal(env.controller.isVisible(), false, '拖拽开始应暂隐对话窗');
    assert.equal(win.calls.hide, 1);
    assert.equal(win.calls.setBounds.length, boundsBefore, '拖拽期间不应反复重定位');

    env.setAnchor({ x: 1500, y: 200, width: 320, height: 380 });
    env.controller.handleDragEnd();
    assert.equal(env.controller.isVisible(), true, '松手后应重新显示');
    assert.equal(win.calls.showInactive, 2);
    const lastBounds = win.calls.setBounds[win.calls.setBounds.length - 1];
    assert.equal(lastBounds.width, 320);
    assert.equal(lastBounds.height, 420);
    assert.equal(env.controller.getDebugInfo().side, 'left');
    assert.equal(lastBounds.x, 1500 - 320 - 10);
    assert.equal(lastBounds.y, 200 + Math.round((380 - 420) / 2));
  } finally {
    env.controller.dispose();
  }
});

test('B8 对话窗 IPC：发送保留多轮历史、清空对话同时清空 chatService 历史、未授权拒绝、识图统一路由', async () => {
  let captured = 0;
  const screenCapture = {
    async capture() {
      captured += 1;
      return { ok: true, dataUrl: 'data:image/jpeg;base64,AAAA', width: 800, height: 600 };
    },
  };
  const env = makeControllerEnv({ screenCapture });
  try {
    env.controller.show();
    const win = env.getWin();
    const event = env.authEvent(win);

    // 未授权来源（伪造 sender）
    const denied = await env.ipc.invoke(CHAT_IPC_CHANNELS.getState, { sender: {}, senderFrame: {} });
    assert.deepEqual(denied, { ok: false, error: 'unauthorized' });

    const r1 = await env.ipc.invoke(CHAT_IPC_CHANNELS.send, event, { text: '第一句', withScreen: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.reply, '回复:第一句');
    const r2 = await env.ipc.invoke(CHAT_IPC_CHANNELS.send, event, { text: '第二句', withScreen: false });
    assert.equal(r2.reply, '回复:第二句');

    const state = await env.ipc.invoke(CHAT_IPC_CHANNELS.getState, event);
    assert.equal(state.ok, true);
    assert.equal(state.history.length, 4, '两轮对话应保留 4 条上下文消息');

    // 点亮查看屏幕：统一走 dispatchChatMessage → 截屏 → sendScreenMessage
    const vision = await env.ipc.invoke(CHAT_IPC_CHANNELS.send, event, { text: '帮我看看', withScreen: true });
    assert.equal(vision.ok, true);
    assert.equal(captured, 1);
    assert.equal(env.chatService.visionCalls, 1);
    assert.equal(vision.meta.engine, 'vision');

    const cleared = await env.ipc.invoke(CHAT_IPC_CHANNELS.clear, event);
    assert.equal(cleared.ok, true);
    assert.equal(env.chatService.cleared, 1);
    assert.equal(env.chatService.getHistory().length, 0);
    const afterClear = await env.ipc.invoke(CHAT_IPC_CHANNELS.getState, event);
    assert.deepEqual(afterClear.history, []);

    // 关闭按钮：收起但不销毁
    await env.ipc.invoke(CHAT_IPC_CHANNELS.close, event);
    assert.equal(env.controller.isVisible(), false);
    assert.equal(env.created.length, 1);
  } finally {
    env.controller.dispose();
  }
});

// ================================================================ C. 截屏双窗隐身 + finally 恢复

function makeOpacityWindow(name, log) {
  let opacity = 1;
  return {
    name,
    getOpacity: () => opacity,
    setOpacity(v) {
      opacity = v;
      log.push(`opacity:${name}:${v}`);
    },
    isDestroyed: () => false,
  };
}

test('C1 截屏同时隐身桌宠主窗与对话窗，拍完后按顺序恢复两者透明度为 1', async () => {
  const log = [];
  const petWin = makeOpacityWindow('pet', log);
  const chatWin = makeOpacityWindow('chat', log);
  const capture = createScreenCapture({
    hideDelayMs: 0,
    getWindows: () => [petWin, chatWin],
    screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 800, height: 600 }, scaleFactor: 1 }) },
    electron: {
      desktopCapturer: {
        async getSources() {
          log.push('capture');
          return [
            {
              display_id: '1',
              thumbnail: {
                getSize: () => ({ width: 800, height: 600 }),
                toJPEG: () => Buffer.from('fake-jpeg'),
              },
            },
          ];
        },
      },
    },
  });
  const shot = await capture.capture();
  assert.equal(shot.ok, true);
  assert.ok(shot.dataUrl.startsWith('data:image/jpeg;base64,'));
  assert.deepEqual(log, ['opacity:pet:0', 'opacity:chat:0', 'capture', 'opacity:pet:1', 'opacity:chat:1']);
  assert.equal(petWin.getOpacity(), 1);
  assert.equal(chatWin.getOpacity(), 1);
});

test('C2 截屏失败（getSources 抛错）时仍在 finally 恢复双窗透明度', async () => {
  const log = [];
  const petWin = makeOpacityWindow('pet', log);
  const chatWin = makeOpacityWindow('chat', log);
  const capture = createScreenCapture({
    hideDelayMs: 0,
    getWindows: () => [petWin, chatWin],
    screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 800, height: 600 }, scaleFactor: 1 }) },
    electron: {
      desktopCapturer: {
        async getSources() {
          log.push('capture-fail');
          throw new Error('boom');
        },
      },
    },
  });
  const shot = await capture.capture();
  assert.equal(shot.ok, false);
  assert.equal(shot.code, 'capture-failed');
  assert.deepEqual(log, [
    'opacity:pet:0',
    'opacity:chat:0',
    'capture-fail',
    'opacity:pet:1',
    'opacity:chat:1',
  ]);
  assert.equal(petWin.getOpacity(), 1);
  assert.equal(chatWin.getOpacity(), 1);
});

// ================================================================ D. 短期记忆栏更名与兼容

test('D1 formatMemorySummary 使用「短期记忆栏」标题，不再出现旧名', () => {
  const s = memoryMod.formatMemorySummary({
    enabled: true,
    importantNotes: [{ text: '喜欢蓝色' }],
    recentStudyLogs: [{ text: '数学小测 85 分' }],
  });
  assert.match(s, /【短期记忆栏】/);
  assert.match(s, /数学小测 85 分/);
  assert.ok(!s.includes('近几天学习表现'));
});

test('D2 浓缩草稿 AI 提示词与本地规则文案使用「短期记忆栏（近期日常聊天、近况状态、临时安排与学习表现）」', async () => {
  const calls = [];
  const summarizer = memoryMod.createAiSummarizer({
    aiClient: {
      async sendChatMessage(input) {
        calls.push(input);
        return {
          ok: true,
          content: JSON.stringify({ importantNotes: ['喜欢蓝色'], recentStudyLogs: ['最近在复习高数第三章'] }),
        };
      },
    },
    getConfig: () => ({ presetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k', chatModel: 'm' }),
  });
  const res = await summarizer({
    maxChars: 2000,
    importantNotes: [{ text: '喜欢蓝色' }],
    recentStudyLogs: [{ text: '最近在复习高数第三章' }],
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].systemPrompt.includes('短期记忆栏'));
  assert.ok(calls[0].systemPrompt.includes('近期日常聊天、近况状态、临时安排与学习表现'));
  assert.ok(!calls[0].systemPrompt.includes('近几天学习表现'));
});

test('D3 memory.json 保留 recentStudyLogs 字段并平滑兼容旧键 shortTermLogs 读取/保存', (t) => {
  const dir = tmpDir(t, 'polish-mem-');
  writeFile(
    path.join(dir, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      maxChars: 2000,
      importantNotes: [],
      shortTermLogs: [{ id: 'old-1', text: '旧键里的近况记录', createdAt: '2026-01-01T00:00:00.000Z' }],
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  );
  const store = memoryMod.createMemoryStore({ dataDir: dir });
  const mem = store.getMemory();
  assert.ok(Array.isArray(mem.recentStudyLogs));
  assert.equal(mem.recentStudyLogs[0].text, '旧键里的近况记录');

  const saved = store.saveMemory({
    shortTermLogs: [{ id: 'new-1', text: '临时安排：周五组会', createdAt: '2026-02-02T00:00:00.000Z' }],
  });
  assert.equal(saved.ok, true);
  const disk = readJSON(path.join(dir, 'memory.json'));
  assert.ok(Array.isArray(disk.recentStudyLogs));
  assert.equal(disk.recentStudyLogs[0].text, '临时安排：周五组会');
  assert.equal(disk.shortTermLogs, undefined, '落盘仍只写 recentStudyLogs 字段');
});

test('D4 设置页 / 系统提示词注入 / 说明文档统一使用「短期记忆栏」，旧名不再出现', () => {
  const settingsHtml = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/index.html'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/settings.js'), 'utf8');
  const chatService = fs.readFileSync(path.join(APP_ROOT, 'src/main/chat-service.js'), 'utf8');
  const memoryStore = fs.readFileSync(path.join(APP_ROOT, 'src/main/memory-store.js'), 'utf8');
  const readme = fs.readFileSync(path.join(APP_ROOT, 'data/README.md'), 'utf8');
  const all = settingsHtml + settingsJs + chatService + memoryStore + readme;

  assert.ok(settingsHtml.includes('短期记忆栏'));
  assert.ok(settingsHtml.includes('近期日常聊天、近况状态、临时安排与学习表现'));
  assert.ok(settingsJs.includes("'短期记忆栏'"));
  assert.ok(chatService.includes('短期记忆栏'));
  assert.ok(memoryStore.includes('【短期记忆栏】'));
  assert.ok(readme.includes('短期记忆栏'));
  assert.ok(!all.includes('近几天学习表现'), '设置页/提示词/文档中不应残留旧名「近几天学习表现」');
});

test('D5 设置页提供「思考速度」四档下拉（low / medium / high / default）并在设置脚本中读写 reasoningEffort', () => {
  const html = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(APP_ROOT, 'src/renderer/settings/settings.js'), 'utf8');
  assert.ok(html.includes('id="ai-reasoning-effort"'));
  assert.ok(html.includes('快速响应 (low)'));
  assert.ok(html.includes('均衡 (medium)'));
  assert.ok(html.includes('深度思考 (high)'));
  assert.ok(html.includes('模型默认 (不指定)'));
  assert.ok(html.includes('value="low"'));
  assert.ok(html.includes('value="medium"'));
  assert.ok(html.includes('value="high"'));
  assert.ok(html.includes('value="default"'));
  assert.ok(js.includes('ai-reasoning-effort'));
  assert.ok(js.includes('reasoningEffort'));
  // 主进程设置窗口白名单允许保存 reasoningEffort
  const settingsWindow = fs.readFileSync(path.join(APP_ROOT, 'src/main/settings-window.js'), 'utf8');
  assert.ok(settingsWindow.includes("'reasoningEffort'"));
  assert.ok(settingsWindow.includes('shortTermLogs'));
});
