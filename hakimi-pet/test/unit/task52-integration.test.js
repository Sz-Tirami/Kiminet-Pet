'use strict';

/**
 * Task 5.2 模块 C 集成与接线单测：
 * - 新增设置 IPC（study-plan-add/update/remove/undo/extract、study-archive、dnd）真实调用打通
 * - 设置页「🏆 学习成就档案」与「🌙 免打扰模式」2 张新卡片、撤销/手动添加/AI 提取控件静态接线
 * - 对话窗 study-plan-bar 撤销按钮、桌宠主窗免打扰回放气泡静态接线
 * - 托盘「🌙 免打扰模式」子菜单（快捷时长 / 提前结束剩余分钟）
 * - static-guards data/ 白名单登记 study-archive.json(.tmp) / dnd.json(.tmp)
 * 全程 os.tmpdir() + 假时钟/假 AI/假窗口，不启动 Electron、不污染真实 data/。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '../..');
const settingsWindowMod = require('../../src/main/settings-window.js');
const { createStudyPlan } = require('../../src/main/study-plan.js');
const { createDndManager } = require('../../src/main/dnd-manager.js');
const { createTrayManager } = require('../../src/main/tray-manager.js');

function read(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
}

function tmpDir(t, prefix = 'hk-task52-int-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function makeTime(y, m, d, h, min, s) {
  return new Date(y, m - 1, d, h, min || 0, s || 0).getTime();
}

function makeSettingsEnv(t, dataDir) {
  const registered = new Map();
  const wins = [];
  const dialogState = { canceled: false, filePaths: [], calls: [] };
  let clock = makeTime(2026, 12, 15, 10, 0, 0);

  function FakeWindow(opts) {
    const mainFrame = { id: 'main-frame' };
    const wc = {
      isDestroyed: () => false,
      mainFrame,
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => 'hakimi://pet/renderer/settings/index.html',
      send: (ch, payload) => {
        wc.sent = wc.sent || [];
        wc.sent.push({ ch, payload });
      },
    };
    this.options = opts;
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
    this.getBounds = () => ({ x: 0, y: 0, width: opts.width, height: opts.height });
    this.getTitle = () => 'Hakimi 桌宠 · 基础设置';
    wins.push(this);
  }
  const electron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: FakeWindow,
    dialog: {
      showOpenDialog: async (...args) => {
        const opts = args[args.length - 1];
        dialogState.calls.push(opts);
        return { canceled: dialogState.canceled, filePaths: dialogState.filePaths.slice() };
      },
    },
  };

  const aiClient = {
    calls: [],
    async sendChatMessage(input) {
      aiClient.calls.push(input);
      const text = String(input && input.text ? input.text : '');
      if (text.includes('MEMORY_SCAN')) return { ok: true, content: '[{"title":"记忆补全任务","time":"21:00"}]' };
      return { ok: true, content: '[{"title":"AI提取任务","time":"20:00"},{"title":"AI无时间任务"}]' };
    },
    async testConnection() {
      return { ok: true };
    },
  };

  const memoryStore = {
    getMemory() {
      return {
        importantNotes: [{ text: 'MEMORY_SCAN 周五前交报告' }],
        recentStudyLogs: [{ text: '复习线代' }],
      };
    },
  };

  const studyPlan = createStudyPlan({
    dataDir,
    now: () => clock,
    setInterval: () => 1,
    clearInterval: () => {},
    setPetState: () => {},
    setStudyMode: () => {},
    showPet: () => {},
    aiClient,
    memoryStore,
  });

  const studyGuard = {
    isActive: () => true,
    start() {},
    stop() {},
  };
  const dndCalls = { hidePet: 0, showPet: 0, hideChat: 0 };
  const dndManager = createDndManager({
    dataDir,
    now: () => clock,
    setTimeout: () => 1,
    clearTimeout: () => {},
    hidePet: () => {
      dndCalls.hidePet += 1;
    },
    showPet: () => {
      dndCalls.showPet += 1;
    },
    hideChatWindow: () => {
      dndCalls.hideChat += 1;
    },
    studyGuard,
    setPetState: () => {},
  });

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
      getSettings: () => ({
        window: { alwaysOnTop: true },
        pet: { studyMode: false },
        shortcuts: { panicQuit: 'Ctrl+Shift+Q' },
      }),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
    },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
    studyPlan,
    dndManager,
    aiClient,
    memoryStore,
  });
  controller.open();
  const win = wins[wins.length - 1];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const invoke = (channel, payload) => {
    const fn = registered.get(channel);
    assert.equal(typeof fn, 'function', `缺少设置 IPC 通道 ${channel}`);
    return fn(event, payload);
  };
  return {
    controller,
    invoke,
    registered,
    win,
    dialogState,
    aiClient,
    dndCalls,
    dndManager,
    studyPlan,
    get now() {
      return clock;
    },
    setNow(ms) {
      clock = ms;
    },
    cleanup() {
      try {
        controller.dispose();
      } catch (err) {
        /* ignore */
      }
      try {
        studyPlan.dispose();
      } catch (err) {
        /* ignore */
      }
      try {
        dndManager.dispose();
      } catch (err) {
        /* ignore */
      }
    },
  };
}

// ---------------------------------------------------------------- 1. 设置 IPC 通道与真实调用

test('设置 IPC：新增通道注册、preload 同步与主进程行为打通（增改删撤销/AI 提取/档案/免打扰）', async (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const env = makeSettingsEnv(t, dataDir);
  t.after(() => env.cleanup());

  const C = settingsWindowMod.SETTINGS_IPC_CHANNELS;
  const expected = {
    studyPlanAdd: 'settings:study-plan-add',
    studyPlanUpdate: 'settings:study-plan-update',
    studyPlanRemove: 'settings:study-plan-remove',
    studyPlanUndo: 'settings:study-plan-undo',
    studyPlanExtractText: 'settings:study-plan-extract-text',
    studyPlanExtractFile: 'settings:study-plan-extract-file',
    studyPlanExtractMemory: 'settings:study-plan-extract-memory',
    studyArchiveDelete: 'settings:study-archive-delete',
    studyArchiveClear: 'settings:study-archive-clear',
    dndStart: 'settings:dnd-start',
    dndStop: 'settings:dnd-stop',
    stateChanged: 'settings:state-changed',
  };
  for (const [key, ch] of Object.entries(expected)) {
    assert.equal(C[key], ch, `SETTINGS_IPC_CHANNELS.${key} 应为 ${ch}`);
    if (key !== 'stateChanged') assert.equal(env.registered.has(ch), true, `应注册 handler ${ch}`);
  }
  const preloadSrc = read('src/preload/settings-preload.js');
  for (const ch of Object.values(expected)) {
    if (ch === 'settings:state-changed') continue;
    assert.ok(preloadSrc.includes(`'${ch}'`), `settings-preload 应包含通道 ${ch}`);
  }
  for (const m of [
    'studyPlanAdd',
    'studyPlanUpdate',
    'studyPlanRemove',
    'studyPlanUndo',
    'studyPlanExtractText',
    'studyPlanExtractFile',
    'studyPlanExtractMemory',
    'studyArchiveDelete',
    'studyArchiveClear',
    'dndStart',
    'dndStop',
    'onStateChanged',
  ]) {
    assert.ok(new RegExp(`\\b${m}\\s*\\(`).test(preloadSrc), `settings-preload 应暴露 ${m}`);
  }

  // 手动添加（带时间）
  const added = await env.invoke(C.studyPlanAdd, { title: '高数', time: '15:00' });
  assert.equal(added.ok, true);
  assert.equal(added.studyPlan.tasks.length, 1);
  assert.equal(added.studyPlan.tasks[0].deadlineAt, makeTime(2026, 12, 15, 15, 0, 0));
  assert.equal(added.studyPlan.canUndo, true);
  assert.equal(added.studyPlan.undoDepth, 1);
  const id = added.studyPlan.tasks[0].id;

  // 手动添加（不设提醒）
  const added2 = await env.invoke(C.studyPlanAdd, { title: '背单词', time: '' });
  assert.equal(added2.ok, true);
  assert.equal(added2.studyPlan.tasks.length, 2);
  assert.equal(added2.studyPlan.tasks[1].deadlineAt, null);

  // 修改标题并清空截止时间
  const updated = await env.invoke(C.studyPlanUpdate, { id, title: '高数作业', deadlineAt: null });
  assert.equal(updated.ok, true);
  assert.equal(updated.studyPlan.tasks[0].title, '高数作业');
  assert.equal(updated.studyPlan.tasks[0].deadlineAt, null);

  // 撤销修改
  const undone = await env.invoke(C.studyPlanUndo);
  assert.equal(undone.ok, true);
  assert.equal(undone.studyPlan.tasks[0].title, '高数');
  assert.equal(undone.studyPlan.tasks[0].deadlineAt, makeTime(2026, 12, 15, 15, 0, 0));

  // 删除
  const removed = await env.invoke(C.studyPlanRemove, { id });
  assert.equal(removed.ok, true);
  assert.equal(removed.studyPlan.tasks.length, 1);
  assert.equal(removed.studyPlan.tasks[0].title, '背单词');

  // AI 文本提取（走注入的 aiClient，不联网）
  const beforeCalls = env.aiClient.calls.length;
  const extText = await env.invoke(C.studyPlanExtractText, { text: '晚上八点做 AI 提取任务' });
  assert.equal(extText.ok, true);
  assert.equal(extText.added, 2);
  assert.equal(env.aiClient.calls.length, beforeCalls + 1);
  assert.ok(extText.studyPlan.tasks.some((x) => x.title === 'AI提取任务'));
  assert.ok(extText.studyPlan.tasks.some((x) => x.title === 'AI无时间任务' && x.deadlineAt === null));

  // AI 文件提取（显式 filePath）
  const txtPath = path.join(dataDir, 'notes.txt');
  fs.writeFileSync(txtPath, '今日计划：背单词', 'utf8');
  const extFile = await env.invoke(C.studyPlanExtractFile, { filePath: txtPath });
  assert.equal(extFile.ok, true);
  assert.equal(extFile.fileName, 'notes.txt');
  assert.equal(extFile.added, 2);

  // 从文件导入按钮：未传 filePath 时弹系统文件选择框并读取选中文件
  env.dialogState.filePaths = [txtPath];
  const extDialog = await env.invoke(C.studyPlanExtractFile, {});
  assert.equal(extDialog.ok, true);
  assert.equal(extDialog.fileName, 'notes.txt');
  assert.equal(env.dialogState.calls.length, 1);
  assert.deepEqual(env.dialogState.calls[0].filters[0].extensions, ['txt', 'md', 'docx', 'pdf']);
  // 取消选择：返回 canceled 不报错
  env.dialogState.canceled = true;
  const extCanceled = await env.invoke(C.studyPlanExtractFile, {});
  assert.equal(extCanceled.ok, true);
  assert.equal(extCanceled.canceled, true);
  env.dialogState.canceled = false;

  // AI 扫描记忆库
  const extMem = await env.invoke(C.studyPlanExtractMemory);
  assert.equal(extMem.ok, true);
  assert.equal(extMem.added, 1);
  assert.ok(extMem.studyPlan.tasks.some((x) => x.title === '记忆补全任务' && x.source === 'memory'));

  // 完成一项 → 成就档案自动归档 → 单条删除 → 再完成一项后清空
  const target = extMem.studyPlan.tasks.find((x) => x.status === 'pending');
  const doneRes = await env.invoke(C.studyPlanAction, { action: 'complete', id: target.id });
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.studyArchive.totalCompleted, 1);
  assert.equal(doneRes.studyArchive.records.length, 1);
  const entryId = doneRes.studyArchive.records[0].id;
  const delArc = await env.invoke(C.studyArchiveDelete, { id: entryId });
  assert.equal(delArc.ok, true);
  assert.equal(delArc.studyArchive.totalCompleted, 0);

  const target2 = env.studyPlan.getState().tasks.find((x) => x.status === 'pending');
  await env.invoke(C.studyPlanAction, { action: 'complete', id: target2.id });
  const clearArc = await env.invoke(C.studyArchiveClear);
  assert.equal(clearArc.ok, true);
  assert.equal(clearArc.studyArchive.totalCompleted, 0);

  // 免打扰：开启 / 状态回传 / 提前结束 / 非法时长
  const badDnd = await env.invoke(C.dndStart, { durationHours: 99 });
  assert.equal(badDnd.ok, false);
  assert.equal(badDnd.error, 'invalid-duration');
  assert.equal(badDnd.dnd.active, false);

  const started = await env.invoke(C.dndStart, { durationHours: 1 });
  assert.equal(started.ok, true);
  assert.equal(started.dnd.available, true);
  assert.equal(started.dnd.active, true);
  assert.equal(started.dnd.remainingMinutes, 60);
  assert.equal(env.dndCalls.hidePet, 1);
  assert.equal(started.state.dnd.active, true);

  const stopped = await env.invoke(C.dndStop);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.dnd.active, false);
  assert.equal(env.dndCalls.showPet >= 1, true);

  // 主进程通知设置页轻量刷新
  assert.equal(env.controller.notifyStateChanged({ reason: 'test' }), true);
  const sent = env.win.webContents.sent || [];
  assert.ok(sent.some((m) => m.ch === 'settings:state-changed' && m.payload && m.payload.reason === 'test'));
});

// ---------------------------------------------------------------- 2. 托盘免打扰子菜单

test('托盘「🌙 免打扰模式」子菜单：未开启列出 0.5/1/2/4 小时，开启中显示提前结束与剩余分钟', () => {
  const trays = [];
  const menus = [];
  function FakeTray() {
    this.listeners = {};
    trays.push(this);
  }
  FakeTray.prototype.setToolTip = function () {};
  FakeTray.prototype.setContextMenu = function (m) {
    this.menu = m;
  };
  FakeTray.prototype.on = function (ev, fn) {
    (this.listeners[ev] = this.listeners[ev] || []).push(fn);
  };
  FakeTray.prototype.destroy = function () {};
  const electron = {
    Tray: FakeTray,
    Menu: {
      buildFromTemplate(tpl) {
        const built = { template: tpl, items: tpl };
        menus.push(built);
        return built;
      },
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => false }),
      createFromDataURL: () => ({ isEmpty: () => false }),
      createEmpty: () => ({ isEmpty: () => true }),
    },
  };
  let dndState = { active: false, remainingMinutes: 0, remainingMs: 0, quickHours: [0.5, 1, 2, 4] };
  const dndCalls = [];
  const dndManager = {
    getState: () => dndState,
    startDnd: (hours) => {
      dndCalls.push(['start', hours]);
      dndState = { active: true, remainingMinutes: Math.round(hours * 60), remainingMs: hours * 3600000, quickHours: [0.5, 1, 2, 4] };
      return { ok: true };
    },
    stopDnd: () => {
      dndCalls.push(['stop']);
      dndState = { active: false, remainingMinutes: 0, remainingMs: 0, quickHours: [0.5, 1, 2, 4] };
      return { ok: true };
    },
  };
  const tm = createTrayManager({
    electron,
    petControls: {
      getState: () => ({ alwaysOnTop: true, studyMode: false, visible: true, currentState: 'idle' }),
      toggleVisibility: () => ({ ok: true }),
      setAlwaysOnTop: () => ({ ok: true }),
      setStudyMode: () => ({ ok: true }),
      bringToFront: () => ({ ok: true }),
      quit: () => ({ ok: true }),
    },
    dndManager,
  });
  assert.equal(tm.create(), true);
  const tpl = tm.getMenuTemplate();
  const dndItem = tpl.find((i) => i.label === '🌙 免打扰模式');
  assert.ok(dndItem, '托盘应包含「🌙 免打扰模式」菜单项');
  assert.ok(Array.isArray(dndItem.submenu));
  assert.deepEqual(dndItem.submenu.map((i) => i.label), ['0.5 小时', '1 小时', '2 小时', '4 小时']);

  dndItem.submenu[1].click();
  assert.deepEqual(dndCalls[0], ['start', 1]);
  const activeTpl = tm.getMenuTemplate();
  const activeDnd = activeTpl.find((i) => i.label === '🌙 免打扰模式');
  assert.equal(activeDnd.submenu.length, 1);
  assert.equal(activeDnd.submenu[0].label, '提前结束免打扰（剩余 60 分钟）');

  // 剩余时间动态刷新
  dndState = Object.assign({}, dndState, { remainingMinutes: 42 });
  tm.refresh();
  const refreshed = tm.getMenuTemplate().find((i) => i.label === '🌙 免打扰模式');
  assert.equal(refreshed.submenu[0].label, '提前结束免打扰（剩余 42 分钟）');
  refreshed.submenu[0].click();
  assert.deepEqual(dndCalls[1], ['stop']);

  const afterStop = tm.getMenuTemplate().find((i) => i.label === '🌙 免打扰模式');
  assert.equal(afterStop.submenu.length, 4, '提前结束后恢复快捷时长子菜单');
  tm.destroy();
});

// ---------------------------------------------------------------- 3. 设置页 / 对话窗 / 桌宠主窗静态接线

test('设置页 2 张新卡片与控件：学习成就档案、免打扰模式、撤销/手动添加/AI 提取折叠区', () => {
  const html = read('src/renderer/settings/index.html');
  const css = read('src/renderer/settings/settings.css');
  const js = read('src/renderer/settings/settings.js');

  // 学习计划卡片：撤销、手动添加、AI 提取折叠区
  for (const id of [
    'sp-undo-btn',
    'sp-undo-hint',
    'sp-add-title',
    'sp-add-time',
    'sp-add-btn',
    'sp-ai-extract',
    'sp-extract-text',
    'sp-extract-file-btn',
    'sp-extract-btn',
    'sp-extract-memory-btn',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `缺少控件 #${id}`);
  }
  assert.ok(html.includes('不设提醒'), '手动添加时间留空应标注「不设提醒」');
  assert.ok(/id="sp-add-time"[\s\S]{0,200}?不设提醒/.test(html), '时间输入框应提示留空不设提醒');
  assert.ok(/id="sp-undo-btn"[^>]*disabled/.test(html), '撤销按钮默认禁用');

  // 学习成就档案卡片
  assert.ok(html.includes('id="card-study-archive"'));
  assert.ok(html.includes('🏆 学习成就档案'));
  for (const id of ['sp-archive-highlight', 'sp-archive-list', 'sp-archive-empty', 'sp-archive-clear-btn', 'sp-archive-status']) {
    assert.ok(html.includes(`id="${id}"`), `缺少成就档案控件 #${id}`);
  }
  assert.ok(html.includes('累计完成') && html.includes('按时率'), '顶部应展示「累计完成 XX 项 · 按时率 XX%」');

  // 免打扰卡片（已替换占位）
  assert.ok(html.includes('id="card-dnd"'));
  assert.ok(html.includes('🌙 免打扰模式'));
  assert.equal(html.includes('即将上线'), false, '不应残留「即将上线」占位文案');
  for (const id of ['dnd-tag', 'dnd-hours-input', 'dnd-start-btn', 'dnd-stop-btn', 'dnd-state-text', 'dnd-status']) {
    assert.ok(html.includes(`id="${id}"`), `缺少免打扰控件 #${id}`);
  }
  const quickHours = [...html.matchAll(/data-dnd-hours="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(quickHours, ['0.5', '1', '2', '4']);

  // settings.js 接线
  for (const needle of [
    "spBridgeMethod('studyPlanUndo')",
    "spBridgeMethod('studyPlanAdd')",
    "spBridgeMethod('studyPlanExtractText')",
    "spBridgeMethod('studyPlanExtractFile')",
    "spBridgeMethod('studyPlanExtractMemory')",
    "spBridgeMethod('studyArchiveDelete')",
    "spBridgeMethod('studyArchiveClear')",
    "spBridgeMethod('dndStart')",
    "spBridgeMethod('dndStop')",
    "bridge.onStateChanged",
    'function renderStudyArchive',
    'function renderDnd',
    'function handleStudyPlanUndo',
    'function handleStudyPlanAdd',
    'function handleDndStart',
    'function handleDndStop',
  ]) {
    assert.ok(js.includes(needle), `settings.js 缺少接线：${needle}`);
  }
  assert.ok(js.includes("data-sp-action"), '设置页任务行应通过 data-sp-action 绑定编辑/删除/完成/延期动作');
  assert.ok(js.includes("'save-edit'") && js.includes("'cancel-edit'") && js.includes("'remove'") && js.includes("'edit'"), '设置页应处理任务行内编辑/删除动作');
  assert.ok(js.includes('sp-edit-title') && js.includes('save-edit') && js.includes('cancel-edit'), '设置页应支持任务行内修改');

  // settings.css 浅色玻璃拟态新增类
  for (const cls of [
    '.sp-toolbar',
    '.sp-undo-btn',
    '.sp-add-form',
    '.sp-ai-extract',
    '.sp-extract-text',
    '.sp-archive-highlight',
    '.sp-archive-badge',
    '.dnd-quick-btn',
    '.dnd-state-text',
  ]) {
    assert.ok(css.includes(cls), `settings.css 缺少样式 ${cls}`);
  }
});

test('对话窗撤销按钮与桌宠主窗免打扰回放气泡接线', () => {
  const chatHtml = read('src/renderer/chat-window/index.html');
  const barJs = read('src/renderer/chat-window/study-plan-bar.js');
  assert.ok(chatHtml.includes('id="study-plan-undo-btn"'));
  assert.ok(chatHtml.includes('data-plan-action="undo"'));
  assert.ok(chatHtml.includes('↩️ 撤销'));
  assert.ok(barJs.includes("getElementById('study-plan-undo-btn')"));
  assert.ok(barJs.includes("action !== 'undo'") || barJs.includes("action === 'undo'"), '对话窗应允许 undo 动作');
  assert.ok(barJs.includes('撤销 (') && barJs.includes('undoDepth'), '撤销按钮应显示可撤销步数');
  assert.ok(barJs.includes('不设提醒'), '无截止时间任务应显示「不设提醒」');

  const mainHtml = read('src/renderer/index.html');
  const alarmUi = read('src/renderer/js/alarm-ui.js');
  const chatCss = read('src/renderer/styles/chat.css');
  for (const id of ['dnd-banner', 'dnd-progress', 'dnd-reminder-title', 'dnd-reminder-message', 'dnd-ack-btn']) {
    assert.ok(mainHtml.includes(`id="${id}"`), `桌宠主窗缺少免打扰气泡元素 #${id}`);
  }
  assert.ok(mainHtml.includes('data-dnd-ack'));
  for (const needle of ['renderDnd', 'refreshDnd', 'handleDndEvent', 'ackDnd', 'ackDndReminder', 'dnd-reminder', 'dnd-replay-done']) {
    assert.ok(alarmUi.includes(needle), `alarm-ui.js 缺少免打扰接线：${needle}`);
  }
  assert.ok(chatCss.includes('.dnd-banner') && chatCss.includes('.dnd-reminder-item'));
  // 桌宠 preload 暴露免打扰桥
  const preload = read('src/preload/preload.js');
  for (const needle of ['dnd:get-state', 'dnd:start', 'dnd:stop', 'dnd:ack-next', 'dnd:event', 'getDndState', 'startDnd', 'stopDnd', 'ackDndReminder', 'onDndEvent']) {
    assert.ok(preload.includes(needle), `preload.js 缺少免打扰桥：${needle}`);
  }
});

// ---------------------------------------------------------------- 4. 数据隔离白名单与单击手感

test('static-guards 白名单已登记 study-archive.json(.tmp) 与 dnd.json(.tmp)；单击延迟防抖与悬停取消', () => {
  const guards = read('test/unit/static-guards.test.js');
  for (const name of ['study-archive.json', 'study-archive.json.tmp', 'dnd.json', 'dnd.json.tmp']) {
    assert.ok(guards.includes(`'${name}'`), `static-guards data/ 白名单应登记 ${name}`);
  }
  // 真实 data/ 不被测试污染（仅存在白名单文件）
  const dataDir = path.join(APP_ROOT, 'data');
  if (fs.existsSync(dataDir)) {
    const allowed = new Set(['study-archive.json', 'study-archive.json.tmp', 'dnd.json', 'dnd.json.tmp']);
    for (const name of fs.readdirSync(dataDir)) {
      if (name.endsWith('.json') || name.endsWith('.tmp')) {
        assert.equal(allowed.has(name) || !/study-archive|dnd/.test(name), true, `data/ 下不应出现测试遗留 ${name}`);
      }
    }
  }

  const appJs = read('src/renderer/js/app.js');
  const delayMatch = /SINGLE_CLICK_DELAY_MS\s*=\s*(\d+)/.exec(appJs);
  assert.ok(delayMatch, '应定义单击延迟常量');
  const delayMs = Number(delayMatch[1]);
  assert.ok(delayMs >= 220 && delayMs <= 260, `单击延迟应在 220~260ms，实际 ${delayMs}`);
  assert.ok(/function handleSingleClick[\s\S]*?cancelPendingSingleClick\(\)[\s\S]*?setTimeout\([\s\S]*?toggleChatWindowFromPet\(\)/.test(appJs));
  assert.ok(/function handleDoubleClick[\s\S]*?cancelPendingSingleClick\(\)/.test(appJs), '双击应取消单击定时');
  const chatWinSrc = read('src/main/chat-window.js');
  assert.equal(/function setPetHover[\s\S]*?openTimer\s*=/.test(chatWinSrc), false, '悬停不应再创建自动弹出定时器');
});
