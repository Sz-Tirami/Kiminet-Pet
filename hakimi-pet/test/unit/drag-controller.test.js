'use strict';

/* 单元测试：src/main/drag-controller.js（契约 §10 drag-controller / §2.11 拖拽） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const dragMod = require('../../src/main/drag-controller.js');
const { createDragController, normalizeSize, normalizePoint, DEFAULT_INTERVAL_MS } = dragMod;

function display(id, x, y, width, height, taskbar = 40, primary = false) {
  return {
    id,
    bounds: { x, y, width, height },
    workArea: { x, y, width, height: height - taskbar },
    primary,
  };
}

const SINGLE = [display(1, 0, 0, 1920, 1080, 40, true)];
const DUAL_LR = [display(1, 0, 0, 1920, 1080, 40, true), display(2, 1920, 0, 1920, 1080, 0, false)];
const DUAL_TB = [display(1, 0, 0, 1920, 1080, 40, true), display(2, 0, 1080, 1920, 1080, 0, false)];

/**
 * 构造可注入 fake 环境：
 *  - cursor/position 可读写
 *  - setPosition 记录调用并更新 position（可配置抛错）
 *  - setIntervalFn 捕获回调但不真正定时，测试中手动调用 fn() 模拟定时器触发
 */
function makeRig(opts = {}) {
  const state = {
    cursor: opts.cursor === undefined ? { x: 150, y: 150 } : opts.cursor,
    position: opts.position === undefined ? { x: 100, y: 100 } : opts.position,
    displays: opts.displays === undefined ? SINGLE : opts.displays,
    size: opts.size === undefined ? [320, 380] : opts.size,
    setCalls: [],
    intervals: [],
    cleared: [],
    throwOnSet: false,
    cursorThrows: false,
    positionThrows: false,
    displaysThrows: false,
  };
  let intervalId = 0;
  const options = {
    getCursor: () => {
      if (state.cursorThrows) throw new Error('cursor boom');
      return state.cursor;
    },
    getPosition: () => {
      if (state.positionThrows) throw new Error('position boom');
      return state.position;
    },
    setPosition: (pos) => {
      if (state.throwOnSet) throw new Error('set boom');
      state.setCalls.push({ x: pos.x, y: pos.y });
      state.position = { x: pos.x, y: pos.y };
    },
    getDisplays: () => {
      if (state.displaysThrows) throw new Error('displays boom');
      return state.displays;
    },
    getSize: () => state.size,
    intervalMs: opts.intervalMs,
    setIntervalFn: (fn, ms) => {
      const id = ++intervalId;
      state.intervals.push({ id, fn, ms });
      return id;
    },
    clearIntervalFn: (id) => {
      state.cleared.push(id);
    },
  };
  const controller = createDragController(options);
  return { controller, state };
}

test('normalizeSize / normalizePoint：兼容 [x,y] 与 {x,y} 及非法输入', () => {
  assert.deepEqual(normalizeSize([320, 380]), { width: 320, height: 380 });
  assert.deepEqual(normalizeSize({ width: 320, height: 380 }), { width: 320, height: 380 });
  assert.equal(normalizeSize([0, 380]), null);
  assert.equal(normalizeSize(null), null);
  assert.equal(normalizeSize('320x380'), null);

  assert.deepEqual(normalizePoint({ x: 10.4, y: 20.6 }), { x: 10, y: 21 });
  assert.deepEqual(normalizePoint([10.6, -3.4]), { x: 11, y: -3 });
  assert.equal(normalizePoint(null), null);
  assert.equal(normalizePoint({ x: 'a', y: 1 }), null);
  assert.equal(normalizePoint([NaN, 1]), null);
  assert.equal(DEFAULT_INTERVAL_MS, 8);
});

test('缺少必需注入函数时抛 TypeError', () => {
  const base = {
    getCursor: () => ({ x: 0, y: 0 }),
    getPosition: () => ({ x: 0, y: 0 }),
    setPosition: () => {},
    getDisplays: () => [],
    getSize: () => [320, 380],
  };
  for (const key of ['getCursor', 'getPosition', 'setPosition', 'getDisplays', 'getSize']) {
    const bad = { ...base };
    delete bad[key];
    assert.throws(() => createDragController(bad), TypeError, key);
  }
  assert.throws(() => createDragController(null), TypeError);
});

test('start：记录 cursor-position 偏移、启动定时器并立即 tick，但不产生无谓 setPosition', () => {
  const { controller, state } = makeRig();
  assert.equal(controller.isActive(), false);
  assert.equal(controller.getIntervalMs(), 8);
  assert.deepEqual(controller.tick(), { x: null, y: null, moved: false }, '未开始拖拽时 tick 无副作用');

  const started = controller.start();
  assert.deepEqual(started, { x: 100, y: 100 });
  assert.equal(controller.isActive(), true);
  assert.equal(state.intervals.length, 1);
  assert.equal(state.intervals[0].ms, 8);
  assert.equal(state.setCalls.length, 0, 'start 立即 tick 时位置未变，不应 setPosition');
  assert.deepEqual(controller.getOffset(), { x: -50, y: -50 });
  assert.deepEqual(controller.getLastPosition(), { x: 100, y: 100 });
  assert.deepEqual(controller.getLastCursor(), { x: 150, y: 150 });
  assert.deepEqual(controller.tick(), { x: 100, y: 100, moved: false });
  assert.equal(state.setCalls.length, 0);
});

test('tick：跟随光标，位置变化才 setPosition；光标不动不重复调用', () => {
  const { controller, state } = makeRig();
  controller.start();

  state.cursor = { x: 160, y: 155 };
  assert.deepEqual(controller.tick(), { x: 110, y: 105, moved: true });
  assert.deepEqual(state.setCalls, [{ x: 110, y: 105 }]);
  assert.equal(controller.getLastMoved(), true);
  assert.deepEqual(controller.getLastPosition(), { x: 110, y: 105 });

  // 同一光标重复 tick：不 setPosition
  assert.deepEqual(controller.tick(), { x: 110, y: 105, moved: false });
  assert.deepEqual(controller.tick(), { x: 110, y: 105, moved: false });
  assert.equal(state.setCalls.length, 1);
  assert.equal(controller.getLastMoved(), false);

  state.cursor = { x: 200, y: 200 };
  assert.deepEqual(controller.tick(), { x: 150, y: 150, moved: true });
  assert.deepEqual(state.setCalls, [{ x: 110, y: 105 }, { x: 150, y: 150 }]);
  assert.deepEqual(controller.getLastCursor(), { x: 200, y: 200 });
});

test('定时器回调驱动 tick：start 注册的 interval 回调每次触发都跟随光标', () => {
  const { controller, state } = makeRig({ intervalMs: 25 });
  assert.equal(controller.getIntervalMs(), 25);
  controller.start();
  assert.equal(state.intervals.length, 1);
  assert.equal(state.intervals[0].ms, 25);

  state.cursor = { x: 170, y: 170 };
  state.intervals[0].fn();
  assert.deepEqual(state.setCalls, [{ x: 120, y: 120 }]);
  state.cursor = { x: 180, y: 180 };
  state.intervals[0].fn();
  assert.deepEqual(state.setCalls, [{ x: 120, y: 120 }, { x: 130, y: 130 }]);
});

test('start 幂等：重复 start 不重置 offset、不重复注册定时器', () => {
  const { controller, state } = makeRig();
  controller.start();
  state.cursor = { x: 200, y: 200 };
  controller.tick(); // position → 150,150，offset 仍为 -50,-50
  const before = { offset: controller.getOffset(), intervals: state.intervals.length };
  state.cursor = { x: 260, y: 260 };
  const again = controller.start();
  assert.deepEqual(again, { x: 150, y: 150 });
  assert.deepEqual(controller.getOffset(), before.offset, '重复 start 不应重算 offset');
  assert.equal(state.intervals.length, before.intervals, '重复 start 不应新增定时器');
  assert.equal(state.setCalls.length, 1, '重复 start 不应产生 setPosition');
});

test('单屏夹紧：光标拖到右下越界 → 夹到工作区内；offset 同步调整；反向移动立即跟随不滞后', () => {
  const { controller, state } = makeRig();
  controller.start(); // pos 100,100 cursor 150,150 → offset -50,-50

  // 光标拖到 (1900,1000) → 期望 (1850,950)，超工作区 1920x1040 → 夹到 (1600,660)
  state.cursor = { x: 1900, y: 1000 };
  assert.deepEqual(controller.tick(), { x: 1600, y: 660, moved: true });
  assert.deepEqual(state.setCalls, [{ x: 1600, y: 660 }]);
  assert.deepEqual(controller.getOffset(), { x: -300, y: -340 }, '夹紧后 offset 应调整为 位置-光标');

  // 同位置重复 tick 不重复 setPosition
  assert.deepEqual(controller.tick(), { x: 1600, y: 660, moved: false });
  assert.equal(state.setCalls.length, 1);

  // 光标往回移动到 (1500,800)：desired = (1200,460)，立即跟随（光标仍贴合窗口右侧/底部）
  state.cursor = { x: 1500, y: 800 };
  assert.deepEqual(controller.tick(), { x: 1200, y: 460, moved: true });
  assert.equal(state.setCalls.length, 2);
  assert.deepEqual(controller.getOffset(), { x: -300, y: -340 }, '未夹紧时 offset 不变');

  // 拖到左上越界：desired = (100-300, 100-340) = (-200,-240) → 夹到 (0,0)
  state.cursor = { x: 100, y: 100 };
  assert.deepEqual(controller.tick(), { x: 0, y: 0, moved: true });
  assert.deepEqual(controller.getOffset(), { x: -100, y: -100 });
  // 继续向左下方向移动光标（夹紧后 offset 保持光标相对窗口位置）
  state.cursor = { x: 60, y: 80 };
  assert.deepEqual(controller.tick(), { x: 0, y: 0, moved: false });
  assert.deepEqual(controller.getOffset(), { x: -60, y: -80 }, '再次夹紧后 offset 随之更新');

  // 往右下移动 → 立即跟随
  state.cursor = { x: 200, y: 200 };
  assert.deepEqual(controller.tick(), { x: 140, y: 120, moved: true });
});

test('多屏左右：跟随光标所在显示器夹紧（右屏 / 跨屏 / 回左屏）', () => {
  const { controller, state } = makeRig({ displays: DUAL_LR });
  controller.start(); // pos 100,100 cursor 150,150

  // 光标在右屏内 (2500,300) → 窗口 (2450,250) 不夹紧
  state.cursor = { x: 2500, y: 300 };
  assert.deepEqual(controller.tick(), { x: 2450, y: 250, moved: true });
  assert.deepEqual(controller.getOffset(), { x: -50, y: -50 });

  // 光标到右屏右下之外 (3900,1200) → 归右屏，夹到 (3520,700)
  state.cursor = { x: 3900, y: 1200 };
  assert.deepEqual(controller.tick(), { x: 3520, y: 700, moved: true });
  assert.deepEqual(controller.getOffset(), { x: 3520 - 3900, y: 700 - 1200 });

  // 光标回到左屏 (100,100) → 归左屏，窗口夹到左屏内
  state.cursor = { x: 100, y: 100 };
  const r = controller.tick();
  assert.deepEqual(r, { x: 0, y: 0, moved: true });
  assert.deepEqual(controller.getOffset(), { x: -100, y: -100 });

  // 光标在左屏内移动 → 窗口在左屏内跟随 (cursor 300,300 → 200,200)
  state.cursor = { x: 300, y: 300 };
  assert.deepEqual(controller.tick(), { x: 200, y: 200, moved: true });
});

test('多屏上下：光标在下方副屏 → 窗口可移动到下方副屏而不被拉回主屏', () => {
  const { controller, state } = makeRig({ displays: DUAL_TB });
  controller.start({});
  // start 不接收参数；初始 pos 100,100 cursor 150,150 → offset -50,-50
  state.cursor = { x: 500, y: 1300 };
  // desired = (450,1250)；光标 (500,1300) 在副屏(0..1920, 1080..2160) → 不夹紧
  assert.deepEqual(controller.tick(), { x: 450, y: 1250, moved: true });
  // 副屏底部越界：光标 (500, 2100) → desired (450,2050) > 副屏 maxY 2160-380=1780 → 夹到 1780
  state.cursor = { x: 500, y: 2100 };
  assert.deepEqual(controller.tick(), { x: 450, y: 1780, moved: true });
  assert.deepEqual(controller.getOffset(), { x: 450 - 500, y: 1780 - 2100 });
});

test('getSize 同时兼容 [w,h] 与 {width,height}', () => {
  for (const size of [
    [320, 380],
    { width: 320, height: 380 },
  ]) {
    const { controller, state } = makeRig({ size, cursor: { x: 10, y: 10 }, position: { x: 0, y: 0 } });
    controller.start();
    state.cursor = { x: 1900, y: 1000 };
    assert.deepEqual(controller.tick(), { x: 1600, y: 660, moved: true }, JSON.stringify(size));
  }
});

test('空 displays：不夹紧，仅按光标+偏移移动', () => {
  const { controller, state } = makeRig({ displays: [] });
  controller.start();
  state.cursor = { x: 5000, y: 5000 };
  assert.deepEqual(controller.tick(), { x: 4950, y: 4950, moved: true });
  state.cursor = { x: -500, y: -600 };
  assert.deepEqual(controller.tick(), { x: -550, y: -650, moved: true });
});

test('stop：先 tick 捕获最后位置再停定时器、清 interval；幂等；停止后 tick 不再移动', () => {
  const { controller, state } = makeRig();
  controller.start();
  state.cursor = { x: 160, y: 160 };
  const finalPos = controller.stop();
  assert.deepEqual(finalPos, { x: 110, y: 110 }, 'stop 应先 tick 一次');
  assert.equal(controller.isActive(), false);
  assert.deepEqual(state.setCalls, [{ x: 110, y: 110 }]);
  assert.equal(state.cleared.length, 1);
  assert.equal(state.cleared[0], state.intervals[0].id);

  // 停止后定时器即使被误触发也不移动
  state.cursor = { x: 500, y: 500 };
  state.intervals[0].fn();
  assert.equal(state.setCalls.length, 1, '停止后旧 interval 回调不应再移动窗口');

  // 停止后 tick 返回最后位置且不移动
  assert.deepEqual(controller.tick(), { x: 110, y: 110, moved: false });
  assert.equal(state.setCalls.length, 1);

  // 幂等 stop
  assert.deepEqual(controller.stop(), { x: 110, y: 110 });
  assert.equal(state.cleared.length, 1, '重复 stop 不应再次 clearInterval');
  assert.equal(state.setCalls.length, 1);
});

test('stop 前若无移动：不产生 setPosition；再次 start 重新计算 offset', () => {
  const { controller, state } = makeRig();
  controller.start();
  assert.deepEqual(controller.stop(), { x: 100, y: 100 });
  assert.equal(state.setCalls.length, 0);

  // 窗口已被外部移动，光标在别处：再次 start 应按当前状态重新计算偏移
  state.position = { x: 500, y: 400 };
  state.cursor = { x: 600, y: 500 };
  assert.deepEqual(controller.start(), { x: 500, y: 400 });
  assert.deepEqual(controller.getOffset(), { x: -100, y: -100 });
  state.cursor = { x: 650, y: 550 };
  assert.deepEqual(controller.tick(), { x: 550, y: 450, moved: true });
});

test('异常容忍：getCursor 抛错/返回 null 不崩；getDisplays 抛错按空处理；getPosition 抛错用 0,0', () => {
  {
    const { controller, state } = makeRig();
    controller.start();
    state.cursorThrows = true;
    assert.deepEqual(controller.tick(), { x: 100, y: 100, moved: false });
    assert.equal(state.setCalls.length, 0);
    state.cursorThrows = false;
    state.cursor = null;
    assert.deepEqual(controller.tick(), { x: 100, y: 100, moved: false });
    assert.equal(state.setCalls.length, 0);
  }
  {
    const { controller, state } = makeRig();
    controller.start();
    state.displaysThrows = true;
    controller.refreshCache(); // 显示器变更事件后刷新缓存，异常按空处理
    state.cursor = { x: 5000, y: 5000 };
    assert.deepEqual(controller.tick(), { x: 4950, y: 4950, moved: true }, '显示器信息异常时不夹紧但仍跟随');
  }
  {
    const { controller, state } = makeRig({ cursor: null, position: null });
    const started = controller.start();
    assert.deepEqual(started, { x: 0, y: 0 }, 'cursor/position 缺失时安全以 0,0 起步');
    assert.equal(controller.isActive(), true);
    assert.deepEqual(controller.tick(), { x: 0, y: 0, moved: false });
  }
  {
    const { controller, state } = makeRig();
    state.positionThrows = true;
    // getPosition 在 tick 中不读取；start 时抛错按 0,0 处理
    const started = controller.start();
    assert.deepEqual(started, { x: 0, y: 0 });
  }
});

test('setPosition 抛错：不更新内部位置、moved=false，下次 tick 重试', () => {
  const { controller, state } = makeRig();
  controller.start();
  state.throwOnSet = true;
  state.cursor = { x: 160, y: 160 };
  const r1 = controller.tick();
  assert.deepEqual(r1, { x: 110, y: 110, moved: false }, 'setPosition 失败不算 moved');
  assert.deepEqual(controller.getLastPosition(), { x: 100, y: 100 }, '失败时不应更新内部位置');
  assert.equal(controller.getLastMoved(), false);

  state.throwOnSet = false;
  const r2 = controller.tick();
  assert.deepEqual(r2, { x: 110, y: 110, moved: true }, '恢复后应重试并成功');
  assert.deepEqual(state.setCalls, [{ x: 110, y: 110 }]);
  assert.deepEqual(controller.getLastPosition(), { x: 110, y: 110 });
});

test('intervalMs 非法值回落默认 8；小于 1 的合法值取整为 1', () => {
  for (const bad of [-5, 0, NaN, 'x', null, undefined]) {
    const { controller } = makeRig({ intervalMs: bad });
    assert.equal(controller.getIntervalMs(), 8, String(bad));
  }
  const { controller } = makeRig({ intervalMs: 0.4 });
  assert.equal(controller.getIntervalMs(), 1);
  const { controller: c2 } = makeRig({ intervalMs: 30 });
  assert.equal(c2.getIntervalMs(), 30);
});


test('拖拽期缓存：start 只读取一次显示器与尺寸，tick 不重复调用；refreshCache 后才重新读取', () => {
  const { controller, state } = makeRig();
  controller.start(); // pos 100,100 cursor 150,150
  const info0 = controller.getCacheInfo();
  assert.equal(info0.cached, true);
  assert.equal(info0.displayReadCount, 1, 'start 应只枚举一次显示器');
  assert.equal(info0.sizeReadCount, 1, 'start 应只读取一次窗口尺寸');

  // 连续多帧移动：不重复读取显示器/尺寸（否则每帧 getAllDisplays 系统调用开销大）
  for (let i = 1; i <= 40; i += 1) {
    state.cursor = { x: 150 + i * 10, y: 150 + i * 5 };
    controller.tick();
  }
  const info1 = controller.getCacheInfo();
  assert.equal(info1.displayReadCount, 1, '拖拽期间 tick 不应再次调用 getDisplays');
  assert.equal(info1.sizeReadCount, 1, '拖拽期间 tick 不应再次调用 getSize');
  assert.equal(state.setCalls.length, 40);

  // 显示器变更事件 → refreshCache 重新读取（多屏拓扑变化后夹紧仍正确）
  state.displays = DUAL_LR;
  controller.refreshCache();
  const info2 = controller.getCacheInfo();
  assert.equal(info2.displayReadCount, 2);
  assert.equal(info2.sizeReadCount, 2);
  assert.equal(info2.displayCount, 2);

  // stop 后清理缓存，下次 start 重新读取
  controller.stop();
  assert.equal(controller.getCacheInfo().cached, false);
  state.position = { x: 100, y: 100 };
  state.cursor = { x: 150, y: 150 };
  controller.start();
  assert.equal(controller.getCacheInfo().displayReadCount, 3);
  assert.equal(controller.getCacheInfo().sizeReadCount, 3);
});

test('缓存尺寸参与夹紧：拖拽中缩放后 refreshCache 使用新尺寸', () => {
  const { controller, state } = makeRig();
  controller.start(); // size 320x380, offset -50,-50
  state.size = [480, 570]; // 模拟 150% 缩放
  controller.refreshCache();
  state.cursor = { x: 1900, y: 1000 };
  // desired (1850,950) 超 1920x1040 → 夹到 (1440,470)
  assert.deepEqual(controller.tick(), { x: 1440, y: 470, moved: true });
});
