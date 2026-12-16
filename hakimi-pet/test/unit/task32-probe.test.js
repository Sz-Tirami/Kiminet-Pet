'use strict';

/**
 * v1.1 温和内置前台窗口探针单元测试（替代易触发卡巴斯基误报的 PowerShell 探针）
 * 全程注入假 getSources / 假定时器，纯 Node 秒跑，零外部进程。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createWindowProbe,
  pickForegroundWindow,
  readWin32ForegroundWindow,
  isIgnoredWindowTitle,
  isIgnoredProcessName,
  PROBE_INTERVAL_MS,
} = require('../../src/main/window-probe.js');

test('防杀软误报红线：window-probe.js 彻底零外部子进程、零 PowerShell、零 EncodedCommand 与动态编译', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'window-probe.js'), 'utf8');
  assert.ok(!/require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/.test(src), '不得引入 child_process');
  assert.ok(!/spawn\s*\(/.test(src), '不得调用 spawn 启动外部进程');
  assert.ok(!/powershell\.exe/i.test(src) || src.includes('彻底不拉起 powershell.exe'), '不得执行 powershell.exe');
  assert.ok(!/Add-Type\s+-TypeDefinition/i.test(src), '不得运行时动态编译 C#');
  assert.ok(!/-EncodedCommand/i.test(src) || src.includes('不使用 -EncodedCommand'), '不得使用 -EncodedCommand');
  assert.ok(src.includes('desktopCapturer'), '应使用 Electron 内置 desktopCapturer 温和窗口接口');
  assert.equal(PROBE_INTERVAL_MS, 2000);
});

test('窗口挑选与过滤：自动跳过桌宠自身窗口和系统壳层窗口，精准提取最前用户窗口', () => {
  assert.equal(isIgnoredWindowTitle(''), true);
  assert.equal(isIgnoredWindowTitle('Hakimi 桌宠'), true);
  assert.equal(isIgnoredWindowTitle('基米奈'), true);
  assert.equal(isIgnoredWindowTitle('Program Manager'), true);
  assert.equal(isIgnoredWindowTitle('Windows Input Experience'), true);
  assert.equal(isIgnoredWindowTitle('哔哩哔哩 - Google Chrome'), false);

  const picked = pickForegroundWindow([
    { id: 'w1', name: 'Hakimi 桌宠' },
    { id: 'w2', name: '基米奈' },
    { id: 'w3', name: 'Program Manager' },
    { id: 'w4', name: '哔哩哔哩 (゜-゜)つロ 干杯~ - Microsoft Edge' },
    { id: 'w5', name: '高数笔记.md - Visual Studio Code' },
  ]);
  assert.deepEqual(picked, {
    processName: '',
    title: '哔哩哔哩 (゜-゜)つロ 干杯~ - Microsoft Edge',
  });

  assert.equal(pickForegroundWindow([{ id: 'w1', name: 'Hakimi 桌宠' }]), null);
  assert.equal(pickForegroundWindow([]), null);
});

test('温和轮询：start 幂等、立即采集并按周期轮询（thumbnailSize=0x0 零截图），stop 干净清理定时器', async () => {
  const samples = [];
  const callOpts = [];
  const timers = [];
  let seq = 0;

  const probe = createWindowProbe({
    intervalMs: 2000,
    getSources: async (opts) => {
      callOpts.push(opts);
      seq += 1;
      return seq === 1
        ? [{ id: '1', name: '原神' }]
        : [{ id: '2', name: '高数教程 - 哔哩哔哩' }];
    },
    onSample: (s) => samples.push(s),
    setInterval: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearInterval: (t) => {
      if (t) t.cleared = true;
    },
  });

  const r1 = probe.start();
  assert.equal(r1.ok, true);
  assert.equal(r1.alreadyRunning, false);
  assert.equal(probe.start().alreadyRunning, true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2000);

  // 等待首次采集完成
  await new Promise((r) => setImmediate(r));
  assert.equal(samples.length, 1);
  assert.equal(samples[0].title, '原神');
  assert.deepEqual(callOpts[0], {
    types: ['window'],
    thumbnailSize: { width: 0, height: 0 },
    fetchWindowIcons: false,
  });

  // 触发下一轮轮询
  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(samples.length, 2);
  assert.equal(samples[1].title, '高数教程 - 哔哩哔哩');

  // stop 后清理定时器不再采集
  probe.stop();
  assert.equal(timers[0].cleared, true);
  assert.equal(probe.isRunning(), false);
  await probe.pollOnce();
  assert.equal(samples.length, 2);
});

test('容错保护：getSources 连续抛错只告警不崩溃，达到上限自动暂停巡逻', async () => {
  const errors = [];
  const warnings = [];
  const timers = [];

  const probe = createWindowProbe({
    intervalMs: 2000,
    maxConsecutiveErrors: 2,
    getSources: async () => {
      throw new Error('capture denied (mock)');
    },
    onError: (err, info) => errors.push({ err, info }),
    warn: (m) => warnings.push(m),
    setInterval: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearInterval: (t) => {
      if (t) t.cleared = true;
    },
  });

  probe.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 1);
  assert.equal(probe.isRunning(), true);

  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(errors.length, 2);
  assert.equal(probe.isRunning(), false, '达到连续错误上限应自动停止巡逻');
  assert.equal(timers[0].cleared, true);
  assert.ok(warnings.length >= 2);
});

test('极速前台直读模式（getForegroundWindow 注入）：精准返回进程名与标题并自动忽略桌宠自身进程', async () => {
  assert.equal(isIgnoredProcessName('electron'), true);
  assert.equal(isIgnoredProcessName('Hakimi'), true);
  assert.equal(isIgnoredProcessName('Kiminet'), true);
  assert.equal(isIgnoredProcessName('chrome'), false);

  const samples = [];
  const timers = [];
  let seq = 0;
  const probe = createWindowProbe({
    intervalMs: 2000,
    getForegroundWindow: () => {
      seq += 1;
      if (seq === 1) return { processName: 'electron', title: 'Kiminet Pet' };
      return { processName: 'msedge', title: '哔哩哔哩 - Microsoft Edge' };
    },
    onSample: (s) => samples.push(s),
    setInterval: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearInterval: (t) => {
      if (t) t.cleared = true;
    },
  });

  probe.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(samples.length, 1);
  assert.equal(samples[0].processName, '');
  assert.equal(samples[0].title, '');

  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(samples.length, 2);
  assert.equal(samples[1].processName, 'msedge');
  assert.equal(samples[1].title, '哔哩哔哩 - Microsoft Edge');

  probe.stop();
  if (process.platform === 'win32') {
    const live = readWin32ForegroundWindow();
    assert.ok(live === null || (typeof live === 'object' && typeof live.title === 'string'));
  }
});
