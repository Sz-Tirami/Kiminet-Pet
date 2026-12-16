'use strict';

/**
 * Task 3.2 集成与验收测试：
 * 设置窗口防摸鱼配置读写 → 配置落盘 data/study-guard.json → 渲染层「我错了这就学」常驻炸毛浮层
 * → preload / 主进程接线静态验收（不启动 Electron、不启动真实 PowerShell）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '../..');
const { createStudyGuard, STUDY_GUARD_FILENAME } = require('../../src/main/study-guard.js');
const settingsWindowMod = require('../../src/main/settings-window.js');
const studyGuardUI = require('../../src/renderer/js/study-guard-ui.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task32-int-'));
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

function createFakeDom() {
  function makeEl(id) {
    const classes = new Set();
    const listeners = {};
    const attrs = {};
    return {
      id,
      hidden: false,
      textContent: '',
      classList: {
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
        add(name) {
          classes.add(name);
        },
        remove(name) {
          classes.delete(name);
        },
        contains(name) {
          return classes.has(name);
        },
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      removeEventListener(type) {
        delete listeners[type];
      },
      click(target) {
        if (listeners.click) listeners.click({ target });
      },
      _attrs: attrs,
    };
  }
  const map = {
    'pet-root': makeEl('pet-root'),
    'hiss-banner': makeEl('hiss-banner'),
    'hiss-title': makeEl('hiss-title'),
    'hiss-fish': makeEl('hiss-fish'),
    'hiss-text': makeEl('hiss-text'),
    'hiss-apologize-btn': makeEl('hiss-apologize-btn'),
  };
  map['hiss-banner'].hidden = true;
  map['hiss-apologize-btn'].setAttribute('data-hiss-apologize', '1');
  return {
    elements: map,
    doc: {
      getElementById(id) {
        return map[id] || null;
      },
    },
  };
}

// ---------------------------------------------------------------- 1. 设置窗口防摸鱼配置

test('设置窗口：get-state 返回防摸鱼配置，study-guard-save / update 保存并落盘 study-guard.json', async (t) => {
  const dataDir = tmpDir(t);
  const guard = createStudyGuard({ dataDir });
  const registered = new Map();
  const wins = [];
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
    this.close = () => {};
    this.getBounds = () => ({ x: 0, y: 0, width: 480, height: 600 });
    this.getTitle = () => 'Hakimi 桌宠 · 基础设置';
    wins.push(this);
  }
  const electron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: FakeWindow,
  };
  const controller = settingsWindowMod.createSettingsWindowController({
    electron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: {
      getState: () => ({ alwaysOnTop: true, studyMode: true }),
      getScale: () => 0.75,
      updateUserSettings: () => ({ ok: true, persisted: true }),
      setScale: (s) => ({ ok: true, persisted: true, scale: s }),
    },
    settingsStore: {
      getSettings: () => ({ window: { alwaysOnTop: true }, pet: {}, shortcuts: {} }),
      getUserSettings: () => ({ alwaysOnTop: true, studyMode: true }),
      getScale: () => 0.75,
      paths: { dataDir },
    },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'focus' },
    studyGuard: guard,
  });
  try {
    controller.open();
    const win = wins[wins.length - 1];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const invoke = (channel, payload) => {
      const fn = registered.get(channel);
      assert.equal(typeof fn, 'function', `缺少设置 IPC ${channel}`);
      return fn(event, payload);
    };

    assert.ok(
      Object.values(settingsWindowMod.SETTINGS_IPC_CHANNELS).includes('settings:study-guard-save'),
      '应注册 settings:study-guard-save 通道'
    );

    const initial = await invoke('settings:get-state');
    assert.equal(initial.ok, true);
    assert.equal(initial.studyGuard.available, true);
    assert.equal(initial.studyGuard.config.mode, 'blacklist');
    assert.equal(initial.studyGuard.config.triggerSeconds, 10);
    assert.equal(initial.studyGuard.config.recheckSeconds, 10);
    assert.equal(initial.studyGuard.config.hissSound, true);
    assert.ok(initial.studyGuard.config.blacklist.includes('bilibili'));
    assert.ok(initial.studyGuard.config.exemptKeywords.includes('教程'));
    assert.ok(initial.studyGuard.config.whitelist.includes('知网'));

    // 保存完整防摸鱼配置
    const saved = await invoke('settings:study-guard-save', {
      mode: 'whitelist',
      triggerSeconds: 15,
      recheckSeconds: 8,
      hissSound: false,
      blacklist: ['bilibili', '抖音', '游戏'],
      exemptKeywords: ['教程', '网课', '考研'],
      whitelist: ['word', 'pdf', '知网'],
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.persisted, true);
    assert.equal(saved.studyGuard.config.mode, 'whitelist');
    assert.equal(saved.studyGuard.config.triggerSeconds, 15);
    assert.equal(saved.studyGuard.config.recheckSeconds, 8);
    assert.equal(saved.studyGuard.config.hissSound, false);
    assert.deepEqual(saved.studyGuard.config.blacklist, ['bilibili', '抖音', '游戏']);
    assert.deepEqual(saved.studyGuard.config.exemptKeywords, ['教程', '网课', '考研']);
    assert.deepEqual(saved.studyGuard.config.whitelist, ['word', 'pdf', '知网']);
    assert.equal(saved.state.studyGuard.config.mode, 'whitelist');

    const file = path.join(dataDir, STUDY_GUARD_FILENAME);
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(disk.mode, 'whitelist');
    assert.equal(disk.triggerSeconds, 15);
    assert.deepEqual(disk.exemptKeywords, ['教程', '网课', '考研']);
    assert.equal(guard.getState().config.mode, 'whitelist');

    // settings:update 也支持 { studyGuard } 局部更新
    const viaUpdate = await invoke('settings:update', { studyGuard: { triggerSeconds: 20, hissSound: true } });
    assert.equal(viaUpdate.ok, true);
    assert.equal(viaUpdate.studyGuard.config.triggerSeconds, 20);
    assert.equal(viaUpdate.studyGuard.config.hissSound, true);
    assert.equal(viaUpdate.state.studyGuard.config.triggerSeconds, 20);

    // 无有效字段 / 非法请求
    const invalid = await invoke('settings:study-guard-save', {});
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, 'invalid-patch');
    const invalid2 = await invoke('settings:study-guard-save', { triggerSeconds: 'abc' });
    assert.equal(invalid2.ok, false);
    // 未授权来源
    const unauth = await registered.get('settings:study-guard-save')({ sender: {}, senderFrame: {} }, { mode: 'blacklist' });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error, 'unauthorized');
  } finally {
    controller.dispose();
    guard.dispose();
  }
});

test('设置窗口未注入 studyGuard 时：get-state 仍返回默认防摸鱼配置，保存返回 study-guard-unavailable', async (t) => {
  const dataDir = tmpDir(t);
  const registered = new Map();
  const wins = [];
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
    this.close = () => {};
    wins.push(this);
  }
  const electron = {
    ipcMain: {
      handle: (ch, fn) => registered.set(ch, fn),
      removeHandler: (ch) => registered.delete(ch),
    },
    BrowserWindow: FakeWindow,
  };
  const controller = settingsWindowMod.createSettingsWindowController({
    electron,
    app: { getName: () => 'Hakimi 桌宠', getVersion: () => '0.1.0' },
    petControls: { getState: () => ({ alwaysOnTop: true, studyMode: false }), getScale: () => 0.75 },
    settingsStore: { getSettings: () => ({ window: { alwaysOnTop: true } }), getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }), paths: { dataDir } },
    windowManager: { isPetVisible: () => true, getCurrentState: () => 'idle' },
  });
  try {
    controller.open();
    const win = wins[wins.length - 1];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const state = await registered.get('settings:get-state')(event);
    assert.equal(state.ok, true);
    assert.equal(state.studyGuard.available, false);
    assert.equal(state.studyGuard.config.mode, 'blacklist');
    const res = await registered.get('settings:study-guard-save')(event, { mode: 'blacklist' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'study-guard-unavailable');
  } finally {
    controller.dispose();
  }
});

// ---------------------------------------------------------------- 2. 渲染层炸毛浮层逻辑

test('炸毛浮层逻辑：getHissCopy 区分初次/二次文案并带抓包窗口名；playHissSound 合成警报音且容错', () => {
  const c1 = studyGuardUI.getHissCopy(1, { processName: 'chrome', title: '哔哩哔哩 - 搜索' });
  const c2 = studyGuardUI.getHissCopy(2, { processName: 'chrome', title: '哔哩哔哩 - 搜索' });
  assert.equal(c1.buttonLabel, '我错了这就学');
  assert.equal(c2.buttonLabel, '我错了这就学');
  assert.notEqual(c1.title, c2.title, '初次炸毛与二次暴怒文案标题必须不同');
  assert.notEqual(c1.text, c2.text, '初次炸毛与二次暴怒骂人文案必须不同');
  assert.ok(c1.fishLabel.includes('哔哩哔哩 - 搜索'));
  assert.equal(c1.level, 1);
  assert.equal(c2.level, 2);
  const noFish = studyGuardUI.getHissCopy(2, null);
  assert.equal(noFish.level, 2);
  assert.ok(noFish.fishLabel.includes('未知窗口'));

  // 无 AudioContext 环境安全降级
  assert.equal(studyGuardUI.playHissSound({}, 1), false);
  assert.equal(studyGuardUI.playHissSound(null, 2), false);

  function makeFakeWin() {
    const started = [];
    const ctx = {
      state: 'running',
      currentTime: 0,
      destination: {},
      createOscillator: () => ({
        type: '',
        frequency: {
          setValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
        start: () => {
          started.push(1);
        },
        stop: () => {},
      }),
      createGain: () => ({
        gain: {
          setValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
      }),
      close: () => {},
    };
    return {
      started,
      win: {
        AudioContext: function FakeAudioContext() {
          return ctx;
        },
      },
    };
  }
  const lv1 = makeFakeWin();
  assert.equal(studyGuardUI.playHissSound(lv1.win, 1), true);
  assert.equal(lv1.started.length, 2, 'level 1 应合成两声短鸣');
  const lv2 = makeFakeWin();
  assert.equal(studyGuardUI.playHissSound(lv2.win, 2), true);
  assert.equal(lv2.started.length, 3, 'level 2 应合成三声更急警报');
});

test('炸毛浮层组件：hiss 事件显示常驻警告（不自动隐藏），点「我错了这就学」通知主进程并收起', async () => {
  const dom = createFakeDom();
  let eventHandler = null;
  let apologizeCalls = 0;
  const bridge = {
    getStudyGuardState: () => Promise.resolve({ ok: true, active: true, status: 'watching', level: 0, currentFish: null }),
    studyGuardApologize: () => {
      apologizeCalls += 1;
      return Promise.resolve({ ok: true, state: { status: 'grace' } });
    },
    onStudyGuardEvent: (cb) => {
      eventHandler = cb;
      return () => {};
    },
  };
  const ui = studyGuardUI.create({ doc: dom.doc, win: {}, bridge });
  const banner = dom.elements['hiss-banner'];
  const root = dom.elements['pet-root'];
  assert.equal(banner.hidden, true, '初始应隐藏');
  assert.equal(typeof eventHandler, 'function');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(banner.hidden, true, 'watching 状态不显示');

  // 初次炸毛
  eventHandler({
    type: 'hiss',
    level: 1,
    fish: { processName: 'chrome', title: '哔哩哔哩' },
    hissSound: false,
    state: { active: true, status: 'hissing', level: 1, currentFish: { processName: 'chrome', title: '哔哩哔哩' }, hissSound: false },
  });
  assert.equal(banner.hidden, false, 'hiss 事件必须显示常驻警告');
  assert.equal(ui.isVisible(), true);
  assert.ok(dom.elements['hiss-title'].textContent.includes('摸鱼'));
  assert.ok(dom.elements['hiss-fish'].textContent.includes('哔哩哔哩'));
  assert.equal(dom.elements['hiss-apologize-btn'].textContent, '我错了这就学');
  assert.equal(root.classList.contains('hiss-active'), true);
  assert.equal(banner.classList.contains('is-level-2'), false);

  // 二次暴怒
  eventHandler({
    type: 'hiss',
    level: 2,
    fish: { processName: 'chrome', title: '抖音' },
    hissSound: false,
    state: { active: true, status: 'hissing', level: 2, currentFish: { processName: 'chrome', title: '抖音' }, hissSound: false },
  });
  assert.equal(banner.hidden, false);
  assert.equal(banner.classList.contains('is-level-2'), true);
  assert.equal(ui.getLevel(), 2);
  assert.ok(dom.elements['hiss-fish'].textContent.includes('抖音'));

  // 点击按钮 → 调主进程 studyGuardApologize 并收起
  banner.click(dom.elements['hiss-apologize-btn']);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(apologizeCalls, 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(banner.hidden, true, '认错成功后收起警告');
  assert.equal(root.classList.contains('hiss-active'), false);

  // 主进程 grace 事件也应收起（避免竞态）
  eventHandler({ type: 'grace', level: 1, state: { active: true, status: 'grace', level: 1, hissSound: true } });
  assert.equal(banner.hidden, true);

  ui.destroy();
});

// ---------------------------------------------------------------- 3. 静态验收

test('渲染层静态：主窗炸毛浮层声明 data-ui-interactive、无自动隐藏定时器、按钮文案「我错了这就学」、Web Audio 警报音', () => {
  const html = read('src/renderer/index.html');
  assert.match(html, /id="hiss-banner"[^>]*data-ui-interactive/);
  for (const needle of ['id="hiss-title"', 'id="hiss-fish"', 'id="hiss-text"', 'id="hiss-apologize-btn"', '我错了这就学']) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  assert.ok(html.indexOf('js/study-guard-ui.js') > 0);
  assert.ok(html.indexOf('js/study-guard-ui.js') < html.indexOf('js/app.js'), '应早于 app.js 加载');

  const ui = read('src/renderer/js/study-guard-ui.js');
  assert.ok(ui.includes('我错了这就学'));
  assert.ok(ui.includes('studyGuardApologize'), '点击后应通知主进程进入复查态');
  assert.ok(ui.includes('AudioContext') && ui.includes('createOscillator'), '应使用纯 Web Audio 合成警报音');
  assert.ok(ui.includes('onStudyGuardEvent'), '应订阅主进程防摸鱼事件');
  assert.ok(!/setTimeout|setInterval|autoHide/.test(ui), '炸毛警告绝不得有任何自动隐藏定时器');
  assert.ok(ui.includes('getHissCopy') && ui.includes('is-level-2'), '应区分初次炸毛与二次暴怒');

  const css = read('src/renderer/styles/chat.css');
  assert.ok(css.includes('.hiss-layer') && css.includes('.hiss-banner') && css.includes('.hiss-apologize-btn'));
  assert.match(css, /\.hiss-layer\s*\{[^}]*pointer-events:\s*none/);
  assert.ok(css.includes('.hiss-banner[hidden]'));
  assert.ok(css.includes('#pet-root.hiss-active .alarm-banner'), '炸毛与闹钟浮层同屏应互不遮挡');

  const app = read('src/renderer/js/app.js');
  assert.ok(app.includes('HakimiStudyGuardUI'), 'app.js 应装配防摸鱼警告模块');
  assert.ok(app.includes('createStudyGuardUI'));
});

test('设置页与 preload 接线：防摸鱼配置卡片控件完整、可保存、主进程自动启停巡逻', () => {
  const html = read('src/renderer/settings/index.html');
  for (const needle of [
    'id="card-study-guard"',
    '防摸鱼监督',
    'id="sg-mode-blacklist"',
    'id="sg-mode-whitelist"',
    'id="sg-trigger-seconds"',
    'id="sg-recheck-seconds"',
    'id="sg-hiss-sound"',
    'id="sg-blacklist"',
    'id="sg-exempt"',
    'id="sg-whitelist"',
    'id="sg-save-btn"',
    'id="sg-status"',
  ]) {
    assert.ok(html.includes(needle), `设置页缺少 ${needle}`);
  }
  const js = read('src/renderer/settings/settings.js');
  for (const needle of [
    'studyGuardSave(',
    'handleStudyGuardSave',
    'collectStudyGuardPayload',
    'splitKeywordText',
    'renderStudyGuard',
    'applyStudyGuardFromState',
    'syncStudyGuardDisabled',
  ]) {
    assert.ok(js.includes(needle), `设置页脚本缺少 ${needle}`);
  }
  const css = read('src/renderer/settings/settings.css');
  assert.ok(css.includes('.sg-mode-option') && css.includes('.sg-textarea'));

  const settingsPreload = read('src/preload/settings-preload.js');
  assert.ok(settingsPreload.includes('settings:study-guard-save'));
  assert.ok(settingsPreload.includes('studyGuardSave('));

  const mainPreload = read('src/preload/preload.js');
  for (const needle of [
    "'study-guard:get-state'",
    "'study-guard:apologize'",
    "'study-guard:event'",
    'getStudyGuardState(',
    'studyGuardApologize(',
    'onStudyGuardEvent(',
  ]) {
    assert.ok(mainPreload.includes(needle), `preload 缺少 ${needle}`);
  }

  const settingsWindow = read('src/main/settings-window.js');
  assert.ok(settingsWindow.includes('settings:study-guard-save'));
  assert.ok(settingsWindow.includes('studyGuard'));

  const mainSrc = read('src/main/main.js');
  for (const needle of [
    "require('./study-guard.js')",
    'createStudyGuard(',
    'studyGuard.syncStudyMode()',
    'studyGuard.dispose()',
    'studyGuard,',
  ]) {
    assert.ok(mainSrc.includes(needle), `main.js 缺少 ${needle}`);
  }

  const staticGuards = read('test/unit/static-guards.test.js');
  assert.ok(staticGuards.includes("'study-guard.json'"));
  assert.ok(staticGuards.includes("'study-guard.json.tmp'"));
  assert.ok(staticGuards.includes("'js/study-guard-ui.js'"));

  // 不引入任何原生依赖 / 不修改默认配置
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.devDependencies), ['electron']);
  const chart = read('src/main/window-probe.js');
  assert.ok(chart.includes('desktopCapturer'));
  assert.ok(!/require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/.test(chart));
  assert.ok(!/Add-Type\s+-TypeDefinition/i.test(chart));
});
