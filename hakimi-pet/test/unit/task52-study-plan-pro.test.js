'use strict';

/**
 * Task 5.2 模块 A 单测：学习计划进化 + 成就档案
 * 覆盖：无截止时间任务不触发闹钟/哈气、手动增改删、多步撤销（清空/AI 导入回退/上限 15）、
 *       文本与文件 AI 抽取、未来预约（周一「后天下午英语pre」→ 周三 0 接口费并入）、
 *       记忆库 AI 扫描、成就档案自动归档/统计/单删/清空/持久化。
 * 全程 os.tmpdir() + 假时钟 + 假 AI，不污染真实 data/，不启动 Electron。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createStudyPlan,
  MAX_UNDO_STEPS,
  parseFutureScheduleText,
  parseAiPlanContent,
  dateKey,
} = require('../../src/main/study-plan.js');
const { createStudyArchive, computeOutcome } = require('../../src/main/study-archive.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task52-plan-'));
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

function createFakeAi(handler) {
  const calls = [];
  const client = {
    calls,
    async sendChatMessage(input) {
      calls.push(input);
      if (typeof handler === 'function') return handler(input, calls.length);
      return { ok: true, content: '[]' };
    },
  };
  return client;
}

function createEnv(t, overrides) {
  const opts = overrides || {};
  const dataDir = opts.dataDir || tmpDir(t);
  let clock = typeof opts.startAt === 'number' ? opts.startAt : makeTime(2026, 12, 15, 10, 0, 0);
  const petStates = [];
  const studyModes = [];
  const events = [];
  const engine = createStudyPlan({
    dataDir,
    now: () => clock,
    setInterval: () => 1,
    clearInterval: () => {},
    setPetState: (s) => petStates.push(s),
    setStudyMode: (on) => studyModes.push(!!on),
    onEvent: (p) => events.push(p),
    memoryStore: opts.memoryStore || null,
  });
  return {
    dataDir,
    engine,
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
    dispose() {
      engine.dispose();
    },
  };
}

// ---------------------------------------------------------------- 1. 无截止时间任务

test('无截止时间任务：deadlineAt=null 不触发到点提醒/超时/哈气，只作为今日待办打卡项', (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;
  const added = env.engine.addTask({ title: '背单词', deadlineAt: null }, t0);
  assert.equal(added.ok, true);
  assert.equal(added.task.deadlineAt, null);
  assert.equal(added.task.status, 'pending');
  assert.equal(env.studyModes.length, 0, '无时间任务不应开启学习监督');

  let state = env.engine.getState();
  assert.equal(state.counts.pending, 1);
  assert.equal(state.counts.untimed, 1);
  assert.equal(state.nextDeadlineAt, null);

  // 过去 3 小时反复 tick：不提醒、不哈气、不切态
  env.advance(3 * 3600 * 1000);
  env.engine.tick();
  env.engine.tick();
  assert.deepEqual(env.petStates, [], '无时间任务 tick 不应触发任何宠物状态');
  state = env.engine.getState();
  assert.equal(state.tasks[0].status, 'pending');
  assert.equal(state.tasks[0].remindedAt, undefined);
  assert.equal(state.tasks[0].overdueAt, undefined);

  // 打卡完成 → 归档为 untimed
  const done = env.engine.handleAction({ action: 'complete', id: added.task.id });
  assert.equal(done.ok, true);
  assert.equal(done.archived, true);
  const summary = env.engine.getArchiveSummary();
  assert.equal(summary.totalCompleted, 1);
  assert.equal(summary.untimedCount, 1);
  assert.equal(summary.onTimeRate, 0, '全部为无定时任务时按时率按 0 计');
  assert.equal(summary.records[0].outcome, 'untimed');

  // 有截止时间的任务仍正常触发 remind / hiss
  const timed = env.engine.addTask({ title: '写作业', deadlineAt: '11:00' }, env.now);
  assert.equal(timed.ok, true);
  env.setNow(makeTime(2026, 12, 15, 11, 1, 0));
  env.engine.tick();
  assert.ok(env.petStates.includes('remind'), '有截止时间任务到点应触发 remind');
  env.setNow(makeTime(2026, 12, 15, 11, 20, 0));
  env.engine.tick();
  assert.ok(env.petStates.includes('hiss'), '有截止时间任务超时应触发 hiss');
  env.dispose();
});

// ---------------------------------------------------------------- 2. 手动增改删

test('手动增改删：addTask/updateTask/removeTask 校验与 deadlineAt 可清空为 null', (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;

  assert.equal(env.engine.addTask({ title: '   ' }, t0).ok, false);
  assert.equal(env.engine.addTask({ title: 'x', deadlineAt: '25:99' }, t0).error, 'invalid-deadline');

  const a = env.engine.addTask({ title: '高数', deadlineAt: '15:00' }, t0);
  assert.equal(a.ok, true);
  assert.equal(a.task.deadlineAt, makeTime(2026, 12, 15, 15, 0, 0));
  const b = env.engine.addTask({ title: '背单词' }, t0);
  assert.equal(b.ok, true);
  assert.equal(b.task.deadlineAt, null);

  // 修改标题与截止时间
  const upd = env.engine.updateTask(a.task.id, { title: '高数作业', deadlineAt: '16:30' }, t0);
  assert.equal(upd.ok, true);
  assert.equal(upd.task.title, '高数作业');
  assert.equal(upd.task.deadlineAt, makeTime(2026, 12, 15, 16, 30, 0));

  // 清空截止时间为 null
  const cleared = env.engine.updateTask(a.task.id, { deadlineAt: null }, t0);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.task.deadlineAt, null);
  assert.equal(cleared.task.status, 'pending');

  // 非法标题/不存在的 id
  assert.equal(env.engine.updateTask(a.task.id, { title: '' }, t0).error, 'invalid-title');
  assert.equal(env.engine.updateTask('no-such-id', { title: 'x' }, t0).error, 'task-not-found');

  // 删除
  const removed = env.engine.removeTask(b.task.id, t0);
  assert.equal(removed.ok, true);
  assert.equal(env.engine.getState().tasks.length, 1);
  assert.equal(env.engine.removeTask(b.task.id, t0).error, 'task-not-found');

  // 通过 handleAction 走同一套动作
  const viaAction = env.engine.handleAction({ action: 'add-task', title: '英语', deadlineAt: null });
  assert.equal(viaAction.ok, true);
  assert.equal(env.engine.handleAction({ action: 'update-task', id: viaAction.task.id, title: '英语阅读' }).task.title, '英语阅读');
  assert.equal(env.engine.handleAction({ action: 'remove-task', id: viaAction.task.id }).ok, true);
  env.dispose();
});

// ---------------------------------------------------------------- 3. 多步撤销栈

test('多步撤销栈：清空/AI 导入/手动增改均可回退，且上限为 15 步', async (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;
  const engine = env.engine;
  assert.equal(engine.canUndo(), false);
  assert.equal(engine.getUndoDepth(), 0);
  assert.equal(engine.undo(t0).error, 'nothing-to-undo');

  // 初始 2 项
  engine.addTask({ title: '高数', deadlineAt: '15:00' }, t0);
  engine.addTask({ title: '背单词', deadlineAt: null }, t0);
  assert.equal(engine.getUndoDepth(), 2);

  // 清空 → 撤销恢复
  const cleared = engine.handleAction({ action: 'clear' });
  assert.equal(cleared.ok, true);
  assert.equal(engine.getState().tasks.length, 0);
  const undoneClear = engine.undo();
  assert.equal(undoneClear.ok, true);
  assert.equal(engine.getState().tasks.length, 2, '撤销清空应恢复原任务');
  assert.deepEqual(engine.getState().tasks.map((t) => t.title), ['高数', '背单词']);

  // AI 导入 → 撤销回退
  const ai = createFakeAi(() => ({
    ok: true,
    content: JSON.stringify([
      { title: '线代复习', time: '20:00' },
      { title: '背作文' },
    ]),
  }));
  const imp = await engine.extractPlanFromText('今天要复习线代和背作文', { aiClient: ai, now: t0 });
  assert.equal(imp.ok, true);
  assert.equal(imp.added, 2);
  assert.equal(engine.getState().tasks.length, 4);
  const undoneImport = engine.undo();
  assert.equal(undoneImport.ok, true);
  assert.equal(engine.getState().tasks.length, 2, '撤销 AI 导入应回到导入前');
  assert.deepEqual(engine.getState().tasks.map((t) => t.title), ['高数', '背单词']);

  // 手动改标题 → 撤销
  const id = engine.getState().tasks[0].id;
  engine.updateTask(id, { title: '高数第二章' });
  assert.equal(engine.getState().tasks[0].title, '高数第二章');
  engine.undo();
  assert.equal(engine.getState().tasks[0].title, '高数');

  // 上限 15 步：从干净状态连续添加 20 次
  const env2 = createEnv(t, {});
  const e2 = env2.engine;
  for (let i = 0; i < 20; i += 1) e2.addTask({ title: `任务${i}`, deadlineAt: null }, env2.now);
  assert.equal(e2.getUndoDepth(), MAX_UNDO_STEPS);
  assert.equal(e2.getState().undoDepth, 15);
  let undone = 0;
  for (let i = 0; i < 15; i += 1) {
    const r = e2.undo();
    if (r.ok) undone += 1;
  }
  assert.equal(undone, 15);
  assert.equal(e2.getState().tasks.length, 5, '20 次添加最多回退 15 步，剩 5 项');
  assert.equal(e2.undo().ok, false, '栈空后继续撤销返回失败');
  assert.equal(e2.getState().canUndo, false);
  env.dispose();
  env2.dispose();
});

// ---------------------------------------------------------------- 4. 文本 AI 抽取

test('文本 AI 抽取：成功追加任务（有/无时间）、解析失败/AI 失败/未配置均友好报错且不破坏原计划', async (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;
  const engine = env.engine;
  engine.addTask({ title: '原任务', deadlineAt: '12:00' }, t0);

  // 未配置 AI
  const noAi = await engine.extractPlanFromText('复习高数', { now: t0 });
  assert.equal(noAi.ok, false);
  assert.equal(noAi.error, 'ai-unavailable');
  assert.equal(engine.getState().tasks.length, 1);

  // 空文本
  const empty = await engine.extractPlanFromText('   ', { aiClient: createFakeAi(), now: t0 });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty-text');

  // 成功（带 Markdown 围栏）
  const aiOk = createFakeAi(() => ({
    ok: true,
    content: '```json\n[{"title":"背单词","time":"20:00"},{"title":"复习高数"}]\n```',
  }));
  const ok = await engine.extractPlanFromText('今晚八点背单词，另外复习高数', { aiClient: aiOk, now: t0 });
  assert.equal(ok.ok, true);
  assert.equal(ok.action, 'extract-text');
  assert.equal(ok.added, 2);
  assert.equal(ok.tasks[0].deadlineAt, makeTime(2026, 12, 15, 20, 0, 0));
  assert.equal(ok.tasks[1].deadlineAt, null);
  assert.equal(ok.tasks[0].source, 'ai');
  assert.ok(ok.reply.includes('2 项'));
  assert.equal(aiOk.calls.length, 1);
  assert.equal(aiOk.calls[0].stream, false);
  assert.equal(engine.getState().tasks.length, 3);

  // AI 返回非 JSON → no-tasks，原计划不变
  const aiGarbage = createFakeAi(() => ({ ok: true, content: '好的，我帮你整理一下：好好复习' }));
  const before = engine.getState().tasks.map((t) => t.title);
  const garbage = await engine.extractPlanFromText('随便写点', { aiClient: aiGarbage, now: t0 });
  assert.equal(garbage.ok, false);
  assert.equal(garbage.error, 'no-tasks');
  assert.ok(/原计划保持不变/.test(garbage.message));
  assert.deepEqual(engine.getState().tasks.map((t) => t.title), before);

  // AI 返回空数组
  const aiEmpty = createFakeAi(() => ({ ok: true, content: '[]' }));
  const emptyRes = await engine.extractPlanFromText('嗯', { aiClient: aiEmpty, now: t0 });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.error, 'no-tasks');

  // AI 返回 ok:false / 抛异常
  const aiFail = createFakeAi(() => ({ ok: false, error: 'boom' }));
  const failRes = await engine.extractPlanFromText('复习', { aiClient: aiFail, now: t0 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, 'ai-error');
  assert.ok(/原计划保持不变/.test(failRes.message));

  const aiThrow = {
    async sendChatMessage() {
      throw new Error('network down');
    },
  };
  const throwRes = await engine.extractPlanFromText('复习', { aiClient: aiThrow, now: t0 });
  assert.equal(throwRes.ok, false);
  assert.equal(throwRes.error, 'ai-error');
  assert.deepEqual(engine.getState().tasks.map((t) => t.title), before);

  // parseAiPlanContent 兼容 {tasks:[...]}
  const parsed = parseAiPlanContent('{"tasks":[{"title":"A","time":null}]}', t0);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].deadlineAt, null);
  env.dispose();
});

// ---------------------------------------------------------------- 5. 文件 AI 抽取

test('文件 AI 抽取：.txt/.md 读取后喂给 AI，非法类型/缺失文件/空文件友好报错', async (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;
  const engine = env.engine;

  const txtPath = path.join(env.dataDir, 'notes.txt');
  fs.writeFileSync(txtPath, '今日待办：\n1. 晚上7点背单词\n2. 复习线代', 'utf8');
  const mdPath = path.join(env.dataDir, 'plan.md');
  fs.writeFileSync(mdPath, '# 计划\n- 写实验报告', 'utf8');

  let captured = null;
  const ai = createFakeAi((input) => {
    captured = input.text;
    return { ok: true, content: '[{"title":"背单词","time":"19:00"},{"title":"复习线代"}]' };
  });
  const res = await engine.extractPlanFromFile(txtPath, { aiClient: ai, now: t0 });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'extract-file');
  assert.equal(res.fileName, 'notes.txt');
  assert.equal(res.added, 2);
  assert.ok(captured.includes('背单词') && captured.includes('复习线代'), 'AI 应收到文件文本');

  const mdRes = await engine.extractPlanFromFile(mdPath, {
    aiClient: createFakeAi(() => ({ ok: true, content: '[{"title":"写实验报告"}]' })),
    now: t0,
  });
  assert.equal(mdRes.ok, true);
  assert.equal(mdRes.added, 1);

  const badExt = path.join(env.dataDir, 'virus.exe');
  fs.writeFileSync(badExt, 'x', 'utf8');
  assert.equal((await engine.extractPlanFromFile(badExt, { aiClient: ai, now: t0 })).error, 'unsupported-type');

  assert.equal((await engine.extractPlanFromFile(path.join(env.dataDir, 'nope.txt'), { aiClient: ai, now: t0 })).error, 'file-not-found');

  const emptyFile = path.join(env.dataDir, 'empty.txt');
  fs.writeFileSync(emptyFile, '   ', 'utf8');
  assert.equal((await engine.extractPlanFromFile(emptyFile, { aiClient: ai, now: t0 })).error, 'empty-file');

  assert.equal((await engine.extractPlanFromFile('', { aiClient: ai, now: t0 })).error, 'invalid-path');
  env.dispose();
});

// ---------------------------------------------------------------- 6. 未来预约（0 接口费）

test('未来预约解析：周一说「后天下午英语pre」「明天交高数作业」「下周二汇报」「12月20号考试」换算准确日期', () => {
  const monday = makeTime(2026, 12, 14, 10, 0, 0);
  assert.equal(new Date(monday).getDay(), 1, '基准日应为周一');

  const p1 = parseFutureScheduleText('后天下午英语pre', monday);
  assert.equal(p1.length, 1);
  assert.equal(p1[0].dateKey, '2026-12-16');
  assert.equal(p1[0].title, '英语pre');
  assert.equal(p1[0].deadlineAt, null, '未说具体几点则 deadlineAt 为 null');
  assert.equal(p1[0].time, null);

  const p2 = parseFutureScheduleText('明天交高数作业', monday);
  assert.equal(p2.length, 1);
  assert.equal(p2[0].dateKey, '2026-12-15');
  assert.equal(p2[0].title, '交高数作业');

  const p3 = parseFutureScheduleText('下周二汇报', monday);
  assert.equal(p3.length, 1);
  assert.equal(p3[0].dateKey, '2026-12-22');
  assert.equal(p3[0].title, '汇报');

  const p4 = parseFutureScheduleText('12月20号考试', monday);
  assert.equal(p4.length, 1);
  assert.equal(p4[0].dateKey, '2026-12-20');
  assert.equal(p4[0].title, '考试');

  // 明确钟点：后天下午3点 → 15:00 + deadlineAt
  const p5 = parseFutureScheduleText('后天下午3点英语pre', monday);
  assert.equal(p5[0].dateKey, '2026-12-16');
  assert.equal(p5[0].time, '15:00');
  assert.equal(p5[0].deadlineAt, makeTime(2026, 12, 16, 15, 0, 0));
  assert.equal(p5[0].title, '英语pre');

  // 非未来预约文本返回空
  assert.deepEqual(parseFutureScheduleText('今天天气不错', monday), []);
});

test('周一聊天「后天下午英语pre」静默登记 scheduledFuture 不拦截聊天，周三启动 0 接口费并入今日计划且可撤销', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task52-future-'));
  try {
    const monday = makeTime(2026, 12, 14, 10, 0, 0);
    let clock = monday;
    let aiCalls = 0;
    const countingAi = {
      async sendChatMessage() {
        aiCalls += 1;
        return { ok: true, content: '[]' };
      },
    };
    const makeEngine = () =>
      createStudyPlan({
        dataDir: dir,
        now: () => clock,
        setInterval: () => 1,
        clearInterval: () => {},
        aiClient: countingAi,
        setPetState: () => {},
        setStudyMode: () => {},
      });

    const e1 = makeEngine();
    const reply = e1.handleMessage('后天下午英语pre', monday);
    assert.equal(reply, null, '未来预约不拦截正常聊天');
    assert.equal(aiCalls, 0, '本地识别不调用 AI');
    const s1 = e1.getState();
    assert.equal(s1.tasks.length, 0, '周一不应提前塞进今日计划');
    assert.equal(s1.scheduledFuture.length, 1);
    assert.equal(s1.scheduledFuture[0].dateKey, '2026-12-16');
    assert.equal(s1.scheduledFuture[0].title, '英语pre');
    assert.equal(s1.scheduledFuture[0].deadlineAt, null);

    // 重复说一次不重复登记
    e1.handleMessage('后天下午英语pre', monday);
    assert.equal(e1.getState().scheduledFuture.length, 1);

    // 周二：启动不合并
    clock = makeTime(2026, 12, 15, 8, 0, 0);
    const eTue = makeEngine();
    assert.equal(eTue.getState().tasks.length, 0);
    assert.equal(eTue.getState().scheduledFuture.length, 1);
    eTue.dispose();

    // 周三首次启动：0 接口费自动并入今日计划
    clock = makeTime(2026, 12, 16, 8, 0, 0);
    const eWed = makeEngine();
    const sWed = eWed.getState();
    assert.equal(aiCalls, 0, '合并过程不花任何接口费');
    assert.equal(sWed.tasks.length, 1);
    assert.equal(sWed.tasks[0].title, '英语pre');
    assert.equal(sWed.tasks[0].source, 'future');
    assert.equal(sWed.tasks[0].deadlineAt, null);
    assert.equal(sWed.scheduledFuture.length, 0, '合并后从预约列表移除');
    assert.equal(sWed.active, true);
    assert.equal(sWed.canUndo, true, '合并前应压入撤销栈');
    eWed.undo();
    assert.equal(eWed.getState().tasks.length, 0, '撤销可回退预约合并');
    eWed.dispose();

    // 跨零点：不重启引擎，tick() 也会合并当天预约
    clock = monday;
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-task52-future2-'));
    try {
      const make2 = () =>
        createStudyPlan({
          dataDir: dir2,
          now: () => clock,
          setInterval: () => 1,
          clearInterval: () => {},
          aiClient: countingAi,
          setPetState: () => {},
          setStudyMode: () => {},
        });
      const a = make2();
      a.handleMessage('明天交高数作业', monday);
      assert.equal(a.getState().scheduledFuture.length, 1);
      clock = makeTime(2026, 12, 15, 0, 5, 0);
      a.tick();
      assert.equal(a.getState().tasks.length, 1);
      assert.equal(a.getState().tasks[0].title, '交高数作业');
      assert.equal(a.getState().scheduledFuture.length, 0);
      a.dispose();
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  }
});

// ---------------------------------------------------------------- 7. 记忆库 AI 扫描

test('记忆库 AI 扫描：手动触发才调用 AI，合并前压撤销栈；空记忆/AI 无结果不破坏原计划', async (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;
  const engine = env.engine;
  engine.addTask({ title: '已有任务', deadlineAt: null }, t0);

  const fakeMemory = {
    getMemory() {
      return {
        importantNotes: [{ text: '周五前交实验报告' }, { text: '记得复习线代' }],
        recentStudyLogs: [{ text: '今天要背 50 个单词' }],
      };
    },
  };

  // 没有记忆本
  const noStore = await engine.extractPlanFromMemory({ memoryStore: null, aiClient: createFakeAi(), now: t0 });
  assert.equal(noStore.ok, false);
  assert.equal(noStore.error, 'memory-unavailable');

  // 空记忆
  const emptyStore = { getMemory: () => ({ importantNotes: [], recentStudyLogs: [] }) };
  const emptyRes = await engine.extractPlanFromMemory({ memoryStore: emptyStore, aiClient: createFakeAi(), now: t0 });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.error, 'empty-memory');

  // AI 没有提取出结果
  const noneAi = createFakeAi(() => ({ ok: true, content: '[]' }));
  const noneRes = await engine.extractPlanFromMemory({ memoryStore: fakeMemory, aiClient: noneAi, now: t0 });
  assert.equal(noneRes.ok, false);
  assert.equal(noneRes.error, 'no-tasks');
  assert.equal(engine.getState().tasks.length, 1);

  // 成功扫描
  let captured = '';
  const ai = createFakeAi((input) => {
    captured = input.text;
    return { ok: true, content: '[{"title":"交实验报告"},{"title":"复习线代","time":"21:00"}]' };
  });
  const res = await engine.extractPlanFromMemory({ memoryStore: fakeMemory, aiClient: ai, now: t0 });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'extract-memory');
  assert.equal(res.added, 2);
  assert.ok(captured.includes('周五前交实验报告') && captured.includes('背 50 个单词'), 'AI 应收到双栏记忆文本');
  assert.equal(engine.getState().tasks.length, 3);
  assert.equal(engine.getState().tasks[2].source, 'memory');
  assert.equal(engine.getState().tasks[2].deadlineAt, makeTime(2026, 12, 15, 21, 0, 0));

  // 撤销回退到扫描前
  engine.undo();
  assert.equal(engine.getState().tasks.length, 1);
  assert.equal(engine.getState().tasks[0].title, '已有任务');
  env.dispose();
});

// ---------------------------------------------------------------- 8. 成就档案

test('学习成就档案：完成自动归档（按时/延期/超时/无定时）、按 taskId 去重、统计分组、单删与清空、重启持久化', (t) => {
  const env = createEnv(t, {});
  const t0 = env.now;
  const engine = env.engine;

  // 4 个任务：A 按时、B 宽限内延期、C 超时过久、D 无定时
  const a = engine.addTask({ title: '按时任务', deadlineAt: '15:00' }, t0).task;
  const b = engine.addTask({ title: '延期任务', deadlineAt: '15:00' }, t0).task;
  const c = engine.addTask({ title: '超时任务', deadlineAt: '15:00' }, t0).task;
  const d = engine.addTask({ title: '无定时任务', deadlineAt: null }, t0).task;

  engine.handleAction({ action: 'complete', id: a.id }, makeTime(2026, 12, 15, 14, 50, 0));
  engine.handleAction({ action: 'complete', id: b.id }, makeTime(2026, 12, 15, 15, 10, 0));
  engine.handleAction({ action: 'complete', id: c.id }, makeTime(2026, 12, 15, 16, 30, 0));
  engine.handleAction({ action: 'complete', id: d.id }, makeTime(2026, 12, 16, 9, 0, 0));

  let summary = engine.getArchiveSummary();
  assert.equal(summary.ok, true);
  assert.equal(summary.totalCompleted, 4);
  assert.equal(summary.timedCount, 3);
  assert.equal(summary.onTimeCount, 1);
  assert.equal(summary.delayedCount, 1);
  assert.equal(summary.overdueCount, 1);
  assert.equal(summary.untimedCount, 1);
  assert.equal(summary.onTimeRate, 33, '按时率 = 1/3 四舍五入 33%');
  assert.equal(summary.entries.length, 2, '按日期分组为 2 天');
  assert.equal(summary.entries[0].dateKey, '2026-12-16', '分组应按 dateKey 倒序');
  assert.equal(summary.entries[1].dateKey, '2026-12-15');
  assert.equal(summary.entries[1].items.length, 3);
  const outcomes = Object.fromEntries(summary.records.map((r) => [r.title, r.outcome]));
  assert.equal(outcomes['按时任务'], 'on-time');
  assert.equal(outcomes['延期任务'], 'delayed');
  assert.equal(outcomes['超时任务'], 'overdue');
  assert.equal(outcomes['无定时任务'], 'untimed');

  // 清空今日计划绝不丢档案
  engine.handleAction({ action: 'clear' });
  assert.equal(engine.getArchiveSummary().totalCompleted, 4);

  // 按 taskId 去重：同一任务再次归档不重复记账
  const archive = engine.getArchive();
  const dup = archive.archiveTask({ id: a.id, title: '按时任务', deadlineAt: a.deadlineAt, completedAt: t0 }, { now: t0 });
  assert.equal(dup.added, false);
  assert.equal(dup.duplicate, true);
  assert.equal(engine.getArchiveSummary().totalCompleted, 4);

  // 档案落盘 data/study-archive.json 且重启可恢复
  const filePath = path.join(env.dataDir, 'study-archive.json');
  assert.ok(fs.existsSync(filePath));
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.entries.length, 4);
  const reloaded = createStudyArchive({ dataDir: env.dataDir });
  assert.equal(reloaded.getArchiveSummary().totalCompleted, 4);

  // 单条删除
  const target = summary.records.find((r) => r.title === '超时任务');
  const del = engine.deleteArchiveEntry(target.id);
  assert.equal(del.ok, true);
  assert.equal(engine.getArchiveSummary().totalCompleted, 3);
  assert.equal(engine.deleteArchiveEntry(target.id).error, 'not-found');
  assert.equal(engine.deleteArchiveEntry('').error, 'invalid-id');

  // 清空档案
  const cleared = engine.clearArchive();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, 3);
  assert.equal(engine.getArchiveSummary().totalCompleted, 0);
  assert.equal(engine.getArchiveSummary().onTimeRate, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).entries, []);

  // computeOutcome 边界
  assert.equal(computeOutcome({ deadlineAt: null, completedAt: t0 }), 'untimed');
  assert.equal(computeOutcome({ deadlineAt: t0, completedAt: t0 }, 15), 'on-time');
  assert.equal(computeOutcome({ deadlineAt: t0, completedAt: t0 + 15 * 60000 }, 15), 'delayed');
  assert.equal(computeOutcome({ deadlineAt: t0, completedAt: t0 + 16 * 60000 }, 15), 'overdue');
  env.dispose();
});
