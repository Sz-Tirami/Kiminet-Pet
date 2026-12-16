'use strict';

/* 单元测试：Task 1.2-polish 模块 A（缩放设置持久化 / petControls / 设置窗口状态） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, readJSON } = require('../fixtures/tmp-utils.js');
const storeMod = require('../../src/main/settings-store.js');
const { createSettingsStore, normalizeScale, SCALE_MIN, SCALE_MAX } = storeMod;
const petControlsMod = require('../../src/main/pet-controls.js');
const { createPetControls, normalizePetScale } = petControlsMod;
const settingsWindowMod = require('../../src/main/settings-window.js');
const { pickSettingsPatch, createSettingsWindowController, SCALE_PRESETS } = settingsWindowMod;

const APP_ROOT = path.resolve(__dirname, '../..');
const REAL_CONFIG = path.join(APP_ROOT, 'config', 'default-settings.json');
const REAL_DEFAULTS = JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8'));

test('normalizeScale / normalizePetScale：夹紧 0.5~1.5 并保留两位小数', () => {
  for (const fn of [normalizeScale, normalizePetScale]) {
    assert.equal(fn(1), 1);
    assert.equal(fn(0.2), 0.5);
    assert.equal(fn(9), 1.5);
    assert.equal(fn(1.234), 1.23);
    assert.equal(fn(0.75), 0.75);
    assert.equal(fn(NaN), null);
    assert.equal(fn('1.2'), null);
    assert.equal(fn(null), null);
  }
  assert.equal(SCALE_MIN, 0.5);
  assert.equal(SCALE_MAX, 1.5);
});

test('settings-store：默认 scale=1.0 且不创建文件；updateScale 原子落盘 window.scale 并隔离默认配置', (t) => {
  const configBefore = fs.readFileSync(REAL_CONFIG, 'utf8');
  const dataDir = tmpDir(t, 'scale-default-');
  const settingsPath = path.join(dataDir, 'settings.json');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });

  assert.equal(store.getScale(), 0.75);
  assert.equal(fs.existsSync(settingsPath), false, '读取不得创建 settings.json');

  const r1 = store.updateScale(1.25);
  assert.deepEqual(r1, { ok: true, persisted: true, scale: 1.25 });
  let disk = readJSON(settingsPath);
  assert.equal(disk.window.scale, 1.25);
  assert.equal(disk.window.alwaysOnTop, true);
  assert.equal(disk.pet.studyMode, false);
  assert.ok(!Number.isNaN(Date.parse(disk.updatedAt)));
  assert.equal(fs.existsSync(settingsPath + '.tmp'), false);
  assert.deepEqual(store.getUserSettings(), { alwaysOnTop: true, studyMode: false }, '旧接口形状保持不变');
  assert.equal(store.getSettings().window.scale, undefined, 'scale 不进入 getSettings 输出');
  assert.deepEqual(REAL_DEFAULTS, JSON.parse(fs.readFileSync(REAL_CONFIG, 'utf8')));
  assert.equal(fs.readFileSync(REAL_CONFIG, 'utf8'), configBefore);

  // 越界夹紧 + 非法值拒绝
  assert.equal(store.updateScale(0.1).scale, 0.5);
  assert.equal(store.getScale(), 0.5);
  assert.equal(store.updateScale(99).scale, 1.5);
  const bad = store.updateScale('1.2');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-scale');
  assert.equal(store.getScale(), 1.5);

  // 重启恢复
  store.close();
  const store2 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  assert.equal(store2.getScale(), 1.5);
  assert.equal(store2.getSettings().window.alwaysOnTop, true);
});

test('settings-store：设置过 scale 后更新 alwaysOnTop/studyMode 仍保留 window.scale；未设置时不写 scale 键', (t) => {
  const dataDir = tmpDir(t, 'scale-merge-');
  const settingsPath = path.join(dataDir, 'settings.json');
  const store = createSettingsStore({ appRoot: APP_ROOT, dataDir });

  // 未设置过 scale：保持旧结构
  store.updateUserSettings({ alwaysOnTop: false });
  let disk = readJSON(settingsPath);
  assert.deepEqual(disk.window, { alwaysOnTop: false });

  store.updateScale(0.75);
  store.updateUserSettings({ studyMode: true });
  disk = readJSON(settingsPath);
  assert.deepEqual(disk.window, { alwaysOnTop: false, scale: 0.75 });
  assert.equal(disk.pet.studyMode, true);

  // 旧文件无 scale 键 → 默认 1.0
  const s2 = createSettingsStore({ appRoot: APP_ROOT, dataDir });
  assert.equal(s2.getScale(), 0.75);
});

test('pet-controls：setScale 持久化并调用 windowManager.setScale；非法/缺接口安全返回', () => {
  const calls = [];
  const storeState = { scale: 1, updateCalls: [] };
  const store = {
    getScale: () => storeState.scale,
    updateScale(scale) {
      storeState.updateCalls.push(scale);
      storeState.scale = scale;
      return { ok: true, persisted: true, scale };
    },
    getSettings: () => ({ window: { alwaysOnTop: true } }),
    getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
  };
  const wm = {
    setScale(scale) {
      calls.push(['setScale', scale]);
      return { ok: true, scale };
    },
    isPetVisible: () => true,
    getCurrentState: () => 'idle',
  };
  const controls = createPetControls({ settingsStore: store, windowManager: wm });
  assert.equal(controls.getScale(), 1);
  const res = controls.setScale(1.25);
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  assert.equal(res.scale, 1.25);
  assert.deepEqual(storeState.updateCalls, [1.25]);
  assert.deepEqual(calls, [['setScale', 1.25]]);
  assert.equal(controls.getScale(), 1.25);

  const bad = controls.setScale('big');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-scale');
  assert.equal(storeState.updateCalls.length, 1);

  const missing = createPetControls({});
  assert.equal(missing.getScale(), 0.75);
  assert.equal(missing.setScale(1.2).error, 'settings-unavailable');
});

test('settings-window：pickSettingsPatch 接受 scale 扁平/嵌套；buildState 暴露 scale 与档位', () => {
  assert.deepEqual(pickSettingsPatch({ scale: 1.25 }), { scale: 1.25 });
  assert.deepEqual(pickSettingsPatch({ window: { scale: 0.75 } }), { scale: 0.75 });
  assert.deepEqual(pickSettingsPatch({ scale: 'x', foo: 1 }), {});
  assert.deepEqual(pickSettingsPatch(null), {});

  const registered = new Map();
  const fakeElectron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: function FakeWindow() {},
  };
  const petControls = {
    getState: () => ({ alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' }),
    getScale: () => 1.25,
    updateUserSettings: () => ({ ok: true, persisted: true }),
    setScale: (s) => ({ ok: true, persisted: true, scale: s }),
  };
  const controller = createSettingsWindowController({
    electron: fakeElectron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls,
    settingsStore: { getSettings: () => REAL_DEFAULTS, getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }) },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
  });
  const state = controller.buildState();
  assert.equal(state.ok, true);
  assert.equal(state.scale, 1.25);
  assert.equal(state.scaleRange.min, 0.5);
  assert.equal(state.scaleRange.max, 1.5);
  assert.deepEqual(state.scaleRange.presets, SCALE_PRESETS.map((p) => ({ key: p.key, label: p.label, scale: p.scale })));
  assert.deepEqual(SCALE_PRESETS.map((p) => p.scale), [0.75, 1, 1.25]);
  controller.dispose();
  assert.equal(registered.size, 0, 'dispose 应注销设置 IPC');
});
