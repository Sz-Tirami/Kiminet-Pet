'use strict';

/* 集成/单元测试（Task 2.2）：
 * - 一句看屏幕：关键词识别、0.1s 隐身截屏与 finally 必恢复透明度、IPC 路由与降级
 * - 双栏记忆：读写/自动记事/满额草稿未批准绝不覆盖原文件/批准替换/取消保留
 * - 人设：data/persona.json 落盘、聊天优先注入、拼接已开启记忆摘要
 * - 获取模型：fetchModels 解析 data/models、去重排序、去 models/ 前缀、错误脱敏
 * 全部使用临时目录与 127.0.0.1 Mock HTTP，不访问外网、不污染真实 data/。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir } = require('../fixtures/tmp-utils.js');
const aiConfig = require('../../src/main/ai-config.js');
const aiClientMod = require('../../src/main/ai-client.js');
const chatMod = require('../../src/main/chat-service.js');
const memoryMod = require('../../src/main/memory-store.js');
const personaMod = require('../../src/main/persona-store.js');
const screenMod = require('../../src/main/screen-capture.js');
const settingsWindowMod = require('../../src/main/settings-window.js');
const { registerIpcHandlers } = require('../../src/main/ipc.js');
const { CHANNELS } = require('../../src/shared/ipc.js');
const chatUI = require('../../src/renderer/js/chat-ui.js');

// ---------------------------------------------------------------- 工具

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
          res.end(JSON.stringify({ error: { message: 'mock error' } }));
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        port: server.address().port,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function okCompletion(content) {
  return JSON.stringify({
    choices: [{ index: 0, message: { role: 'assistant', content } }],
    model: 'mock-model',
  });
}

// ================================================================ 模块 A：看屏幕识图

test('detectVisionIntent：常见看屏幕/看题/看报错说法命中，普通闲聊不误触', () => {
  for (const text of ['看屏幕', '看下屏幕', '帮我看下屏幕', '看下这题', '看这题怎么做', '看这个报错', '看报错', '帮我看看屏幕', '你能看看屏幕上的东西吗', '看下屏幕截图']) {
    assert.equal(screenMod.detectVisionIntent(text), true, `应命中：${text}`);
  }
  for (const text of ['你好', '今天天气怎么样', '说明一下这道题的知识点', '', null, undefined, 123, {}]) {
    assert.equal(screenMod.detectVisionIntent(text), false, `不应命中：${String(text)}`);
  }
  assert.equal(screenMod.DEFAULT_HIDE_DELAY_MS, 90, '默认隐身等待应在 80~100ms');
});

test('screen-capture：先 setOpacity(0) 等 ~90ms 再截主屏，成功输出压缩 JPEG data URL，finally 恢复透明度', async () => {
  const events = [];
  const calls = [];
  let qualityUsed = 0;
  function makeImage(w, h) {
    return {
      getSize: () => ({ width: w, height: h }),
      resize: ({ width, height, quality }) => {
        calls.push({ width, height, quality });
        return makeImage(width, height);
      },
      toJPEG: (q) => {
        qualityUsed = q;
        return Buffer.from([1, 2, 3]);
      },
    };
  }
  const win = {
    isDestroyed: () => false,
    setOpacity: (v) => events.push(`opacity:${v}`),
  };
  const capture = screenMod.createScreenCapture({
    hideDelayMs: 10,
    getWindow: () => win,
    screen: { getPrimaryDisplay: () => ({ id: 'disp-1', size: { width: 2560, height: 1440 }, scaleFactor: 1 }) },
    desktopCapturer: {
      getSources: async (opts) => {
        events.push('getSources');
        assert.deepEqual(opts.types, ['screen']);
        assert.equal(opts.fetchWindowIcons, false);
        return [{ display_id: 'other', thumbnail: makeImage(100, 100) }, { display_id: 'disp-1', thumbnail: makeImage(2560, 1440) }];
      },
    },
  });
  const res = await capture.capture();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.dataUrl.startsWith('data:image/jpeg;base64,'), '应输出 JPEG data URL');
  assert.equal(res.width, 1280, '最长边应压缩到 1280');
  assert.equal(res.height, 720);
  assert.equal(qualityUsed, 80, 'JPEG 质量约 0.8');
  assert.deepEqual(calls[0], { width: 1280, height: 720, quality: 'good' });
  assert.deepEqual(events, ['opacity:0', 'getSources', 'opacity:1'], '必须先隐身→截屏→恢复透明度');
});

test('screen-capture：截屏失败/抛异常/无窗口 时仍在 finally 恢复 setOpacity(1)，返回友好中文错误', async () => {
  const order = [];
  const win = {
    isDestroyed: () => false,
    setOpacity: (v) => order.push(`opacity:${v}`),
  };
  const failing = screenMod.createScreenCapture({
    hideDelayMs: 0,
    getWindow: () => win,
    desktopCapturer: {
      getSources: async () => {
        throw new Error('权限被拒绝');
      },
    },
  });
  const r1 = await failing.capture();
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'capture-failed');
  assert.match(r1.message, /权限被拒绝/);
  assert.deepEqual(order, ['opacity:0', 'opacity:1'], '失败也必须恢复透明度');

  order.length = 0;
  const empty = screenMod.createScreenCapture({
    hideDelayMs: 0,
    getWindow: () => win,
    desktopCapturer: { getSources: async () => [] },
  });
  const r2 = await empty.capture();
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'no-source');
  assert.deepEqual(order, ['opacity:0', 'opacity:1']);

  order.length = 0;
  const noWin = screenMod.createScreenCapture({ getWindow: () => null, desktopCapturer: { getSources: async () => [] } });
  const r3 = await noWin.capture();
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'no-window');

  const noDc = screenMod.createScreenCapture({ getWindow: () => win, hideDelayMs: 0, desktopCapturer: null });
  const r4 = await noDc.capture();
  assert.equal(r4.ok, false);
  assert.equal(r4.code, 'capturer-unavailable');
});

// ================================================================ 模块 D：获取模型

test('buildModelsUrl / normalizeModelList：地址拼接与 data/models 双格式解析、去 models/ 前缀、去重排序', () => {
  assert.equal(aiClientMod.buildModelsUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1/models');
  assert.equal(aiClientMod.buildModelsUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/models');
  assert.equal(aiClientMod.buildModelsUrl('https://api.deepseek.com/v1/chat/completions'), 'https://api.deepseek.com/v1/models');
  assert.equal(aiClientMod.buildModelsUrl('https://x.com/v1/models'), 'https://x.com/v1/models');
  assert.equal(aiClientMod.buildModelsUrl(''), '');
  assert.equal(aiClientMod.buildModelsUrl('not-a-url'), '');

  assert.deepEqual(
    aiClientMod.normalizeModelList({ data: [{ id: 'models/gemini-3.5-flash' }, { id: 'deepseek-chat' }, { id: 'models/gemini-3.5-flash' }] }),
    ['deepseek-chat', 'gemini-3.5-flash']
  );
  assert.deepEqual(
    aiClientMod.normalizeModelList({ models: [{ name: 'models/zeta' }, { name: 'alpha' }, { name: 'models/zeta' }, { id: 'beta' }] }),
    ['alpha', 'beta', 'zeta']
  );
  assert.deepEqual(aiClientMod.normalizeModelList({}), []);
});

test('fetchModels：GET {baseUrl}/models，带 Bearer；解析 data/models 两种返回；错误脱敏不含明文 Key', async (t) => {
  const secret = 'sk-models-SECRET-888';
  const server = await startMockServer((entry, res) => {
    if (entry.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'models/gemini-3.5-flash' }, { id: 'deepseek-chat' }, { id: 'models/gemini-3.5-flash' }] }));
      return;
    }
    if (entry.url === '/v2/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/qwen2.5:7b' }, { name: 'deepseek-chat' }] }));
      return;
    }
    if (entry.url === '/bad/models') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}` } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  t.after(() => server.close());

  const warns = [];
  const client = aiClientMod.createAiClient({ timeoutMs: 3000, warn: (m) => warns.push(m) });
  const r1 = await client.fetchModels({
    presetId: 'custom',
    baseUrl: server.baseUrl,
    apiKey: secret,
    chatModel: 'x',
  });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.deepEqual(r1.models, ['deepseek-chat', 'gemini-3.5-flash']);
  assert.equal(r1.count, 2);
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, '/v1/models');
  assert.equal(server.requests[0].headers.authorization, `Bearer ${secret}`);

  const r2 = await client.fetchModels({
    presetId: 'custom',
    baseUrl: `http://127.0.0.1:${server.port}/v2`,
    apiKey: secret,
    chatModel: 'x',
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.models, ['deepseek-chat', 'qwen2.5:7b']);

  const r3 = await client.fetchModels({
    presetId: 'custom',
    baseUrl: `http://127.0.0.1:${server.port}/bad`,
    apiKey: secret,
    chatModel: 'x',
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'invalid-api-key');
  assert.match(r3.message, /API Key 无效|没有访问权限/);
  assert.ok(!r3.message.includes(secret), '错误文案不得含明文 Key');
  for (const w of warns) assert.ok(!w.includes(secret), '日志不得含明文 Key');

  const noKey = await client.fetchModels({ presetId: 'custom', baseUrl: 'https://example.com/v1', apiKey: '', chatModel: 'x' });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.code, 'missing-api-key');

  const badUrl = await client.fetchModels({ presetId: 'custom', baseUrl: 'ftp://x', apiKey: 'k', chatModel: 'x' });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, 'invalid-base-url');
});

// ================================================================ 模块 B：记忆存储与草稿审核

test('extractMemoryNote：识别「记住/帮我记一下/记下来」并过滤疑问句与空内容', () => {
  assert.equal(memoryMod.extractMemoryNote('记住，我喜欢吃草莓'), '我喜欢吃草莓');
  assert.equal(memoryMod.extractMemoryNote('帮我记一下：明天交数学作业'), '明天交数学作业');
  assert.equal(memoryMod.extractMemoryNote('记下来，周五下午有英语考试'), '周五下午有英语考试');
  assert.equal(memoryMod.extractMemoryNote('记住我喜欢蓝色。'), '我喜欢蓝色');
  assert.equal(memoryMod.extractMemoryNote('你记住了吗？'), '');
  assert.equal(memoryMod.extractMemoryNote('还记得那次考试吗'), '');
  assert.equal(memoryMod.extractMemoryNote('帮我把房间收拾一下'), '');
  assert.equal(memoryMod.extractMemoryNote('记住'), '');
  assert.equal(memoryMod.extractMemoryNote(''), '');
});

test('memory-store：读写/自动记事/暴露学习记录接口/关闭开关/损坏不覆盖/原子写入无 .tmp 残留', (t) => {
  const dataDir = tmpDir(t, 'mem-store-');
  const warns = [];
  const store = memoryMod.createMemoryStore({ dataDir, warn: (m) => warns.push(m) });
  const file = path.join(dataDir, 'memory.json');

  // 缺失：默认值、不创建文件
  const initial = store.getMemory();
  assert.equal(initial.enabled, true);
  assert.equal(initial.maxChars, 2000);
  assert.deepEqual(initial.importantNotes, []);
  assert.deepEqual(initial.recentStudyLogs, []);
  assert.equal(initial.pendingCompaction, null);
  assert.equal(fs.existsSync(file), false);

  // 添加备忘（重复文本不重复写入）+ 学习记录
  const a1 = store.addNote('喜欢蓝色', { source: 'chat' });
  assert.equal(a1.ok, true);
  assert.equal(a1.added, true);
  const a2 = store.addNote('喜欢蓝色');
  assert.equal(a2.added, false);
  assert.equal(a2.duplicate, true);
  const log1 = store.addRecentStudyLog('数学小测 85 分');
  assert.equal(log1.ok, true);
  assert.equal(log1.added, true);
  assert.equal(store.getMemory().importantNotes.length, 1);
  assert.equal(store.getMemory().recentStudyLogs.length, 1);

  assert.equal(fs.existsSync(file), true);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.importantNotes[0].text, '喜欢蓝色');
  assert.equal(disk.recentStudyLogs[0].text, '数学小测 85 分');
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')), []);

  // 字数统计：4 + 9 = 13
  const stats = store.getStats();
  assert.equal(stats.chars, 13);
  assert.equal(stats.maxChars, 2000);
  assert.equal(stats.overLimit, false);
  assert.equal(store.getMemory().enabled, true);

  // 关闭总开关后自动记事跳过
  store.setEnabled(false);
  const a3 = store.addNote('不会被记下');
  assert.equal(a3.ok, false);
  assert.equal(a3.disabled, true);
  assert.equal(store.getMemory().importantNotes.length, 1);
  store.setEnabled(true);

  // 更新/删除
  store.updateNote(store.getMemory().importantNotes[0].id, '最喜欢蓝色');
  assert.equal(store.getMemory().importantNotes[0].text, '最喜欢蓝色');
  store.deleteNote(store.getMemory().importantNotes[0].id);
  assert.equal(store.getMemory().importantNotes.length, 0);

  // 损坏文件：warn 并忽略，不覆盖原文件
  fs.writeFileSync(file, '{ broken', 'utf8');
  const store2 = memoryMod.createMemoryStore({ dataDir, warn: (m) => warns.push(m) });
  const broken = store2.getMemory();
  assert.equal(broken.enabled, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken', '损坏文件不得被覆盖');
  assert.ok(warns.some((w) => w.includes('损坏') || w.includes('非法')));
});

test('memory-store 满额拟草稿：仅写 pendingCompaction，未批准前原双栏数据与文件原样不动；批准才替换，取消保留原版', async (t) => {
  const dataDir = tmpDir(t, 'mem-draft-');
  const store = memoryMod.createMemoryStore({ dataDir });
  const file = path.join(dataDir, 'memory.json');

  // 构造满额记忆：maxChars=500，两栏合计 ≥ 500 字（含重复学习流水账供本地规则去重/裁剪）
  store.setMaxChars(500);
  assert.equal(store.getMemory().maxChars, 500);
  store.addNote('重要：数学错题本每周日整理一次');
  for (let i = 0; i < 8; i += 1) {
    store.addRecentStudyLog(`第${i + 1}天学习记录：${'认真完成了数学和英语练习并订正错题'.repeat(3)}`);
  }
  // 直接写入一批含重复条的旧记忆（绕过 addNote 去重，用于验证浓缩）
  const many = [];
  for (let i = 0; i < 5; i += 1) many.push({ text: `第${i + 1}次流水账：${'背单词和做数学题'.repeat(24)}` });
  let saved = store.saveMemory({ importantNotes: [{ text: '重要：数学错题本每周日整理一次' }], recentStudyLogs: many });
  assert.equal(saved.ok, true);
  const beforeMemory = store.getMemory();
  const beforeChars = store.getStats().chars;
  assert.ok(beforeChars >= 500, `应达到警戒线，实际 ${beforeChars}`);
  assert.equal(store.getStats().overLimit, true);
  const beforeFile = fs.readFileSync(file, 'utf8');

  // 自动触发（满额）也只生成草稿
  const auto = await store.maybeCreateCompactionDraft();
  assert.equal(auto.ok, true);
  assert.equal(auto.generated, true);
  assert.equal(auto.draft.engine, 'local');
  assert.ok(auto.draft.afterChars <= auto.draft.beforeChars);
  // 原数据未变（内存 + 磁盘）
  let after = store.getMemory();
  assert.deepEqual(after.importantNotes, beforeMemory.importantNotes, '未批准前重要备忘不得变化');
  assert.deepEqual(after.recentStudyLogs, beforeMemory.recentStudyLogs, '未批准前学习表现不得变化');
  assert.ok(after.pendingCompaction, '应存在待审草稿');
  const diskBefore = JSON.parse(beforeFile);
  const diskAfter = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(diskAfter.importantNotes, diskBefore.importantNotes);
  assert.deepEqual(diskAfter.recentStudyLogs, diskBefore.recentStudyLogs);
  assert.ok(diskAfter.pendingCompaction && Array.isArray(diskAfter.pendingCompaction.after.importantNotes));

  // 已存在待审草稿且未变化：不重复生成
  const again = await store.maybeCreateCompactionDraft();
  assert.equal(again.skipped, true);

  // 取消：清除草稿，原记忆不变
  const cancelled = store.cancelCompaction();
  assert.equal(cancelled.ok, true);
  assert.equal(store.getMemory().pendingCompaction, null);
  assert.deepEqual(store.getMemory().importantNotes, beforeMemory.importantNotes);
  assert.deepEqual(store.getMemory().recentStudyLogs, beforeMemory.recentStudyLogs);

  // 再拟草稿 → 批准替换：此刻才落盘替换
  const draftRes = await store.generateCompactionDraft();
  assert.equal(draftRes.ok, true);
  const draftAfter = draftRes.draft.after;
  const approved = store.approveCompaction();
  assert.equal(approved.ok, true);
  const finalMem = store.getMemory();
  assert.equal(finalMem.pendingCompaction, null);
  assert.deepEqual(finalMem.importantNotes, draftAfter.importantNotes);
  assert.deepEqual(finalMem.recentStudyLogs, draftAfter.recentStudyLogs);
  assert.ok(store.getStats().chars <= beforeChars);
  // 磁盘也被替换
  const diskFinal = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(diskFinal.pendingCompaction, null);
  assert.equal(diskFinal.importantNotes.length, draftAfter.importantNotes.length);
  // 新实例读取到替换后的结果
  const reloaded = memoryMod.createMemoryStore({ dataDir }).getMemory();
  assert.equal(reloaded.importantNotes[0].text, '重要：数学错题本每周日整理一次');
  // 无草稿时批准返回明确错误
  assert.equal(store.approveCompaction().ok, false);
});

test('memory-store：AI 浓缩回调生效（engine=ai），AI 失败/返回垃圾时回落本地规则且不抛错', async (t) => {
  const dataDir = tmpDir(t, 'mem-ai-');
  const store = memoryMod.createMemoryStore({ dataDir });
  store.addNote('喜欢蓝色');
  store.addRecentStudyLog('数学考了 90 分，英语要加油');

  const ai = await store.generateCompactionDraft({
    summarize: async () => ({
      ok: true,
      importantNotes: ['喜欢蓝色（保留）'],
      recentStudyLogs: ['数学 90 分'],
    }),
  });
  assert.equal(ai.ok, true);
  assert.equal(ai.draft.engine, 'ai');
  assert.equal(ai.draft.after.importantNotes[0].text, '喜欢蓝色（保留）');
  assert.equal(store.getMemory().importantNotes[0].text, '喜欢蓝色', 'AI 草稿也不得直接覆盖原数据');

  const fallback = await store.generateCompactionDraft({
    summarize: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.draft.engine, 'local');
  assert.deepEqual(fallback.draft.after.importantNotes.map((x) => x.text), ['喜欢蓝色']);

  // 空记忆生成草稿 → 明确提示，不落空草稿
  const emptyDir = tmpDir(t, 'mem-empty-');
  const emptyStore = memoryMod.createMemoryStore({ dataDir: emptyDir });
  const empty = await emptyStore.generateCompactionDraft({});
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty');
  assert.match(empty.message, /空/);
});

test('formatMemorySummary：仅开启且有内容时输出双栏摘要，关闭时返回空串', () => {
  const mem = {
    enabled: true,
    importantNotes: [{ text: '喜欢蓝色' }],
    recentStudyLogs: [{ text: '数学小测 85 分' }],
  };
  const s = memoryMod.formatMemorySummary(mem);
  assert.match(s, /【重要备忘】/);
  assert.match(s, /喜欢蓝色/);
  assert.match(s, /【短期记忆栏】/);
  assert.match(s, /数学小测 85 分/);
  assert.equal(memoryMod.formatMemorySummary({ ...mem, enabled: false }), '');
  assert.equal(memoryMod.formatMemorySummary({ enabled: true, importantNotes: [], recentStudyLogs: [] }), '');
});

// ================================================================ 模块 D：人设存储

test('persona-store：缺失默认不建文件/保存原子落盘/损坏不覆盖/恢复默认', (t) => {
  const dataDir = tmpDir(t, 'persona-');
  const warns = [];
  const store = personaMod.createPersonaStore({ dataDir, warn: (m) => warns.push(m) });
  const file = path.join(dataDir, 'persona.json');

  const def = store.getPersona();
  assert.equal(def.isDefault, true);
  assert.match(def.text, /基米奈/);
  assert.match(def.text, /傲娇/);
  assert.equal(def.defaultText, def.text);
  assert.equal(fs.existsSync(file), false, '仅读取不得创建 persona.json');

  const saved = store.savePersona('  你是简洁的猫娘助手  ');
  assert.equal(saved.ok, true);
  assert.equal(saved.persisted, true);
  assert.equal(saved.persona.text, '你是简洁的猫娘助手');
  assert.equal(saved.persona.isDefault, false);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.text, '你是简洁的猫娘助手');
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')), []);

  // 新实例恢复
  const fresh = personaMod.createPersonaStore({ dataDir }).getPersona();
  assert.equal(fresh.text, '你是简洁的猫娘助手');

  // 保存空白 → 恢复默认
  const emptySave = store.savePersona('   ');
  assert.equal(emptySave.persona.isDefault, true);

  // 自定义后再 reset
  store.savePersona('临时人设');
  const reset = store.resetPersona();
  assert.equal(reset.persona.isDefault, true);

  // 损坏文件不覆盖
  fs.writeFileSync(file, '{ bad', 'utf8');
  const broken = personaMod.createPersonaStore({ dataDir, warn: (m) => warns.push(m) });
  assert.equal(broken.getPersona().isDefault, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ bad');
  assert.ok(warns.length >= 1);
});

// ================================================================ 聊天联动：人设 + 记忆注入 + 自动记事 + 满额提醒

test('chat-service：优先注入自定义人设，其后拼接已开启的记忆摘要；关闭记忆后不再注入', async (t) => {
  const dataDir = tmpDir(t, 'chat-persona-');
  const personaStore = personaMod.createPersonaStore({ dataDir });
  personaStore.savePersona('你是超简洁的毒舌猫娘。');
  const memoryStore = memoryMod.createMemoryStore({ dataDir });
  memoryStore.addNote('老板喜欢蓝色');
  memoryStore.addRecentStudyLog('数学小测 85 分');

  const calls = [];
  const aiClient = {
    isReady: () => ({ ready: true }),
    async sendChatMessage(req) {
      calls.push(req);
      return { ok: true, content: '哼，知道了。', model: 'mock', latencyMs: 5 };
    },
  };
  const svc = chatMod.createChatService({
    aiClient,
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', chatModel: 'm' },
    personaStore,
    memoryStore,
  });

  const r1 = await svc.sendMessage('你还记得我喜欢什么吗');
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 1);
  const prompt1 = calls[0].systemPrompt;
  assert.ok(prompt1.startsWith('你是超简洁的毒舌猫娘。'), '自定义人设应作为系统提示词开头');
  assert.ok(prompt1.includes('【重要备忘】') && prompt1.includes('老板喜欢蓝色'), '应拼接重要备忘');
  assert.ok(prompt1.includes('【短期记忆栏】') && prompt1.includes('数学小测 85 分'), '应拼接学习表现');
  assert.ok(prompt1.indexOf('毒舌猫娘') < prompt1.indexOf('【重要备忘】'), '人设在记忆摘要之前');

  // 关闭长期记忆总开关 → 不再注入记忆摘要
  memoryStore.setEnabled(false);
  await svc.sendMessage('普通聊天');
  const prompt2 = calls[1].systemPrompt;
  assert.ok(prompt2.startsWith('你是超简洁的毒舌猫娘。'));
  assert.ok(!prompt2.includes('【重要备忘】'), '关闭总开关后不应注入记忆摘要');

  // 记忆为空时也不注入
  memoryStore.setEnabled(true);
  memoryStore.saveMemory({ importantNotes: [], recentStudyLogs: [] });
  await svc.sendMessage('再聊一句');
  assert.ok(!calls[2].systemPrompt.includes('【重要备忘】'));
});

test('chat-service：说「记住…/帮我记一下…」自动写入重要备忘栏并在回复气泡附带 ✨已记下；历史保持干净', async (t) => {
  const dataDir = tmpDir(t, 'chat-note-');
  const memoryStore = memoryMod.createMemoryStore({ dataDir });
  const calls = [];
  const aiClient = {
    isReady: () => ({ ready: true }),
    async sendChatMessage(req) {
      calls.push(req);
      return { ok: true, content: '哼，本喵记下了。', model: 'mock', latencyMs: 3 };
    },
  };
  const svc = chatMod.createChatService({
    aiClient,
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', chatModel: 'm' },
    memoryStore,
  });
  const r = await svc.sendMessage('帮我记一下：我最喜欢的水果是草莓');
  assert.equal(r.ok, true);
  assert.match(r.reply, /哼，本喵记下了。/);
  assert.ok(r.reply.includes('✨已记下'), '回复气泡应附带 ✨已记下');
  assert.equal(memoryStore.getMemory().importantNotes.length, 1);
  assert.equal(memoryStore.getMemory().importantNotes[0].text, '我最喜欢的水果是草莓');
  // 写入历史的 assistant 内容不应带提示行
  const hist = svc.getHistory();
  assert.equal(hist[1].content, '哼，本喵记下了。');
  // 下一条请求已能读到刚记下的备忘
  await svc.sendMessage('我喜欢什么水果');
  assert.ok(calls[1].systemPrompt.includes('我最喜欢的水果是草莓'));

  // 疑问句不触发记事
  const r2 = await svc.sendMessage('你记住了吗');
  assert.ok(!r2.reply.includes('✨已记下'));
  assert.equal(memoryStore.getMemory().importantNotes.length, 1);

  // 关闭记忆总开关：不记事、不提示
  memoryStore.setEnabled(false);
  const r3 = await svc.sendMessage('记住我喜欢绿色');
  assert.ok(!r3.reply.includes('✨已记下'));
  assert.equal(memoryStore.getMemory().importantNotes.some((x) => x.text === '我喜欢绿色'), false);
  // 未配置状态也应附带已记下提示且不抛错
  memoryStore.setEnabled(true);
  const svcNoCfg = chatMod.createChatService({ memoryStore });
  const r4 = await svcNoCfg.sendMessage('记住我爱喝牛奶');
  assert.equal(r4.meta.engine, 'ai-unconfigured');
  assert.ok(r4.reply.includes('✨已记下'));
  assert.ok(memoryStore.getMemory().importantNotes.some((x) => x.text === '我爱喝牛奶'));
});

test('chat-service 满额：达警戒线自动拟草稿不覆盖原记忆，回复提醒去设置中心审阅；批准后才替换', async (t) => {
  const dataDir = tmpDir(t, 'chat-full-');
  const memoryStore = memoryMod.createMemoryStore({ dataDir });
  memoryStore.setMaxChars(500);
  const many = [];
  for (let i = 0; i < 5; i += 1) many.push({ text: `第${i + 1}段流水账：${'今天认真背单词并整理了数学错题'.repeat(20)}` });
  memoryStore.saveMemory({ importantNotes: [{ text: '重要：周日整理错题本' }], recentStudyLogs: many });
  const beforeNotes = memoryStore.getMemory().importantNotes.map((x) => x.text);
  const beforeLogs = memoryStore.getMemory().recentStudyLogs.map((x) => x.text);
  assert.equal(memoryStore.getStats().overLimit, true);

  const aiClient = {
    isReady: () => ({ ready: true }),
    async sendChatMessage() {
      return { ok: true, content: '哼，本喵记着啦。', model: 'mock' };
    },
  };
  const svc = chatMod.createChatService({
    aiClient,
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', chatModel: 'm' },
    memoryStore,
  });
  const r = await svc.sendMessage('今天学了什么');
  assert.equal(r.ok, true);
  assert.match(r.reply, /警戒线/);
  assert.match(r.reply, /批准替换/);
  const mem = memoryStore.getMemory();
  assert.ok(mem.pendingCompaction, '应生成待审草稿');
  assert.deepEqual(mem.importantNotes.map((x) => x.text), beforeNotes, '未批准前必须保留原重要备忘');
  assert.deepEqual(mem.recentStudyLogs.map((x) => x.text), beforeLogs, '未批准前必须保留原学习记录');

  const approved = memoryStore.approveCompaction();
  assert.equal(approved.ok, true);
  assert.equal(memoryStore.getMemory().pendingCompaction, null);
  assert.ok(memoryStore.getStats().chars <= 500);
});

test('chat-service sendScreenMessage：识图返回 engine=vision，写入历史；未配置/无截图优雅降级不抛错', async (t) => {
  const calls = { vision: [] };
  const aiClient = {
    isReady: () => ({ ready: true }),
    async sendChatMessage() {
      return { ok: true, content: 'chat' };
    },
    async sendVisionMessage(req) {
      calls.vision.push(req);
      return { ok: true, content: '图里是一道二元一次方程题。', model: 'vision-mock', latencyMs: 20 };
    },
  };
  const svc = chatMod.createChatService({
    aiClient,
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', chatModel: 'm' },
  });
  const img = 'data:image/jpeg;base64,AAAA';
  const r = await svc.sendScreenMessage({ text: '看下这题怎么做', images: [img] });
  assert.equal(r.ok, true);
  assert.equal(r.meta.engine, 'vision');
  assert.equal(r.meta.model, 'vision-mock');
  assert.equal(r.reply, '图里是一道二元一次方程题。');
  assert.equal(calls.vision.length, 1);
  assert.equal(calls.vision[0].text, '看下这题怎么做');
  assert.deepEqual(calls.vision[0].images, [img]);
  assert.equal(svc.getHistory().length, 2);

  // 缺截图 → 友好降级
  const noImg = await svc.sendScreenMessage({ text: '看屏幕', images: [] });
  assert.equal(noImg.ok, true);
  assert.equal(noImg.meta.error, 'missing-image');

  // 未配置 → 优雅提示不抛错
  const unconfigured = chatMod.createChatService({ aiClient });
  const u = await unconfigured.sendScreenMessage({ text: '看屏幕', images: [img] });
  assert.equal(u.ok, true);
  assert.equal(u.meta.engine, 'ai-unconfigured');

  // 模型报错 → 傲娇提示
  const failing = chatMod.createChatService({
    aiClient: { ...aiClient, sendVisionMessage: async () => ({ ok: false, code: 'not-found', message: '模型不存在' }) },
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', chatModel: 'm' },
  });
  const f = await failing.sendScreenMessage({ text: '看屏幕', images: [img] });
  assert.equal(f.ok, true);
  assert.equal(f.meta.engine, 'ai-error');
  assert.match(f.reply, /模型不存在/);
});

// ================================================================ IPC 路由：关键词/小眼睛 → 截屏 → 识图

function makeIpcHarness(options = {}) {
  const handlers = new Map();
  const wc = { isDestroyed: () => false, mainFrame: { id: 'main' } };
  const win = { webContents: wc, isDestroyed: () => false };
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  const deps = {
    ipcMain,
    windowManager: { getWindow: () => win },
    settingsStore: {
      paths: { dataDir: '' },
      getSettings: () => ({
        window: { alwaysOnTop: true },
        pet: { defaultState: 'idle' },
        shortcuts: { panicQuit: 'Ctrl+Shift+Q' },
      }),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
    },
    skinLoader: { loadSkins: () => ({ skins: {} }), getSkinDir: () => '' },
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    ...options,
  };
  registerIpcHandlers(deps);
  const event = { sender: wc, senderFrame: wc.mainFrame };
  const invoke = (channel, payload) => handlers.get(channel)(event, payload);
  return { invoke };
}

test('IPC sendChat：关键词/小眼睛触发截屏后走 sendScreenMessage；普通消息仍走 sendMessage；截屏失败优雅提示', async () => {
  const captures = [];
  let captureResult = { ok: true, dataUrl: 'data:image/jpeg;base64,QUJD', width: 1280, height: 720 };
  const chats = [];
  const screens = [];
  const chatService = {
    sendMessage: async (payload) => {
      chats.push(payload);
      return { ok: true, reply: '普通回复', meta: { engine: 'mock' } };
    },
    canUseVision: async () => ({ ready: true }),
    sendScreenMessage: async (req) => {
      screens.push(req);
      return { ok: true, reply: '识图回复', meta: { engine: 'vision' } };
    },
  };
  const screenCapture = {
    capture: async () => {
      captures.push(1);
      return captureResult;
    },
  };
  const { invoke } = makeIpcHarness({ chatService, screenCapture });
  const event = { sender: {}, senderFrame: null };

  // 1) 关键词自动触发
  const r1 = await invoke(CHANNELS.sendChat, { text: '帮我看看屏幕上的报错' });
  assert.equal(r1.reply, '识图回复');
  assert.equal(captures.length, 1);
  assert.equal(screens.length, 1);
  assert.equal(screens[0].text, '帮我看看屏幕上的报错');
  assert.deepEqual(screens[0].images, ['data:image/jpeg;base64,QUJD']);
  assert.equal(chats.length, 0);
  assert.equal(typeof event.sender, 'object');

  // 2) 小眼睛 withScreen=true 触发（即使文本无关键词）
  const r2 = await invoke(CHANNELS.sendChat, { text: '这是什么', withScreen: true });
  assert.equal(r2.reply, '识图回复');
  assert.equal(captures.length, 2);
  assert.equal(screens[1].text, '这是什么');

  // 3) 普通消息不截屏、原样转发
  const r3 = await invoke(CHANNELS.sendChat, { text: '今天天气怎么样' });
  assert.equal(r3.reply, '普通回复');
  assert.equal(captures.length, 2);
  assert.equal(chats.length, 1);
  assert.deepEqual(chats[0], { text: '今天天气怎么样' });
  // 纯字符串消息也保持旧行为
  const r3b = await invoke(CHANNELS.sendChat, '讲讲牛顿第一定律');
  assert.equal(r3b.reply, '普通回复');
  assert.equal(chats[1], '讲讲牛顿第一定律');

  // 4) 截屏失败：返回 ok:true 的友好气泡，不抛错、不调用识图
  captureResult = { ok: false, code: 'capture-failed', message: '屏幕被锁住了' };
  const r4 = await invoke(CHANNELS.sendChat, { text: '看下这题', withScreen: true });
  assert.equal(r4.ok, true);
  assert.match(r4.reply, /没看成/);
  assert.match(r4.reply, /屏幕被锁住了/);
  assert.equal(r4.meta.engine, 'vision-error');
  assert.equal(screens.length, 2, '截屏失败不应调用识图');
});

test('IPC sendChat：未配置识图密钥时不白闪截屏，直接回落普通聊天配置提示', async () => {
  let captureCalls = 0;
  const chatService = {
    sendMessage: async () => ({ ok: true, reply: '尚未配置提示', meta: { engine: 'ai-unconfigured' } }),
    canUseVision: async () => ({ ready: false, code: 'missing-api-key' }),
    sendScreenMessage: async () => {
      throw new Error('不应调用');
    },
  };
  const { invoke } = makeIpcHarness({
    chatService,
    screenCapture: {
      capture: async () => {
        captureCalls += 1;
        return { ok: true, dataUrl: 'data:image/jpeg;base64,AA==' };
      },
    },
  });
  const r = await invoke(CHANNELS.sendChat, { text: '看屏幕', withScreen: true });
  assert.equal(r.reply, '尚未配置提示');
  assert.equal(captureCalls, 0, '未配置时不应截屏');
});

// ================================================================ 设置窗口后端新通道（人设 / 双栏记忆 / 获取模型）

function makeSettingsEnv(t, dataDir, extra = {}) {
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
  const electron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: FakeWindow,
  };
  const aiClient =
    extra.aiClient !== undefined ? extra.aiClient : aiClientMod.createAiClient({ timeoutMs: 3000, warn: () => {} });
  const controller = settingsWindowMod.createSettingsWindowController({
    electron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: {
      getState: () => ({ alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' }),
      getScale: () => 0.75,
      updateUserSettings: () => ({ ok: true, persisted: true }),
      setScale: (s) => ({ ok: true, persisted: true, scale: s }),
    },
    settingsStore: {
      paths: { dataDir },
      getSettings: () => ({ window: { alwaysOnTop: true }, pet: { studyMode: false }, shortcuts: { panicQuit: 'Ctrl+Shift+Q' } }),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
    },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
    aiConfigStore: aiConfig.createAiConfigStore({ dataDir }),
    aiClient,
  });
  controller.open();
  const win = wins[wins.length - 1];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const invoke = (channel, payload) => {
    const fn = registered.get(channel);
    assert.equal(typeof fn, 'function', `缺少设置 IPC 通道 ${channel}`);
    return fn(event, payload);
  };
  return { controller, invoke, registered };
}

test('设置窗口：get-state 返回人设与双栏记忆默认值且不建文件；persona-save / reset 落盘 data/persona.json', async (t) => {
  const dataDir = tmpDir(t, 'set-persona-');
  const env = makeSettingsEnv(t, dataDir);
  const state = await env.invoke('settings:get-state');
  assert.equal(state.ok, true);
  assert.equal(state.persona.isDefault, true);
  assert.match(state.persona.text, /基米奈/);
  assert.ok(state.persona.defaultText.length > 0);
  assert.equal(state.memory.enabled, true);
  assert.equal(state.memory.maxChars, 2000);
  assert.deepEqual(state.memory.importantNotes, []);
  assert.deepEqual(state.memory.recentStudyLogs, []);
  assert.equal(state.memory.pendingCompaction, null);
  assert.equal(state.memoryStats.chars, 0);
  assert.equal(fs.existsSync(path.join(dataDir, 'persona.json')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'memory.json')), false);

  const saved = await env.invoke('settings:persona-save', { text: '你是一只冷静的猫娘。' });
  assert.equal(saved.ok, true);
  assert.equal(saved.persisted, true);
  assert.equal(saved.persona.text, '你是一只冷静的猫娘。');
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'persona.json'), 'utf8'));
  assert.equal(disk.text, '你是一只冷静的猫娘。');
  assert.equal((await env.invoke('settings:get-state')).persona.text, '你是一只冷静的猫娘。');

  const reset = await env.invoke('settings:persona-reset');
  assert.equal(reset.ok, true);
  assert.equal(reset.persona.isDefault, true);
  env.controller.dispose();
});

test('设置窗口：memory-save / draft / approve / cancel 全链路——草稿未批准不改原记忆，批准才落盘替换', async (t) => {
  const dataDir = tmpDir(t, 'set-memory-');
  const env = makeSettingsEnv(t, dataDir);

  const saved = await env.invoke('settings:memory-save', {
    enabled: true,
    maxChars: 100,
    importantNotes: [{ text: '喜欢蓝色' }],
    recentStudyLogs: [{ text: '数学小测 85 分' }],
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.persisted, true);
  assert.equal(saved.memory.maxChars, 500, '警戒线应 clamp 到 500~10000');
  assert.equal(saved.memory.importantNotes[0].text, '喜欢蓝色');
  assert.equal(saved.memory.recentStudyLogs[0].text, '数学小测 85 分');
  const chars = saved.memoryStats.chars;
  assert.ok(chars > 0);
  assert.equal(saved.memoryStats.maxChars, 500);

  // 生成草稿
  const drafted = await env.invoke('settings:memory-draft');
  assert.equal(drafted.ok, true, JSON.stringify(drafted));
  assert.ok(drafted.memory.pendingCompaction);
  assert.ok(drafted.memory.pendingCompaction.after);
  assert.ok(Array.isArray(drafted.memory.pendingCompaction.before.importantNotes));
  assert.equal(drafted.memory.importantNotes[0].text, '喜欢蓝色', '草稿不得修改原记忆');

  // 取消 → 草稿清除、原记忆保留
  const cancelled = await env.invoke('settings:memory-cancel');
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.memory.pendingCompaction, null);
  assert.equal(cancelled.memory.importantNotes[0].text, '喜欢蓝色');
  assert.equal(cancelled.memory.recentStudyLogs[0].text, '数学小测 85 分');

  // 再生成并批准 → 原记忆替换为草稿新版
  const drafted2 = await env.invoke('settings:memory-draft');
  assert.equal(drafted2.ok, true);
  const after = drafted2.memory.pendingCompaction.after;
  const approved = await env.invoke('settings:memory-approve');
  assert.equal(approved.ok, true);
  assert.equal(approved.persisted, true);
  assert.equal(approved.memory.pendingCompaction, null);
  assert.deepEqual(
    approved.memory.importantNotes.map((x) => x.text),
    after.importantNotes.map((x) => x.text)
  );
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'memory.json'), 'utf8'));
  assert.equal(disk.pendingCompaction, null);
  assert.equal(disk.importantNotes.length, after.importantNotes.length);

  // 清空后生成草稿 → 友好提示
  const cleared = await env.invoke('settings:memory-save', { importantNotes: [], recentStudyLogs: [] });
  assert.equal(cleared.ok, true);
  const emptyDraft = await env.invoke('settings:memory-draft');
  assert.equal(emptyDraft.ok, false);
  assert.match(emptyDraft.message, /空/);

  // 非法 patch
  const bad = await env.invoke('settings:memory-save', { foo: 1 });
  assert.equal(bad.ok, false);
  env.controller.dispose();
});

test('设置窗口：settings:ai-models 用表单值经 Mock HTTP 拉取模型并解析；失败返回中文原因且不泄露 Key', async (t) => {
  const secret = 'sk-settings-models-999';
  const server = await startMockServer((entry, res) => {
    if (entry.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'models/gemini-3.5-flash' }, { id: 'deepseek-chat' }, { id: 'gemini-3.5-flash' }] }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}` } }));
  });
  t.after(() => server.close());

  const dataDir = tmpDir(t, 'set-models-');
  const env = makeSettingsEnv(t, dataDir);
  const ok = await env.invoke('settings:ai-models', {
    presetId: 'custom',
    baseUrl: server.baseUrl,
    apiKey: secret,
    chatModel: 'deepseek-chat',
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.models, ['deepseek-chat', 'gemini-3.5-flash']);
  assert.equal(ok.count, 2);
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, '/v1/models');

  const fail = await env.invoke('settings:ai-models', {
    presetId: 'custom',
    baseUrl: `http://127.0.0.1:${server.port}/bad`,
    apiKey: secret,
    chatModel: 'x',
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.code, 'invalid-api-key');
  assert.ok(!String(fail.message).includes(secret), '错误文案不得包含明文 Key');
  assert.match(fail.message, /API Key 无效|没有访问权限/);
  env.controller.dispose();
});

// ================================================================ 前端：小眼睛按钮（chat-ui.js）

function makeClassList() {
  const set = new Set();
  return {
    add(...names) {
      names.forEach((n) => set.add(n));
    },
    remove(...names) {
      names.forEach((n) => set.delete(n));
    },
    contains(name) {
      return set.has(name);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) set.delete(name);
        else set.add(name);
      } else if (force) set.add(name);
      else set.delete(name);
    },
  };
}

function makeEl(id, extra = {}) {
  const listeners = {};
  const attrs = {};
  return Object.assign(
    {
      id,
      hidden: false,
      disabled: false,
      value: '',
      textContent: '',
      scrollTop: 0,
      title: '',
      classList: makeClassList(),
      addEventListener(type, fn) {
        (listeners[type] = listeners[type] || []).push(fn);
      },
      removeEventListener(type, fn) {
        listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
      },
      dispatch(type, ev) {
        (listeners[type] || []).slice().forEach((fn) => fn(ev || { preventDefault() {} }));
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
      },
      getAttribute(k) {
        return attrs[k] !== undefined ? attrs[k] : null;
      },
      focus() {},
      blur() {},
    },
    extra
  );
}

test('chat-ui 小眼睛：点击点亮 aria-pressed/is-armed；发送带 withScreen 且发完自动熄灭复位；关闭面板也复位', async () => {
  const els = {
    'chat-layer': makeEl('chat-layer'),
    'chat-bubble': makeEl('chat-bubble', { hidden: true }),
    'chat-bubble-text': makeEl('chat-bubble-text'),
    'chat-bubble-close': makeEl('chat-bubble-close'),
    'chat-form': makeEl('chat-form', { hidden: true }),
    'chat-input': makeEl('chat-input'),
    'chat-send': makeEl('chat-send'),
    'chat-vision-btn': makeEl('chat-vision-btn'),
  };
  const doc = { getElementById: (id) => els[id] || null, activeElement: null };
  const sent = [];
  const bridge = {
    sendChat: (...args) => {
      sent.push(args);
      return Promise.resolve({ ok: true, reply: '哼，本喵看见啦' });
    },
    focusWindow: () => Promise.resolve({ ok: true }),
  };
  const petApi = {
    getState: () => 'idle',
    setState: () => {},
    onStateChange: () => () => {},
  };
  const ui = chatUI.create({
    win: {},
    doc,
    bridge,
    petApi,
    replyDelayMs: 0,
    bubbleAutoHideMs: 0,
    fadeMs: 0,
  });
  ui.open();
  const btn = els['chat-vision-btn'];
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(ui.getDebugInfo().visionArmed, false);

  // 点击点亮
  btn.dispatch('click', { preventDefault() {} });
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(btn.classList.contains('is-armed'), true);
  assert.equal(ui.getDebugInfo().visionArmed, true);

  // 发送：携带 withScreen 标记；发完自动熄灭复位
  const r = await ui.send('看下这题');
  assert.equal(r.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], '看下这题');
  assert.deepEqual(sent[0][1], { withScreen: true });
  assert.equal(ui.getDebugInfo().visionArmed, false, '发完应自动熄灭');
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(btn.classList.contains('is-armed'), false);

  // 下一条恢复普通发送（不带第二参数/无截屏标记）
  await ui.send('普通一句话');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].length, 1);
  assert.equal(sent[1][0], '普通一句话');

  // 再次点亮后关闭输入框 → 复位
  btn.dispatch('click', { preventDefault() {} });
  assert.equal(ui.isVisionArmed(), true);
  ui.close();
  assert.equal(ui.isVisionArmed(), false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');

  // destroy 清理监听（销毁后点击不再切换点亮状态）
  ui.destroy();
  btn.dispatch('click', { preventDefault() {} });
  assert.equal(ui.getDebugInfo().visionArmed, false);
});

// ================================================================ 静态验收：前端入口与接线

test('静态验收：小眼睛按钮在输入框旁且声明 data-ui-interactive（不破坏穿透）；主界面/样式/预加载接线齐全', () => {
  const fs2 = require('node:fs');
  const p = require('node:path');
  const root = p.resolve(__dirname, '../..');
  const html = fs2.readFileSync(p.join(root, 'src/renderer/index.html'), 'utf8');
  const css = fs2.readFileSync(p.join(root, 'src/renderer/styles/chat.css'), 'utf8');
  const preload = fs2.readFileSync(p.join(root, 'src/preload/preload.js'), 'utf8');
  const mainSrc = fs2.readFileSync(p.join(root, 'src/main/main.js'), 'utf8');

  assert.match(html, /id="chat-form"[^>]*data-ui-interactive/);
  const btnMatch = /<button[^>]*id="chat-vision-btn"[\s\S]*?<\/button>/.exec(html);
  assert.ok(btnMatch, 'index.html 缺少 #chat-vision-btn 小眼睛按钮');
  assert.match(btnMatch[0], /data-ui-interactive/, '小眼睛按钮必须声明 data-ui-interactive');
  assert.match(btnMatch[0], /aria-pressed="false"/);
  assert.match(btnMatch[0], /type="button"/, '不得误触发表单提交');
  assert.ok(html.indexOf('id="chat-input"') < html.indexOf('id="chat-vision-btn"'), '小眼睛应在输入框旁');
  assert.ok(html.indexOf('id="chat-vision-btn"') < html.indexOf('id="chat-send"'), '小眼睛应位于发送按钮之前');
  assert.match(css, /#chat-vision-btn\s*\{/);
  assert.match(css, /#chat-vision-btn\.is-armed[\s\S]{0,120}aria-pressed/);
  assert.match(preload, /withScreen/);
  assert.match(preload, /sendChat\(text, options\)/);
  assert.match(mainSrc, /createScreenCapture/);
  assert.match(mainSrc, /screenCapture,/);
  assert.match(mainSrc, /createMemoryStore/);
  assert.match(mainSrc, /createPersonaStore/);
});

test('静态验收：设置窗口具备「获取模型」、可视化双栏记忆本（新旧对照+批准/取消）与「人设与系统提示词」编辑区', () => {
  const fs2 = require('node:fs');
  const p = require('node:path');
  const root = p.resolve(__dirname, '../..');
  const html = fs2.readFileSync(p.join(root, 'src/renderer/settings/index.html'), 'utf8');
  const js = fs2.readFileSync(p.join(root, 'src/renderer/settings/settings.js'), 'utf8');
  const css = fs2.readFileSync(p.join(root, 'src/renderer/settings/settings.css'), 'utf8');
  const preload = fs2.readFileSync(p.join(root, 'src/preload/settings-preload.js'), 'utf8');

  for (const needle of [
    '获取模型',
    'id="ai-fetch-models-btn"',
    'id="ai-models-panel"',
    '人设与系统提示词',
    'id="persona-text"',
    'id="persona-count"',
    'id="persona-save-btn"',
    'id="persona-reset-btn"',
    'id="persona-status"',
    '可视化双栏记忆本',
    '开启长期记忆',
    'id="memory-enabled"',
    'id="memory-count"',
    'id="memory-max-chars"',
    '重要备忘栏',
    'id="memory-notes-list"',
    'id="memory-notes-input"',
    'id="memory-notes-add"',
    '短期记忆栏',
    'id="memory-logs-list"',
    'id="memory-logs-input"',
    'id="memory-logs-add"',
    '生成浓缩瘦身草稿',
    'id="memory-draft-btn"',
    '新旧对照预览',
    'id="memory-draft-panel"',
    'id="memory-draft-preview"',
    '批准替换',
    'id="memory-approve-btn"',
    '取消保留原版',
    'id="memory-cancel-btn"',
  ]) {
    assert.ok(html.includes(needle), `settings/index.html 缺少：${needle}`);
  }
  assert.ok(!html.includes('敬请期待'), '不得保留禁用的记忆本占位');
  assert.ok(!/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(html), '设置页不得出现内联脚本');

  for (const method of ['aiModels', 'personaSave', 'personaReset', 'memorySave', 'memoryDraft', 'memoryApprove', 'memoryCancel']) {
    assert.ok(js.includes(`bridge.${method}`), `settings.js 缺少对 bridge.${method} 的调用`);
    assert.ok(preload.includes(`${method}(`), `settings-preload.js 未暴露 ${method}`);
  }
  for (const ch of [
    'settings:ai-models',
    'settings:persona-save',
    'settings:persona-reset',
    'settings:memory-save',
    'settings:memory-draft',
    'settings:memory-approve',
    'settings:memory-cancel',
  ]) {
    assert.ok(preload.includes(ch), `settings-preload.js 缺少通道 ${ch}`);
  }
  for (const sel of ['.memory-columns', '.memory-draft-panel', '.persona-textarea', '.ai-models-panel']) {
    assert.ok(css.includes(sel), `settings.css 缺少样式 ${sel}`);
  }
});
