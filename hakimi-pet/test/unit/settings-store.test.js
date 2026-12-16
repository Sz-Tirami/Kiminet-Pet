'use strict';

/* 单元测试：src/main/settings-store.js（契约 §10 settings-store） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, writeFile, readJSON } = require('../fixtures/tmp-utils.js');
const storeMod = require('../../src/main/settings-store.js');
const {
  createSettingsStore,
  normalizeSettings,
  DEFAULT_SETTINGS,
  NUMBER_RULES,
} = storeMod;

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

function freshStore(t, extra = {}) {
  const dataDir = tmpDir(t, 'data-');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir, ...extra });
  return { store, dataDir };
}

test('默认配置与 config/default-settings.json 完全一致，且不写回配置', (t) => {
  const before = fs.readFileSync(REAL_CONFIG, 'utf8');
  assert.deepEqual(normalizeSettings(REAL_DEFAULTS), REAL_DEFAULTS);
  assert.deepEqual({ ...DEFAULT_SETTINGS }, REAL_DEFAULTS);
  assert.ok(Object.isFrozen(DEFAULT_SETTINGS));

  const { store } = freshStore(t);
  const { result: loaded, warns } = captureWarns(() => store.loadSettings());
  assert.deepEqual(loaded, REAL_DEFAULTS);
  assert.deepEqual(store.getSettings(), REAL_DEFAULTS);
  assert.deepEqual(warns, [], '合法默认配置不应告警');
  assert.equal(fs.readFileSync(REAL_CONFIG, 'utf8'), before, '默认配置不得被改写');
});

test('NUMBER_RULES 范围与契约 §10 一致', () => {
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(NUMBER_RULES.window).map(([k, v]) => [k, [v.min, v.max]])
    ),
    {
      width: [240, 800],
      height: [280, 900],
      defaultMargin: [0, 400],
      dragThresholdPx: [1, 40],
      dragIntervalMs: [8, 50],
    }
  );
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(NUMBER_RULES.pet).map(([k, v]) => [k, [v.min, v.max]])
    ),
    {
      doubleClickPraiseMs: [200, 10000],
      doubleClickWindowMs: [150, 1000],
      doubleClickDistancePx: [0, 100],
      hitAlphaThreshold: [1, 254],
    }
  );
});

test('normalizeSettings：数值越界夹紧、取整，非数值回落默认', () => {
  const c = normalizeSettings({
    window: {
      width: 100,
      height: 5000,
      defaultMargin: -5,
      dragThresholdPx: 0,
      dragIntervalMs: 1000,
    },
    pet: {
      doubleClickPraiseMs: 10,
      doubleClickWindowMs: 99999,
      doubleClickDistancePx: -20,
      hitAlphaThreshold: 999,
    },
  });
  assert.equal(c.window.width, 240);
  assert.equal(c.window.height, 900);
  assert.equal(c.window.defaultMargin, 0);
  assert.equal(c.window.dragThresholdPx, 1);
  assert.equal(c.window.dragIntervalMs, 50);
  assert.equal(c.pet.doubleClickPraiseMs, 200);
  assert.equal(c.pet.doubleClickWindowMs, 1000);
  assert.equal(c.pet.doubleClickDistancePx, 0);
  assert.equal(c.pet.hitAlphaThreshold, 254);

  const c2 = normalizeSettings({
    window: {
      width: 4000,
      height: 50,
      defaultMargin: 9999,
      dragThresholdPx: 999,
      dragIntervalMs: 1,
    },
    pet: {
      doubleClickPraiseMs: 999999,
      doubleClickWindowMs: 1,
      doubleClickDistancePx: 999,
      hitAlphaThreshold: 0,
    },
  });
  assert.equal(c2.window.width, 800);
  assert.equal(c2.window.height, 280);
  assert.equal(c2.window.defaultMargin, 400);
  assert.equal(c2.window.dragThresholdPx, 40);
  assert.equal(c2.window.dragIntervalMs, 8);
  assert.equal(c2.pet.doubleClickPraiseMs, 10000);
  assert.equal(c2.pet.doubleClickWindowMs, 150);
  assert.equal(c2.pet.doubleClickDistancePx, 100);
  assert.equal(c2.pet.hitAlphaThreshold, 1);

  // 非数值一律回落默认（不是夹紧）
  const c3 = normalizeSettings({
    window: { width: '400', height: null, defaultMargin: NaN, dragThresholdPx: {}, dragIntervalMs: true },
    pet: { doubleClickPraiseMs: '1400', doubleClickWindowMs: undefined, doubleClickDistancePx: [], hitAlphaThreshold: '24' },
  });
  for (const key of ['width', 'height', 'defaultMargin', 'dragThresholdPx', 'dragIntervalMs']) {
    assert.equal(c3.window[key], REAL_DEFAULTS.window[key], `window.${key}`);
  }
  for (const key of ['doubleClickPraiseMs', 'doubleClickWindowMs', 'doubleClickDistancePx', 'hitAlphaThreshold']) {
    assert.equal(c3.pet[key], REAL_DEFAULTS.pet[key], `pet.${key}`);
  }

  // 合法小数取整 / 合法值保留
  const c4 = normalizeSettings({
    window: { width: 320.6, height: 380.4, defaultMargin: 24.5, dragThresholdPx: 4.4, dragIntervalMs: 16.6 },
    pet: { doubleClickPraiseMs: 1400, doubleClickWindowMs: 320, doubleClickDistancePx: 6, hitAlphaThreshold: 24.5 },
  });
  assert.equal(c4.window.width, 321);
  assert.equal(c4.window.height, 380);
  assert.equal(c4.window.defaultMargin, 25);
  assert.equal(c4.window.dragThresholdPx, 4);
  assert.equal(c4.window.dragIntervalMs, 17);
  assert.equal(c4.pet.hitAlphaThreshold, 25);
});

test('normalizeSettings：枚举/布尔/快捷键校验与非法回落', () => {
  const c = normalizeSettings({
    window: { alwaysOnTop: false },
    pet: { defaultState: 'focus', doubleClickFeedback: 'bounce' },
    shortcuts: { panicQuit: 'Alt+Shift+Q' },
  });
  assert.equal(c.window.alwaysOnTop, false);
  assert.equal(c.pet.defaultState, 'focus');
  assert.equal(c.pet.doubleClickFeedback, 'bounce');
  assert.equal(c.shortcuts.panicQuit, 'Alt+Shift+Q');

  const c2 = normalizeSettings({
    window: { alwaysOnTop: 'yes' },
    pet: { defaultState: 'bogus', doubleClickFeedback: 'explode' },
    shortcuts: { panicQuit: '' },
  });
  assert.equal(c2.window.alwaysOnTop, true);
  assert.equal(c2.pet.defaultState, 'idle');
  assert.equal(c2.pet.doubleClickFeedback, 'praise');
  assert.equal(c2.shortcuts.panicQuit, 'Ctrl+Shift+Q');

  const c3 = normalizeSettings({
    pet: { defaultState: 'IDLE', doubleClickFeedback: 'none' },
    shortcuts: { panicQuit: '   ' },
  });
  assert.equal(c3.pet.defaultState, 'idle', '大小写非法按非法处理');
  assert.equal(c3.pet.doubleClickFeedback, 'none');
  assert.equal(c3.shortcuts.panicQuit, 'Ctrl+Shift+Q');

  const c4 = normalizeSettings({ shortcuts: { panicQuit: 123 }, window: { alwaysOnTop: 0 } });
  assert.equal(c4.shortcuts.panicQuit, 'Ctrl+Shift+Q');
  assert.equal(c4.window.alwaysOnTop, true);
});

test('normalizeSettings：null/数组/嵌套错类型 → 完整默认；未知字段丢弃；输出键集合固定', () => {
  for (const raw of [null, undefined, [], 'x', 42, { window: 'bad', pet: 3, shortcuts: [] }]) {
    const c = normalizeSettings(raw);
    assert.deepEqual(c, REAL_DEFAULTS, `raw=${JSON.stringify(raw)}`);
  }
  const c = normalizeSettings({
    window: { width: 320, extraWindow: 1 },
    pet: { extraPet: true },
    shortcuts: { extra: 1 },
    extraTop: { a: 1 },
  });
  assert.deepEqual(Object.keys(c).sort(), ['pet', 'shortcuts', 'window']);
  assert.deepEqual(Object.keys(c.window).sort(), [
    'alwaysOnTop',
    'defaultMargin',
    'dragIntervalMs',
    'dragThresholdPx',
    'height',
    'width',
  ]);
  assert.deepEqual(Object.keys(c.pet).sort(), [
    'defaultState',
    'doubleClickDistancePx',
    'doubleClickFeedback',
    'doubleClickPraiseMs',
    'doubleClickWindowMs',
    'hitAlphaThreshold',
  ]);
  assert.deepEqual(Object.keys(c.shortcuts), ['panicQuit']);
  assert.equal(c.window.extraWindow, undefined);
  assert.equal(c.extraTop, undefined);
});

test('创建 store 时自动建 dataDir 与 dataDir/electron；paths 字段正确', (t) => {
  const dataDir = path.join(tmpDir(t, 'paths-'), 'nested', 'data');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  assert.equal(store.paths.appRoot, APP_ROOT);
  assert.equal(store.paths.dataDir, dataDir);
  assert.equal(store.paths.configPath, REAL_CONFIG);
  assert.equal(store.paths.windowStatePath, path.join(dataDir, 'window-state.json'));
  assert.equal(store.paths.electronUserDataDir, path.join(dataDir, 'electron'));
  assert.equal(fs.statSync(dataDir).isDirectory(), true);
  assert.equal(fs.statSync(path.join(dataDir, 'electron')).isDirectory(), true);
});

test('getSkinDir：显式 opts.skinDir > HAKIMI_PET_SKIN_DIR > 默认 skins/default', (t) => {
  const base = tmpDir(t, 'skin-');
  const oldEnv = process.env.HAKIMI_PET_SKIN_DIR;
  try {
    delete process.env.HAKIMI_PET_SKIN_DIR;
    const s1 = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'd1') });
    assert.equal(s1.getSkinDir(), path.join(APP_ROOT, 'skins', 'default'));

    process.env.HAKIMI_PET_SKIN_DIR = path.join(base, 'env-skins');
    const s2 = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'd2') });
    assert.equal(s2.getSkinDir(), path.join(base, 'env-skins'));

    const explicit = path.join(base, 'explicit');
    const s3 = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'd3'), skinDir: explicit });
    assert.equal(s3.getSkinDir(), explicit, '显式参数优先于环境变量');

    // 空/空白环境变量按未设置处理
    process.env.HAKIMI_PET_SKIN_DIR = '   ';
    const s4 = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'd4') });
    assert.equal(s4.getSkinDir(), path.join(APP_ROOT, 'skins', 'default'));
  } finally {
    if (oldEnv === undefined) delete process.env.HAKIMI_PET_SKIN_DIR;
    else process.env.HAKIMI_PET_SKIN_DIR = oldEnv;
  }
});

test('默认配置缺失：回落内置默认并 warn，不创建配置文件', (t) => {
  const base = tmpDir(t, 'nocfg-');
  const cfg = path.join(base, 'missing.json');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'data'), configPath: cfg });
  const { result, warns } = captureWarns(() => store.loadSettings());
  assert.deepEqual(result, REAL_DEFAULTS);
  assert.equal(fs.existsSync(cfg), false, '不得自动创建默认配置文件');
  assert.ok(warns.some((w) => w.includes('未找到默认配置')), `warns=${warns.join('|')}`);
});

test('默认配置损坏/非对象：回落内置默认并 warn，不覆盖损坏文件', (t) => {
  const base = tmpDir(t, 'badcfg-');
  for (const [name, content] of [
    ['bad.json', '{ not json'],
    ['array.json', '[]'],
    ['null.json', 'null'],
    ['string.json', '"hello"'],
  ]) {
    const cfg = writeFile(path.join(base, name), content);
    const store = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'data-' + name), configPath: cfg });
    const { result, warns } = captureWarns(() => store.loadSettings());
    assert.deepEqual(result, REAL_DEFAULTS, name);
    assert.ok(warns.length >= 1, `${name} 应告警`);
    assert.equal(fs.readFileSync(cfg, 'utf8'), content, `${name} 不得被改写`);
  }
});

test('部分配置：给出字段生效、缺失字段用默认；非法字段单独回落', (t) => {
  const base = tmpDir(t, 'partial-');
  const cfg = writeFile(
    path.join(base, 'cfg.json'),
    JSON.stringify({
      window: { width: 400, height: 'bad', alwaysOnTop: false },
      pet: { defaultState: 'focus', doubleClickFeedback: 'nope' },
      shortcuts: { panicQuit: 'Alt+Q' },
    })
  );
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'data'), configPath: cfg });
  const s = store.loadSettings();
  assert.equal(s.window.width, 400);
  assert.equal(s.window.height, 380);
  assert.equal(s.window.alwaysOnTop, false);
  assert.equal(s.window.defaultMargin, 24);
  assert.equal(s.window.dragThresholdPx, 4);
  assert.equal(s.pet.defaultState, 'focus');
  assert.equal(s.pet.doubleClickFeedback, 'praise');
  assert.equal(s.pet.doubleClickPraiseMs, 1400);
  assert.equal(s.shortcuts.panicQuit, 'Alt+Q');
});

test('getSettings 返回副本，调用方修改不影响 store；close 后重新加载配置', (t) => {
  const base = tmpDir(t, 'copy-');
  const cfg = writeFile(
    path.join(base, 'cfg.json'),
    JSON.stringify({ ...REAL_DEFAULTS, window: { ...REAL_DEFAULTS.window, width: 400 } })
  );
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir: path.join(base, 'data'), configPath: cfg });
  const first = store.getSettings();
  assert.equal(first.window.width, 400);
  first.window.width = 999;
  first.pet.defaultState = 'hiss';
  assert.equal(store.getSettings().window.width, 400);
  assert.equal(store.getSettings().pet.defaultState, 'idle');

  // 修改磁盘配置，close 前后缓存行为
  writeFile(cfg, JSON.stringify({ ...REAL_DEFAULTS, window: { ...REAL_DEFAULTS.window, width: 500 } }));
  assert.equal(store.getSettings().window.width, 400, '未 close 时应使用缓存');
  store.close();
  assert.equal(store.getSettings().window.width, 500, 'close 后应重新加载');
});

test('getWindowState：缺失/损坏/非法 → null 且不告警；合法 → 返回取整记录', (t) => {
  const { store, dataDir } = freshStore(t);
  const statePath = path.join(dataDir, 'window-state.json');

  const { result: missing, warns: w1 } = captureWarns(() => store.getWindowState());
  assert.equal(missing, null);
  assert.deepEqual(w1, [], '缺失静默');

  for (const [content, label] of [
    ['{ broken', '损坏 JSON'],
    ['[]', '数组'],
    ['null', 'null'],
    ['"str"', '字符串'],
    ['{}', '缺字段'],
    ['{"x":"100","y":200}', 'x 非数值'],
    ['{"x":100}', '缺 y'],
    ['{"x":null,"y":200}', 'x=null'],
    ['{"x":1e999,"y":0}', 'x=Infinity'],
  ]) {
    fs.writeFileSync(statePath, content);
    const { result, warns } = captureWarns(() => store.getWindowState());
    assert.equal(result, null, label);
    assert.deepEqual(warns, [], `${label} 应静默`);
  }

  // 合法记录（updatedAt 缺失时自动补 ISO）
  fs.writeFileSync(statePath, JSON.stringify({ x: 100.6, y: -20.4 }));
  const rec = store.getWindowState();
  assert.equal(rec.x, 101);
  assert.equal(rec.y, -20);
  assert.equal(typeof rec.updatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(rec.updatedAt)), 'updatedAt 应为 ISO 时间');
  assert.ok(Math.abs(Date.now() - Date.parse(rec.updatedAt)) < 5000);

  // 合法 updatedAt 保留
  fs.writeFileSync(statePath, JSON.stringify({ x: 10, y: 20, updatedAt: '2026-01-02T03:04:05.000Z' }));
  assert.deepEqual(store.getWindowState(), { x: 10, y: 20, updatedAt: '2026-01-02T03:04:05.000Z' });

  // 空白 updatedAt 补当前时间
  fs.writeFileSync(statePath, JSON.stringify({ x: 10, y: 20, updatedAt: '   ' }));
  assert.ok(!Number.isNaN(Date.parse(store.getWindowState().updatedAt)));
});

test('saveWindowPosition：原子写入（.tmp → rename）、取整、updatedAt ISO、无 tmp 残留、可覆盖', (t) => {
  const { store, dataDir } = freshStore(t);
  const statePath = path.join(dataDir, 'window-state.json');
  const oldNow = Date.now();
  const rec = store.saveWindowPosition({ x: 123.4, y: -45.6 });
  assert.equal(rec.x, 123);
  assert.equal(rec.y, -46);
  assert.ok(!Number.isNaN(Date.parse(rec.updatedAt)));
  assert.ok(Date.parse(rec.updatedAt) >= oldNow - 5000 && Date.parse(rec.updatedAt) <= Date.now() + 5000);
  assert.equal(fs.existsSync(statePath + '.tmp'), false, '不应残留 .tmp');
  const onDisk = readJSON(statePath);
  assert.deepEqual(onDisk, rec);
  assert.deepEqual(store.getWindowState(), rec);

  // 覆盖写入
  const rec2 = store.saveWindowPosition({ x: 10, y: 20 });
  assert.equal(rec2.x, 10);
  assert.deepEqual(store.getWindowState(), rec2);
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp')).length, 0);

  // 保存前若 dataDir 被删除应自动重建
  fs.rmSync(dataDir, { recursive: true, force: true });
  const rec3 = store.saveWindowPosition({ x: 5, y: 6 });
  assert.equal(rec3.x, 5);
  assert.equal(fs.existsSync(statePath), true);
});

test('saveWindowPosition：非法坐标返回 null + warn，不覆盖已有文件', (t) => {
  const { store, dataDir } = freshStore(t);
  store.saveWindowPosition({ x: 100, y: 200 });
  const statePath = path.join(dataDir, 'window-state.json');
  const before = fs.readFileSync(statePath, 'utf8');
  for (const bad of [null, undefined, {}, { x: 1 }, { x: 'a', y: 2 }, { x: Infinity, y: 2 }, { x: NaN, y: 2 }, { x: null, y: 2 }]) {
    const { result, warns } = captureWarns(() => store.saveWindowPosition(bad));
    assert.equal(result, null, JSON.stringify(bad));
    assert.ok(warns.some((w) => w.includes('保存窗口坐标失败')), `warns=${warns.join('|')}`);
  }
  assert.equal(fs.readFileSync(statePath, 'utf8'), before, '非法保存不得破坏已有坐标');
});

test('saveWindowPosition：rename 失败时回退直接写并 warn（原子写失败容忍）', (t) => {
  const { store, dataDir } = freshStore(t);
  const statePath = path.join(dataDir, 'window-state.json');
  const origRename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error('simulated rename failure');
  };
  try {
    const { result, warns } = captureWarns(() => store.saveWindowPosition({ x: 7, y: 8 }));
    assert.equal(result.x, 7);
    assert.equal(result.y, 8);
    assert.ok(warns.some((w) => w.includes('回退为直接写入') || w.includes('原子写入')), `warns=${warns.join('|')}`);
    assert.equal(fs.existsSync(statePath + '.tmp'), false, '失败后应清理 .tmp');
    assert.equal(readJSON(statePath).x, 7);
  } finally {
    fs.renameSync = origRename;
  }
});

test('saveWindowPosition：原子写与回退写都失败时返回 null + warn，不抛异常', (t) => {
  const { store, dataDir } = freshStore(t);
  const statePath = path.join(dataDir, 'window-state.json');
  fs.mkdirSync(statePath, { recursive: true }); // 目标路径是目录 → rename/直接写均失败
  const { result, warns } = captureWarns(() => store.saveWindowPosition({ x: 1, y: 2 }));
  assert.equal(result, null);
  assert.ok(warns.some((w) => w.includes('保存窗口坐标失败')), `warns=${warns.join('|')}`);
  assert.equal(fs.existsSync(statePath + '.tmp'), false, '.tmp 应被清理');
});
