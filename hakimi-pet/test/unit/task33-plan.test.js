'use strict';

/**
 * Task 3.3 模块 A 单测：学习计划引擎 + 自然语言解析 + 三段式反馈
 * 全部使用 os.tmpdir() 临时目录与注入假时钟/假定时器，不污染真实 data/，不启动 Electron。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createStudyPlan,
  STUDY_PLAN_FILENAME,
  STUDY_PLAN_IPC_CHANNELS,
  parseStudyPlanText,
  parseCompletionText,
  parseDelayText,
  extractDeadline,
} = require('../../src/main/study-plan.js');
const { createMemoryStore } = require('../../src/main/memory-store.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task33-plan-'));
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

function createEnv(t, overrides) {
  const opts = overrides || {};
  const dataDir = opts.dataDir || tmpDir(t);
  let clock = makeTime(2026, 12, 15, 10, 0, 0);
  const petStates = [];
  const studyModes = [];
  const events = [];
  let fishCount = opts.fishCount || 0;
  const memoryStore = opts.memoryStore || createMemoryStore({ dataDir });
  const engine = createStudyPlan({
    dataDir,
    now: () => clock,
    setInterval: () => 1,
    clearInterval: () => {},
    setPetState: (s) => petStates.push(s),
    setStudyMode: (on) => studyModes.push(!!on),
    memoryStore,
    getTodayFishCount: () => fishCount,
    onEvent: (p) => events.push(p),
  });
  return {
    dataDir,
    engine,
    memoryStore,
    petStates,
    studyModes,
    events,
    get now() {
      return clock;
    },
    setNow(ms) {
      clock = ms;
    },
    advance(ms) {
      clock += ms;
    },
    setFish(n) {
      fishCount = n;
    },
  };
}

// ---------------------------------------------------------------- 自然语言解析

test('自然语言解析：例句多任务拆解（3点/5点/14:30/18点）与标题截取', () => {
  const base = makeTime(2026, 12, 15, 10, 0, 0);
  const p1 = parseStudyPlanText('开启学习模式，3点前学完高数，5点前背完单词', base);
  assert.equal(p1.tasks.length, 2);
  assert.equal(p1.tasks[0].title, '高数');
  assert.equal(p1.tasks[1].title, '单词');
  assert.equal(p1.tasks[0].deadlineAt, makeTime(2026, 12, 15, 15, 0, 0));
  assert.equal(p1.tasks[1].deadlineAt, makeTime(2026, 12, 15, 17, 0, 0));

  const p2 = parseStudyPlanText('今天计划：14:30 前做完一套英语卷子，18点前整理笔记', base);
  assert.equal(p2.tasks.length, 2);
  assert.equal(p2.tasks[0].title, '一套英语卷子');
  assert.equal(p2.tasks[0].deadlineAt, makeTime(2026, 12, 15, 14, 30, 0));
  assert.equal(p2.tasks[1].title, '整理笔记');
  assert.equal(p2.tasks[1].deadlineAt, makeTime(2026, 12, 15, 18, 0, 0));

  const p3 = parseStudyPlanText('半小时内看完一章算法', base);
  assert.equal(p3.tasks.length, 1);
  assert.equal(p3.tasks[0].title, '一章算法');
  assert.equal(p3.tasks[0].deadlineAt, base + 30 * 60000);

  const p4 = parseStudyPlanText('晚上11点前写完论文', base);
  assert.equal(p4.tasks[0].deadlineAt, makeTime(2026, 12, 15, 23, 0, 0));

  // 时间点已过：默认顺延今天下午或次日合理时间
  const late = makeTime(2026, 12, 15, 16, 0, 0);
  const p5 = parseStudyPlanText('3点前学完高数', late);
  assert.equal(p5.tasks[0].deadlineAt, makeTime(2026, 12, 16, 15, 0, 0), '下午3点已过应顺延到次日15:00');

  // 非学习/无时间语句不误判
  assert.equal(parseStudyPlanText('今天天气不错', base), null);
  assert.equal(parseStudyPlanText('10秒后提醒我喝水', base), null);
});

test('自然语言解析：半小时/中文小时/上午下午换算', () => {
  const base = makeTime(2026, 12, 15, 9, 0, 0);
  assert.equal(extractDeadline('1小时内整理错题', base).deadlineAt, base + 60 * 60000);
  assert.equal(extractDeadline('上午10点前背单词', base).deadlineAt, makeTime(2026, 12, 15, 10, 0, 0));
  assert.equal(extractDeadline('下午2点半前做完卷子', base).deadlineAt, makeTime(2026, 12, 15, 14, 30, 0));
  assert.equal(parseStudyPlanText('10秒后提醒我喝水', base), null);
});

// ---------------------------------------------------------------- 创建与联动

test('建计划：落盘 data/study-plan.json、自动开启学习监督并切 focus、重启恢复', (t) => {
  const env = createEnv(t);
  const res = env.engine.handleMessage('开启学习模式，3点前学完高数，5点前背完单词');
  assert.equal(res.handled, true);
  assert.equal(res.action, 'create');
  assert.equal(res.tasks.length, 2);
  assert.equal(env.engine.getState().active, true);
  assert.equal(env.engine.getState().tasks.length, 2);
  assert.deepEqual(env.studyModes, [true], '建计划应自动调用 setStudyMode(true)');
  assert.ok(env.petStates.includes('focus'), '建计划应切 focus 态');
  assert.ok(env.events.some((e) => e.type === 'created'));

  const file = path.join(env.dataDir, STUDY_PLAN_FILENAME);
  assert.ok(fs.existsSync(file), '应生成 study-plan.json');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.active, true);
  assert.equal(disk.overdueMinutes, 15);
  assert.equal(disk.tasks.length, 2);
  assert.ok(!fs.existsSync(path.join(env.dataDir, 'default-settings.json')), '不得污染默认配置');

  // 重启恢复
  const env2 = createEnv(t, { dataDir: env.dataDir });
  const restored = env2.engine.getState();
  assert.equal(restored.active, true);
  assert.equal(restored.tasks.length, 2);
  assert.equal(restored.tasks[0].title, '高数');
  assert.equal(restored.tasks[1].deadlineAt, makeTime(2026, 12, 15, 17, 0, 0));
});

// ---------------------------------------------------------------- 打卡 / 延期

test('口语打卡完成：标题匹配 / 序号匹配；全部完成自动 praise、关闭学习监督并写入短期记忆栏', (t) => {
  const env = createEnv(t, { fishCount: 3 });
  env.engine.handleMessage('开启学习模式，3点前学完高数，5点前背完单词', env.now);
  env.petStates.length = 0;

  const r1 = env.engine.handleMessage('高数学完了', env.now);
  assert.equal(r1.handled, true);
  assert.equal(r1.action, 'complete');
  assert.equal(r1.task.title, '高数');
  assert.equal(r1.onTime, true);
  assert.equal(env.engine.getState().tasks[0].status, 'done');
  assert.deepEqual(env.petStates, ['praise'], '按时完成应切 praise 态');
  assert.ok(env.events.some((e) => e.type === 'praise' && e.task.title === '高数'));
  assert.equal(env.engine.getState().active, true, '仍有任务未完成，计划保持进行中');

  const r2 = env.engine.handleMessage('背完单词了', env.now);
  assert.equal(r2.action, 'complete');
  assert.equal(r2.allDone, true);
  assert.equal(env.engine.getState().active, false);
  assert.deepEqual(env.studyModes, [true, false], '全部完成后应自动关闭学习监督');
  assert.ok(env.petStates.includes('praise'));

  const memory = env.memoryStore.getMemory();
  assert.ok(memory.recentStudyLogs.length >= 1, '短期记忆栏应追加完成摘要');
  const logText = memory.recentStudyLogs[memory.recentStudyLogs.length - 1].text;
  assert.ok(logText.includes('高数') && logText.includes('单词'), '摘要应包含完成任务');
  assert.ok(logText.includes('3 次'), '摘要应包含今日抓摸鱼次数');
  assert.ok(env.events.some((e) => e.type === 'plan-complete'));

  // 序号打卡：新计划第一项
  env.engine.handleMessage('今天计划：14:30前做完一套英语卷子，18点前整理笔记', env.now);
  const r3 = env.engine.handleMessage('第一项完成了', env.now);
  assert.equal(r3.action, 'complete');
  assert.equal(r3.task.title, '一套英语卷子');
});

test('口语商量延期：相对延迟20分钟 / 推迟到6点；重置 reminded/overdue 回 pending', (t) => {
  const env = createEnv(t);
  env.engine.handleMessage('开启学习模式，3点前学完高数，5点前背完单词', env.now);

  // 到点提醒后延期
  env.setNow(makeTime(2026, 12, 15, 15, 0, 0));
  env.engine.tick(env.now);
  assert.equal(env.engine.getState().tasks[0].status, 'reminded');
  const d1 = env.engine.handleMessage('高数再给我延迟20分钟', env.now);
  assert.equal(d1.handled, true);
  assert.equal(d1.action, 'delay');
  assert.equal(d1.task.status, 'pending');
  assert.equal(d1.task.remindedAt, undefined);
  assert.equal(d1.deadlineAt, makeTime(2026, 12, 15, 15, 20, 0), '3点已到点，应从现在+20分钟');
  assert.equal(env.engine.getState().tasks[0].status, 'pending');

  // 超时后绝对延期到6点
  env.setNow(makeTime(2026, 12, 15, 16, 0, 0));
  env.engine.tick(env.now);
  assert.equal(env.engine.getState().tasks[0].status, 'overdue');
  const d2 = env.engine.handleMessage('单词推迟到6点', env.now);
  assert.equal(d2.action, 'delay');
  assert.equal(d2.task.title, '单词');
  assert.equal(d2.task.status, 'pending');
  assert.equal(d2.task.overdueAt, undefined);
  assert.equal(d2.deadlineAt, makeTime(2026, 12, 15, 18, 0, 0));

  // 未命中完成/延期且不含时间计划的普通聊天 → null 交给后续聊天
  assert.equal(env.engine.handleMessage('今天心情不错', env.now), null);
});

// ---------------------------------------------------------------- 三段式状态机

test('三段式反馈：按时完成 praise / 到点未汇报 remind / 超时仍未完成 hiss（不重复触发、不自动消失）', (t) => {
  const env = createEnv(t);
  env.engine.handleMessage('今天计划：14:30前做完一套英语卷子', env.now);
  const taskId = env.engine.getState().tasks[0].id;

  // 到点前不打扰
  env.setNow(makeTime(2026, 12, 15, 14, 29, 0));
  env.engine.tick(env.now);
  assert.equal(env.engine.getState().tasks[0].status, 'pending');
  assert.equal(env.petStates.filter((s) => s === 'remind').length, 0);

  // 到点 → remind
  env.setNow(makeTime(2026, 12, 15, 14, 30, 0));
  env.petStates.length = 0;
  env.events.length = 0;
  env.engine.tick(env.now);
  assert.equal(env.engine.getState().tasks[0].status, 'reminded');
  assert.ok(env.engine.getState().tasks[0].remindedAt);
  assert.deepEqual(env.petStates, ['remind']);
  const remind = env.events.find((e) => e.type === 'remind');
  assert.ok(remind && remind.tasks[0].title === '一套英语卷子');
  assert.ok(env.engine.handleAction({ action: 'delay', id: taskId, minutes: 15 }).ok, '清单操作延期应成功');

  // 重新建一个任务验证超时 hiss
  const env2 = createEnv(t);
  env2.engine.handleMessage('今天计划：14:30前做完一套英语卷子', env2.now);
  env2.setNow(makeTime(2026, 12, 15, 14, 30, 0));
  env2.engine.tick(env2.now);
  // 宽限 15 分钟未到
  env2.setNow(makeTime(2026, 12, 15, 14, 44, 59));
  env2.petStates.length = 0;
  env2.engine.tick(env2.now);
  assert.equal(env2.engine.getState().tasks[0].status, 'reminded');
  // 超过 deadline + 15min → overdue + hiss
  env2.setNow(makeTime(2026, 12, 15, 14, 45, 1));
  env2.engine.tick(env2.now);
  assert.equal(env2.engine.getState().tasks[0].status, 'overdue');
  assert.ok(env2.engine.getState().tasks[0].overdueAt);
  assert.ok(env2.petStates.includes('hiss'));
  assert.equal(env2.events.filter((e) => e.type === 'hiss').length, 1);
  // 再次 tick 不重复炸毛，任务保持 overdue（不自动消失）
  env2.setNow(makeTime(2026, 12, 15, 15, 30, 0));
  env2.engine.tick(env2.now);
  assert.equal(env2.engine.getState().tasks[0].status, 'overdue');
  assert.equal(env2.events.filter((e) => e.type === 'hiss').length, 1);

  // 超时后完成：仍可打卡，但 onTime=false，仍切 praise
  env2.petStates.length = 0;
  const lateDone = env2.engine.handleAction({ action: 'complete', id: env2.engine.getState().tasks[0].id });
  assert.equal(lateDone.ok, true);
  assert.equal(lateDone.onTime, false);
  assert.equal(env2.engine.getState().tasks[0].status, 'done');
  assert.ok(env2.petStates.includes('praise'));

  // 宽限分钟配置：夹紧 1~120 并持久化
  const saved = env2.engine.setOverdueMinutes(5);
  assert.equal(saved.ok, true);
  assert.equal(saved.overdueMinutes, 5);
  const disk = JSON.parse(fs.readFileSync(path.join(env2.dataDir, STUDY_PLAN_FILENAME), 'utf8'));
  assert.equal(disk.overdueMinutes, 5);
  assert.equal(env2.engine.setOverdueMinutes(999).overdueMinutes, 120);
  assert.equal(env2.engine.setOverdueMinutes(0).overdueMinutes, 1);
});

test('清空今日计划与场景操作：clear 关闭监督；监听 15 秒默认间隔可通过注入覆盖', (t) => {
  const env = createEnv(t);
  env.engine.handleMessage('开启学习模式，3点前学完高数', env.now);
  assert.equal(env.engine.getState().active, true);
  const cleared = env.engine.handleAction({ action: 'clear' });
  assert.equal(cleared.ok, true);
  assert.equal(env.engine.getState().tasks.length, 0);
  assert.equal(env.engine.getState().active, false);
  assert.deepEqual(env.studyModes, [true, false]);
  // 无效操作 / 找不到任务
  assert.equal(env.engine.handleAction({ action: 'complete', id: 'missing' }).ok, false);
  assert.equal(env.engine.handleAction({ action: 'oops' }).ok, false);
});

test('学习计划 IPC：仅授权主窗可读取/操作', async (t) => {
  const dataDir = tmpDir(t);
  const registered = new Map();
  const ipcMain = {
    handle: (ch, fn) => registered.set(ch, fn),
    removeHandler: (ch) => registered.delete(ch),
  };
  const mainFrame = { id: 'main' };
  const wc = { mainFrame, isDestroyed: () => false };
  const win = { webContents: wc, isDestroyed: () => false };
  const engine = createStudyPlan({
    dataDir,
    ipcMain,
    getWindow: () => win,
    now: () => makeTime(2026, 12, 15, 10, 0, 0),
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const auth = { sender: wc, senderFrame: mainFrame };
  assert.ok(registered.has(STUDY_PLAN_IPC_CHANNELS.getState));
  assert.ok(registered.has(STUDY_PLAN_IPC_CHANNELS.action));
  const bad = await registered.get(STUDY_PLAN_IPC_CHANNELS.getState)({ sender: {}, senderFrame: {} });
  assert.equal(bad.error, 'unauthorized');
  const created = await registered.get(STUDY_PLAN_IPC_CHANNELS.action)(auth, { action: 'complete', id: 'x' });
  assert.equal(created.ok, false);
  const st = await registered.get(STUDY_PLAN_IPC_CHANNELS.getState)(auth);
  assert.equal(st.ok, true);
  assert.equal(st.overdueMinutes, 15);
  engine.dispose();
  assert.equal(registered.size, 0);
});
