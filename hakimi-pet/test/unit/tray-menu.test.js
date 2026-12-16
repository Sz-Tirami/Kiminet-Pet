'use strict';

/**
 * tray-manager 单测（纯 Node，注入 fake electron，不启动 Electron 运行时）
 * 覆盖：create 生成 6 个菜单项（含免打扰子菜单）、显隐 label 动态切换、checkbox checked 跟随状态、
 *       点击回调调用 petControls、左键/双击置前、destroy 幂等、图标兜底与失败不抛出。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createTrayManager, TRAY_TOOLTIP } = require('../../src/main/tray-manager.js');

function createFakeElectron(options) {
  const opts = options || {};
  const trays = [];
  const menus = [];

  function FakeTray(icon) {
    if (opts.throwOnTray) throw new Error('tray creation failed');
    this.icon = icon;
    this.tooltip = null;
    this.menu = null;
    this.listeners = {};
    this.destroyed = false;
    this.destroyCount = 0;
    this.setToolTipCalls = [];
    this.setContextMenuCalls = 0;
    trays.push(this);
  }
  FakeTray.prototype.setToolTip = function (text) {
    this.tooltip = text;
    this.setToolTipCalls.push(text);
  };
  FakeTray.prototype.setContextMenu = function (menu) {
    this.menu = menu;
    this.setContextMenuCalls += 1;
  };
  FakeTray.prototype.on = function (event, handler) {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(handler);
  };
  FakeTray.prototype.emit = function (event) {
    for (const handler of this.listeners[event] || []) handler();
  };
  FakeTray.prototype.destroy = function () {
    this.destroyed = true;
    this.destroyCount += 1;
  };

  const Menu = {
    buildFromTemplate(template) {
      const built = { template, items: template };
      menus.push(built);
      return built;
    },
  };

  const nativeImage = {
    createFromPath(iconPath) {
      return {
        source: 'path',
        path: iconPath,
        isEmpty() {
          return !!opts.emptyFileIcon;
        },
      };
    },
    createFromDataURL(url) {
      return {
        source: 'data',
        url,
        isEmpty() {
          return opts.emptyDataIcon === true;
        },
      };
    },
    createEmpty() {
      return {
        source: 'empty',
        isEmpty() {
          return true;
        },
      };
    },
  };

  return {
    Tray: FakeTray,
    Menu,
    nativeImage,
    __trays: trays,
    __menus: menus,
  };
}

function createFakePetControls() {
  const state = { alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' };
  const calls = [];
  return {
    state,
    calls,
    getState() {
      return Object.assign({}, state);
    },
    toggleVisibility() {
      calls.push(['toggleVisibility']);
      state.visible = !state.visible;
      return { ok: true, state: Object.assign({}, state) };
    },
    setAlwaysOnTop(v) {
      calls.push(['setAlwaysOnTop', v]);
      state.alwaysOnTop = !!v;
      return { ok: true };
    },
    setStudyMode(v) {
      calls.push(['setStudyMode', v]);
      state.studyMode = !!v;
      return { ok: true };
    },
    bringToFront() {
      calls.push(['bringToFront']);
      return { ok: true };
    },
    quit() {
      calls.push(['quit']);
      return { ok: true };
    },
  };
}

test('create：生成托盘、tooltip 与 6 个菜单项（顺序/类型/checked 正确）', () => {
  const electron = createFakeElectron();
  const petControls = createFakePetControls();
  const tm = createTrayManager({ electron, petControls });

  assert.equal(tm.create(), true);
  assert.equal(electron.__trays.length, 1);
  const tray = electron.__trays[0];
  assert.equal(tray.icon.source, 'path');
  assert.ok(/tray-icon\.png$/.test(tray.icon.path));
  assert.equal(tray.tooltip, 'Kiminet Pet · 基米奈桌宠');
  assert.equal(TRAY_TOOLTIP, 'Kiminet Pet · 基米奈桌宠');
  assert.equal(tm.getTray(), tray);

  const template = tm.getMenuTemplate();
  assert.ok(template.length >= 6);
  assert.equal(template.length, 6);
  assert.deepEqual(
    template.map((i) => i.label),
    ['隐藏桌宠', '窗口置顶', '学习监督模式', '🌙 免打扰模式', '基础设置', '安全退出']
  );
  assert.deepEqual(
    template.map((i) => i.type),
    ['normal', 'checkbox', 'checkbox', 'normal', 'normal', 'normal']
  );
  assert.deepEqual(
    template.map((i) => i.checked),
    [false, true, false, false, false, false]
  );
  assert.ok(Array.isArray(template[3].submenu) && template[3].submenu.length === 4, '免打扰子菜单应含 4 个快捷时长');
  for (const item of template) {
    assert.equal(typeof item.click, 'function');
  }
  assert.equal(tray.menu, electron.__menus[electron.__menus.length - 1]);
  assert.equal(tray.setContextMenuCalls, 1);
});

test('显隐 label 动态切换：点击第一项与状态变化后 refresh 均更新菜单', () => {
  const electron = createFakeElectron();
  const petControls = createFakePetControls();
  const tm = createTrayManager({ electron, petControls });
  tm.create();

  // 可见时 → 隐藏桌宠
  assert.equal(tm.getMenuTemplate()[0].label, '隐藏桌宠');
  tm.getMenuTemplate()[0].click();
  assert.deepEqual(petControls.calls, [['toggleVisibility']]);
  assert.equal(petControls.state.visible, false);
  assert.equal(tm.getMenuTemplate()[0].label, '显示桌宠');

  const tray = electron.__trays[0];
  const lastMenu = electron.__menus[electron.__menus.length - 1];
  assert.equal(tray.menu, lastMenu);
  assert.equal(lastMenu.template[0].label, '显示桌宠');

  // 外部状态变化后 refresh（如第二实例恢复显示）
  petControls.state.visible = true;
  tm.refresh();
  assert.equal(tm.getMenuTemplate()[0].label, '隐藏桌宠');
  petControls.state.visible = false;
  tm.refresh();
  assert.equal(tm.getMenuTemplate()[0].label, '显示桌宠');
});

test('checkbox checked 跟随状态，点击回调调用 setAlwaysOnTop / setStudyMode', () => {
  const electron = createFakeElectron();
  const petControls = createFakePetControls();
  const tm = createTrayManager({ electron, petControls });
  tm.create();

  let tpl = tm.getMenuTemplate();
  assert.equal(tpl[1].checked, true);
  assert.equal(tpl[2].checked, false);

  // 模拟 Electron：点击 checkbox 时 menuItem.checked 已变为目标值
  tpl[1].click({ checked: false });
  assert.deepEqual(petControls.calls[0], ['setAlwaysOnTop', false]);
  tpl = tm.getMenuTemplate();
  assert.equal(tpl[1].checked, false);

  tpl[2].click({ checked: true });
  assert.deepEqual(petControls.calls[1], ['setStudyMode', true]);
  tpl = tm.getMenuTemplate();
  assert.equal(tpl[2].checked, true);

  const info = tm.getDebugInfo();
  assert.equal(info.exists, true);
  assert.equal(info.tooltip, 'Kiminet Pet · 基米奈桌宠');
  assert.deepEqual(info.labels, ['隐藏桌宠', '窗口置顶', '学习监督模式', '🌙 免打扰模式', '基础设置', '安全退出']);
  assert.deepEqual(info.checked, { alwaysOnTop: false, studyMode: true });
});

test('基础设置与安全退出菜单项调用对应回调；openSettings 异常不抛出', () => {
  const electron = createFakeElectron();
  const petControls = createFakePetControls();
  let opened = 0;
  const tm = createTrayManager({
    electron,
    petControls,
    openSettings: () => {
      opened += 1;
    },
  });
  tm.create();

  const menusBefore = electron.__menus.length;
  tm.getMenuTemplate()[4].click();
  assert.equal(opened, 1);
  assert.ok(electron.__menus.length > menusBefore, '打开设置后应刷新菜单');

  tm.getMenuTemplate()[5].click();
  assert.deepEqual(petControls.calls[petControls.calls.length - 1], ['quit']);

  // openSettings 抛异常也不影响菜单点击
  const tm2 = createTrayManager({
    electron: createFakeElectron(),
    petControls: createFakePetControls(),
    openSettings: () => {
      throw new Error('settings window boom');
    },
  });
  tm2.create();
  assert.doesNotThrow(() => tm2.getMenuTemplate()[4].click());
});

test('左键 click 与 double-click 都置前并刷新菜单；create 幂等', () => {
  const electron = createFakeElectron();
  const petControls = createFakePetControls();
  const tm = createTrayManager({ electron, petControls });

  assert.equal(tm.create(), true);
  assert.equal(tm.create(), true, '重复 create 应幂等');
  assert.equal(electron.__trays.length, 1);

  const tray = electron.__trays[0];
  const before = electron.__menus.length;
  tray.emit('click');
  assert.deepEqual(petControls.calls[0], ['bringToFront']);
  assert.ok(electron.__menus.length > before);
  const afterClick = electron.__menus.length;
  tray.emit('double-click');
  assert.deepEqual(petControls.calls[1], ['bringToFront']);
  assert.ok(electron.__menus.length > afterClick);
});

test('destroy 幂等，之后 refresh 安全 no-op', () => {
  const electron = createFakeElectron();
  const petControls = createFakePetControls();
  const tm = createTrayManager({ electron, petControls });
  tm.create();
  const tray = tm.getTray();

  assert.doesNotThrow(() => tm.destroy());
  assert.equal(tray.destroyCount, 1);
  assert.equal(tm.getTray(), null);
  assert.doesNotThrow(() => tm.destroy());
  assert.equal(tray.destroyCount, 1);

  // 销毁后 refresh 只更新模板，不抛错、不再操作托盘
  const callsBefore = tray.setContextMenuCalls;
  assert.doesNotThrow(() => tm.refresh());
  assert.equal(tray.setContextMenuCalls, callsBefore);
  assert.equal(tm.getDebugInfo().exists, false);
  assert.equal(tm.getMenuTemplate().length, 6);
});

test('图标兜底：文件为空 → dataURL；两者皆空 → createEmpty 仍继续创建托盘', () => {
  const e1 = createFakeElectron({ emptyFileIcon: true });
  const tm1 = createTrayManager({ electron: e1, petControls: createFakePetControls() });
  assert.equal(tm1.create(), true);
  assert.equal(e1.__trays[0].icon.source, 'data');
  assert.ok(e1.__trays[0].icon.url.indexOf('data:image/png;base64,') === 0);

  const e2 = createFakeElectron({ emptyFileIcon: true, emptyDataIcon: true });
  const tm2 = createTrayManager({ electron: e2, petControls: createFakePetControls() });
  assert.equal(tm2.create(), true);
  assert.equal(e2.__trays[0].icon.source, 'empty');
});

test('托盘不可用 / 创建抛异常时 create 返回 false 且不抛出', () => {
  const noTray = createTrayManager({ electron: {}, petControls: createFakePetControls() });
  assert.equal(noTray.create(), false);
  assert.equal(noTray.getTray(), null);
  assert.deepEqual(noTray.getDebugInfo().labels, ['隐藏桌宠', '窗口置顶', '学习监督模式', '🌙 免打扰模式', '基础设置', '安全退出']);

  const throwing = createFakeElectron({ throwOnTray: true });
  const tm = createTrayManager({ electron: throwing, petControls: createFakePetControls() });
  assert.equal(tm.create(), false);
  assert.equal(tm.getTray(), null);
  assert.doesNotThrow(() => tm.refresh());
  assert.doesNotThrow(() => tm.destroy());
});

test('petControls 抛异常时菜单点击被吞掉，不向 Electron 冒泡', () => {
  const electron = createFakeElectron();
  const badControls = {
    getState() {
      return { alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' };
    },
    toggleVisibility() {
      throw new Error('boom');
    },
    setAlwaysOnTop() {
      throw new Error('boom');
    },
    setStudyMode() {
      throw new Error('boom');
    },
    bringToFront() {
      throw new Error('boom');
    },
    quit() {
      throw new Error('boom');
    },
  };
  let appQuit = 0;
  const tm = createTrayManager({
    electron,
    petControls: badControls,
    app: {
      quit() {
        appQuit += 1;
      },
    },
  });
  tm.create();
  const tpl = tm.getMenuTemplate();
  assert.doesNotThrow(() => tpl[0].click());
  assert.doesNotThrow(() => tpl[1].click({ checked: false }));
  assert.doesNotThrow(() => tpl[2].click({ checked: true }));
  assert.doesNotThrow(() => tpl[5].click());
  assert.equal(appQuit, 1, 'quit 失败时应兜底调用 app.quit');
  assert.doesNotThrow(() => electron.__trays[0].emit('click'));
});
