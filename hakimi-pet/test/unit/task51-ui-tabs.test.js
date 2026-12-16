'use strict';

/**
 * Task 5.1 模块 C 单测：设置窗口 860×660、顶部 5 标签页结构与切换、双人设/自定义素材 IPC、
 * 试听按钮、桌面音频兜底接线、全处「退出快捷键」改名无残留。全程 os.tmpdir()。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '../..');
const settingsWindowMod = require('../../src/main/settings-window.js');
const customMod = require('../../src/main/custom-assets.js');
const { encodePNG } = require('../fixtures/png-lib.js');

function read(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
}

function tmpDir(t, prefix = 'hk-task51-ui-') {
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

function pngBuffer() {
  const rgba = Buffer.alloc(4 * 4 * 4, 200);
  for (let i = 0; i < 16; i += 1) rgba[i * 4 + 3] = 255;
  return encodePNG(4, 4, rgba);
}

function makeSettingsEnv(t, dataDir, extra = {}) {
  const registered = new Map();
  const wins = [];
  const dialogState = { canceled: false, filePaths: [], calls: [] };
  function FakeWindow(opts) {
    const mainFrame = { id: 'main-frame' };
    const wc = {
      isDestroyed: () => false,
      mainFrame,
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => 'hakimi://pet/renderer/settings/index.html',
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
  const customAssets =
    extra.customAssets !== undefined ? extra.customAssets : customMod.createCustomAssetsManager({ dataDir });
  let customChangedCount = 0;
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
    customAssets,
    onCustomAssetsChanged: () => {
      customChangedCount += 1;
    },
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
    wins,
    win,
    dialogState,
    getCustomChangedCount: () => customChangedCount,
  };
}

test('设置窗口默认尺寸加宽为 860×660、最小 680×540，保留安全 webPreferences', (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const env = makeSettingsEnv(t, dataDir);
  const opts = env.win.options;
  assert.equal(opts.width, 860);
  assert.equal(opts.height, 660);
  assert.equal(opts.minWidth, 680);
  assert.equal(opts.minHeight, 540);
  assert.equal(opts.frame, true);
  assert.equal(opts.transparent, false);
  assert.equal(opts.webPreferences.contextIsolation, true);
  assert.equal(opts.webPreferences.sandbox, true);
  assert.equal(opts.webPreferences.nodeIntegration, false);
  env.controller.dispose();
});

test('settings-window：新增 IPC 通道与「退出快捷键」文案（无旧文案残留）', () => {
  const src = read('src/main/settings-window.js');
  for (const ch of [
    'settings:persona-import',
    'settings:custom-asset-choose',
    'settings:custom-asset-set',
    'settings:custom-asset-reset',
    'settings:custom-asset-reset-all',
  ]) {
    assert.ok(src.includes(ch), `settings-window 应注册 ${ch}`);
    assert.ok(Object.values(settingsWindowMod.SETTINGS_IPC_CHANNELS).includes(ch), `导出通道应含 ${ch}`);
  }
  assert.ok(src.includes("PANIC_LABEL = 'Ctrl+Shift+Q 退出快捷键'"));
  assert.ok(src.includes('退出快捷键'));
  const html = read('src/renderer/settings/index.html');
  assert.ok(html.includes('退出快捷键'));
  assert.ok(html.includes('Ctrl+Shift+Q 退出快捷键'));
  assert.ok(read('scripts/build-portable.js').includes('退出快捷键'));
});

test('settings/index.html：顶部横向 6 标签页、对应面板与卡片归属完整', () => {
  const html = read('src/renderer/settings/index.html');
  const tabLabels = ['🎨 外观与素材', '🧠 大脑与人设', '📚 记忆与学习', '🛡️ 防摸鱼与文件夹', '⏰ 闹钟与免打扰', '💾 导入与导出'];
  for (const label of tabLabels) assert.ok(html.includes(label), `缺少标签页「${label}」`);
  const tabIds = ['appearance', 'brain', 'memory', 'guard', 'alarm', 'transfer'];
  assert.equal((html.match(/class="settings-tab-btn/g) || []).length, 6, '应有且仅有 6 个标签按钮');
  const btnMatches = [...html.matchAll(/class="settings-tab-btn[^"]*"[^>]*data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(btnMatches, tabIds);
  const panelMatches = [...html.matchAll(/data-tab-panel="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(panelMatches, tabIds);
  assert.ok(html.includes('class="settings-tabs"'));
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('role="tabpanel"'));

  // 卡片归属
  const pos = (s) => html.indexOf(s);
  assert.ok(pos('data-tab-panel="appearance"') < pos('card-custom-assets-title'));
  assert.ok(pos('card-custom-assets-title') < pos('data-tab-panel="brain"'));
  assert.ok(pos('data-tab-panel="brain"') < pos('card-persona-title'));
  assert.ok(pos('card-persona-title') < pos('data-tab-panel="memory"'));
  assert.ok(pos('data-tab-panel="memory"') < pos('card-study-plan-title'));
  assert.ok(pos('card-study-plan-title') < pos('data-tab-panel="guard"'));
  assert.ok(pos('data-tab-panel="guard"') < pos('card-study-guard-title'));
  assert.ok(pos('card-study-folder-title') < pos('data-tab-panel="alarm"'));
  assert.ok(pos('data-tab-panel="alarm"') < pos('card-alarm-title'));
  assert.ok(pos('card-alarm-title') < pos('card-dnd-title'));
  assert.ok(html.includes('免打扰模式'));
  // Task 5.2：「🌙 免打扰模式」卡片已替换占位，具备快捷时长/自定义/开启/结束控件
  assert.ok(html.includes('id="dnd-start-btn"'));
  assert.ok(html.includes('id="dnd-stop-btn"'));
  assert.ok(html.includes('id="dnd-hours-input"'));
  assert.equal((html.match(/data-dnd-hours="/g) || []).length, 4, '应有 4 个快捷时长按钮');
  // Task 5.2：学习成就档案卡片与撤销/手动添加/AI 提取控件
  assert.ok(pos('card-study-plan-title') < pos('card-study-archive-title'));
  assert.ok(pos('card-study-archive-title') < pos('data-tab-panel="guard"'));
  for (const id of ['sp-undo-btn', 'sp-add-title', 'sp-add-time', 'sp-add-btn', 'sp-extract-text', 'sp-extract-btn', 'sp-extract-file-btn', 'sp-extract-memory-btn', 'sp-archive-highlight', 'sp-archive-list', 'sp-archive-clear-btn']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 Task 5.2 控件 #${id}`);
  }

  // 双人设与素材定制控件
  for (const id of [
    'persona-text',
    'persona-import-btn',
    'user-persona-text',
    'user-persona-import-btn',
    'user-persona-save-btn',
    'user-persona-reset-btn',
    'custom-asset-list',
    'custom-reset-all-btn',
    'custom-assets-status',
    'custom-hiss-preview-btn',
    'custom-alarm-preview-btn',
    'sg-hiss-preview-btn',
    'alarm-sound-preview-btn',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `缺少控件 #${id}`);
  }
  // 6 态立绘 + 头像 + 2 音效 = 9 槽位
  for (const slot of ['skin:idle', 'skin:chatting', 'skin:focus', 'skin:praise', 'skin:hiss', 'skin:remind', 'avatar', 'sound:hiss', 'sound:alarm']) {
    assert.ok(html.includes(`data-slot="${slot}"`), `缺少素材槽位行 ${slot}`);
  }
  assert.ok((html.match(/🔊 试听哈气音效/g) || []).length >= 2, '防摸鱼栏与素材栏均应有试听哈气音效');
  assert.ok((html.match(/🔊 试听闹钟音效/g) || []).length >= 2, '闹钟栏与素材栏均应有试听闹钟音效');
  assert.ok(html.includes('data:') || html.includes("img-src 'self'"));
});

test('settings.css / settings.js / preload：标签页样式、切换逻辑、导入预览不自动保存、试听与素材事件接线', () => {
  const css = read('src/renderer/settings/settings.css');
  assert.ok(css.includes('.settings-tabs'));
  assert.ok(css.includes('.settings-tab-btn'));
  assert.ok(css.includes('.tab-panel'));
  assert.ok(css.includes('.tab-panel[hidden]'));
  assert.ok(/\.settings-tabs\s*\{[^}]*position:\s*sticky/s.test(css));
  assert.ok(css.includes('.custom-asset-row'));
  assert.ok(css.includes('.persona-user-form'));

  const js = read('src/renderer/settings/settings.js');
  for (const needle of [
    'activateTab',
    'localStorage',
    'handleTabKeydown',
    'handlePersonaImport',
    'handleUserPersonaSave',
    'handleUserPersonaReset',
    'handleCustomAssetChoose',
    'handleCustomAssetReset',
    'handleCustomAssetResetAll',
    'playCustomAudioOrFallback',
    'new Audio(url)',
    'playHissPreview',
    'playAlarmPreview',
    'personaImport',
    'customAssetChoose',
    'customAssetReset',
    'customAssetResetAll',
  ]) {
    assert.ok(js.includes(needle), `settings.js 缺少 ${needle}`);
  }
  // 导入只填编辑框，不调用保存
  const importFn = js.slice(js.indexOf('function handlePersonaImport'), js.indexOf('/* ---------------- 顶部 5 标签页切换'));
  assert.ok(importFn.includes('els.personaText.value = text'));
  assert.ok(importFn.includes('els.userPersonaText.value = text'));
  assert.ok(!importFn.includes('personaSave'), '导入函数不得自动调用保存');

  const preload = read('src/preload/settings-preload.js');
  for (const needle of ['settings:persona-import', 'settings:custom-asset-choose', 'settings:custom-asset-set', 'settings:custom-asset-reset', 'settings:custom-asset-reset-all', 'personaImport(', 'customAssetChoose(', 'customAssetResetAll(']) {
    assert.ok(preload.includes(needle), `settings-preload 缺少 ${needle}`);
  }
});

test('IPC：settings:persona-import 只返回文本不落盘；persona-save 保存双人设；reset 支持仅清空 userPersona', async (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const env = makeSettingsEnv(t, dataDir);
  const file = path.join(tmpDir(t), 'persona-import-src');
  fs.mkdirSync(file, { recursive: true });
  const txt = path.join(file, '主人设定.txt');
  fs.writeFileSync(txt, '主人叫小明，喜欢喝冰美式，最近在学高数。', 'utf8');
  env.dialogState.filePaths = [txt];
  const state0 = await env.invoke('settings:get-state');
  assert.equal(state0.ok, true);
  assert.equal(state0.persona.userPersona, '');
  assert.equal(state0.customAssets.slots.avatar.customized, false);

  const imp = await env.invoke('settings:persona-import', { target: 'userPersona' });
  assert.equal(imp.ok, true);
  assert.equal(imp.canceled, false);
  assert.equal(imp.target, 'userPersona');
  assert.equal(imp.text, '主人叫小明，喜欢喝冰美式，最近在学高数。');
  assert.equal(imp.fileName, '主人设定.txt');
  assert.equal(fs.existsSync(path.join(dataDir, 'persona.json')), false, '导入后未点保存不得落盘');
  const dialogOpts = env.dialogState.calls[env.dialogState.calls.length - 1];
  assert.deepEqual(dialogOpts.filters[0].extensions, ['txt', 'md', 'json']);

  // 取消导入
  env.dialogState.canceled = true;
  const canceled = await env.invoke('settings:persona-import', { target: 'persona' });
  assert.equal(canceled.ok, true);
  assert.equal(canceled.canceled, true);
  env.dialogState.canceled = false;

  // 同时保存双人设
  const saved = await env.invoke('settings:persona-save', { text: '你是猫娘小奈。', userPersona: imp.text });
  assert.equal(saved.ok, true);
  assert.equal(saved.persona.text, '你是猫娘小奈。');
  assert.equal(saved.persona.userPersona, imp.text);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'persona.json'), 'utf8'));
  assert.equal(disk.userPersona, imp.text);
  assert.equal(disk.text, '你是猫娘小奈。');

  // 仅保存 userPersona 不覆盖猫娘
  const saved2 = await env.invoke('settings:persona-save', { userPersona: '更新后的主人设定' });
  assert.equal(saved2.persona.text, '你是猫娘小奈。');
  assert.equal(saved2.persona.userPersona, '更新后的主人设定');

  // 仅清空主人设定
  const resetUser = await env.invoke('settings:persona-reset', { target: 'userPersona' });
  assert.equal(resetUser.ok, true);
  assert.equal(resetUser.persona.userPersona, '');
  assert.equal(resetUser.persona.text, '你是猫娘小奈。');

  env.controller.dispose();
});

test('IPC：settings:custom-asset-set / choose / reset / reset-all 全链路 + 变更回调通知', async (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const env = makeSettingsEnv(t, dataDir);
  const srcDir = path.join(tmpDir(t), 'sources');
  const idle = path.join(srcDir, '待机.png');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(idle, pngBuffer());
  const alarm = path.join(srcDir, 'alarm.wav');
  fs.writeFileSync(alarm, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(16)]));
  const avatar = path.join(srcDir, 'avatar.jpg');
  fs.writeFileSync(avatar, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]));

  let state = await env.invoke('settings:get-state');
  assert.equal(Object.keys(state.customAssets.slots).length, 9);

  const set1 = await env.invoke('settings:custom-asset-set', { slot: 'skin:idle', sourcePath: idle });
  assert.equal(set1.ok, true, JSON.stringify(set1));
  assert.equal(set1.customAssets.slots['skin:idle'].customized, true);
  assert.match(set1.customAssets.slots['skin:idle'].url, /^hakimi:\/\/pet\/custom-asset\/skin-idle\.png$/);
  assert.equal(set1.state.customAssets.slots['skin:idle'].customized, true);
  assert.equal(env.getCustomChangedCount(), 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'skin-idle.png')), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets.json')), true);

  // choose 弹窗选择头像
  env.dialogState.filePaths = [avatar];
  const chosen = await env.invoke('settings:custom-asset-choose', { slot: 'avatar' });
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.canceled, false);
  assert.equal(chosen.customAssets.slots.avatar.customized, true);
  assert.match(chosen.customAssets.slots.avatar.url, /^hakimi:\/\/pet\/custom-asset\/avatar\.jpg$/);
  const dlg = env.dialogState.calls[env.dialogState.calls.length - 1];
  assert.deepEqual(dlg.filters[0].extensions, ['png', 'jpg', 'jpeg', 'webp', 'gif']);
  assert.equal(env.getCustomChangedCount(), 2);

  // choose 音效（wav）
  env.dialogState.filePaths = [alarm];
  const chosenSound = await env.invoke('settings:custom-asset-choose', { slot: 'sound:alarm' });
  assert.equal(chosenSound.ok, true);
  assert.equal(chosenSound.customAssets.slots['sound:alarm'].customized, true);

  // 取消选择
  env.dialogState.canceled = true;
  const cancelRes = await env.invoke('settings:custom-asset-choose', { slot: 'skin:focus' });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.canceled, true);
  env.dialogState.canceled = false;

  // 失败输入：非法槽位 / 非法扩展名 / 非法文件
  const badSlot = await env.invoke('settings:custom-asset-set', { slot: 'skin:nope', sourcePath: idle });
  assert.equal(badSlot.ok, false);
  const badExt = await env.invoke('settings:custom-asset-set', { slot: 'avatar', sourcePath: alarm });
  assert.equal(badExt.ok, false);

  // 单槽恢复默认
  const reset1 = await env.invoke('settings:custom-asset-reset', { slot: 'avatar' });
  assert.equal(reset1.ok, true);
  assert.equal(reset1.customAssets.slots.avatar.customized, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'avatar.jpg')), false);

  // 全部恢复默认
  const resetAll = await env.invoke('settings:custom-asset-reset-all');
  assert.equal(resetAll.ok, true);
  for (const slot of Object.keys(resetAll.customAssets.slots)) {
    assert.equal(resetAll.customAssets.slots[slot].customized, false, `${slot} 应已恢复默认`);
  }
  assert.equal(env.getCustomChangedCount(), 5);

  env.controller.dispose();
});

test('自定义音频兜底与对话窗头像接线：alarm-ui / study-guard-ui / chat-window / app / preload', () => {
  const alarmUi = read('src/renderer/js/alarm-ui.js');
  assert.ok(alarmUi.includes('new AudioCtor(url)'));
  assert.ok(alarmUi.includes('playAlarmSound'));
  assert.ok(alarmUi.includes('playChime(target)'), '自定义音效失败应回退内置 Web Audio 合成音');
  const guardUi = read('src/renderer/js/study-guard-ui.js');
  assert.ok(guardUi.includes('new AudioCtor(url)'));
  assert.ok(guardUi.includes('playSynthHiss(target, level)'));
  assert.ok(guardUi.includes('customSoundUrl') || guardUi.includes('getCustomSoundUrl'));

  const chatMain = read('src/main/chat-window.js');
  assert.ok(chatMain.includes("avatarChanged: 'chat:avatar-changed'"));
  assert.ok(chatMain.includes('notifyAvatarChanged'));
  assert.ok(chatMain.includes('avatarUrl: readAvatarUrl()'));
  const chatPreload = read('src/preload/chat-preload.js');
  assert.ok(chatPreload.includes('chat:avatar-changed'));
  assert.ok(chatPreload.includes('onAvatarChange'));
  const chatRenderer = read('src/renderer/chat-window/chat-window.js');
  assert.ok(chatRenderer.includes('function applyAvatar'));
  assert.ok(chatRenderer.includes('res.avatarUrl'));
  assert.ok(chatRenderer.includes("avatarImg.setAttribute('src', currentAvatarUrl || '../assets/app-icon.png')"));

  const preload = read('src/preload/preload.js');
  assert.ok(preload.includes('pet:get-custom-assets'));
  assert.ok(preload.includes('pet:skins-updated'));
  assert.ok(preload.includes('getCustomAssetsState()'));
  assert.ok(preload.includes('onSkinsUpdated'));
  const app = read('src/renderer/js/app.js');
  assert.ok(app.includes('onSkinsUpdated'));
  const main = read('src/main/main.js');
  assert.ok(main.includes('createCustomAssetsManager'));
  assert.ok(main.includes('getCustomAssetsDir'));
  assert.ok(main.includes('notifyAvatarChanged'));
  const ipc = read('src/main/ipc.js');
  assert.ok(ipc.includes("'pet:get-custom-assets'"));
});

test('全局文案：src/、scripts/、test/unit/、test/e2e/ 面向用户文案统一为「退出快捷键」，无旧称残留', () => {
  const badWord = '保' + '命';
  const offenders = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(js|css|html|md|txt|json)$/i.test(ent.name)) {
        let text = '';
        try {
          text = fs.readFileSync(p, 'utf8');
        } catch (err) {
          continue;
        }
        if (text.includes(badWord)) offenders.push(path.relative(APP_ROOT, p));
      }
    }
  }
  for (const rel of ['src', 'scripts', 'test/unit', 'test/e2e']) walk(path.join(APP_ROOT, rel));
  assert.deepEqual(offenders, [], `以下文件仍有旧文案：${offenders.join(', ')}`);
  assert.ok(read('src/renderer/settings/index.html').includes('退出快捷键'));
  assert.ok(read('src/renderer/settings/index.html').includes('Ctrl+Shift+Q'));
});
