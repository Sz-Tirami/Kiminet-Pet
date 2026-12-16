'use strict';

/**
 * pet-controls 单测（纯 Node，不启动 Electron）
 * 覆盖：状态读取与回退、置顶应用、学习监督 focus/idle 切换、嵌套 patch、
 *       非法 patch、toggleVisibility / bringToFront / quit、异常不抛出。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createPetControls } = require('../../src/main/pet-controls.js');

function createFakeStore(initial) {
  const state = {
    userSettings: Object.assign({ alwaysOnTop: true, studyMode: false }, initial || {}),
    settings: {
      window: { alwaysOnTop: initial && initial.alwaysOnTop !== undefined ? initial.alwaysOnTop : true },
      pet: {},
      shortcuts: { panicQuit: 'Ctrl+Shift+Q' },
    },
    updateCalls: [],
    failNext: false,
    throwNext: false,
    persisted: true,
  };
  return {
    state,
    getUserSettings() {
      return Object.assign({}, state.userSettings);
    },
    getSettings() {
      return JSON.parse(JSON.stringify(state.settings));
    },
    updateUserSettings(patch) {
      state.updateCalls.push(Object.assign({}, patch));
      if (state.throwNext) {
        state.throwNext = false;
        throw new Error('disk exploded');
      }
      if (state.failNext) {
        state.failNext = false;
        return { ok: false, errored: true, error: 'write-failed', persisted: false };
      }
      state.userSettings = Object.assign({}, state.userSettings, patch);
      state.settings.window.alwaysOnTop = state.userSettings.alwaysOnTop;
      return {
        ok: true,
        persisted: state.persisted,
        userSettings: Object.assign({}, state.userSettings),
      };
    },
  };
}

function createFakeWindowManager() {
  const wm = {
    calls: [],
    visible: true,
    currentState: 'idle',
    alwaysOnTop: true,
    setAlwaysOnTop(v) {
      wm.calls.push(['setAlwaysOnTop', v]);
      wm.alwaysOnTop = v;
    },
    isPetVisible() {
      return wm.visible;
    },
    togglePetVisibility() {
      wm.visible = !wm.visible;
      wm.calls.push(['togglePetVisibility', wm.visible]);
      return wm.visible;
    },
    bringToFront() {
      wm.calls.push(['bringToFront']);
      return true;
    },
    quitSafely() {
      wm.calls.push(['quitSafely']);
    },
    requestState(state) {
      wm.calls.push(['requestState', state]);
      wm.currentState = state;
      return state;
    },
    getCurrentState() {
      return wm.currentState;
    },
  };
  return wm;
}

test('getState：反映 store 与窗口管理器状态', () => {
  const store = createFakeStore({ alwaysOnTop: false, studyMode: true });
  const wm = createFakeWindowManager();
  wm.visible = false;
  wm.currentState = 'focus';
  const controls = createPetControls({ settingsStore: store, windowManager: wm });

  assert.deepEqual(controls.getState(), {
    alwaysOnTop: false,
    studyMode: true,
    visible: false,
    currentState: 'focus',
  });
});

test('updateUserSettings：置顶变更持久化并调用 windowManager.setAlwaysOnTop，onChange 收到新状态', () => {
  const store = createFakeStore({ alwaysOnTop: true, studyMode: false });
  const wm = createFakeWindowManager();
  const changes = [];
  const controls = createPetControls({
    settingsStore: store,
    windowManager: wm,
    onChange: (s) => changes.push(s),
  });

  const res = controls.updateUserSettings({ alwaysOnTop: false });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  assert.deepEqual(res.userSettings, { alwaysOnTop: false, studyMode: false });
  assert.equal(res.state.alwaysOnTop, false);
  assert.deepEqual(store.state.updateCalls, [{ alwaysOnTop: false }]);
  assert.deepEqual(wm.calls, [['setAlwaysOnTop', false]]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].alwaysOnTop, false);
});

test('updateUserSettings：学习监督开启切 focus、关闭回 idle', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const controls = createPetControls({ settingsStore: store, windowManager: wm });

  const on = controls.updateUserSettings({ studyMode: true });
  assert.equal(on.ok, true);
  assert.equal(on.userSettings.studyMode, true);
  assert.equal(on.state.studyMode, true);
  assert.equal(on.state.currentState, 'focus');
  assert.deepEqual(wm.calls[0], ['requestState', 'focus']);

  const off = controls.updateUserSettings({ studyMode: false });
  assert.equal(off.ok, true);
  assert.equal(off.state.studyMode, false);
  assert.equal(off.state.currentState, 'idle');
  assert.deepEqual(wm.calls[1], ['requestState', 'idle']);
});

test('updateUserSettings：兼容嵌套 patch（window.alwaysOnTop + pet.studyMode）', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const controls = createPetControls({ settingsStore: store, windowManager: wm });

  const res = controls.updateUserSettings({
    window: { alwaysOnTop: false },
    pet: { studyMode: true },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(store.state.updateCalls, [{ alwaysOnTop: false, studyMode: true }]);
  const methodNames = wm.calls.map((c) => c[0]);
  assert.deepEqual(methodNames, ['setAlwaysOnTop', 'requestState']);
  assert.deepEqual(wm.calls[0], ['setAlwaysOnTop', false]);
  assert.deepEqual(wm.calls[1], ['requestState', 'focus']);
});

test('updateUserSettings：非法 patch 返回 invalid-patch，不触碰 store / windowManager', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const controls = createPetControls({ settingsStore: store, windowManager: wm });

  for (const bad of [null, undefined, {}, 'alwaysOnTop', [], { alwaysOnTop: 'false' }, { studyMode: 1 }, { foo: true }]) {
    const res = controls.updateUserSettings(bad);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'invalid-patch');
    assert.ok(res.state && typeof res.state.alwaysOnTop === 'boolean');
  }
  assert.equal(store.state.updateCalls.length, 0);
  assert.equal(wm.calls.length, 0);
});

test('setAlwaysOnTop / setStudyMode 委托 updateUserSettings；非布尔被拒绝', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const controls = createPetControls({ settingsStore: store, windowManager: wm });

  assert.equal(controls.setAlwaysOnTop(false).ok, true);
  assert.deepEqual(wm.calls[0], ['setAlwaysOnTop', false]);
  assert.equal(controls.setStudyMode(true).ok, true);
  assert.deepEqual(wm.calls[1], ['requestState', 'focus']);

  const bad = controls.setStudyMode('yes');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-patch');
});

test('updateUserSettings：store 返回失败 / 抛异常时安全返回 ok:false，不抛出', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const controls = createPetControls({ settingsStore: store, windowManager: wm });

  store.state.failNext = true;
  const failed = controls.updateUserSettings({ alwaysOnTop: false });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'write-failed');
  assert.equal(wm.calls.length, 0);

  store.state.throwNext = true;
  const thrown = controls.updateUserSettings({ alwaysOnTop: false });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error, 'disk exploded');
  assert.ok(thrown.state);
  assert.equal(wm.calls.length, 0);
});

test('onChange 抛异常不影响 updateUserSettings 结果', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const controls = createPetControls({
    settingsStore: store,
    windowManager: wm,
    onChange: () => {
      throw new Error('listener boom');
    },
  });
  const res = controls.updateUserSettings({ alwaysOnTop: false });
  assert.equal(res.ok, true);
  assert.equal(wm.alwaysOnTop, false);
});

test('toggleVisibility / bringToFront / quit 调用 windowManager 并通知 onChange', () => {
  const store = createFakeStore();
  const wm = createFakeWindowManager();
  const changes = [];
  const controls = createPetControls({
    settingsStore: store,
    windowManager: wm,
    onChange: (s) => changes.push(s),
  });

  const toggled = controls.toggleVisibility();
  assert.equal(toggled.ok, true);
  assert.equal(toggled.state.visible, false);
  assert.deepEqual(wm.calls[0], ['togglePetVisibility', false]);
  assert.equal(changes.length, 1);

  const front = controls.bringToFront();
  assert.equal(front.ok, true);
  assert.deepEqual(wm.calls[1], ['bringToFront']);
  assert.equal(changes.length, 2);

  const quit = controls.quit();
  assert.deepEqual(quit, { ok: true });
  assert.deepEqual(wm.calls[2], ['quitSafely']);

  controls.notifyChange();
  assert.equal(changes.length, 3);
});

test('缺失 windowManager / settingsStore 方法时安全兜底，不抛出', () => {
  const controls = createPetControls({});
  const state = controls.getState();
  assert.deepEqual(state, { alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' });

  assert.equal(controls.toggleVisibility().ok, true);
  assert.equal(controls.bringToFront().ok, true);
  assert.equal(controls.quit().ok, false);
  const upd = controls.updateUserSettings({ alwaysOnTop: false });
  assert.equal(upd.ok, false);
  assert.equal(upd.error, 'settings-unavailable');
});

test('store 缺少 getUserSettings 时从 getSettings().window.alwaysOnTop 回退，studyMode=false', () => {
  const store = {
    getSettings() {
      return { window: { alwaysOnTop: false } };
    },
    updateUserSettings(patch) {
      return { ok: true, persisted: false, userSettings: { alwaysOnTop: false, studyMode: false } };
    },
  };
  const controls = createPetControls({ settingsStore: store });
  assert.deepEqual(controls.getState(), {
    alwaysOnTop: false,
    studyMode: false,
    visible: true,
    currentState: 'idle',
  });
  const res = controls.updateUserSettings({ alwaysOnTop: true });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, false);
});
