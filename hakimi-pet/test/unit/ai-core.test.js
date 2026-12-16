'use strict';

/*
 * 单元测试：AI 核心模块（ai-config 配置存储 + ai-client OpenAI 兼容客户端）
 * - 全部使用临时目录（tmpDir）与本机 127.0.0.1 随机端口 Mock HTTP 服务，绝不发真实外网请求、不污染 data/
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, writeFile, readJSON } = require('../fixtures/tmp-utils.js');
const configMod = require('../../src/main/ai-config.js');
const clientMod = require('../../src/main/ai-client.js');

const {
  AI_PRESETS,
  DEFAULT_PRESET_ID,
  AI_CONFIG_FILE_NAME,
  getPreset,
  normalizeAiConfig,
  createAiConfigStore,
} = configMod;

const {
  buildChatCompletionsUrl,
  resolveEndpoints,
  allowsEmptyKey,
  createAiClient,
} = clientMod;

const APP_ROOT = path.resolve(__dirname, '../..');
const REAL_CONFIG = path.join(APP_ROOT, 'config', 'default-settings.json');
const REAL_CONFIG_BEFORE = fs.readFileSync(REAL_CONFIG, 'utf8');

function jsonReply(res, status, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

/** 启动本地 Mock HTTP 服务（127.0.0.1 随机端口），测试结束自动关闭。 */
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
            res.statusCode = 500;
            res.end('mock handler error');
          } catch (e) {
            // ignore
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        port,
        origin: `http://127.0.0.1:${port}`,
        baseUrl: `http://127.0.0.1:${port}/v1`,
      });
    });
    t.after(
      () =>
        new Promise((done) => {
          let finished = false;
          const finish = () => {
            if (!finished) {
              finished = true;
              clearTimeout(guard);
              done();
            }
          };
          const guard = setTimeout(() => {
            try {
              if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            } catch (err) {
              // ignore
            }
            finish();
          }, 800);
          if (typeof guard.unref === 'function') guard.unref();
          try {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          } catch (err) {
            // ignore
          }
          server.close(() => finish());
        })
    );
  });
}

/** 取得一个当前无人监听的本地端口（用于制造连接失败）。 */
async function getClosedPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/* ============================ ai-config：预设与归一化 ============================ */

test('AI_PRESETS：恰 5 套预设、顺序/字段/冻结正确，getPreset 未命中返回 undefined', () => {
  assert.equal(AI_PRESETS.length, 5);
  assert.ok(Object.isFrozen(AI_PRESETS));
  for (const preset of AI_PRESETS) {
    assert.ok(Object.isFrozen(preset), `${preset.id} 应被冻结`);
    assert.deepEqual(
      Object.keys(preset).sort(),
      ['allowEmptyKey', 'baseUrl', 'defaultModel', 'hint', 'id', 'label']
    );
    assert.equal(typeof preset.hint, 'string');
    assert.ok(preset.hint.length > 0);
  }
  assert.deepEqual(
    AI_PRESETS.map((p) => p.id),
    ['deepseek', 'gemini', 'siliconflow', 'custom', 'local']
  );
  assert.equal(DEFAULT_PRESET_ID, 'deepseek');
  assert.equal(AI_CONFIG_FILE_NAME, 'ai-config.json');

  const deepseek = getPreset('deepseek');
  assert.equal(deepseek.label, 'DeepSeek');
  assert.equal(deepseek.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(deepseek.defaultModel, 'deepseek-chat');
  assert.equal(deepseek.allowEmptyKey, false);

  const gemini = getPreset('gemini');
  assert.equal(gemini.label, 'Gemini（OpenAI 兼容）');
  assert.equal(gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(gemini.defaultModel, 'gemini-3.5-flash');
  assert.equal(gemini.allowEmptyKey, false);

  const siliconflow = getPreset('siliconflow');
  assert.equal(siliconflow.label, '硅基流动（SiliconFlow）');
  assert.equal(siliconflow.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(siliconflow.defaultModel, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(siliconflow.allowEmptyKey, false);

  const custom = getPreset('custom');
  assert.equal(custom.label, '通用中转站（OpenAI 兼容）');
  assert.equal(custom.baseUrl, '');
  assert.equal(custom.defaultModel, '');
  assert.equal(custom.allowEmptyKey, false);

  const local = getPreset('local');
  assert.equal(local.label, '本地模型端口（Ollama / 本地代理）');
  assert.equal(local.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(local.defaultModel, 'qwen2.5:7b');
  assert.equal(local.allowEmptyKey, true);

  assert.equal(getPreset('nope'), undefined);
  assert.equal(getPreset(''), undefined);
  assert.equal(getPreset(null), undefined);
  assert.equal(getPreset(123), undefined);

  // 冻结：外部修改不生效
  try {
    AI_PRESETS[0].baseUrl = 'https://hacked.example';
  } catch (err) {
    // ignore
  }
  assert.equal(getPreset('deepseek').baseUrl, 'https://api.deepseek.com/v1');
});

test('normalizeAiConfig：默认值/未知预设/显式清空/trim 限长/非法类型/副本隔离', () => {
  const defaultShape = {
    version: 1,
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    chatModel: 'deepseek-chat',
    visionSeparate: false,
    visionBaseUrl: '',
    visionApiKey: '',
    visionModel: '',
    reasoningEffort: 'low',
  };

  for (const bad of [null, undefined, 'x', 42, true, []]) {
    assert.deepEqual(normalizeAiConfig(bad), defaultShape, `非对象输入 ${String(bad)}`);
  }
  assert.deepEqual(normalizeAiConfig({}), defaultShape, '空对象回落 deepseek 推荐值');
  assert.deepEqual(normalizeAiConfig({ presetId: 'unknown' }), defaultShape, '未知预设回落 deepseek');

  // 有效预设但未给 baseUrl/chatModel → 回落该预设推荐值
  const gemini = normalizeAiConfig({ presetId: 'gemini' });
  assert.equal(gemini.presetId, 'gemini');
  assert.equal(gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(gemini.chatModel, 'gemini-3.5-flash');

  // 显式空字符串 → 保留空串（用户刻意清空）
  const emptied = normalizeAiConfig({ presetId: 'gemini', baseUrl: '', chatModel: '' });
  assert.equal(emptied.baseUrl, '');
  assert.equal(emptied.chatModel, '');

  const local = normalizeAiConfig({ presetId: 'local' });
  assert.equal(local.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(local.chatModel, 'qwen2.5:7b');

  const custom = normalizeAiConfig({ presetId: 'custom' });
  assert.equal(custom.presetId, 'custom');
  assert.equal(custom.baseUrl, '');
  assert.equal(custom.chatModel, '');

  // 未知 presetId 但自带 baseUrl/chatModel → 保留传入值
  const unknown = normalizeAiConfig({
    presetId: 'my-proxy',
    baseUrl: '  https://proxy.example/v1  ',
    chatModel: '  my-model  ',
  });
  assert.equal(unknown.presetId, 'deepseek');
  assert.equal(unknown.baseUrl, 'https://proxy.example/v1');
  assert.equal(unknown.chatModel, 'my-model');

  // trim + 限长
  const longStr = 'a'.repeat(800);
  const limited = normalizeAiConfig({
    presetId: 'custom',
    baseUrl: `https://x.test/${longStr}`,
    apiKey: `  ${'k'.repeat(700)}  `,
    chatModel: 'm'.repeat(300),
    visionSeparate: true,
    visionBaseUrl: `https://v.test/${longStr}`,
    visionApiKey: 'v'.repeat(700),
    visionModel: 'v'.repeat(300),
  });
  assert.equal(limited.baseUrl.length, 500);
  assert.equal(limited.apiKey.length, 500);
  assert.equal(limited.chatModel.length, 120);
  assert.equal(limited.visionSeparate, true);
  assert.equal(limited.visionBaseUrl.length, 500);
  assert.equal(limited.visionApiKey.length, 500);
  assert.equal(limited.visionModel.length, 120);
  assert.deepEqual(Object.keys(limited).sort(), [
    'apiKey',
    'baseUrl',
    'chatModel',
    'presetId',
    'reasoningEffort',
    'version',
    'visionApiKey',
    'visionBaseUrl',
    'visionModel',
    'visionSeparate',
  ]);

  // 非法类型回落 '' / false（presetId 非法回退 deepseek，但显式传入的 baseUrl/chatModel 类型非法 → ''）
  const badTypes = normalizeAiConfig({
    presetId: 123,
    version: 99,
    baseUrl: 456,
    apiKey: [],
    chatModel: {},
    visionSeparate: 'true',
    visionBaseUrl: null,
    visionApiKey: false,
    visionModel: 7,
    extra: 'ignored',
  });
  assert.deepEqual(badTypes, { ...defaultShape, baseUrl: '', chatModel: '' });
  assert.deepEqual(Object.keys(badTypes).sort(), [
    'apiKey',
    'baseUrl',
    'chatModel',
    'presetId',
    'reasoningEffort',
    'version',
    'visionApiKey',
    'visionBaseUrl',
    'visionModel',
    'visionSeparate',
  ]);
  assert.equal(normalizeAiConfig({ visionSeparate: 1 }).visionSeparate, false);

  // 副本隔离：每次返回新对象
  const a = normalizeAiConfig({ presetId: 'local' });
  a.baseUrl = 'mutated';
  a.visionSeparate = true;
  assert.equal(normalizeAiConfig({ presetId: 'local' }).baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(normalizeAiConfig({ presetId: 'local' }).visionSeparate, false);
  // 入参不受影响
  const raw = { presetId: 'custom', baseUrl: ' https://a.test/v1 ' };
  normalizeAiConfig(raw);
  assert.equal(raw.baseUrl, ' https://a.test/v1 ');
});

/* ============================ ai-config：存储 ============================ */

test('store 缺文件：静默返回默认配置，不创建文件/目录、不告警、paths 冻结且正确', (t) => {
  const base = tmpDir(t, 'ai-cfg-empty-');
  const dataDir = path.join(base, 'nested-data');
  const warns = [];
  const store = createAiConfigStore({
    dataDir,
    warn: (m) => warns.push(String(m)),
    now: () => new Date('2026-03-04T05:06:07.000Z'),
  });

  assert.ok(Object.isFrozen(store.paths));
  assert.equal(store.paths.dataDir, path.resolve(dataDir));
  assert.equal(store.paths.configPath, path.join(path.resolve(dataDir), 'ai-config.json'));
  assert.equal(typeof store.getPreset, 'function');
  assert.equal(store.getPreset('local').allowEmptyKey, true);
  assert.equal(store.getPreset('missing'), undefined);

  const cfg = store.getConfig();
  assert.deepEqual(cfg, normalizeAiConfig(null));
  assert.deepEqual(warns, [], '缺失文件不应告警');
  assert.equal(fs.existsSync(store.paths.configPath), false, '读取不得创建 ai-config.json');
  assert.equal(fs.existsSync(dataDir), false, '读取不得创建 dataDir');

  const loaded = store.loadConfig();
  assert.deepEqual(loaded, normalizeAiConfig(null));
  assert.deepEqual(warns, [], 'loadConfig 缺失文件不应告警');
  assert.equal(fs.existsSync(store.paths.configPath), false);

  // 返回副本：篡改不影响缓存
  cfg.apiKey = 'mutated';
  cfg.baseUrl = 'mutated';
  assert.deepEqual(store.getConfig(), normalizeAiConfig(null));
});

test('store 损坏文件：warn（[Hakimi] 前缀）并回落默认配置，不覆盖原文件、无 .tmp 残留', (t) => {
  const base = tmpDir(t, 'ai-cfg-corrupt-');
  const cases = ['{ not json', '[]', 'null', '"hello"', '42'];
  for (let i = 0; i < cases.length; i++) {
    const content = cases[i];
    const dataDir = path.join(base, `case-${i}`);
    const configPath = writeFile(path.join(dataDir, 'ai-config.json'), content);
    const warns = [];
    const store = createAiConfigStore({ dataDir, warn: (m) => warns.push(String(m)) });

    const loaded = store.loadConfig();
    assert.deepEqual(loaded, normalizeAiConfig(null), `case=${content}`);
    assert.ok(
      warns.some((w) => w.startsWith('[Hakimi]') && w.includes('AI 配置')),
      `case=${content} 应告警，warns=${warns.join('|')}`
    );
    assert.equal(fs.readFileSync(configPath, 'utf8'), content, `case=${content} 不得覆盖损坏文件`);
    assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);
    assert.deepEqual(store.getConfig(), normalizeAiConfig(null));
  }
});

test('store saveConfig：原子落盘、updatedAt、浅合并保留未传字段、重启恢复、副本隔离', (t) => {
  const dataDir = tmpDir(t, 'ai-cfg-save-');
  const warns = [];
  let clock = new Date('2026-05-06T07:08:09.000Z');
  const store = createAiConfigStore({
    dataDir,
    warn: (m) => warns.push(String(m)),
    now: () => clock,
  });
  const configPath = store.paths.configPath;

  const r1 = store.saveConfig({
    presetId: 'siliconflow',
    baseUrl: '  https://api.siliconflow.cn/v1  ',
    apiKey: 'sk-unit-config-1',
    chatModel: 'Qwen/Qwen2.5-7B-Instruct',
  });
  assert.deepEqual(Object.keys(r1).sort(), ['config', 'ok', 'persisted']);
  assert.equal(r1.ok, true);
  assert.equal(r1.persisted, true);
  assert.deepEqual(Object.keys(r1.config).sort(), [
    'apiKey',
    'baseUrl',
    'chatModel',
    'presetId',
    'reasoningEffort',
    'version',
    'visionApiKey',
    'visionBaseUrl',
    'visionModel',
    'visionSeparate',
  ]);
  assert.equal(r1.config.presetId, 'siliconflow');
  assert.equal(r1.config.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(r1.config.apiKey, 'sk-unit-config-1');
  assert.equal(r1.config.visionSeparate, false);

  let disk = readJSON(configPath);
  assert.equal(disk.presetId, 'siliconflow');
  assert.equal(disk.apiKey, 'sk-unit-config-1');
  assert.equal(disk.version, 1);
  assert.equal(disk.updatedAt, '2026-05-06T07:08:09.000Z');
  assert.equal(fs.existsSync(`${configPath}.tmp`), false, '不应残留 .tmp');
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);
  assert.deepEqual(warns, []);

  // 浅合并：只改 apiKey，其余字段保留
  clock = new Date('2026-05-06T07:08:10.000Z');
  const r2 = store.saveConfig({ apiKey: 'sk-unit-config-2' });
  assert.equal(r2.ok, true);
  assert.equal(r2.persisted, true);
  assert.equal(r2.config.presetId, 'siliconflow');
  assert.equal(r2.config.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(r2.config.chatModel, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(r2.config.apiKey, 'sk-unit-config-2');
  disk = readJSON(configPath);
  assert.equal(disk.apiKey, 'sk-unit-config-2');
  assert.equal(disk.chatModel, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(disk.updatedAt, '2026-05-06T07:08:10.000Z');

  // 单独识图配置也能持久化
  const r3 = store.saveConfig({
    visionSeparate: true,
    visionBaseUrl: ' https://vision.example/v1 ',
    visionApiKey: 'sk-unit-vision',
    visionModel: ' qwen-vl ',
  });
  assert.equal(r3.config.visionSeparate, true);
  assert.equal(r3.config.visionBaseUrl, 'https://vision.example/v1');
  assert.equal(r3.config.visionApiKey, 'sk-unit-vision');
  assert.equal(r3.config.visionModel, 'qwen-vl');

  // 返回副本隔离
  r3.config.apiKey = 'mutated';
  r3.config.visionSeparate = false;
  const cached = store.getConfig();
  assert.equal(cached.apiKey, 'sk-unit-config-2');
  assert.equal(cached.visionSeparate, true);
  assert.equal(cached.visionModel, 'qwen-vl');

  // 模拟重启：全新 store 从磁盘恢复
  const store2 = createAiConfigStore({ dataDir, warn: (m) => warns.push(`S2:${m}`) });
  const restored = store2.getConfig();
  assert.equal(restored.presetId, 'siliconflow');
  assert.equal(restored.baseUrl, 'https://api.siliconflow.cn/v1');
  assert.equal(restored.apiKey, 'sk-unit-config-2');
  assert.equal(restored.chatModel, 'Qwen/Qwen2.5-7B-Instruct');
  assert.equal(restored.visionSeparate, true);
  assert.equal(restored.visionBaseUrl, 'https://vision.example/v1');
  assert.equal(restored.visionApiKey, 'sk-unit-vision');
  assert.equal(restored.visionModel, 'qwen-vl');
  assert.equal(Object.prototype.hasOwnProperty.call(restored, 'updatedAt'), false);
  assert.deepEqual(warns, []);

  // 旧结构/缺字段文件：normalize 补齐，不丢用户已填字段
  const legacyDir = path.join(dataDir, 'legacy');
  writeFile(path.join(legacyDir, 'ai-config.json'), JSON.stringify({ presetId: 'gemini' }));
  const legacy = createAiConfigStore({ dataDir: legacyDir }).loadConfig();
  assert.equal(legacy.presetId, 'gemini');
  assert.equal(legacy.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(legacy.chatModel, 'gemini-3.5-flash');
  assert.equal(legacy.visionSeparate, false);
  assert.equal(legacy.version, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'updatedAt'), false);

  // 非对象 patch：不抛异常，保持当前配置
  const r4 = store.saveConfig(null);
  assert.equal(r4.ok, true);
  assert.equal(r4.config.apiKey, 'sk-unit-config-2');
  assert.equal(fs.readFileSync(REAL_CONFIG, 'utf8'), REAL_CONFIG_BEFORE, '默认配置不得被改写');
});

test('store 写盘失败：rename 失败回退直接写；目标为目录时 persisted:false 且 warn、内存仍更新', (t) => {
  // 1) rename 失败 → 清理 .tmp 并回退直接写
  const dirA = tmpDir(t, 'ai-cfg-rename-');
  const warnsA = [];
  const storeA = createAiConfigStore({ dataDir: dirA, warn: (m) => warnsA.push(String(m)) });
  const origRename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error('simulated rename failure');
  };
  try {
    const r = storeA.saveConfig({ presetId: 'local', chatModel: 'qwen2.5:7b', apiKey: '' });
    assert.equal(r.ok, true);
    assert.equal(r.persisted, true);
    assert.equal(r.config.presetId, 'local');
    assert.ok(
      warnsA.some((w) => w.includes('回退为直接写入') || w.includes('原子写入')),
      `warns=${warnsA.join('|')}`
    );
    assert.equal(fs.existsSync(`${storeA.paths.configPath}.tmp`), false, '失败后应清理 .tmp');
    const disk = readJSON(storeA.paths.configPath);
    assert.equal(disk.presetId, 'local');
    assert.equal(typeof disk.updatedAt, 'string');
  } finally {
    fs.renameSync = origRename;
  }

  // 2) 目标路径为目录 → 原子写/直接写均失败
  const dirB = tmpDir(t, 'ai-cfg-writefail-');
  const configPath = path.join(dirB, 'ai-config.json');
  fs.mkdirSync(configPath, { recursive: true });
  const warnsB = [];
  const storeB = createAiConfigStore({ dataDir: dirB, warn: (m) => warnsB.push(String(m)) });
  const r2 = storeB.saveConfig({ presetId: 'local', baseUrl: 'http://127.0.0.1:11434/v1', chatModel: 'qwen2.5:7b' });
  assert.equal(r2.ok, true);
  assert.equal(r2.persisted, false);
  assert.equal(r2.config.presetId, 'local');
  assert.ok(warnsB.some((w) => w.includes('[Hakimi]') && w.includes('AI 配置')), `warns=${warnsB.join('|')}`);
  assert.equal(fs.existsSync(`${configPath}.tmp`), false, '.tmp 应被清理');
  assert.equal(fs.statSync(configPath).isDirectory(), true, '失败后目录仍保留');
  assert.equal(storeB.getConfig().presetId, 'local', '写盘失败内存仍更新');
});

/* ============================ ai-client：纯函数 ============================ */

test('buildChatCompletionsUrl：拼接、去尾斜杠、已带 /chat/completions、空与非法协议', () => {
  assert.equal(
    buildChatCompletionsUrl('https://api.deepseek.com/v1'),
    'https://api.deepseek.com/v1/chat/completions'
  );
  assert.equal(
    buildChatCompletionsUrl('  https://api.deepseek.com/v1/  '),
    'https://api.deepseek.com/v1/chat/completions'
  );
  assert.equal(
    buildChatCompletionsUrl('https://x.test/v1///'),
    'https://x.test/v1/chat/completions'
  );
  assert.equal(
    buildChatCompletionsUrl('https://x.test/v1/chat/completions'),
    'https://x.test/v1/chat/completions'
  );
  assert.equal(
    buildChatCompletionsUrl('https://x.test/v1/chat/completions/'),
    'https://x.test/v1/chat/completions'
  );
  assert.equal(buildChatCompletionsUrl('https://x.test'), 'https://x.test/chat/completions');
  assert.equal(
    buildChatCompletionsUrl('http://127.0.0.1:11434/v1'),
    'http://127.0.0.1:11434/v1/chat/completions'
  );

  assert.equal(buildChatCompletionsUrl(''), '');
  assert.equal(buildChatCompletionsUrl('   '), '');
  assert.equal(buildChatCompletionsUrl(null), '');
  assert.equal(buildChatCompletionsUrl(undefined), '');
  assert.equal(buildChatCompletionsUrl(123), '');
  assert.equal(buildChatCompletionsUrl('ftp://x.test/v1'), '');
  assert.equal(buildChatCompletionsUrl('api.deepseek.com/v1'), '');
  assert.equal(buildChatCompletionsUrl('http://'), '');
  assert.equal(buildChatCompletionsUrl('https://exa mple.com/v1'), '');
});

test('resolveEndpoints 与 allowsEmptyKey：共用/单独识图/逐项回退/免 Key 判断', () => {
  const shared = normalizeAiConfig({
    presetId: 'deepseek',
    baseUrl: 'https://a.test/v1',
    apiKey: 'sk-a',
    chatModel: 'm-a',
  });
  const e1 = resolveEndpoints(shared);
  assert.deepEqual(e1.chat, { baseUrl: 'https://a.test/v1', apiKey: 'sk-a', model: 'm-a' });
  assert.deepEqual(e1.vision, e1.chat);
  assert.notEqual(e1.vision, e1.chat, '应为独立对象');

  const fullySeparate = normalizeAiConfig({
    presetId: 'deepseek',
    baseUrl: 'https://a.test/v1',
    apiKey: 'sk-a',
    chatModel: 'm-a',
    visionSeparate: true,
    visionBaseUrl: 'https://v.test/v1',
    visionApiKey: 'sk-v',
    visionModel: 'm-v',
  });
  const e2 = resolveEndpoints(fullySeparate);
  assert.deepEqual(e2.chat, { baseUrl: 'https://a.test/v1', apiKey: 'sk-a', model: 'm-a' });
  assert.deepEqual(e2.vision, { baseUrl: 'https://v.test/v1', apiKey: 'sk-v', model: 'm-v' });

  // 只换识图模型，其余逐项回退 chat
  const modelOnly = normalizeAiConfig({
    presetId: 'deepseek',
    baseUrl: 'https://a.test/v1',
    apiKey: 'sk-a',
    chatModel: 'm-a',
    visionSeparate: true,
    visionModel: 'm-vision',
  });
  const e3 = resolveEndpoints(modelOnly);
  assert.deepEqual(e3.vision, { baseUrl: 'https://a.test/v1', apiKey: 'sk-a', model: 'm-vision' });

  // 只换识图 Base URL，模型/Key 回退 chat
  const urlOnly = normalizeAiConfig({
    presetId: 'deepseek',
    baseUrl: 'https://a.test/v1',
    apiKey: 'sk-a',
    chatModel: 'm-a',
    visionSeparate: true,
    visionBaseUrl: 'https://v.test/v1',
  });
  const e4 = resolveEndpoints(urlOnly);
  assert.deepEqual(e4.vision, { baseUrl: 'https://v.test/v1', apiKey: 'sk-a', model: 'm-a' });

  // 开启单独识图但全空 → 全部回退 chat
  const emptySeparate = normalizeAiConfig({
    presetId: 'deepseek',
    baseUrl: 'https://a.test/v1',
    apiKey: 'sk-a',
    chatModel: 'm-a',
    visionSeparate: true,
  });
  const e5 = resolveEndpoints(emptySeparate);
  assert.deepEqual(e5.vision, e5.chat);

  // 非对象配置：回落 deepseek 默认
  const eDefault = resolveEndpoints(null);
  assert.deepEqual(eDefault.chat, {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
  });

  // allowsEmptyKey
  assert.equal(
    allowsEmptyKey({ presetId: 'local', baseUrl: 'https://remote.example/v1' }),
    true,
    'local 预设始终允许空 Key'
  );
  assert.equal(allowsEmptyKey({ presetId: 'deepseek', baseUrl: 'http://127.0.0.1:11434/v1' }), true);
  assert.equal(allowsEmptyKey({ presetId: 'deepseek', baseUrl: 'http://localhost:8000/v1' }), true);
  assert.equal(allowsEmptyKey({ presetId: 'deepseek', baseUrl: 'http://[::1]:8000/v1' }), true);
  assert.equal(allowsEmptyKey({ presetId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' }), false);
  assert.equal(allowsEmptyKey(null), false);
});

test('isReady：缺 Key/缺 Base URL/非法 Base URL/缺模型/本地免 Key/vision 回退，不抛异常', () => {
  const client = createAiClient({ warn: () => {} });

  let r = client.isReady({
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    chatModel: 'deepseek-chat',
    apiKey: '',
  });
  assert.equal(r.ready, false);
  assert.equal(r.code, 'missing-api-key');
  assert.equal(typeof r.message, 'string');
  assert.ok(r.message.includes('API Key'));

  r = client.isReady({
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    chatModel: 'deepseek-chat',
    apiKey: 'sk-ready',
  });
  assert.deepEqual(r, { ready: true });

  r = client.isReady({ presetId: 'custom', baseUrl: '', chatModel: 'm', apiKey: 'sk-x' });
  assert.equal(r.ready, false);
  assert.equal(r.code, 'missing-base-url');

  r = client.isReady({ presetId: 'custom', baseUrl: 'ftp://x.test/v1', chatModel: 'm', apiKey: 'sk-x' });
  assert.equal(r.ready, false);
  assert.equal(r.code, 'invalid-base-url');

  r = client.isReady({ presetId: 'custom', baseUrl: 'https://x.test/v1', chatModel: '', apiKey: 'sk-x' });
  assert.equal(r.ready, false);
  assert.equal(r.code, 'missing-model');

  // local 预设免 Key
  assert.deepEqual(client.isReady({ presetId: 'local' }), { ready: true });
  // 任意预设但 Base URL 为本机回环地址 → 免 Key
  assert.deepEqual(
    client.isReady({
      presetId: 'deepseek',
      baseUrl: 'http://127.0.0.1:1234/v1',
      chatModel: 'm',
      apiKey: '',
    }),
    { ready: true }
  );
  // 远程地址 + 空 Key 仍不就绪
  r = client.isReady({
    presetId: 'deepseek',
    baseUrl: 'http://192.168.1.10:1234/v1',
    chatModel: 'm',
    apiKey: '',
  });
  assert.equal(r.ready, false);
  assert.equal(r.code, 'missing-api-key');

  // vision 模式：vision 独立字段留空回退 chat 后仍就绪
  r = client.isReady(
    {
      presetId: 'deepseek',
      baseUrl: 'https://a.test/v1',
      chatModel: 'm',
      apiKey: 'sk-x',
      visionSeparate: true,
      visionBaseUrl: '',
      visionApiKey: '',
      visionModel: '',
    },
    'vision'
  );
  assert.deepEqual(r, { ready: true });

  // vision 模式：未填独立 Key 但 chat 有 Key → 回退后就绪；显式清空 chat Key 则 missing-api-key
  r = client.isReady(
    { presetId: 'deepseek', baseUrl: 'https://a.test/v1', chatModel: 'm', apiKey: '' },
    'vision'
  );
  assert.equal(r.ready, false);
  assert.equal(r.code, 'missing-api-key');

  // 任意脏输入不抛异常
  for (const bad of [null, undefined, 42, 'x', [], { presetId: 'custom' }]) {
    for (const mode of ['chat', 'vision', undefined, 'other']) {
      const res = client.isReady(bad, mode);
      assert.equal(typeof res.ready, 'boolean');
      assert.equal(res.ready, false, `bad=${String(bad)} mode=${String(mode)}`);
      assert.equal(typeof res.code, 'string');
      assert.equal(typeof res.message, 'string');
    }
  }
});

/* ============================ ai-client：Mock HTTP 请求 ============================ */

test('chatCompletion 正常请求：path/Authorization/body 正确，返回 content/model/latencyMs/usage', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ req, res, body }) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    jsonReply(res, 200, {
      id: 'mock-1',
      model: 'mock-model-1',
      choices: [{ message: { role: 'assistant', content: ' 你好呀 ' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  });
  const client = createAiClient({ warn: () => {} });

  const res = await client.chatCompletion({
    baseUrl: srv.baseUrl,
    apiKey: 'sk-unit-chat-key',
    model: 'mock-model-request',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ],
    temperature: 0.3,
    maxTokens: 16,
  });

  assert.equal(res.ok, true);
  assert.equal(res.content, '你好呀');
  assert.equal(res.model, 'mock-model-1');
  assert.equal(typeof res.latencyMs, 'number');
  assert.ok(Number.isFinite(res.latencyMs) && res.latencyMs >= 0);
  assert.deepEqual(res.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].headers.authorization, 'Bearer sk-unit-chat-key');
  assert.equal(requests[0].headers['content-type'], 'application/json');
  assert.equal(requests[0].body.model, 'mock-model-request');
  assert.equal(requests[0].body.stream, false);
  assert.deepEqual(requests[0].body.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
  ]);
  assert.equal(requests[0].body.temperature, 0.3);
  assert.equal(requests[0].body.max_tokens, 16);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].body, 'maxTokens'), false);
});

test('chatCompletion：baseUrl 已带 /chat/completions 不重复拼接；content 数组拼接；缺 model 回退请求值', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ req, res }) => {
    requests.push({ url: req.url });
    jsonReply(res, 200, {
      choices: [
        {
          message: {
            content: [
              { type: 'text', text: '你' },
              { type: 'text', text: '好' },
              { type: 'image_url', image_url: { url: 'x' } },
            ],
          },
        },
      ],
    });
  });
  const client = createAiClient({ warn: () => {} });

  const res = await client.chatCompletion({
    baseUrl: `${srv.origin}/compatible/v1/chat/completions`,
    apiKey: 'sk-unit-2',
    model: 'req-model-fallback',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.content, '你好');
  assert.equal(res.model, 'req-model-fallback', '响应未带 model 时回退请求模型');
  assert.equal(Object.prototype.hasOwnProperty.call(res, 'usage'), false);
  assert.equal(requests[0].url, '/compatible/v1/chat/completions');
});

test('sendChatMessage：多轮 history 带上且非法项被过滤、最多末尾 20 条、systemPrompt 在前、未就绪不发请求', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ req, res, body, raw }) => {
    requests.push({ url: req.url, headers: req.headers, body, raw });
    jsonReply(res, 200, {
      model: 'mock-chat-model',
      choices: [{ message: { role: 'assistant', content: 'pong' } }],
    });
  });
  const client = createAiClient({ warn: () => {} });
  const config = {
    presetId: 'deepseek',
    baseUrl: srv.baseUrl,
    apiKey: 'sk-unit-history',
    chatModel: 'chat-model-x',
  };

  const history = [{ role: 'system', content: '应该被过滤' }];
  for (let i = 0; i < 25; i++) {
    history.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `h${i}` });
  }
  history.push({ role: 'tool', content: 'bad-tool' });
  history.push({ role: 'user', content: '   ' });
  history.push({ role: 'assistant', content: 123 });
  history.push(null);

  const res = await client.sendChatMessage({
    config,
    systemPrompt: '  你是桌宠  ',
    history,
    text: '在吗',
  });
  assert.equal(res.ok, true);
  assert.equal(res.content, 'pong');

  assert.equal(requests.length, 1);
  const msgs = requests[0].body.messages;
  assert.equal(msgs.length, 1 + 20 + 1, 'system + 末尾 20 条 history + 当前 user');
  assert.deepEqual(msgs[0], { role: 'system', content: '你是桌宠' });
  assert.equal(msgs[1].content, 'h5', '仅保留末尾 20 条（h5..h24）');
  assert.equal(msgs[1].role, 'assistant');
  assert.equal(msgs[20].content, 'h24');
  assert.equal(msgs[20].role, 'user');
  for (const m of msgs.slice(1, -1)) {
    assert.ok(m.role === 'user' || m.role === 'assistant');
    assert.equal(typeof m.content, 'string');
    assert.ok(m.content.trim().length > 0);
  }
  assert.deepEqual(msgs[msgs.length - 1], { role: 'user', content: '在吗' });
  assert.equal(requests[0].body.model, 'chat-model-x');
  assert.equal(requests[0].body.stream, true);
  assert.equal(requests[0].headers.authorization, 'Bearer sk-unit-history');
  assert.equal(requests[0].url, '/v1/chat/completions');

  // 无 systemPrompt、无 history：仅一条 user
  await client.sendChatMessage({ config, systemPrompt: '', history: [], text: 'hello' });
  assert.deepEqual(requests[1].body.messages, [{ role: 'user', content: 'hello' }]);

  // 未就绪：直接返回失败，不发请求
  const before = requests.length;
  const bad = await client.sendChatMessage({
    config: {
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      chatModel: 'deepseek-chat',
      apiKey: '',
    },
    text: 'hi',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'missing-api-key');
  assert.equal(typeof bad.message, 'string');
  assert.equal(requests.length, before, '未就绪不应发起请求');

  // 脏输入不抛异常
  const badInput = await client.sendChatMessage(null);
  assert.equal(badInput.ok, false);
  assert.equal(typeof badInput.code, 'string');
});

test('sendVisionMessage：独立识图配置与多模态 content 数组、未开启单独配置用 chat 配置、图片过滤与 missing-input', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ req, res, body }) => {
    requests.push({ url: req.url, headers: req.headers, body });
    jsonReply(res, 200, {
      model: body && body.model,
      choices: [{ message: { role: 'assistant', content: '看到啦' } }],
    });
  });
  const client = createAiClient({ warn: () => {} });

  // 1) 开启单独识图配置：走 visionBaseUrl / visionApiKey / visionModel
  const separateConfig = {
    presetId: 'deepseek',
    baseUrl: srv.baseUrl,
    apiKey: 'sk-chat-key',
    chatModel: 'chat-model',
    visionSeparate: true,
    visionBaseUrl: `${srv.origin}/vision/v1`,
    visionApiKey: 'sk-vision-key',
    visionModel: 'vision-model-vl',
  };
  const res1 = await client.sendVisionMessage({
    config: separateConfig,
    systemPrompt: 'vision-sys',
    history: [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      { role: 'tool', content: '忽略' },
      { role: 'user', content: '' },
    ],
    text: '看看屏幕',
    images: [
      'data:image/png;base64,AAAA',
      'http://evil.example/x.png',
      'data:text/plain;base64,BB',
      123,
      '  data:image/jpeg;base64,BBBB  ',
    ],
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.content, '看到啦');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/vision/v1/chat/completions');
  assert.equal(requests[0].headers.authorization, 'Bearer sk-vision-key');
  assert.equal(requests[0].body.model, 'vision-model-vl');
  assert.deepEqual(requests[0].body.messages, [
    { role: 'system', content: 'vision-sys' },
    { role: 'user', content: '旧问题' },
    { role: 'assistant', content: '旧回答' },
    {
      role: 'user',
      content: [
        { type: 'text', text: '看看屏幕' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } },
      ],
    },
  ]);

  // 2) 未开启单独识图：使用 chat 配置；纯图无文本时省略 text 项
  const sharedConfig = {
    presetId: 'deepseek',
    baseUrl: srv.baseUrl,
    apiKey: 'sk-chat-key',
    chatModel: 'chat-model',
    visionSeparate: false,
    visionBaseUrl: 'https://ignored.example/v1',
    visionApiKey: 'sk-ignored',
    visionModel: 'ignored-model',
  };
  const res2 = await client.sendVisionMessage({
    config: sharedConfig,
    text: '',
    images: ['data:image/png;base64,ONLYIMG'],
  });
  assert.equal(res2.ok, true);
  assert.equal(requests[1].url, '/v1/chat/completions');
  assert.equal(requests[1].headers.authorization, 'Bearer sk-chat-key');
  assert.equal(requests[1].body.model, 'chat-model');
  assert.deepEqual(requests[1].body.messages, [
    {
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,ONLYIMG' } }],
    },
  ]);

  // 3) 无合法图片：退回纯字符串 content
  const res3 = await client.sendVisionMessage({
    config: sharedConfig,
    text: '只有文字',
    images: ['http://not-data-url', 'data:text/plain;base64,xx'],
  });
  assert.equal(res3.ok, true);
  assert.deepEqual(requests[2].body.messages, [{ role: 'user', content: '只有文字' }]);

  // 4) 图片全部非法且文本为空 → missing-input，不发请求
  const before = requests.length;
  const missing = await client.sendVisionMessage({
    config: sharedConfig,
    text: '   ',
    images: ['http://not-data-url', 'data:image/png;base64,OK'.slice(0, 5), null],
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'missing-input');
  assert.equal(typeof missing.message, 'string');
  assert.equal(requests.length, before, 'missing-input 不应发起请求');

  // 5) 识图未就绪：直接返回失败
  const notReady = await client.sendVisionMessage({
    config: {
      presetId: 'custom',
      baseUrl: '',
      chatModel: 'm',
      apiKey: 'sk-x',
      visionSeparate: true,
      visionBaseUrl: '',
      visionModel: '',
    },
    text: 'hi',
  });
  assert.equal(notReady.ok, false);
  assert.equal(notReady.code, 'missing-base-url');
  assert.equal(requests.length, before);

  // 脏输入不抛异常
  const badInput = await client.sendVisionMessage(undefined);
  assert.equal(badInput.ok, false);
});

test('chatCompletion：空内容 empty-response、响应非 JSON invalid-response、HTTP 200 但缺 choices 视为 empty-response', async (t) => {
  const srv = await startMockServer(t, ({ req, res }) => {
    if (req.url.startsWith('/empty/v1')) {
      jsonReply(res, 200, {
        model: 'm',
        choices: [{ message: { role: 'assistant', content: '   ' } }],
      });
      return;
    }
    if (req.url.startsWith('/array-empty/v1')) {
      jsonReply(res, 200, {
        model: 'm',
        choices: [{ message: { content: [{ type: 'text', text: '  ' }, { type: 'image_url' }] } }],
      });
      return;
    }
    if (req.url.startsWith('/badjson/v1')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not valid json');
      return;
    }
    if (req.url.startsWith('/nochoices/v1')) {
      jsonReply(res, 200, { model: 'm' });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  const warns = [];
  const client = createAiClient({ warn: (m) => warns.push(String(m)) });
  const baseReq = { apiKey: 'sk-unit-3', model: 'm', messages: [{ role: 'user', content: 'hi' }] };

  let res = await client.chatCompletion({ ...baseReq, baseUrl: `${srv.origin}/empty/v1` });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'empty-response');
  assert.equal(typeof res.message, 'string');

  res = await client.chatCompletion({ ...baseReq, baseUrl: `${srv.origin}/array-empty/v1` });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'empty-response');

  res = await client.chatCompletion({ ...baseReq, baseUrl: `${srv.origin}/badjson/v1` });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid-response');
  assert.ok(res.message.includes('数据格式异常'));

  res = await client.chatCompletion({ ...baseReq, baseUrl: `${srv.origin}/nochoices/v1` });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'empty-response');

  // 请求参数缺失（不发请求）
  res = await client.chatCompletion({ ...baseReq, baseUrl: '', });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'missing-base-url');
  res = await client.chatCompletion({ ...baseReq, baseUrl: 'ftp://x' });
  assert.equal(res.code, 'invalid-base-url');
  res = await client.chatCompletion({ ...baseReq, baseUrl: srv.baseUrl, model: '' });
  assert.equal(res.code, 'missing-model');
  res = await client.chatCompletion({ ...baseReq, baseUrl: srv.baseUrl, messages: [] });
  assert.equal(res.code, 'missing-messages');

  // 日志形态
  assert.ok(warns.length >= 4);
  for (const w of warns) {
    assert.ok(w.startsWith('[Hakimi] AI 请求失败：'), `日志格式不符：${w}`);
    assert.equal(w.includes('sk-unit-3'), false);
  }
  // 未传 warn 时不调用 console.warn
  const origWarn = console.warn;
  const consoleWarns = [];
  console.warn = (...args) => consoleWarns.push(args.join(' '));
  try {
    const silent = createAiClient();
    const r = await silent.chatCompletion({ ...baseReq, baseUrl: `${srv.origin}/badjson/v1` });
    assert.equal(r.ok, false);
    assert.deepEqual(consoleWarns, [], '未传自定义 warn 时不应输出日志');
  } finally {
    console.warn = origWarn;
  }
});

test('HTTP 错误码中文映射：401/403/402/429/404/400/500/503/418', async (t) => {
  const srv = await startMockServer(t, ({ req, res }) => {
    const match = /^\/s(\d{3})\/v1\//.exec(req.url);
    const status = match ? Number(match[1]) : 500;
    jsonReply(res, status, { error: { message: 'mock error detail' } });
  });
  const client = createAiClient({ warn: () => {} });
  const cases = [
    { status: 401, code: 'invalid-api-key', text: 'API Key 无效或没有访问权限，请检查密钥是否填对' },
    { status: 403, code: 'invalid-api-key', text: 'API Key 无效或没有访问权限，请检查密钥是否填对' },
    { status: 402, code: 'insufficient-quota', text: '账户额度不足，请充值或更换密钥' },
    { status: 429, code: 'rate-limited', text: '请求太频繁或额度不足，请稍后再试' },
    { status: 404, code: 'not-found', text: '接口地址或模型名称有误（HTTP 404）' },
    { status: 400, code: 'bad-request', text: '请求被服务端拒绝（HTTP 400），请检查模型名称是否正确' },
    { status: 500, code: 'server-error', text: '模型服务暂时异常（HTTP 500），请稍后再试' },
    { status: 503, code: 'server-error', text: '模型服务暂时异常（HTTP 503），请稍后再试' },
    { status: 418, code: 'http-error', text: '请求失败（HTTP 418）' },
  ];

  for (const c of cases) {
    const res = await client.chatCompletion({
      baseUrl: `${srv.origin}/s${c.status}/v1`,
      apiKey: 'sk-unit-status-key',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(res.ok, false, `HTTP ${c.status}`);
    assert.equal(res.code, c.code, `HTTP ${c.status} code`);
    assert.equal(res.status, c.status, `HTTP ${c.status} status`);
    assert.ok(res.message.includes(c.text), `HTTP ${c.status} message=${res.message}`);
    assert.ok(res.message.includes('mock error detail'), `HTTP ${c.status} 应附带响应摘要`);
    assert.equal(res.message.includes('sk-unit-status-key'), false);
  }
});

test('连接失败：注入 fetchImpl 抛 TypeError / 真实连接已关闭端口 → network-error；AbortError → timeout', async (t) => {
  const warns = [];
  const client = createAiClient({
    fetchImpl: () => {
      throw new TypeError('fetch failed');
    },
    warn: (m) => warns.push(String(m)),
  });
  const baseReq = {
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-unit-net',
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
  };

  let res = await client.chatCompletion(baseReq);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'network-error');
  assert.ok(res.message.includes('无法连接到接口地址'));
  assert.equal(res.message.includes('sk-unit-net'), false);
  assert.deepEqual(warns, ['[Hakimi] AI 请求失败：network-error']);

  // 返回 rejected promise
  const client2 = createAiClient({ fetchImpl: () => Promise.reject(new TypeError('fetch failed')), warn: () => {} });
  res = await client2.chatCompletion(baseReq);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'network-error');

  // 真实连接已关闭端口
  const closedPort = await getClosedPort();
  const client3 = createAiClient({ warn: () => {} });
  res = await client3.chatCompletion({
    ...baseReq,
    baseUrl: `http://127.0.0.1:${closedPort}/v1`,
    timeoutMs: 8000,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'network-error');
  assert.ok(res.message.includes('无法连接到接口地址'));

  // AbortError → timeout
  const abortErr = new Error('This operation was aborted');
  abortErr.name = 'AbortError';
  const client4 = createAiClient({ fetchImpl: () => Promise.reject(abortErr), warn: () => {} });
  res = await client4.chatCompletion({ ...baseReq, timeoutMs: 1000 });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'timeout');
  assert.ok(res.message.startsWith('请求超时（超过 1 秒）'), res.message);

  // fetchImpl 同步抛非 TypeError 也不抛给调用方
  const client5 = createAiClient({
    fetchImpl: () => {
      throw new Error('boom');
    },
    warn: () => {},
  });
  res = await client5.chatCompletion(baseReq);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'network-error');
});

test('超时：Mock 延迟 300ms + timeoutMs 60 → timeout 且不挂起；忽略 signal 的 fetchImpl 由 Promise.race 兜底', async (t) => {
  const srv = await startMockServer(t, ({ res }) => {
    const timer = setTimeout(() => {
      try {
        jsonReply(res, 200, { model: 'slow', choices: [{ message: { content: 'late' } }] });
      } catch (err) {
        // ignore
      }
    }, 300);
    res.on('close', () => clearTimeout(timer));
  });
  const warns = [];
  const client = createAiClient({ timeoutMs: 5000, warn: (m) => warns.push(String(m)) });

  const startedAt = Date.now();
  const res = await client.chatCompletion({
    baseUrl: srv.baseUrl,
    apiKey: 'sk-unit-timeout',
    model: 'slow-model',
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 60,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(res.ok, false);
  assert.equal(res.code, 'timeout');
  assert.ok(res.message.startsWith('请求超时（超过 1 秒）'), res.message);
  assert.ok(elapsed < 2500, `应快速超时，elapsed=${elapsed}`);
  assert.deepEqual(warns, ['[Hakimi] AI 请求失败：timeout']);
  assert.equal(res.message.includes('sk-unit-timeout'), false);

  // 注入永不 resolve 且忽略 signal 的 fetchImpl：外层 Promise.race 兜底，且 signal 确实传入并被 abort
  let seenSignal = null;
  const stubborn = createAiClient({
    fetchImpl: (url, init) => {
      seenSignal = init && init.signal;
      return new Promise(() => {});
    },
    warn: () => {},
  });
  const t0 = Date.now();
  const r2 = await stubborn.chatCompletion({
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-unit-timeout',
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    timeoutMs: 80,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'timeout');
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(seenSignal && typeof seenSignal.aborted === 'boolean', '应把 AbortSignal 传给 fetchImpl');
  assert.equal(seenSignal.aborted, true, '超时后应 abort signal');
});

test('本地免 Key：local 预设与 127.0.0.1 baseUrl 可请求且不带 Authorization；有 Key 时仍发送', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ req, res, body }) => {
    requests.push({ url: req.url, headers: req.headers, body });
    jsonReply(res, 200, {
      model: body.model,
      choices: [{ message: { role: 'assistant', content: 'local-ok' } }],
    });
  });
  const client = createAiClient({ warn: () => {} });

  // local 预设 + 空 Key
  let res = await client.sendChatMessage({
    config: {
      presetId: 'local',
      baseUrl: srv.baseUrl,
      chatModel: 'qwen2.5:7b',
      apiKey: '',
    },
    text: '你好',
  });
  assert.equal(res.ok, true);
  assert.equal(res.content, 'local-ok');
  assert.equal(requests.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[0].headers, 'authorization'), false);

  // 非 local 预设但 baseUrl 为 127.0.0.1 → 同样免 Key
  res = await client.sendChatMessage({
    config: {
      presetId: 'deepseek',
      baseUrl: srv.baseUrl,
      chatModel: 'deepseek-chat',
      apiKey: '',
    },
    text: 'hi',
  });
  assert.equal(res.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(requests[1].headers, 'authorization'), false);

  // local 预设但填了 Key → 照常发送 Authorization
  res = await client.sendChatMessage({
    config: {
      presetId: 'local',
      baseUrl: srv.baseUrl,
      chatModel: 'qwen2.5:7b',
      apiKey: 'sk-optional-key',
    },
    text: 'hi',
  });
  assert.equal(res.ok, true);
  assert.equal(requests[2].headers.authorization, 'Bearer sk-optional-key');
});

test('日志与错误 message 不泄露明文 Key：401 响应体回显假 Key 被脱敏为 *** 并截断 ≤160 字', async (t) => {
  const fakeKey = 'sk-test-SECRET-KEY-123456';
  const srv = await startMockServer(t, ({ res }) => {
    jsonReply(res, 401, {
      error: {
        message: `Incorrect API key provided: ${fakeKey}. ${'x'.repeat(400)}`,
      },
    });
  });
  const warns = [];
  const client = createAiClient({ warn: (m) => warns.push(String(m)) });
  const res = await client.chatCompletion({
    baseUrl: srv.baseUrl,
    apiKey: fakeKey,
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid-api-key');
  assert.equal(res.status, 401);
  assert.ok(res.message.includes('API Key 无效或没有访问权限，请检查密钥是否填对'));
  assert.equal(res.message.includes(fakeKey), false, 'message 不得包含明文 Key');
  assert.ok(res.message.includes('***'), '回显的 Key 应被脱敏为 ***');
  assert.ok(res.message.length <= 200, `message 过长：${res.message.length}`);

  assert.ok(warns.length >= 1);
  for (const w of warns) {
    assert.ok(w.startsWith('[Hakimi] AI 请求失败：'), `日志格式不符：${w}`);
    assert.equal(w.includes(fakeKey), false, 'warn 不得包含明文 Key');
    assert.equal(w.includes('http://'), false, 'warn 不得包含完整 URL');
  }

  // 网络异常注入的 error.message 里带 Key 也不泄露
  const client2 = createAiClient({
    fetchImpl: () => Promise.reject(new TypeError(`fetch failed for ${fakeKey}`)),
    warn: (m) => warns.push(String(m)),
  });
  const res2 = await client2.chatCompletion({
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: fakeKey,
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.code, 'network-error');
  assert.equal(res2.message.includes(fakeKey), false);
  for (const w of warns) assert.equal(w.includes(fakeKey), false);
});

test('testConnection：成功文案/请求体、未就绪、overrides 合并、服务端失败前缀', async (t) => {
  const requests = [];
  const srv = await startMockServer(t, ({ req, res, body }) => {
    requests.push({ url: req.url, headers: req.headers, body });
    if (req.url.startsWith('/err/v1')) {
      jsonReply(res, 401, { error: { message: 'bad key' } });
      return;
    }
    jsonReply(res, 200, {
      model: 'mock-connect-model',
      choices: [{ message: { role: 'assistant', content: 'OK' } }],
    });
  });
  const client = createAiClient({ warn: () => {} });

  // 成功
  const ok = await client.testConnection({
    presetId: 'deepseek',
    baseUrl: srv.baseUrl,
    apiKey: 'sk-unit-connect',
    chatModel: 'chat-m',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'ok');
  assert.ok(/^连接成功（模型：mock-connect-model，耗时 \d+ ms）$/.test(ok.message), ok.message);
  assert.equal(ok.model, 'mock-connect-model');
  assert.equal(typeof ok.latencyMs, 'number');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.max_tokens, 2048);
  assert.equal(requests[0].body.model, 'chat-m');
  assert.deepEqual(requests[0].body.messages, [{ role: 'user', content: '你好，请只回复：OK' }]);
  assert.equal(requests[0].headers.authorization, 'Bearer sk-unit-connect');

  // 未就绪：直接失败，不发请求
  const baseCfg = {
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    chatModel: 'deepseek-chat',
  };
  const before = requests.length;
  const notReady = await client.testConnection(baseCfg);
  assert.equal(notReady.ok, false);
  assert.equal(notReady.code, 'missing-api-key');
  assert.equal(typeof notReady.message, 'string');
  assert.equal(requests.length, before);

  // overrides 生效且不修改传入 config
  const viaOverride = await client.testConnection(baseCfg, {
    baseUrl: srv.baseUrl,
    apiKey: 'sk-unit-override',
    chatModel: 'override-model',
  });
  assert.equal(viaOverride.ok, true);
  assert.equal(viaOverride.code, 'ok');
  assert.equal(requests[requests.length - 1].body.model, 'override-model');
  assert.equal(requests[requests.length - 1].headers.authorization, 'Bearer sk-unit-override');
  assert.equal(baseCfg.apiKey, '');
  assert.equal(baseCfg.baseUrl, 'https://api.deepseek.com/v1');

  // 服务端失败：ok:false + code + “连接测试失败：”前缀
  const failed = await client.testConnection({
    presetId: 'custom',
    baseUrl: `${srv.origin}/err/v1`,
    apiKey: 'sk-unit-bad',
    chatModel: 'm',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'invalid-api-key');
  assert.ok(failed.message.startsWith('连接测试失败：'));
  assert.ok(failed.message.includes('API Key 无效或没有访问权限'));
  assert.equal(Object.prototype.hasOwnProperty.call(failed, 'model'), false);

  // 脏输入不抛异常
  const bad = await client.testConnection(null);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'missing-api-key');
});

test('收尾：AI 模块测试全程未改写 config/default-settings.json', () => {
  assert.equal(fs.readFileSync(REAL_CONFIG, 'utf8'), REAL_CONFIG_BEFORE);
});
