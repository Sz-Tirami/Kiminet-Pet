'use strict';

/* 单元测试：src/main/chat-service.js（Task 2.1：基米奈人设 + 多轮上下文 + 未配置优雅提示） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const chat = require(path.resolve(__dirname, '../../src/main/chat-service.js'));

const TSUNDERE_RE = /哼|才不是|才不|勉强|本喵|笨蛋/;

test('导出契约：新老接口齐全，系统提示词与提示语带基米奈傲娇猫娘设定', () => {
  assert.equal(typeof chat.createChatService, 'function');
  assert.equal(typeof chat.generateLocalReply, 'function');
  assert.equal(typeof chat.normalizeChatText, 'function');
  assert.equal(chat.MAX_CHAT_TEXT_LENGTH, 500);
  assert.equal(chat.DEFAULT_MAX_HISTORY_TURNS, 10);
  assert.equal(typeof chat.KIMINA_SYSTEM_PROMPT, 'string');
  assert.match(chat.KIMINA_SYSTEM_PROMPT, /基米奈/);
  assert.match(chat.KIMINA_SYSTEM_PROMPT, /傲娇/);
  assert.match(chat.KIMINA_SYSTEM_PROMPT, /猫娘/);
  assert.match(chat.KIMINA_SYSTEM_PROMPT, /颜文字/);
  assert.match(chat.KIMINA_SYSTEM_PROMPT, /精炼|气泡/);
  assert.match(chat.KIMINA_SYSTEM_PROMPT, /本喵/);
  assert.match(chat.SETUP_HINT, TSUNDERE_RE);
  assert.match(chat.SETUP_HINT, /基础设置/);
  assert.match(chat.SETUP_HINT, /AI 大脑配置/);
  assert.equal(typeof chat.KIMINA_VISION_SYSTEM_PROMPT, 'string');
  assert.deepEqual(Object.keys(chat.REPLY_TEMPLATES).sort(), ['default', 'farewell', 'greeting', 'praise', 'question', 'thanks']);
});

test('normalizeChatText：字符串/{text}/非法输入/压缩空白/500 截断不劈代理对', () => {
  assert.equal(chat.normalizeChatText('  你好   世界  '), '你好 世界');
  assert.equal(chat.normalizeChatText({ text: '  在吗  ' }), '在吗');
  assert.equal(chat.normalizeChatText('a'.repeat(500) + 'b'.repeat(10)), 'a'.repeat(500));
  const emoji = chat.normalizeChatText('a'.repeat(499) + '😀');
  assert.equal(emoji, 'a'.repeat(499));
  for (const bad of [null, undefined, 0, 123, true, [], ['x'], { text: 1 }, { text: '   ' }, () => 'x']) {
    assert.equal(chat.normalizeChatText(bad), '');
  }
});

test('generateLocalReply：保留离线傲娇模板（分类/引用截断/轮换）', () => {
  const r = chat.generateLocalReply('你好', { index: 0 });
  assert.equal(r, chat.REPLY_TEMPLATES.greeting[0].split('{quote}').join('你好'));
  assert.match(chat.generateLocalReply('今天吃了个包子'), TSUNDERE_RE);
  const long = chat.generateLocalReply('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十', { index: 0 });
  assert.ok(long.includes('…'));
  assert.match(chat.generateLocalReply('？？？'), TSUNDERE_RE);
});

test('createChatService：空白/非法输入返回 error:"empty"，不调用 AI 客户端', async () => {
  let calls = 0;
  const svc = chat.createChatService({
    config: { baseUrl: 'https://x', apiKey: 'k', chatModel: 'm' },
    aiClient: {
      isReady: () => ({ ready: true }),
      sendChatMessage: async () => {
        calls += 1;
        return { ok: true, content: '哼' };
      },
    },
  });
  for (const bad of ['', '   ', '\n\t', null, undefined, 0, 42, {}, [], { text: '  ' }]) {
    assert.deepEqual(await svc.sendMessage(bad), { ok: false, error: 'empty' });
  }
  assert.equal(calls, 0);
});

function makeFakeClient(handler) {
  const calls = { chat: [], vision: [] };
  return {
    calls,
    isReady(config, mode) {
      if (!config.apiKey && !config.allowEmptyKey) return { ready: false, code: 'missing-api-key', message: '还没有填写 API Key' };
      return { ready: true };
    },
    async sendChatMessage(req) {
      calls.chat.push(req);
      if (typeof handler === 'function') return handler(req);
      return { ok: true, content: '哼，本喵听见「' + req.text + '」了啦。', model: 'mock-model', latencyMs: 12 };
    },
    async sendVisionMessage(req) {
      calls.vision.push(req);
      return { ok: true, content: '图里是二元一次方程。' };
    },
  };
}

test('未填 API Key（非本地免密预设）：优雅返回傲娇猫娘中文提示，不调用客户端、不抛错、历史不污染', async () => {
  const client = makeFakeClient();
  const svc = chat.createChatService({
    aiClient: client,
    config: { presetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: '', chatModel: 'deepseek-chat' },
    now: () => '2026-12-15T08:00:00.000Z',
  });
  const res = await svc.sendMessage('你好呀');
  assert.equal(res.ok, true);
  assert.match(res.reply, TSUNDERE_RE);
  assert.match(res.reply, /右键托盘图标/);
  assert.match(res.reply, /基础设置/);
  assert.match(res.reply, /AI 大脑配置/);
  assert.match(res.reply, /API Key/);
  assert.equal(res.meta.engine, 'ai-unconfigured');
  assert.equal(res.meta.needsConfig, true);
  assert.equal(res.meta.code, 'missing-api-key');
  assert.equal(res.meta.at, '2026-12-15T08:00:00.000Z');
  assert.equal(client.calls.chat.length, 0);
  assert.deepEqual(svc.getHistory(), []);
});

test('完全没有配置来源：同样返回优雅傲娇提示（engine=ai-unconfigured）', async () => {
  const warns = [];
  const svc = chat.createChatService({ aiClient: makeFakeClient(), warn: (m) => warns.push(m) });
  const res = await svc.sendMessage('在吗');
  assert.equal(res.ok, true);
  assert.match(res.reply, TSUNDERE_RE);
  assert.equal(res.meta.engine, 'ai-unconfigured');
  assert.deepEqual(warns, []);
});

test('已配置：调用 AI 客户端，注入基米奈系统提示词并返回真实回复与 meta', async () => {
  const client = makeFakeClient();
  const svc = chat.createChatService({
    aiClient: client,
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', chatModel: 'qwen2.5:7b' },
    now: () => '2026-12-15T09:00:00.000Z',
  });
  // 本地免密场景用独立 fake：isReady 模拟 client 对本地预设放行（真实判定见 ai-core 测试）
  client.isReady = () => ({ ready: true });
  const res = await svc.sendMessage('  讲一下牛顿第一定律  ');
  assert.equal(res.ok, true);
  assert.equal(res.reply, '哼，本喵听见「讲一下牛顿第一定律」了啦。');
  assert.deepEqual(res.meta, {
    engine: 'ai',
    at: '2026-12-15T09:00:00.000Z',
    model: 'mock-model',
    latencyMs: 12,
  });
  assert.equal(client.calls.chat.length, 1);
  const req = client.calls.chat[0];
  assert.equal(req.systemPrompt, chat.KIMINA_SYSTEM_PROMPT);
  assert.equal(req.text, '讲一下牛顿第一定律');
  assert.deepEqual(req.history, []);
  assert.deepEqual(svc.getHistory(), [
    { role: 'user', content: '讲一下牛顿第一定律' },
    { role: 'assistant', content: '哼，本喵听见「讲一下牛顿第一定律」了啦。' },
  ]);
});

test('多轮上下文：自动携带历史；超过 10 轮裁剪为最近 10 轮（20 条消息）；clearHistory 清空', async () => {
  const client = makeFakeClient((req) => ({ ok: true, content: `回${req.text}` }));
  const svc = chat.createChatService({ aiClient: client, config: { apiKey: 'k' } });
  client.isReady = () => ({ ready: true });

  await svc.sendMessage('第1句');
  await svc.sendMessage('第2句');
  let req = client.calls.chat[1];
  assert.deepEqual(req.history, [
    { role: 'user', content: '第1句' },
    { role: 'assistant', content: '回第1句' },
  ]);

  for (let i = 3; i <= 12; i += 1) {
    await svc.sendMessage(`第${i}句`);
  }
  // 共 12 轮 → 第 12 轮请求携带此前最近 10 轮（第 2~11 句）
  const lastReq = client.calls.chat[11];
  assert.equal(lastReq.history.length, 20);
  assert.equal(lastReq.history[0].content, '第2句');
  assert.equal(lastReq.history[0].role, 'user');
  assert.equal(lastReq.history[1].content, '回第2句');
  assert.equal(lastReq.history[1].role, 'assistant');
  assert.equal(lastReq.history[18].content, '第11句');
  assert.equal(lastReq.history[19].content, '回第11句');
  // 第 12 轮完成后内部历史同样保留最近 10 轮（第 3~12 句）
  assert.equal(svc.getHistory().length, 20);
  assert.equal(svc.getHistory()[0].content, '第3句');
  assert.equal(svc.getHistory()[19].content, '回第12句');

  // getHistory 返回副本，外部篡改不影响内部
  const copy = svc.getHistory();
  copy.push({ role: 'user', content: 'x' });
  assert.equal(svc.getHistory().length, 20);

  assert.deepEqual(svc.clearHistory(), { ok: true });
  assert.deepEqual(svc.getHistory(), []);
  await svc.sendMessage('清空后的第一句');
  assert.deepEqual(client.calls.chat[12].history, []);
});

test('AI 调用失败：返回友好中文傲娇提示（ok:true, engine=ai-error），历史不污染，日志不含明文 Key', async () => {
  const secret = 'sk-test-SECRET-KEY-123456';
  const warns = [];
  const client = makeFakeClient(() => ({
    ok: false,
    code: 'rate-limited',
    message: '请求太频繁或额度不足，请稍后再试',
  }));
  client.isReady = () => ({ ready: true });
  const svc = chat.createChatService({
    aiClient: client,
    config: { presetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', apiKey: secret, chatModel: 'deepseek-chat' },
    warn: (m) => warns.push(m),
  });

  await svc.sendMessage('第一轮正常吗');
  // 上面 fake 返回失败
  const res = await svc.sendMessage('再试一次');
  assert.equal(res.ok, true);
  assert.match(res.reply, TSUNDERE_RE);
  assert.match(res.reply, /脑袋有点卡/);
  assert.match(res.reply, /请求太频繁或额度不足/);
  assert.match(res.reply, /AI 大脑配置/);
  assert.equal(res.meta.engine, 'ai-error');
  assert.equal(res.meta.error, 'rate-limited');
  assert.deepEqual(svc.getHistory(), [], '失败轮次不应写入上下文');
  assert.ok(warns.length >= 2);
  for (const w of warns) {
    assert.ok(w.startsWith('[Hakimi]'));
    assert.ok(!w.includes(secret), `日志不得泄露明文 Key：${w}`);
  }
});

test('AI 客户端抛异常 / 返回空内容：均被捕获并返回友好提示，不向外抛错', async () => {
  const warns = [];
  const throwing = chat.createChatService({
    aiClient: {
      isReady: () => ({ ready: true }),
      sendChatMessage: async () => {
        throw new Error('boom');
      },
    },
    config: { apiKey: 'k' },
    warn: (m) => warns.push(m),
  });
  const r1 = await throwing.sendMessage('你好');
  assert.equal(r1.ok, true);
  assert.equal(r1.meta.engine, 'ai-error');
  assert.equal(r1.meta.error, 'client-exception');
  assert.match(r1.reply, TSUNDERE_RE);

  const empty = chat.createChatService({
    aiClient: { isReady: () => ({ ready: true }), sendChatMessage: async () => ({ ok: true, content: '   ' }) },
    config: { apiKey: 'k' },
    warn: (m) => warns.push(m),
  });
  const r2 = await empty.sendMessage('你好');
  assert.equal(r2.ok, true);
  assert.equal(r2.meta.error, 'empty-response');
  assert.match(r2.reply, /模型没有返回内容/);
  assert.ok(warns.some((w) => w.includes('client-exception')));
});

test('系统提示词与超长回复保护：自定义 systemPrompt 生效；超长回复截断至 ≤1801 字', async () => {
  const client = makeFakeClient(() => ({ ok: true, content: '喵'.repeat(3000) }));
  client.isReady = () => ({ ready: true });
  const svc = chat.createChatService({ aiClient: client, config: { apiKey: 'k' }, systemPrompt: '自定义人设' });
  const res = await svc.sendMessage('长一点');
  assert.equal(client.calls.chat[0].systemPrompt, '自定义人设');
  assert.ok(res.reply.length <= 1801, `回复应被截断：${res.reply.length}`);
  assert.ok(res.reply.endsWith('…'));
  // 写入历史的是截断后的版本
  assert.equal(svc.getHistory()[1].content, res.reply);
});

test('sendVisionMessage：透传文本 + data URL 图片与识图系统提示词（为 Task 2.2 预留）', async () => {
  const client = makeFakeClient();
  client.isReady = () => ({ ready: true });
  const svc = chat.createChatService({ aiClient: client, config: { apiKey: 'k' } });
  const img = 'data:image/jpeg;base64,AAAA';
  const res = await svc.sendVisionMessage({ text: '这题怎么做', images: [img] });
  assert.deepEqual(res, { ok: true, content: '图里是二元一次方程。' });
  assert.equal(client.calls.vision.length, 1);
  const req = client.calls.vision[0];
  assert.equal(req.text, '这题怎么做');
  assert.deepEqual(req.images, [img]);
  assert.equal(req.systemPrompt, chat.KIMINA_VISION_SYSTEM_PROMPT);

  // 无配置 → 优雅失败
  const noCfg = chat.createChatService({ aiClient: makeFakeClient() });
  const r2 = await noCfg.sendVisionMessage({ text: 'x', images: [img] });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'missing-config');

  // 识图客户端抛异常被捕获
  const bad = chat.createChatService({
    aiClient: {
      isReady: () => ({ ready: true }),
      sendChatMessage: async () => ({ ok: true, content: 'x' }),
      sendVisionMessage: async () => {
        throw new Error('vision-boom');
      },
    },
    config: { apiKey: 'k' },
    warn: () => {},
  });
  const r3 = await bad.sendVisionMessage({ text: 'x', images: [img] });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'client-exception');

  // 客户端未实现识图入口 → vision-unavailable
  const noVision = chat.createChatService({
    aiClient: { isReady: () => ({ ready: true }), sendChatMessage: async () => ({ ok: true, content: 'x' }) },
    config: { apiKey: 'k' },
  });
  const r4 = await noVision.sendVisionMessage({ text: 'x', images: [img] });
  assert.equal(r4.ok, false);
  assert.equal(r4.code, 'vision-unavailable');
});
