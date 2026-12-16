'use strict';

/**
 * Task 3.2 模块 B：防摸鱼判定引擎 + 二次炸毛闭环状态机 + 配置存储单测
 * 注入假探针与假时钟，完全脱离真实 PowerShell / Electron。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sg = require('../../src/main/study-guard.js');
const {
  createStudyGuard,
  STUDY_GUARD_FILENAME,
  STUDY_GUARD_IPC_CHANNELS,
  getDefaultStudyGuardConfig,
  normalizeStudyGuardConfig,
  evaluateForeground,
  isOwnPetWindow,
} = sg;

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task32-guard-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function createFakeProbe() {
  return {
    started: 0,
    stopped: 0,
    disposed: 0,
    running: false,
    start() {
      this.started += 1;
      this.running = true;
      return { ok: true };
    },
    stop() {
      this.stopped += 1;
      this.running = false;
      return { ok: true };
    },
    isRunning() {
      return this.running;
    },
    dispose() {
      this.disposed += 1;
      this.stop();
    },
  };
}

function createEnv(t, overrides) {
  const opts = overrides || {};
  const dataDir = opts.dataDir || tmpDir(t);
  let clock =
    typeof opts.startAt === 'number' ? opts.startAt : new Date(2026, 11, 15, 10, 0, 0).getTime();
  const probe = opts.probe || createFakeProbe();
  const events = [];
  const petStates = [];
  const warnings = [];
  const log = { showPet: 0 };
  const guard = createStudyGuard({
    dataDir,
    probe,
    now: () => clock,
    setInterval: () => 1,
    clearInterval: () => {},
    setPetState: (s) => petStates.push(s),
    showPet: () => {
      log.showPet += 1;
    },
    getRendererWebContents: opts.getRendererWebContents,
    getStudyMode: opts.getStudyMode,
    onEvent: (e) => events.push(e),
    warn: (msg) => warnings.push(msg),
    ipcMain: opts.ipcMain,
    getWindow: opts.getWindow,
  });
  return {
    dataDir,
    probe,
    guard,
    events,
    petStates,
    warnings,
    log,
    now: () => clock,
    setClock(ms) {
      clock = ms;
    },
    advance(ms) {
      clock += ms;
    },
    ofType(type) {
      return events.filter((e) => e.type === type);
    },
  };
}

const FISH_BILI = { processName: 'chrome', title: '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili' };
const STUDY_WORD = { processName: 'WINWORD', title: '论文.docx - Word' };

// ---------------------------------------------------------------- 1. 默认配置与持久化

test('默认配置：黑名单+免死词模式、10s 触发、10s 复查、提示音开，默认词表齐全', () => {
  const cfg = getDefaultStudyGuardConfig();
  assert.equal(cfg.mode, 'blacklist');
  assert.equal(cfg.triggerSeconds, 10);
  assert.equal(cfg.recheckSeconds, 10);
  assert.equal(cfg.hissSound, true);
  for (const w of ['bilibili', '哔哩哔哩', 'B站', '抖音', 'douyin', '微博', '虎牙', '斗鱼', 'steam', '原神', '英雄联盟', '崩坏', '爱奇艺', '腾讯视频', '优酷', '小红书', '漫画', '游戏']) {
    assert.ok(cfg.blacklist.includes(w), `默认黑名单缺少 ${w}`);
  }
  for (const w of ['教程', '课程', '网课', '高数', '考研', '英语', '单词', '论文', '编程', '算法', '笔记', '习题', '讲解', '慕课', '学习', '文档', '实验']) {
    assert.ok(cfg.exemptKeywords.includes(w), `默认免死词缺少 ${w}`);
  }
  for (const w of ['word', 'wps', 'pdf', 'code', 'idea', 'notion', 'obsidian', 'anki', '有道', '墨墨', '知网', '慕课', '学习']) {
    assert.ok(cfg.whitelist.includes(w), `默认白名单缺少 ${w}`);
  }
  // 返回的是副本，修改不影响默认值
  const again = getDefaultStudyGuardConfig();
  again.blacklist.push('xxx');
  assert.ok(!getDefaultStudyGuardConfig().blacklist.includes('xxx'));
});

test('配置落盘 data/study-guard.json：原子写入、归一化去重夹紧、重启可恢复、损坏容错', (t) => {
  const env = createEnv(t);
  assert.equal(env.guard.getState().configPersisted, false);
  assert.equal(fs.existsSync(path.join(env.dataDir, STUDY_GUARD_FILENAME)), false, '未保存前不应写盘');

  const res = env.guard.setConfig({
    mode: 'whitelist',
    triggerSeconds: 30,
    recheckSeconds: 6,
    hissSound: false,
    blacklist: ['Foo', 'foo', ' bar ', ''],
    exemptKeywords: ['课程', '课程'],
    whitelist: ['word', '知网', 'WORD'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  assert.equal(res.config.mode, 'whitelist');
  assert.equal(res.config.triggerSeconds, 30);
  assert.equal(res.config.recheckSeconds, 6);
  assert.equal(res.config.hissSound, false);
  assert.deepEqual(res.config.blacklist, ['Foo', 'bar']);
  assert.deepEqual(res.config.exemptKeywords, ['课程']);
  assert.deepEqual(res.config.whitelist, ['word', '知网']);

  const file = path.join(env.dataDir, STUDY_GUARD_FILENAME);
  assert.equal(fs.existsSync(file), true, '应落盘到 data/study-guard.json');
  assert.equal(fs.existsSync(`${file}.tmp`), false, '原子写完成后不应残留 .tmp');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.mode, 'whitelist');
  assert.equal(disk.hissSound, false);
  assert.deepEqual(disk.whitelist, ['word', '知网']);
  assert.equal(disk.updatedAt, undefined, '不应写入无关字段');

  // 数值越界自动夹紧
  const clamped = env.guard.setConfig({ triggerSeconds: 1, recheckSeconds: 999 });
  assert.equal(clamped.ok, true);
  assert.equal(clamped.config.triggerSeconds, 4);
  assert.equal(clamped.config.recheckSeconds, 60);
  const clamped2 = env.guard.setConfig({ triggerSeconds: 999, recheckSeconds: 1 });
  assert.equal(clamped2.config.triggerSeconds, 120);
  assert.equal(clamped2.config.recheckSeconds, 4);

  // 无有效字段 / 非法类型 → invalid-patch 且不改变当前配置
  const before = JSON.stringify(env.guard.getConfig());
  for (const bad of [null, {}, { mode: 'weird' }, { triggerSeconds: '10' }, { hissSound: 'yes' }, { blacklist: 'not-array' }]) {
    const r = env.guard.setConfig(bad);
    assert.equal(r.ok, false, `非法 patch 应拒绝：${JSON.stringify(bad)}`);
    assert.equal(r.error, 'invalid-patch');
  }
  assert.equal(JSON.stringify(env.guard.getConfig()), before);

  // 重启（新实例）恢复
  const env2 = createEnv(t, { dataDir: env.dataDir });
  const restored = env2.guard.getConfig();
  assert.equal(restored.mode, 'whitelist');
  assert.equal(restored.triggerSeconds, 120);
  assert.equal(restored.hissSound, false);
  assert.equal(env2.guard.getState().configPersisted, true);

  // 损坏 JSON 容错：回落默认配置不抛
  fs.writeFileSync(file, '{not-json', 'utf8');
  const env3 = createEnv(t, { dataDir: env.dataDir });
  const fallback = env3.guard.getConfig();
  assert.equal(fallback.mode, 'blacklist');
  assert.equal(fallback.triggerSeconds, 10);
  assert.ok(env3.warnings.some((w) => w.includes('study-guard.json')));

  // 纯函数归一化：非法 mode 回落 base
  assert.equal(normalizeStudyGuardConfig({ mode: 'nope' }, { mode: 'blacklist' }).mode, 'blacklist');
  assert.equal(normalizeStudyGuardConfig({ mode: 'whitelist' }).mode, 'whitelist');
});

// ---------------------------------------------------------------- 2. 判定引擎

test('判定引擎：黑名单+免死词豁免、严格白名单、忽略桌宠自身窗口、空窗口不误判', () => {
  const cfg = getDefaultStudyGuardConfig();

  // 黑名单命中 → 摸鱼
  let r = evaluateForeground(FISH_BILI, cfg);
  assert.equal(r.fishy, true);
  assert.equal(r.reason, 'blacklisted');
  assert.equal(r.matched, 'bilibili');

  // 进程名命中黑名单（标题无关）
  r = evaluateForeground({ processName: 'steam', title: 'Steam' }, cfg);
  assert.equal(r.fishy, true);

  // 命中黑名单但标题含学习免死词 → 豁免
  r = evaluateForeground({ processName: 'chrome', title: '【高数教程】极限入门 - 哔哩哔哩' }, cfg);
  assert.equal(r.fishy, false, '含免死词必须豁免');
  assert.equal(r.reason, 'exempt');
  assert.ok(r.exemptHit);
  r = evaluateForeground({ processName: 'chrome', title: '抖音 考研英语单词讲解' }, cfg);
  assert.equal(r.fishy, false);

  // 非黑名单窗口不摸鱼
  r = evaluateForeground({ processName: 'Code', title: 'main.js - Visual Studio Code' }, cfg);
  assert.equal(r.fishy, false);
  assert.equal(r.reason, 'not-blacklisted');

  // 忽略桌宠自身进程（electron / hakimi），哪怕标题命中黑名单
  assert.equal(isOwnPetWindow({ processName: 'electron' }), true);
  assert.equal(isOwnPetWindow({ processName: 'Electron.exe' }), true);
  assert.equal(isOwnPetWindow({ processName: 'hakimi-pet' }), true);
  assert.equal(isOwnPetWindow({ processName: 'chrome' }), false);
  r = evaluateForeground({ processName: 'electron', title: 'Hakimi 桌宠' }, cfg);
  assert.equal(r.fishy, false);
  assert.equal(r.reason, 'self-pet');
  r = evaluateForeground({ processName: 'electron', title: '哔哩哔哩 - Google Chrome' }, cfg);
  assert.equal(r.fishy, false, '和桌宠聊天绝不能误判成摸鱼');
  r = evaluateForeground({ processName: 'HAKIMI', title: '抖音' }, cfg);
  assert.equal(r.fishy, false);

  // 空窗口样本不误判
  r = evaluateForeground({ processName: '', title: '' }, cfg);
  assert.equal(r.fishy, false);
  r = evaluateForeground({}, cfg);
  assert.equal(r.fishy, false);

  // 严格白名单模式
  const whiteCfg = normalizeStudyGuardConfig({ mode: 'whitelist' }, cfg);
  assert.equal(evaluateForeground(STUDY_WORD, whiteCfg).fishy, false, 'Word 在白名单内');
  assert.equal(evaluateForeground({ processName: 'msedge', title: '知网 CNKI' }, whiteCfg).fishy, false);
  r = evaluateForeground({ processName: 'chrome', title: '哔哩哔哩' }, whiteCfg);
  assert.equal(r.fishy, true, '白名单未命中且无免死词 → 摸鱼');
  assert.equal(r.reason, 'not-whitelisted');
  r = evaluateForeground({ processName: 'chrome', title: '高数教程 第3讲' }, whiteCfg);
  assert.equal(r.fishy, false, '白名单模式同样享受免死词豁免');
  r = evaluateForeground({ processName: 'electron', title: 'Hakimi 桌宠' }, whiteCfg);
  assert.equal(r.fishy, false, '白名单模式也忽略桌宠自身');
  r = evaluateForeground({ processName: '', title: '' }, whiteCfg);
  assert.equal(r.fishy, false, '空窗口不误判');
});

// ---------------------------------------------------------------- 3. 完整闭环状态机

test('闭环：10s 初次炸毛 → 点「我错了这就学」进宽限回 focus → 10s 仍摸鱼二次暴怒 → 切回学习窗口彻底消气', (t) => {
  const env = createEnv(t);
  const { guard, probe, events, petStates, log } = env;
  let clock = env.now();

  // 未开启学习监督：探针不启动，样本被忽略
  assert.equal(guard.getState().status, 'off');
  guard.handleSample(FISH_BILI);
  assert.equal(guard.getState().status, 'off');
  assert.equal(probe.started, 0);

  // 开启监督 → watching + 探针只启动一次
  guard.start();
  guard.start();
  assert.equal(probe.started, 1, '探针只应启动一次（幂等）');
  assert.equal(guard.getState().status, 'watching');

  // t=0 开始持续摸鱼
  guard.handleSample(FISH_BILI);
  assert.equal(guard.getState().status, 'watching');
  assert.ok(guard.getState().currentFish.title.includes('哔哩哔哩'));

  // 连续摸鱼不足 10s：不触发
  clock += 9999;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'watching');
  assert.equal(guard.getState().fishSeconds, 9);
  assert.equal(petStates.length, 0, '未到阈值不得切 hiss');

  // 第 10 秒：初次炸毛 level 1
  clock += 1;
  env.setClock(clock);
  guard.tick();
  let st = guard.getState();
  assert.equal(st.status, 'hissing');
  assert.equal(st.level, 1);
  assert.equal(st.todayFishCount, 1);
  assert.equal(log.showPet, 1, '炸毛时应自动显示并置前桌宠');
  assert.deepEqual(petStates, ['hiss']);
  const hiss1 = env.ofType('hiss');
  assert.equal(hiss1.length, 1);
  assert.equal(hiss1[0].level, 1);
  assert.equal(hiss1[0].hissSound, true);
  assert.ok(hiss1[0].fish.title.includes('哔哩哔哩'));
  assert.equal(hiss1[0].state.status, 'hissing');

  // 炸毛态下继续摸鱼：不重复触发、计数不重复加
  guard.handleSample(FISH_BILI);
  clock += 5000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  assert.equal(guard.getState().todayFishCount, 1);
  assert.equal(env.ofType('hiss').length, 1);

  // 非 hissing 态 apologize 无效
  // （先测：grace/off 下调用返回 not-hissing 在下方验证）

  // 点「我错了这就学」→ grace：暂回 focus、气泡收起（grace 事件）
  const clockBeforeApologize = clock;
  const ap = guard.apologize();
  assert.equal(ap.ok, true);
  assert.equal(ap.recheckSeconds, 10);
  st = guard.getState();
  assert.equal(st.status, 'grace');
  assert.equal(st.graceRemainingSeconds, 10);
  assert.deepEqual(petStates, ['hiss', 'focus']);
  const grace1 = env.ofType('grace');
  assert.equal(grace1.length, 1);
  assert.equal(grace1[0].level, 1);
  assert.equal(grace1[0].recheckSeconds, 10);
  assert.equal(grace1[0].graceDeadline, clockBeforeApologize + 10000);
  // grace 态再次点按钮不重复进入
  const apAgain = guard.apologize();
  assert.equal(apAgain.ok, false);
  assert.equal(apAgain.error, 'not-hissing');

  // 宽限期内仍停留在摸鱼窗口
  clock += 4000;
  env.setClock(clock);
  guard.handleSample(FISH_BILI);
  clock += 5999;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'grace', '宽限期未满不二次炸毛');
  assert.equal(guard.getState().graceRemainingSeconds, 1);

  // 宽限期满（10s）仍在摸鱼 → 立刻 level 2 二次暴怒炸毛
  clock += 1;
  env.setClock(clock);
  guard.tick();
  st = guard.getState();
  assert.equal(st.status, 'hissing');
  assert.equal(st.level, 2);
  assert.equal(st.todayFishCount, 2);
  assert.equal(log.showPet, 2);
  assert.deepEqual(petStates, ['hiss', 'focus', 'hiss']);
  const hissAll = env.ofType('hiss');
  assert.equal(hissAll.length, 2);
  assert.equal(hissAll[1].level, 2, '应触发二次暴怒 level 2');
  assert.equal(hissAll[1].state.level, 2);

  // 二次暴怒后仍需点「我错了这就学」并继续复查
  const ap2 = guard.apologize();
  assert.equal(ap2.ok, true);
  assert.deepEqual(petStates, ['hiss', 'focus', 'hiss', 'focus']);
  assert.equal(env.ofType('grace').length, 2);

  // 宽限期内用户切回非摸鱼学习窗口（Word）
  clock += 3000;
  env.setClock(clock);
  guard.handleSample(STUDY_WORD);
  clock += 7000;
  env.setClock(clock);
  guard.tick();
  st = guard.getState();
  assert.equal(st.status, 'watching', '切回非摸鱼窗口宽限期满应彻底消气');
  assert.equal(st.level, 0);
  assert.equal(st.currentFish, null);
  assert.equal(env.ofType('calm').length, 1);
  assert.equal(petStates[petStates.length - 1], 'focus', '彻底消气后保持学习专注态');
  assert.equal(st.todayFishCount, 2);

  // 彻底消气后再摸鱼 → 重新从 level 1 开始计时
  clock += 1000;
  env.setClock(clock);
  guard.handleSample(FISH_BILI);
  clock += 9000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'watching');
  clock += 1000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  assert.equal(guard.getState().level, 1);
  assert.equal(guard.getState().todayFishCount, 3);
});

test('连续摸鱼计时：中途切到非摸鱼窗口立即清零，重新累计需重新满 10s', (t) => {
  const env = createEnv(t);
  const { guard } = env;
  let clock = env.now();
  guard.start();

  guard.handleSample(FISH_BILI);
  clock += 6000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().fishSeconds, 6);

  // 切走 → 清零
  clock += 1000;
  env.setClock(clock);
  guard.handleSample(STUDY_WORD);
  assert.equal(guard.getState().fishSeconds, 0);
  assert.equal(guard.getState().currentFish, null);

  // 再次摸鱼重新计时
  clock += 1000;
  env.setClock(clock);
  guard.handleSample(FISH_BILI);
  clock += 8000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'watching', '累计 8s 尚未触发');
  clock += 2000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  assert.equal(guard.getState().level, 1);
});

test('免死词与自定义配置实时生效：含学习免死词不炸毛；hissSound=false 时事件不响铃', (t) => {
  const env = createEnv(t);
  const { guard } = env;
  let clock = env.now();
  guard.setConfig({ hissSound: false, triggerSeconds: 4 });
  guard.start();

  // 黑名单窗口但标题含免死词：持续 20s 也不炸毛
  const exemptSample = { processName: 'chrome', title: '哔哩哔哩 考研高数教程 第3讲' };
  guard.handleSample(exemptSample);
  clock += 20000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'watching');
  assert.equal(env.ofType('hiss').length, 0);

  // 换真正摸鱼窗口，4s 后炸毛且 hissSound=false
  guard.handleSample({ processName: 'chrome', title: '抖音 - 记录美好生活' });
  clock += 4000;
  env.setClock(clock);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  const hiss = env.ofType('hiss')[0];
  assert.equal(hiss.hissSound, false, '关闭提示音后事件应携带 hissSound:false');
});

// ---------------------------------------------------------------- 4. 学习监督开关联动 / 停探针

test('学习监督开关联动：syncStudyMode 开启即切 focus 并巡逻，关闭立即停探针收起气泡回 idle 侧', (t) => {
  let studyMode = false;
  const env = createEnv(t, { getStudyMode: () => studyMode });
  const { guard, probe, events, petStates } = env;

  // 初始学习监督关闭：不启动探针
  guard.syncStudyMode();
  assert.equal(guard.getState().active, false);
  assert.equal(probe.started, 0);
  assert.equal(probe.stopped, 0);

  // 打开学习监督
  studyMode = true;
  const on = guard.syncStudyMode();
  assert.equal(on.studyMode, true);
  assert.equal(guard.getState().active, true);
  assert.equal(guard.getState().status, 'watching');
  assert.equal(probe.started, 1);
  assert.equal(probe.running, true);

  // 抓到摸鱼 → 炸毛
  guard.handleSample(FISH_BILI);
  env.advance(10000);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  assert.deepEqual(petStates, ['hiss']);

  // 关闭学习监督：立即停探针、状态 off、发 off 事件（渲染层收起气泡）
  studyMode = false;
  const off = guard.syncStudyMode();
  assert.equal(off.studyMode, false);
  assert.equal(guard.getState().active, false);
  assert.equal(guard.getState().status, 'off');
  assert.equal(guard.getState().level, 0);
  assert.equal(probe.running, false);
  assert.equal(probe.stopped, 1);
  assert.equal(probe.started, 1, '关闭后不得再启动探针');
  const offEvents = events.filter((e) => e.type === 'off');
  assert.equal(offEvents.length, 1);
  assert.equal(offEvents[0].state.status, 'off');

  // 关闭期间样本被忽略
  guard.handleSample(FISH_BILI);
  env.advance(20000);
  guard.tick();
  assert.equal(guard.getState().status, 'off');

  // 再次开启复用同一常驻探针（只 start 一次，不新建）
  studyMode = true;
  guard.syncStudyMode();
  assert.equal(probe.started, 2);
  assert.equal(guard.getState().status, 'watching');

  // dispose 清理探针与定时器
  guard.dispose();
  assert.equal(probe.running, false);
  assert.equal(guard.getState().active, false);
});

// ---------------------------------------------------------------- 5. IPC 与事件摘要

test('IPC：study-guard:get-state / apologize 仅限桌宠主窗口主 frame；dispose 注销通道', async (t) => {
  const dataDir = tmpDir(t);
  const handlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  const mainFrame = { id: 'main' };
  const wc = { isDestroyed: () => false, mainFrame };
  const win = { isDestroyed: () => false, webContents: wc };
  const env = createEnv(t, { dataDir, ipcMain, getWindow: () => win });
  const { guard } = env;
  try {
    assert.ok(handlers.has(STUDY_GUARD_IPC_CHANNELS.getState));
    assert.ok(handlers.has(STUDY_GUARD_IPC_CHANNELS.apologize));

    const authEvent = { sender: wc, senderFrame: mainFrame };
    const bad1 = await handlers.get(STUDY_GUARD_IPC_CHANNELS.getState)({ sender: {}, senderFrame: {} });
    assert.equal(bad1.ok, false);
    assert.equal(bad1.error, 'unauthorized');
    const bad2 = await handlers.get(STUDY_GUARD_IPC_CHANNELS.apologize)({ sender: {}, senderFrame: {} });
    assert.equal(bad2.ok, false);
    assert.equal(bad2.error, 'unauthorized');
    const subFrame = await handlers.get(STUDY_GUARD_IPC_CHANNELS.getState)({
      sender: wc,
      senderFrame: { id: 'child-frame' },
    });
    assert.equal(subFrame.ok, false, '子 frame 请求必须拒绝');

    const st = await handlers.get(STUDY_GUARD_IPC_CHANNELS.getState)(authEvent);
    assert.equal(st.ok, true);
    assert.equal(st.status, 'off');
    assert.equal(st.config.mode, 'blacklist');

    // 非 hissing 时点击认错 → not-hissing
    const notYet = await handlers.get(STUDY_GUARD_IPC_CHANNELS.apologize)(authEvent);
    assert.equal(notYet.ok, false);
    assert.equal(notYet.error, 'not-hissing');

    // 进入炸毛后通过 IPC 认错 → grace
    guard.start();
    guard.handleSample(FISH_BILI);
    env.advance(10000);
    guard.tick();
    assert.equal(guard.getState().status, 'hissing');
    const ack = await handlers.get(STUDY_GUARD_IPC_CHANNELS.apologize)(authEvent);
    assert.equal(ack.ok, true);
    assert.equal(ack.state.status, 'grace');
    assert.equal(ack.recheckSeconds, 10);
  } finally {
    guard.dispose();
  }
  assert.equal(handlers.size, 0, 'dispose 应注销全部防摸鱼 IPC');
});

test('事件摘要统计：今日抓摸鱼次数随跨天重置，totalFishCount 保留', (t) => {
  const startAt = new Date(2026, 11, 15, 23, 58, 0).getTime();
  const env = createEnv(t, { startAt });
  const { guard } = env;
  guard.start();
  guard.handleSample(FISH_BILI);
  env.advance(10000);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  assert.equal(guard.getTodayFishCount(), 1);

  // 跨天（第二天 00:00 之后）再抓一次 → 今日计数重置为 1，总数 2
  env.setClock(new Date(2026, 11, 16, 0, 0, 5).getTime());
  assert.equal(guard.apologize().ok, true);
  env.advance(11000);
  guard.tick();
  assert.equal(guard.getState().status, 'hissing');
  assert.equal(guard.getState().level, 2);
  assert.equal(guard.getState().todayFishCount, 1);
  assert.equal(guard.getState().totalFishCount, 2);
});
