'use strict';

/* 单元测试：src/shared/interaction-logic.js（契约 §5 interaction-logic.js） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const il = require(path.resolve(__dirname, '../../src/shared/interaction-logic.js'));

test('exceedsDragThreshold：严格大于阈值才触发（等于阈值不触发）', () => {
  // 默认阈值 4
  assert.equal(il.exceedsDragThreshold(0, 0, 1, 0), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 3, 0), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 4, 0), false, '恰好等于阈值（4px）不触发');
  assert.equal(il.exceedsDragThreshold(0, 0, 0, 4), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 0, -4), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 5, 0), true);
  assert.equal(il.exceedsDragThreshold(0, 0, 0, 5), true);
  assert.equal(il.exceedsDragThreshold(0, 0, 0, -5), true);
  // 欧氏距离：3-4-5
  assert.equal(il.exceedsDragThreshold(0, 0, 3, 4), true);
  assert.equal(il.exceedsDragThreshold(0, 0, 4, 4), true); // 5.66
  assert.equal(il.exceedsDragThreshold(10, 10, 6, 10), false, '负方向同样按距离');
  assert.equal(il.exceedsDragThreshold(10, 10, 4, 10), true);
});

test('exceedsDragThreshold：自定义阈值与非法阈值兜底', () => {
  assert.equal(il.exceedsDragThreshold(0, 0, 2, 0, 1), true);
  assert.equal(il.exceedsDragThreshold(0, 0, 1, 0, 1), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 10, 0, 10), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 10.01, 0, 10), true);
  // 阈值 0：任何位移都触发，原位不触发
  assert.equal(il.exceedsDragThreshold(0, 0, 0, 0, 0), false);
  assert.equal(il.exceedsDragThreshold(0, 0, 0.5, 0, 0), true);
  // 非法阈值（负数/NaN/非数字）回落默认 4
  for (const bad of [-1, NaN, null, undefined, '8', Infinity]) {
    assert.equal(il.exceedsDragThreshold(0, 0, 4, 0, bad), false, `bad=${String(bad)} 应按默认 4`);
    assert.equal(il.exceedsDragThreshold(0, 0, 5, 0, bad), true, `bad=${String(bad)} 应按默认 4`);
  }
});

test('computeDesiredIgnore：真值表（拖拽中或命中交互区 → false；否则 true）', () => {
  const cases = [
    [{ interactive: false, dragging: false }, true],
    [{ interactive: true, dragging: false }, false],
    [{ interactive: false, dragging: true }, false],
    [{ interactive: true, dragging: true }, false],
  ];
  for (const [input, expected] of cases) {
    assert.equal(il.computeDesiredIgnore(input), expected, JSON.stringify(input));
  }
  // 缺省/异常输入
  assert.equal(il.computeDesiredIgnore({}), true);
  assert.equal(il.computeDesiredIgnore(undefined), true);
  assert.equal(il.computeDesiredIgnore(null), true);
  assert.equal(il.computeDesiredIgnore({ interactive: 1 }), false);
  assert.equal(il.computeDesiredIgnore({ dragging: 'yes' }), false);
  assert.equal(il.computeDesiredIgnore({ interactive: 0, dragging: 0 }), true);
});

test('createIgnoreGate：默认初始 true，重复同值不报告 changed，变化才计数', () => {
  const gate = il.createIgnoreGate();
  assert.equal(gate.get(), true);
  assert.equal(gate.getChanges(), 0);

  assert.deepEqual(gate.update(true), { ignore: true, changed: false, previous: true });
  assert.equal(gate.getChanges(), 0);

  assert.deepEqual(gate.update(false), { ignore: false, changed: true, previous: true });
  assert.equal(gate.get(), false);
  assert.equal(gate.getChanges(), 1);

  // 重复 false 不刷 IPC
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(gate.update(false), { ignore: false, changed: false, previous: false });
  }
  assert.equal(gate.getChanges(), 1);

  assert.deepEqual(gate.update(true), { ignore: true, changed: true, previous: false });
  assert.equal(gate.getChanges(), 2);
  assert.deepEqual(gate.update(true), { ignore: true, changed: false, previous: true });
  assert.equal(gate.getChanges(), 2);
});

test('createIgnoreGate：initial=false 与 reset 行为', () => {
  const gate = il.createIgnoreGate(false);
  assert.equal(gate.get(), false);
  assert.deepEqual(gate.update(false), { ignore: false, changed: false, previous: false });
  assert.deepEqual(gate.update(true), { ignore: true, changed: true, previous: false });
  assert.equal(gate.getChanges(), 1);

  // reset() 默认回到 true 并清零计数
  assert.equal(gate.reset(), true);
  assert.equal(gate.get(), true);
  assert.equal(gate.getChanges(), 0);
  assert.deepEqual(gate.update(true), { ignore: true, changed: false, previous: true });
  assert.deepEqual(gate.update(false), { ignore: false, changed: true, previous: true });

  // reset(false)
  assert.equal(gate.reset(false), false);
  assert.equal(gate.get(), false);
  assert.equal(gate.getChanges(), 0);
});

test('createIgnoreGate：真值强制转换（非布尔按布尔语义），previous 为上一次已发送值', () => {
  const gate = il.createIgnoreGate();
  assert.deepEqual(gate.update(0), { ignore: false, changed: true, previous: true });
  assert.deepEqual(gate.update(''), { ignore: false, changed: false, previous: false });
  assert.deepEqual(gate.update(1), { ignore: true, changed: true, previous: false });
  assert.equal(gate.get(), true);
  assert.equal(gate.getChanges(), 2);
});

test('createDoubleClickTracker：首次 single，窗口内同位置第二次 double 并清空', () => {
  const t = il.createDoubleClickTracker();
  assert.equal(t.register({ x: 100, y: 100, time: 1000 }), 'single');
  assert.deepEqual(t.getLast(), { x: 100, y: 100, time: 1000 });
  assert.equal(t.register({ x: 102, y: 103, time: 1200 }), 'double');
  assert.equal(t.getLast(), null, 'double 后应清空状态');
  // 第三次重新开始
  assert.equal(t.register({ x: 102, y: 103, time: 1210 }), 'single');
  assert.equal(t.register({ x: 102, y: 103, time: 1300 }), 'double');
});

test('createDoubleClickTracker：时间边界（≤windowMs 算双击，超时算新的单击）', () => {
  const t = il.createDoubleClickTracker({ windowMs: 320, distancePx: 6 });
  assert.equal(t.register({ x: 50, y: 50, time: 1000 }), 'single');
  assert.equal(t.register({ x: 50, y: 50, time: 1320 }), 'double', '恰好在窗口边界应算双击');

  assert.equal(t.register({ x: 50, y: 50, time: 2000 }), 'single');
  assert.equal(t.register({ x: 50, y: 50, time: 2321 }), 'single', '超出 1ms 算新的单击');
  // 超时后上一次点击被新的点击替换，可用于连击
  assert.equal(t.register({ x: 50, y: 50, time: 2400 }), 'double');
  // 负数/回退时间戳不构成双击
  assert.equal(t.register({ x: 50, y: 50, time: 3000 }), 'single');
  assert.equal(t.register({ x: 50, y: 50, time: 2900 }), 'single');
});

test('createDoubleClickTracker：距离边界（≤distancePx 算双击，过远算单击）', () => {
  const t = il.createDoubleClickTracker({ windowMs: 320, distancePx: 6 });
  assert.equal(t.register({ x: 0, y: 0, time: 1000 }), 'single');
  assert.equal(t.register({ x: 6, y: 0, time: 1050 }), 'double', '距离恰为 6px 算双击');
  assert.equal(t.register({ x: 0, y: 0, time: 2000 }), 'single');
  assert.equal(t.register({ x: 0, y: 6, time: 2050 }), 'double', '垂直方向距离 6px 算双击');
  assert.equal(t.register({ x: 0, y: 0, time: 3000 }), 'single');
  assert.equal(t.register({ x: 6.01, y: 0, time: 3050 }), 'single', '超过 6px 算单击');
  // 超距点击成为新的首次点击，随后同位置可成双击
  assert.equal(t.register({ x: 6.01, y: 0, time: 3100 }), 'double');
  // 对角距离：dx=4,dy=4 → 5.66 ≤ 6
  assert.equal(t.register({ x: 10, y: 10, time: 4000 }), 'single');
  assert.equal(t.register({ x: 14, y: 14, time: 4050 }), 'double');
});

test('createDoubleClickTracker：reset/getLast 与自定义参数', () => {
  const t = il.createDoubleClickTracker({ windowMs: 200, distancePx: 0 });
  assert.equal(t.register({ x: 10, y: 10, time: 1000 }), 'single');
  t.reset();
  assert.equal(t.getLast(), null);
  assert.equal(t.register({ x: 10, y: 10, time: 1100 }), 'single', 'reset 后重新计首次');
  // distancePx=0：仅同点双击
  assert.equal(t.register({ x: 10, y: 10, time: 1150 }), 'double');
  assert.equal(t.register({ x: 10, y: 10, time: 1500 }), 'single');
  assert.equal(t.register({ x: 10, y: 11, time: 1550 }), 'single', 'distancePx=0 时不同点不算双击，成为新的首次点击');
  // 时间窗 200ms 边界：2201 距 2000 为 201ms 超时，随后 2401 距 2201 恰 200ms 算双击
  assert.equal(t.register({ x: 10, y: 11, time: 2000 }), 'single');
  assert.equal(t.register({ x: 10, y: 11, time: 2201 }), 'single', '超过 200ms 窗口算新的单击');
  assert.equal(t.register({ x: 10, y: 11, time: 2401 }), 'double', '恰在 200ms 窗口边界算双击');
});

test('createDoubleClickTracker：非法参数回落默认值；缺省点击参数安全', () => {
  assert.equal(il.DEFAULT_DRAG_THRESHOLD_PX, 4);
  assert.equal(il.DEFAULT_DOUBLE_CLICK_WINDOW_MS, 320);
  assert.equal(il.DEFAULT_DOUBLE_CLICK_DISTANCE_PX, 6);
  const t = il.createDoubleClickTracker({ windowMs: -5, distancePx: -1 });
  assert.equal(t.register({ x: 0, y: 0, time: 1000 }), 'single');
  // 默认 320ms / 6px
  assert.equal(t.register({ x: 6, y: 0, time: 1320 }), 'double');
  // 缺省 register 参数不抛错
  const t2 = il.createDoubleClickTracker();
  assert.equal(t2.register(), 'single');
  assert.equal(typeof t2.getLast().time, 'number');
  assert.equal(t2.register({}), 'double', '缺省参数视为同点快速双击');
});
