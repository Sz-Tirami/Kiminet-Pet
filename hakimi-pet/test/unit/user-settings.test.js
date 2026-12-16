'use strict';

/* 单元测试：用户设置持久化 data/settings.json（settings-store 模块 C） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, writeFile, readJSON } = require('../fixtures/tmp-utils.js');
const storeMod = require('../../src/main/settings-store.js');
const { createSettingsStore, normalizeSettings } = storeMod;

const APP_ROOT = path.resolve(__dirname, '../..');
const REAL_CONFIG = path.join(APP_ROOT, 'config', 'default-settings.json');
const REAL_DEFAULTS = JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8'));

function captureWarns(fn) {
  const orig = console.warn;
  const warns = [];
  console.warn = (...args) => {
    warns.push(args.map(String).join(' '));
  };
  try {
    const result = fn();
    return { result, warns };
  } finally {
    console.warn = orig;
  }
}

function freshStore(t, prefix, extra = {}) {
  const dataDir = tmpDir(t, prefix);
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir, ...extra });
  return { store, dataDir, settingsPath: path.join(dataDir, 'settings.json') };
}

test('无 settings.json：默认 {alwaysOnTop:true, studyMode:false}，不创建文件、不告警', (t) => {
  const { store, dataDir, settingsPath } = freshStore(t, 'user-default-');
  assert.equal(store.paths.userSettingsPath, settingsPath, 'paths.userSettingsPath 应为 dataDir/settings.json');

  const { result: user, warns } = captureWarns(() => store.getUserSettings());
  assert.deepEqual(user, { alwaysOnTop: true, studyMode: false });
  assert.deepEqual(warns, [], '缺失 settings.json 不应告警');
  assert.equal(fs.existsSync(settingsPath), false, '读取不得创建 settings.json');

  const loaded = captureWarns(() => store.loadSettings());
  assert.deepEqual(loaded.warns, []);
  assert.deepEqual(loaded.result, REAL_DEFAULTS);
  assert.deepEqual(store.getSettings(), REAL_DEFAULTS);
  assert.equal(fs.existsSync(settingsPath), false, 'loadSettings 不得创建 settings.json');
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);
});

test('无 settings.json：alwaysOnTop 默认取默认配置 window.alwaysOnTop', (t) => {
  const base = tmpDir(t, 'user-default-cfg-');
  const cfg = writeFile(
    path.join(base, 'cfg.json'),
    JSON.stringify({ ...REAL_DEFAULTS, window: { ...REAL_DEFAULTS.window, alwaysOnTop: false } })
  );
  const dataDir = path.join(base, 'data');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir, configPath: cfg });
  const { result, warns } = captureWarns(() => store.getUserSettings());
  assert.deepEqual(warns, []);
  assert.deepEqual(result, { alwaysOnTop: false, studyMode: false });
  assert.equal(store.getSettings().window.alwaysOnTop, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), false);
});

test('updateUserSettings：扁平/嵌套写入 settings.json 原子落盘，默认配置完全不变', (t) => {
  const configBefore = fs.readFileSync(REAL_CONFIG, 'utf8');
  const { store, dataDir, settingsPath } = freshStore(t, 'user-write-');

  // 扁平 patch
  const r1 = store.updateUserSettings({ studyMode: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.persisted, true);
  assert.deepEqual(r1.userSettings, { alwaysOnTop: true, studyMode: true });
  assert.equal(fs.existsSync(settingsPath + '.tmp'), false, '不应残留 .tmp');
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);
  let disk = readJSON(settingsPath);
  assert.deepEqual(Object.keys(disk).sort(), ['pet', 'updatedAt', 'window']);
  assert.deepEqual(disk.window, { alwaysOnTop: true });
  assert.deepEqual(disk.pet, { studyMode: true });
  assert.equal(typeof disk.updatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(disk.updatedAt)), 'updatedAt 应为合法 ISO 时间');
  assert.ok(Math.abs(Date.now() - Date.parse(disk.updatedAt)) < 5000);

  // 嵌套 patch
  const r2 = store.updateUserSettings({
    window: { alwaysOnTop: false },
    pet: { studyMode: false },
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.persisted, true);
  assert.deepEqual(r2.userSettings, { alwaysOnTop: false, studyMode: false });
  disk = readJSON(settingsPath);
  assert.deepEqual(disk.window, { alwaysOnTop: false });
  assert.deepEqual(disk.pet, { studyMode: false });
  assert.ok(!Number.isNaN(Date.parse(disk.updatedAt)));
  assert.equal(fs.existsSync(settingsPath + '.tmp'), false);

  // 部分更新：保留另一字段
  const r3 = store.updateUserSettings({ pet: { studyMode: true } });
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.userSettings, { alwaysOnTop: false, studyMode: true });
  disk = readJSON(settingsPath);
  assert.deepEqual(disk.window, { alwaysOnTop: false });
  assert.deepEqual(disk.pet, { studyMode: true });

  const r4 = store.updateUserSettings({ alwaysOnTop: true });
  assert.deepEqual(r4.userSettings, { alwaysOnTop: true, studyMode: true });
  disk = readJSON(settingsPath);
  assert.deepEqual(disk.window, { alwaysOnTop: true });
  assert.deepEqual(disk.pet, { studyMode: true });

  assert.equal(fs.readFileSync(REAL_CONFIG, 'utf8'), configBefore, '默认配置不得被改写');
  assert.deepEqual(JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8')), REAL_DEFAULTS);
});

test('getSettings().window.alwaysOnTop 随更新变化；getUserSettings 返回副本；studyMode 不进入 getSettings/normalizeSettings', (t) => {
  const { store } = freshStore(t, 'user-sync-');

  assert.equal(store.getSettings().window.alwaysOnTop, true);
  const r = store.updateUserSettings({ alwaysOnTop: false, studyMode: true });
  assert.equal(r.ok, true);

  const s = store.getSettings();
  assert.equal(s.window.alwaysOnTop, false);
  assert.equal(Object.prototype.hasOwnProperty.call(s.pet, 'studyMode'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(s, 'studyMode'), false);
  assert.deepEqual(Object.keys(s).sort(), ['pet', 'shortcuts', 'window']);
  assert.deepEqual(Object.keys(s.window).sort(), [
    'alwaysOnTop',
    'defaultMargin',
    'dragIntervalMs',
    'dragThresholdPx',
    'height',
    'width',
  ]);
  assert.deepEqual(Object.keys(s.pet).sort(), [
    'defaultState',
    'doubleClickDistancePx',
    'doubleClickFeedback',
    'doubleClickPraiseMs',
    'doubleClickWindowMs',
    'hitAlphaThreshold',
  ]);

  // 返回副本：修改不影响 store 缓存
  const u = store.getUserSettings();
  u.alwaysOnTop = true;
  u.studyMode = false;
  assert.deepEqual(store.getUserSettings(), { alwaysOnTop: false, studyMode: true });
  const u2 = store.getUserSettings();
  u2.alwaysOnTop = true;
  assert.equal(store.getSettings().window.alwaysOnTop, false, '修改 getUserSettings 副本不应影响 getSettings');

  // normalizeSettings 输出不含 studyMode，且仍支持 alwaysOnTop
  const norm = normalizeSettings({ window: { alwaysOnTop: false }, pet: { studyMode: true } });
  assert.equal(norm.window.alwaysOnTop, false);
  assert.equal(Object.prototype.hasOwnProperty.call(norm.pet, 'studyMode'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(norm, 'studyMode'), false);

  // 切回 true 同样同步
  store.updateUserSettings({ alwaysOnTop: true });
  assert.equal(store.getSettings().window.alwaysOnTop, true);
  assert.deepEqual(store.getUserSettings(), { alwaysOnTop: true, studyMode: true });
});

test('重新创建 store（模拟重启）自动恢复 alwaysOnTop/studyMode；close 清空双缓存后从磁盘重载', (t) => {
  const dataDir = tmpDir(t, 'user-restart-');
  const settingsPath = path.join(dataDir, 'settings.json');
  const s1 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  const res = s1.updateUserSettings({ alwaysOnTop: false, studyMode: true });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  s1.close();

  // 模拟重启：全新 store 读取同一 dataDir
  const s2 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  const { result: u, warns } = captureWarns(() => s2.getUserSettings());
  assert.deepEqual(warns, [], '合法 settings.json 不应告警');
  assert.deepEqual(u, { alwaysOnTop: false, studyMode: true });
  assert.equal(s2.getSettings().window.alwaysOnTop, false);
  s2.loadSettings();
  assert.equal(s2.getSettings().window.alwaysOnTop, false);
  assert.deepEqual(s2.getUserSettings(), { alwaysOnTop: false, studyMode: true });

  // 外部改写磁盘文件：未 close 用缓存，close 后重新加载
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      window: { alwaysOnTop: true },
      pet: { studyMode: false },
      updatedAt: '2026-01-02T03:04:05.000Z',
    }),
    'utf8'
  );
  assert.deepEqual(s2.getUserSettings(), { alwaysOnTop: false, studyMode: true }, '未 close 应使用缓存');
  assert.equal(s2.getSettings().window.alwaysOnTop, false);
  s2.close();
  assert.deepEqual(s2.getUserSettings(), { alwaysOnTop: true, studyMode: false }, 'close 后应重新加载用户设置');
  assert.equal(s2.getSettings().window.alwaysOnTop, true);
});

test('settings.json 损坏/非对象：忽略并 warn，不覆盖损坏文件，不崩溃', (t) => {
  const base = tmpDir(t, 'user-corrupt-');
  for (const [name, content] of [
    ['broken', '{ not json'],
    ['array', '[]'],
    ['null', 'null'],
    ['string', '"hello"'],
    ['number', '42'],
  ]) {
    const dataDir = path.join(base, name);
    fs.mkdirSync(dataDir, { recursive: true });
    const settingsPath = path.join(dataDir, 'settings.json');
    fs.writeFileSync(settingsPath, content, 'utf8');
    const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });

    const { result: loaded, warns } = captureWarns(() => store.loadSettings());
    assert.deepEqual(loaded, REAL_DEFAULTS, `${name}: 应回落默认配置`);
    assert.ok(warns.some((w) => w.includes('用户设置')), `${name}: 应告警，warns=${warns.join('|')}`);
    assert.deepEqual(store.getUserSettings(), { alwaysOnTop: true, studyMode: false }, name);
    assert.equal(store.getSettings().window.alwaysOnTop, true, name);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), content, `${name}: 不得覆盖损坏文件`);
  }
});

test('settings.json 合法对象：只覆盖合法布尔字段，非法字段/未知字段静默忽略', (t) => {
  const base = tmpDir(t, 'user-partial-');
  const cases = [
    {
      name: 'both',
      content: { window: { alwaysOnTop: false }, pet: { studyMode: true }, extra: { x: 1 } },
      expected: { alwaysOnTop: false, studyMode: true },
    },
    {
      name: 'onlyAlwaysOnTop',
      content: { window: { alwaysOnTop: false }, pet: { studyMode: 'yes' } },
      expected: { alwaysOnTop: false, studyMode: false },
    },
    {
      name: 'onlyStudyMode',
      content: { window: { alwaysOnTop: 'no' }, pet: { studyMode: true } },
      expected: { alwaysOnTop: true, studyMode: true },
    },
    {
      name: 'invalidTypes',
      content: { window: { alwaysOnTop: 0 }, pet: { studyMode: 1 } },
      expected: { alwaysOnTop: true, studyMode: false },
    },
    {
      name: 'nestedWrongShape',
      content: { window: 'x', pet: [] },
      expected: { alwaysOnTop: true, studyMode: false },
    },
    {
      name: 'empty',
      content: {},
      expected: { alwaysOnTop: true, studyMode: false },
    },
  ];
  for (const c of cases) {
    const dataDir = path.join(base, c.name);
    const settingsPath = writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(c.content));
    const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });
    const { result: user, warns } = captureWarns(() => store.getUserSettings());
    assert.deepEqual(warns, [], `${c.name}: 合法对象不应告警`);
    assert.deepEqual(user, c.expected, c.name);
    assert.equal(store.getSettings().window.alwaysOnTop, c.expected.alwaysOnTop, c.name);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), JSON.stringify(c.content), `${c.name}: 读取不得改写文件`);
  }
});

test('updateUserSettings：非法 patch 返回 ok:false 且不改内存/文件', (t) => {
  const { store, dataDir, settingsPath } = freshStore(t, 'user-invalid-');

  for (const bad of [
    null,
    undefined,
    {},
    [],
    'x',
    42,
    { alwaysOnTop: 'true' },
    { studyMode: 1 },
    { window: { alwaysOnTop: null } },
    { pet: { studyMode: 'yes' } },
    { foo: true },
    { window: 'bad', pet: [] },
  ]) {
    const { result } = captureWarns(() => store.updateUserSettings(bad));
    assert.equal(result.ok, false, `bad=${JSON.stringify(bad)}`);
    assert.equal(result.error, 'invalid-patch');
    assert.deepEqual(result.userSettings, { alwaysOnTop: true, studyMode: false });
  }
  assert.equal(fs.existsSync(settingsPath), false, '非法 patch 不得创建/写入 settings.json');
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);
  assert.deepEqual(store.getUserSettings(), { alwaysOnTop: true, studyMode: false });
  assert.equal(store.getSettings().window.alwaysOnTop, true);

  // 已有文件时非法 patch 不改文件、不改内存
  store.updateUserSettings({ alwaysOnTop: false, studyMode: true });
  const before = fs.readFileSync(settingsPath, 'utf8');
  const r2 = store.updateUserSettings({ alwaysOnTop: 'nope', pet: { studyMode: 0 } });
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'invalid-patch');
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), before, '非法 patch 不得改写已有文件');
  assert.deepEqual(store.getUserSettings(), { alwaysOnTop: false, studyMode: true });
  assert.equal(store.getSettings().window.alwaysOnTop, false);

  // 混合 patch：合法字段生效，非法字段忽略
  const r3 = store.updateUserSettings({ alwaysOnTop: 'nope', studyMode: false, foo: 1 });
  assert.equal(r3.ok, true);
  assert.equal(r3.persisted, true);
  assert.deepEqual(r3.userSettings, { alwaysOnTop: false, studyMode: false });
  const disk = readJSON(settingsPath);
  assert.equal(disk.window.alwaysOnTop, false);
  assert.equal(disk.pet.studyMode, false);
});

test('updateUserSettings：rename 失败回退直接写并 warn，仍 ok:true persisted:true', (t) => {
  const { store, settingsPath } = freshStore(t, 'user-rename-');
  const origRename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error('simulated rename failure');
  };
  try {
    const { result, warns } = captureWarns(() =>
      store.updateUserSettings({ alwaysOnTop: false, studyMode: true })
    );
    assert.equal(result.ok, true);
    assert.equal(result.persisted, true);
    assert.deepEqual(result.userSettings, { alwaysOnTop: false, studyMode: true });
    assert.ok(
      warns.some((w) => w.includes('回退为直接写入') || w.includes('原子写入')),
      `warns=${warns.join('|')}`
    );
    assert.equal(fs.existsSync(settingsPath + '.tmp'), false, '失败后应清理 .tmp');
    const disk = readJSON(settingsPath);
    assert.equal(disk.window.alwaysOnTop, false);
    assert.equal(disk.pet.studyMode, true);
    assert.ok(!Number.isNaN(Date.parse(disk.updatedAt)));
    assert.equal(store.getSettings().window.alwaysOnTop, false);
  } finally {
    fs.renameSync = origRename;
  }
});

test('updateUserSettings：写盘失败（settings.json 为目录）返回 persisted:false 不抛异常，内存仍更新', (t) => {
  const dataDir = tmpDir(t, 'user-writefail-');
  const settingsPath = path.join(dataDir, 'settings.json');
  fs.mkdirSync(settingsPath, { recursive: true }); // 目标路径是目录 → rename/直接写均失败
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });

  const { result, warns } = captureWarns(() =>
    store.updateUserSettings({ alwaysOnTop: false, studyMode: true })
  );
  assert.equal(result.ok, true);
  assert.equal(result.persisted, false);
  assert.deepEqual(result.userSettings, { alwaysOnTop: false, studyMode: true });
  assert.ok(warns.some((w) => w.includes('保存用户设置失败')), `warns=${warns.join('|')}`);
  assert.equal(fs.existsSync(settingsPath + '.tmp'), false, '.tmp 应被清理');
  assert.equal(fs.statSync(settingsPath).isDirectory(), true, '失败后目录仍保留');
  // 内存仍更新
  assert.deepEqual(store.getUserSettings(), { alwaysOnTop: false, studyMode: true });
  assert.equal(store.getSettings().window.alwaysOnTop, false);
});

test('dataDir 被删除后 updateUserSettings 会重建目录并落盘', (t) => {
  const { store, dataDir, settingsPath } = freshStore(t, 'user-recreate-');
  fs.rmSync(dataDir, { recursive: true, force: true });
  const r = store.updateUserSettings({ alwaysOnTop: false, studyMode: true });
  assert.equal(r.ok, true);
  assert.equal(r.persisted, true);
  assert.equal(fs.existsSync(settingsPath), true);
  const disk = readJSON(settingsPath);
  assert.equal(disk.window.alwaysOnTop, false);
  assert.equal(disk.pet.studyMode, true);
});
