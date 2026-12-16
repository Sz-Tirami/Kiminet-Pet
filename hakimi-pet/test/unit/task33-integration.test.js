'use strict';

/**
 * Task 3.3 集成与验收测试：
 * A. 设置中心 IPC：学习计划设置/操作、学习专属文件夹保存/选择（含路径校验与取消分支）
 * B. 对话窗折叠式《今日学习打卡小清单》：静态结构 + 组件交互（完成/推迟15分钟/清空/默认折叠/无任务隐藏）
 * C. 聊天入口融合：学习计划自然语言拦截（0 API）、专属文件夹安全读取作为上下文与复盘写入
 * D. 双击桌宠一键打开基础设置（pet:open-settings 受控通道）与主进程/静态守卫接线
 * 全部使用 os.tmpdir() 临时目录，不启动 Electron、不污染真实 data/。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '../..');
const { CHANNELS } = require('../../src/shared/ipc.js');
const { registerIpcHandlers } = require('../../src/main/ipc.js');
const { createStudyPlan } = require('../../src/main/study-plan.js');
const { createStudyFolder } = require('../../src/main/study-folder.js');
const settingsWindowMod = require('../../src/main/settings-window.js');
const { CHAT_IPC_CHANNELS } = require('../../src/main/chat-window.js');
const { dispatchChatMessage } = require('../../src/main/chat-dispatch.js');
const planBarMod = require('../../src/renderer/chat-window/study-plan-bar.js');

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'hk-task33-int-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function read(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
}

function makeTime(y, m, d, h, min) {
  return new Date(y, m - 1, d, h, min || 0, 0).getTime();
}

// ---------------------------------------------------------------- A. 设置中心 IPC

function makeSettingsEnv(t, opts) {
  const o = opts || {};
  const dataDir = o.dataDir || tmpDir(t, 'hk-task33-int-data-');
  const root = o.root || tmpDir(t, 'hk-task33-int-root-');
  const clock = makeTime(2026, 12, 15, 10, 0);
  const plan = o.plan || createStudyPlan({ dataDir, now: () => clock, setInterval: () => 1, clearInterval: () => {} });
  const folder = o.folder || createStudyFolder({ dataDir, now: () => clock, warn: () => {} });
  const registered = new Map();
  const wins = [];
  const dialogResult = { value: { canceled: false, filePaths: [root] } };
  function FakeWindow() {
    const mainFrame = { id: 'settings-main' };
    this.webContents = {
      isDestroyed: () => false,
      mainFrame,
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => 'hakimi://pet/renderer/settings/index.html',
    };
    this.once = () => {};
    this.on = () => {};
    this.loadURL = () => Promise.resolve();
    this.isDestroyed = () => false;
    this.show = () => {};
    this.focus = () => {};
    wins.push(this);
  }
  const electron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: FakeWindow,
    dialog: {
      showOpenDialog: async () => dialogResult.value,
    },
  };
  const controller = settingsWindowMod.createSettingsWindowController({
    electron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: {
      getState: () => ({ alwaysOnTop: true, studyMode: false }),
      getScale: () => 0.75,
      updateUserSettings: () => ({ ok: true, persisted: true }),
      setScale: (s) => ({ ok: true, persisted: true, scale: s }),
    },
    settingsStore: {
      getSettings: () => ({ window: { alwaysOnTop: true }, pet: {}, shortcuts: {} }),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
      getScale: () => 0.75,
      paths: { dataDir },
    },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'focus' },
    studyPlan: plan,
    studyFolder: folder,
  });
  controller.open();
  const win = wins[wins.length - 1];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const invoke = (channel, payload) => {
    const fn = registered.get(channel);
    assert.equal(typeof fn, 'function', `缺少设置 IPC ${channel}`);
    return fn(event, payload);
  };
  return { dataDir, root, plan, folder, controller, registered, invoke, dialogResult, event };
}

test('设置中心：学习计划设置卡片状态/保存宽限分钟/清单操作（完成、推迟、清空）', async (t) => {
  const env = makeSettingsEnv(t);
  try {
    const initial = await env.invoke('settings:get-state');
    assert.equal(initial.ok, true);
    assert.equal(initial.studyPlan.available, true);
    assert.equal(initial.studyPlan.overdueMinutes, 15);
    assert.equal(initial.studyPlan.active, false);
    assert.deepEqual(initial.studyPlan.tasks, []);
    assert.equal(initial.studyFolder.available, true);
    assert.equal(initial.studyFolder.enabled, false);
    assert.equal(initial.studyFolder.folderPath, '');
    assert.ok(initial.studyFolder.notice.includes('.bak'));

    env.plan.handleMessage('今天计划：14:30前做完一套英语卷子');
    const withTask = await env.invoke('settings:get-state');
    assert.equal(withTask.studyPlan.tasks.length, 1);
    const taskId = withTask.studyPlan.tasks[0].id;

    const saved = await env.invoke('settings:study-plan-save', { overdueMinutes: 25 });
    assert.equal(saved.ok, true);
    assert.equal(saved.persisted, true);
    assert.equal(saved.studyPlan.overdueMinutes, 25);
    assert.equal(saved.state.studyPlan.overdueMinutes, 25);
    const disk = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'study-plan.json'), 'utf8'));
    assert.equal(disk.overdueMinutes, 25);

    const invalid = await env.invoke('settings:study-plan-save', { overdueMinutes: 'abc' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, 'invalid-minutes');

    // 推迟 15 分钟（设置页按钮）
    const beforeDeadline = env.plan.getState().tasks[0].deadlineAt;
    const delayed = await env.invoke('settings:study-plan-action', { action: 'delay', id: taskId, minutes: 15 });
    assert.equal(delayed.ok, true);
    assert.equal(delayed.studyPlan.tasks[0].deadlineAt, beforeDeadline + 15 * 60000);
    assert.equal(delayed.studyPlan.tasks[0].status, 'pending');

    // 勾选完成
    const done = await env.invoke('settings:study-plan-action', { action: 'complete', id: taskId });
    assert.equal(done.ok, true);
    assert.equal(done.studyPlan.tasks[0].status, 'done');
    assert.equal(done.studyPlan.active, false);

    // 清空今日计划
    env.plan.handleMessage('今天计划：18点前整理笔记');
    const cleared = await env.invoke('settings:study-plan-action', { action: 'clear' });
    assert.equal(cleared.ok, true);
    assert.deepEqual(cleared.studyPlan.tasks, []);
    assert.equal(cleared.studyPlan.active, false);

    // 非法操作
    const bad = await env.invoke('settings:study-plan-action', { action: 'complete', id: 'nope' });
    assert.equal(bad.ok, false);

    // 未授权来源
    const unauth = await env.registered.get('settings:study-plan-save')({ sender: {}, senderFrame: {} }, { overdueMinutes: 5 });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error, 'unauthorized');
  } finally {
    env.controller.dispose();
    env.plan.dispose();
  }
});

test('设置中心：学习专属文件夹开关/选择文件夹/路径安全校验/文件预览与取消分支', async (t) => {
  const env = makeSettingsEnv(t);
  try {
    fs.writeFileSync(path.join(env.root, '高数笔记.md'), '# 高数\n极限与导数', 'utf8');
    fs.mkdirSync(path.join(env.root, '英语'));
    fs.writeFileSync(path.join(env.root, '英语', 'words.txt'), 'abandon', 'utf8');
    fs.writeFileSync(path.join(env.root, 'ignore.bin'), 'x', 'utf8');

    // 开启但未选路径
    const noPath = await env.invoke('settings:study-folder-save', { enabled: true });
    assert.equal(noPath.ok, false);
    assert.equal(noPath.error, 'empty-path');

    // 系统目录 / 盘符根目录拒绝
    for (const badPath of ['C:\\Windows\\System32', 'C:\\Program Files', 'C:\\']) {
      const denied = await env.invoke('settings:study-folder-save', { enabled: true, folderPath: badPath });
      assert.equal(denied.ok, false, `应拒绝 ${badPath}`);
      assert.ok(['system-directory', 'drive-root'].includes(denied.error));
    }

    // 选择文件夹（模拟 electron.dialog.showOpenDialog 返回授权目录）→ 自动启用并扫描预览
    const chosen = await env.invoke('settings:study-folder-choose');
    assert.equal(chosen.ok, true);
    assert.equal(chosen.studyFolder.enabled, true);
    assert.equal(chosen.studyFolder.folderPath, fs.realpathSync(env.root));
    assert.equal(chosen.studyFolder.fileCount, 2);
    assert.deepEqual(chosen.studyFolder.files.map((f) => f.name).sort(), ['高数笔记.md', '英语/words.txt'].sort());
    assert.ok(!chosen.studyFolder.files.some((f) => f.name.includes('ignore')));

    // 再次 get-state 仍显示已开启与文件数量预览
    const st = await env.invoke('settings:get-state');
    assert.equal(st.studyFolder.enabled, true);
    assert.equal(st.studyFolder.fileCount, 2);

    // 关闭开关（保留路径）
    const off = await env.invoke('settings:study-folder-save', { enabled: false });
    assert.equal(off.ok, true);
    assert.equal(off.studyFolder.enabled, false);
    assert.equal(off.studyFolder.folderPath, fs.realpathSync(env.root));

    // 取消选择分支
    env.dialogResult.value = { canceled: true, filePaths: [] };
    const canceled = await env.invoke('settings:study-folder-choose');
    assert.equal(canceled.ok, true);
    assert.equal(canceled.canceled, true);

    // 未授权
    const unauth = await env.registered.get('settings:study-folder-choose')({ sender: {}, senderFrame: {} });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error, 'unauthorized');
  } finally {
    env.controller.dispose();
    env.plan.dispose();
  }
});

test('设置中心未注入学习计划/文件夹时：接口优雅返回 unavailable，不崩溃', async (t) => {
  const env = makeSettingsEnv(t, {});
  // 另建一个不注入的 controller
  const registered = new Map();
  const wins = [];
  function FakeWindow() {
    const mainFrame = { id: 'm' };
    this.webContents = { isDestroyed: () => false, mainFrame, setWindowOpenHandler: () => {}, on: () => {}, getURL: () => 'x' };
    this.once = () => {};
    this.on = () => {};
    this.loadURL = () => Promise.resolve();
    this.isDestroyed = () => false;
    this.show = () => {};
    this.focus = () => {};
    wins.push(this);
  }
  const controller = settingsWindowMod.createSettingsWindowController({
    electron: { ipcMain: { handle: (c, f) => registered.set(c, f), removeHandler: (c) => registered.delete(c) }, BrowserWindow: FakeWindow },
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: { getState: () => ({ alwaysOnTop: true, studyMode: false }), getScale: () => 0.75 },
    settingsStore: { getSettings: () => ({ window: { alwaysOnTop: true }, pet: {}, shortcuts: {} }), paths: { dataDir: env.dataDir } },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'focus' },
  });
  try {
    controller.open();
    const win = wins[wins.length - 1];
    const ev = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const st = await registered.get('settings:get-state')(ev);
    assert.equal(st.studyPlan.available, false);
    assert.equal(st.studyFolder.available, false);
    const savePlan = await registered.get('settings:study-plan-save')(ev, { overdueMinutes: 20 });
    assert.equal(savePlan.ok, false);
    assert.equal(savePlan.error, 'study-plan-unavailable');
    const saveFolder = await registered.get('settings:study-folder-save')(ev, { enabled: true, folderPath: env.root });
    assert.equal(saveFolder.error, 'study-folder-unavailable');
    const choose = await registered.get('settings:study-folder-choose')(ev);
    assert.equal(choose.error, 'study-folder-unavailable');
  } finally {
    controller.dispose();
    env.controller.dispose();
    env.plan.dispose();
  }
});

// ---------------------------------------------------------------- B. 对话窗打卡清单

test('对话窗静态结构：默认折叠 #study-plan-bar、脚本/样式/通道/preload 接线齐全且复用浅色玻璃样式', () => {
  const html = read('src/renderer/chat-window/index.html');
  assert.ok(/<details id="study-plan-bar"[^>]*hidden[^>]*>/.test(html), '应默认隐藏且折叠（details 无 open）');
  assert.ok(!/<details id="study-plan-bar"[^>]*\bopen\b/.test(html));
  for (const id of ['study-plan-summary', 'study-plan-list', 'study-plan-clear-btn']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
  assert.ok(html.includes('study-plan-bar.js'), '应加载打卡清单组件脚本');
  assert.ok(html.indexOf('study-plan-bar.js') < html.indexOf('chat-window.js'), '清单脚本应先于 chat-window.js 加载');
  assert.ok(html.includes('📚 今日学习'), '进度文案占位');

  const css = read('src/renderer/chat-window/chat-window.css');
  for (const sel of ['.study-plan-bar', '.study-plan-summary', '.study-plan-item', '.study-plan-clear-btn', '.study-plan-bar[hidden]']) {
    assert.ok(css.includes(sel), `样式缺少 ${sel}`);
  }
  assert.ok(!/background:\s*#0{3,6}\b|background:\s*black/i.test(css), '不应硬编码深黑背景，应复用浅色星云主题');
  assert.ok(css.includes('rgba(255, 255, 255') && css.includes('#6d28d9'), '应复用浅色紫粉玻璃视觉');

  const preload = read('src/preload/chat-preload.js');
  for (const needle of [
    "'chat:get-study-plan'",
    "'chat:study-plan-action'",
    "'chat:study-plan-event'",
    'getStudyPlanState(',
    'studyPlanAction(',
    'onStudyPlanEvent(',
  ]) {
    assert.ok(preload.includes(needle), `chat-preload 缺少 ${needle}`);
  }
  assert.ok(CHAT_IPC_CHANNELS.getStudyPlan === 'chat:get-study-plan');
  assert.ok(CHAT_IPC_CHANNELS.studyPlanAction === 'chat:study-plan-action');
  assert.ok(CHAT_IPC_CHANNELS.studyPlanEvent === 'chat:study-plan-event');
  const chatWinSrc = read('src/main/chat-window.js');
  for (const needle of ['studyPlan', 'studyFolder', 'notifyStudyPlan', 'studyPlan.getState()', 'studyPlan.handleAction(']) {
    assert.ok(chatWinSrc.includes(needle), `chat-window 控制器缺少 ${needle}`);
  }
  const chatSrc = read('src/renderer/chat-window/chat-window.js');
  assert.ok(chatSrc.includes('HakimiStudyPlanBar') && chatSrc.includes('createStudyPlanBar') && chatSrc.includes('planBar.refresh()'));
});

function makeFakeElement(doc, tag, id) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    hidden: false,
    textContent: '',
    className: '',
    attrs: {},
    children: [],
    parentNode: null,
    listeners: {},
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      this.firstChild = this.children[0];
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      this.firstChild = this.children[0] || null;
      return child;
    },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
  };
  if (tag === 'details') el.open = false;
  return el;
}

function findAll(root, pred, out) {
  const list = out || [];
  if (!root) return list;
  if (pred(root)) list.push(root);
  for (const c of root.children || []) findAll(c, pred, list);
  return list;
}

test('对话窗打卡清单组件交互：一行进度、展开逐项完成/推迟15分钟/清空、事件同步、无任务自动隐藏', async () => {
  const doc = {
    elements: {},
    getElementById(id) {
      return this.elements[id] || null;
    },
    createElement(tag) {
      return makeFakeElement(this, tag);
    },
  };
  for (const id of ['study-plan-bar', 'study-plan-summary', 'study-plan-list', 'study-plan-clear-btn']) {
    doc.elements[id] = makeFakeElement(doc, id === 'study-plan-bar' ? 'details' : 'div', id);
  }
  doc.elements['study-plan-bar'].hidden = true;
  doc.elements['study-plan-clear-btn'].setAttribute('data-plan-action', 'clear');

  const actions = [];
  let eventCb = null;
  let state = {
    ok: true,
    active: true,
    tasks: [
      { id: 't1', title: '高数', deadlineAt: makeTime(2026, 12, 15, 15, 0), status: 'pending' },
      { id: 't2', title: '单词', deadlineAt: makeTime(2026, 12, 15, 17, 0), status: 'done' },
    ],
  };
  const bridge = {
    getStudyPlanState: () => Promise.resolve(JSON.parse(JSON.stringify(state))),
    studyPlanAction: (payload) => {
      actions.push(payload);
      if (payload.action === 'complete') {
        state.tasks[0].status = 'done';
        return Promise.resolve({ ok: true, state: JSON.parse(JSON.stringify(state)) });
      }
      if (payload.action === 'delay') {
        state.tasks[0].deadlineAt += 15 * 60000;
        state.tasks[0].status = 'pending';
        return Promise.resolve({ ok: true, state: JSON.parse(JSON.stringify(state)) });
      }
      if (payload.action === 'clear') {
        state = { ok: true, active: false, tasks: [] };
        return Promise.resolve({ ok: true, state: JSON.parse(JSON.stringify(state)) });
      }
      return Promise.resolve({ ok: false });
    },
    onStudyPlanEvent: (cb) => {
      eventCb = cb;
      return () => {
        eventCb = null;
      };
    },
  };

  const bar = planBarMod.createStudyPlanBar({ doc, bridge });
  await bar.init();

  const root = doc.elements['study-plan-bar'];
  assert.equal(root.hidden, false, '有任务时应显示一行精简进度');
  assert.equal(root.open, false, '默认保持折叠（不自动展开）');
  assert.ok(doc.elements['study-plan-summary'].textContent.includes('📚 今日学习 1/2'));
  assert.ok(doc.elements['study-plan-summary'].textContent.includes('15:00'), '应提示下一项截止时间');

  const list = doc.elements['study-plan-list'];
  assert.equal(list.children.length, 2);
  // 已完成项无操作按钮，未完成项有 完成 / 推迟15分钟
  const completeBtn = findAll(list, (el) => el.getAttribute('data-plan-action') === 'complete' && el.getAttribute('data-task-id') === 't1')[0];
  const delayBtn = findAll(list, (el) => el.getAttribute('data-plan-action') === 'delay' && el.getAttribute('data-task-id') === 't1')[0];
  assert.ok(completeBtn && delayBtn, '未完成任务应有完成与推迟按钮');
  assert.equal(findAll(list, (el) => el.getAttribute('data-plan-action') === 'delay' && el.getAttribute('data-task-id') === 't2').length, 0);

  // 推迟 15 分钟
  await bar.handleActionClick({ target: delayBtn });
  assert.deepEqual(actions[actions.length - 1], { action: 'delay', id: 't1', minutes: 15 });

  // 勾选完成
  const completeBtn2 = findAll(list, (el) => el.getAttribute('data-plan-action') === 'complete' && el.getAttribute('data-task-id') === 't1')[0];
  await bar.handleActionClick({ target: completeBtn2 });
  assert.deepEqual(actions[actions.length - 1], { action: 'complete', id: 't1' });
  assert.ok(doc.elements['study-plan-summary'].textContent.includes('📚 今日学习 2/2'));

  // 清空今日计划
  await bar.handleActionClick({ target: doc.elements['study-plan-clear-btn'] });
  assert.deepEqual(actions[actions.length - 1], { action: 'clear' });
  assert.equal(root.hidden, true, '清空后清单条应隐藏');
  assert.equal(list.children.length, 0);

  // 事件推送：再次出现任务并实时同步
  assert.equal(typeof eventCb, 'function');
  eventCb({
    type: 'remind',
    state: { ok: true, active: true, tasks: [{ id: 't3', title: '整理笔记', deadlineAt: makeTime(2026, 12, 15, 18, 0), status: 'reminded' }] },
  });
  assert.equal(root.hidden, false);
  assert.ok(doc.elements['study-plan-summary'].textContent.includes('📚 今日学习 0/1'));

  // 点击非操作区域不触发动作
  const before = actions.length;
  await bar.handleActionClick({ target: doc.elements['study-plan-summary'] });
  assert.equal(actions.length, before);
  bar.dispose();
  assert.equal(eventCb, null, 'dispose 应取消事件订阅');
});

// ---------------------------------------------------------------- C. 聊天入口融合

test('聊天融合：学习计划自然语言拦截 0 API；专属文件夹安全读取作为上下文；复盘写入并告知文件名', async (t) => {
  const dataDir = tmpDir(t, 'hk-task33-chat-data-');
  const root = tmpDir(t, 'hk-task33-chat-root-');
  const nowMs = makeTime(2026, 12, 15, 10, 0);
  const plan = createStudyPlan({
    dataDir,
    now: () => nowMs,
    setInterval: () => 1,
    clearInterval: () => {},
    setPetState: () => {},
    setStudyMode: () => {},
  });
  const folder = createStudyFolder({ dataDir, now: () => nowMs, warn: () => {} });
  folder.setConfig({ enabled: true, folderPath: root });
  fs.writeFileSync(path.join(root, '高数笔记.md'), '# 第三章\n洛必达法则求极限的三种情况', 'utf8');

  const calls = [];
  const chatService = {
    sendMessage: (payload) => {
      calls.push(payload);
      return Promise.resolve({ ok: true, reply: 'AI回复', meta: { engine: 'ai' } });
    },
  };
  const deps = { chatService, studyPlan: plan, studyFolder: folder, now: () => new Date(nowMs) };

  // 1) 建计划：完全本地，不调用大模型
  const created = await dispatchChatMessage(deps, '开启学习模式，3点前学完高数，5点前背完单词');
  assert.equal(created.ok, true);
  assert.equal(created.meta.engine, 'study-plan');
  assert.equal(created.meta.action, 'create');
  assert.equal(calls.length, 0, '建计划不得消耗大模型 API');
  assert.equal(plan.getState().tasks.length, 2);

  // 2) 口语打卡
  const done = await dispatchChatMessage(deps, '高数学完了');
  assert.equal(done.meta.engine, 'study-plan');
  assert.equal(done.meta.action, 'complete');
  assert.equal(plan.getState().tasks[0].status, 'done');
  assert.equal(calls.length, 0);

  // 3) 读一下我的笔记：安全读取授权目录内容并作为上下文交给聊天
  const read = await dispatchChatMessage(deps, '读一下我的笔记');
  assert.equal(calls.length, 1, '读取资料应交给聊天模型作为上下文');
  assert.ok(calls[0].includes('洛必达法则'), '上下文中应包含笔记内容');
  assert.ok(calls[0].includes('高数笔记.md'), '提示中应包含文件名');
  assert.deepEqual(read.meta.folderFiles, ['高数笔记.md']);

  // 4) 把复盘存进文件夹：写入 .md 并告知文件名
  const written = await dispatchChatMessage(deps, '帮我把复盘存进文件夹');
  assert.equal(written.ok, true);
  assert.equal(written.meta.engine, 'study-folder');
  assert.equal(written.meta.action, 'write');
  assert.equal(written.meta.file, '学习复盘-20261215-100000.md');
  assert.ok(written.reply.includes('学习复盘-20261215-100000.md'));
  const savedPath = path.join(root, written.meta.file);
  assert.ok(fs.existsSync(savedPath));
  const savedText = fs.readFileSync(savedPath, 'utf8');
  assert.ok(savedText.includes('# 学习复盘') && savedText.includes('帮我把复盘存进文件夹'));
  assert.ok(savedText.includes('单词'), '学习复盘应带今日学习计划摘要');
  assert.equal(calls.length, 1, '写复盘不得调用大模型');

  // 5) 覆写同名复盘（模拟同一秒再次写入）：自动 .bak 备份且告知备份名
  const rewritten = await dispatchChatMessage(deps, '把复盘存进文件夹');
  assert.equal(rewritten.meta.action, 'write');
  assert.ok(rewritten.reply.includes('.bak'), '覆写应提示备份文件名');
  assert.ok(fs.existsSync(path.join(root, '学习复盘-20261215-100000.md.20261215-100000.bak')));

  // 6) 普通聊天不误拦截
  const normal = await dispatchChatMessage(deps, '今天心情不错');
  assert.equal(calls.length, 2);
  assert.equal(normal.reply, 'AI回复');
  plan.dispose();
});

test('聊天融合：专属文件夹未开启时不出手拦截「读一下我的笔记」（继续走普通聊天）', async (t) => {
  const dataDir = tmpDir(t, 'hk-task33-chat-off-');
  const folder = createStudyFolder({ dataDir, warn: () => {} });
  const calls = [];
  const chatService = {
    sendMessage: (payload) => {
      calls.push(payload);
      return Promise.resolve({ ok: true, reply: 'AI回复', meta: { engine: 'ai' } });
    },
  };
  const res = await dispatchChatMessage({ chatService, studyFolder: folder }, '读一下我的笔记');
  assert.equal(calls.length, 1);
  assert.equal(res.reply, 'AI回复');
});

// ---------------------------------------------------------------- D. 双击打开设置 & 主进程接线

test('双击桌宠打开基础设置：CHANNELS.openSettings / preload / app.js / 主进程 IPC 受控通道', async () => {
  assert.equal(CHANNELS.openSettings, 'pet:open-settings');
  const preload = read('src/preload/preload.js');
  assert.ok(preload.includes("'pet:open-settings'"));
  assert.ok(/openSettings\s*\(\)\s*\{[\s\S]*?CHANNELS\.openSettings/.test(preload));
  const appSrc = read('src/renderer/js/app.js');
  assert.ok(appSrc.includes('typeof bridge.openSettings === \'function\''));
  assert.ok(appSrc.includes('function toggleChatWindowFromPet'), '左键单击应切换对话窗');
  assert.ok(appSrc.includes('function handleSingleClick'), '应有左键单击处理函数');
  assert.ok(/SINGLE_CLICK_DELAY_MS\s*=\s*240/.test(appSrc), '单击应延迟约 240ms 防抖');
  assert.ok(/onSingleClick:\s*handleSingleClick/.test(appSrc), '交互层应接入 onSingleClick');
  assert.ok(/function handleDoubleClick[\s\S]*?cancelPendingSingleClick\(\)/.test(appSrc), '双击应取消待触发的单击定时');
  assert.ok(/function handleSingleClick[\s\S]*?setTimeout\([\s\S]*?toggleChatWindowFromPet\(\)/.test(appSrc), '单击定时到点后应弹出/切换对话窗');

  // registerIpcHandlers 运行时：openSettings 回调调用；未注入返回 unavailable；未授权拒绝
  const settings = JSON.parse(read('config/default-settings.json'));
  const mainFrame = { id: 'main' };
  const wc = { isDestroyed: () => false, mainFrame };
  const win = { isDestroyed: () => false, webContents: wc };
  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  let openCalls = 0;
  const env = {
    ipcMain,
    windowManager: {
      getWindow: () => win,
      isDev: false,
      isSelfTest: true,
      setIgnoreMouse: () => ({ ignore: false, changed: false }),
      startDrag: () => ({ x: 0, y: 0 }),
      endDrag: () => ({ x: 0, y: 0 }),
      reportState: () => 'idle',
      quitSafely: () => {},
    },
    settingsStore: { getSettings: () => settings, paths: { dataDir: 'X:\\tmp' } },
    skinLoader: {
      loadSkins: () => ({ skins: {}, skinDir: 'X:\\skins' }),
      getSkinDir: () => 'X:\\skins',
    },
    app: { getName: () => 'Hakimi', getVersion: () => '0.1.0' },
    openSettings: () => {
      openCalls += 1;
    },
  };
  const handle = registerIpcHandlers(env);
  const auth = { sender: wc, senderFrame: mainFrame };
  const r = await handlers.get(CHANNELS.openSettings)(auth);
  assert.deepEqual(r, { ok: true });
  assert.equal(openCalls, 1);
  const denied = await handlers.get(CHANNELS.openSettings)({ sender: {}, senderFrame: {} });
  assert.deepEqual(denied, { ok: false, error: 'unauthorized' });
  handle.dispose();

  // 未注入 openSettings 时优雅返回 unavailable
  const handlers2 = new Map();
  const bare = registerIpcHandlers({
    ...env,
    ipcMain: { handle: (ch, fn) => handlers2.set(ch, fn), removeHandler: (ch) => handlers2.delete(ch) },
    openSettings: undefined,
  });
  const unavailable = await handlers2.get(CHANNELS.openSettings)(auth);
  assert.deepEqual(unavailable, { ok: false, error: 'unavailable' });
  bare.dispose();
});

test('主进程/设置页/静态守卫接线：main.js 创建并清理、设置页控件与脚本、data 白名单登记', () => {
  const mainSrc = read('src/main/main.js');
  for (const needle of [
    "require('./study-plan.js')",
    "require('./study-folder.js')",
    'createStudyPlan({',
    'createStudyFolder({',
    'studyPlan.dispose()',
    'studyFolder.dispose()',
    'notifyStudyPlan',
    'openSettings: () => {',
    'settingsWindowController.open()',
    'studyPlan,',
    'studyFolder,',
  ]) {
    assert.ok(mainSrc.includes(needle), `main.js 缺少 ${needle}`);
  }
  assert.ok(mainSrc.indexOf('studyPlan,') < mainSrc.indexOf('createSettingsWindowController') || mainSrc.includes('studyPlan,'));

  const html = read('src/renderer/settings/index.html');
  for (const needle of [
    'id="card-study-plan"',
    'id="sp-overdue-minutes"',
    'id="sp-save-btn"',
    'id="sp-task-list"',
    'id="sp-clear-btn"',
    'id="sp-status"',
    'id="card-study-folder"',
    'id="sf-enabled"',
    'id="sf-choose-btn"',
    'id="sf-path"',
    'id="sf-file-count"',
    'id="sf-file-list"',
    'id="sf-status"',
    '.bak',
    '物理禁止删除',
  ]) {
    assert.ok(html.includes(needle), `设置页缺少 ${needle}`);
  }

  const settingsJs = read('src/renderer/settings/settings.js');
  for (const needle of [
    'handleStudyPlanSave',
    'handleStudyPlanListClick',
    'handleStudyPlanClear',
    'handleStudyFolderSave',
    'handleStudyFolderChoose',
    'renderStudyPlan',
    'renderStudyFolder',
    'studyPlanSave(',
    'studyPlanAction(',
    'studyFolderSave(',
    'studyFolderChoose(',
  ]) {
    assert.ok(settingsJs.includes(needle), `settings.js 缺少 ${needle}`);
  }

  const settingsPreload = read('src/preload/settings-preload.js');
  for (const needle of [
    "'settings:study-plan-save'",
    "'settings:study-plan-action'",
    "'settings:study-folder-save'",
    "'settings:study-folder-choose'",
    'studyPlanSave(',
    'studyPlanAction(',
    'studyFolderSave(',
    'studyFolderChoose(',
  ]) {
    assert.ok(settingsPreload.includes(needle), `settings-preload 缺少 ${needle}`);
  }

  const css = read('src/renderer/settings/settings.css');
  assert.ok(css.includes('.sp-task-item') && css.includes('.sf-path') && css.includes('.sf-file-item'));

  const guards = read('test/unit/static-guards.test.js');
  assert.ok(guards.includes("'study-plan.json'") && guards.includes("'study-plan.json.tmp'"));
  assert.ok(guards.includes("'study-folder.json'") && guards.includes("'study-folder.json.tmp'"));
});
