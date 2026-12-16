'use strict';

/* 单元测试：src/shared/geometry.js（契约 §5 geometry.js） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const geo = require(path.resolve(__dirname, '../../src/shared/geometry.js'));

const SIZE = { width: 320, height: 380 };

function mkDisplay(id, x, y, width, height, opts = {}) {
  const taskbar = opts.taskbar === undefined ? 40 : opts.taskbar;
  return {
    id,
    bounds: { x, y, width, height },
    workArea: {
      x: x + (opts.workLeft || 0),
      y: y,
      width: width - (opts.workLeft || 0),
      height: height - taskbar,
    },
    primary: !!opts.primary,
  };
}

// 单屏 1920x1080，底部任务栏 40
const single = [mkDisplay(1, 0, 0, 1920, 1080, { primary: true, taskbar: 40 })];
// 双屏左右：左 1920x1080（主，任务栏 40），右 1920x1080（无任务栏）
const dualLR = [
  mkDisplay(1, 0, 0, 1920, 1080, { primary: true, taskbar: 40 }),
  mkDisplay(2, 1920, 0, 1920, 1080, { taskbar: 0 }),
];
// 双屏上下：上 1920x1080（主，任务栏 40），下 1920x1080 位于 y=1080
const dualTB = [
  mkDisplay(1, 0, 0, 1920, 1080, { primary: true, taskbar: 40 }),
  mkDisplay(2, 0, 1080, 1920, 1080, { taskbar: 0 }),
];
// 负坐标副屏（在主屏左侧）：主屏 0..1920，副屏 -1920..0
const dualNeg = [
  mkDisplay(1, 0, 0, 1920, 1080, { primary: true, taskbar: 40 }),
  mkDisplay(2, -1920, 0, 1920, 1080, { taskbar: 0 }),
];

test('rectIntersectionArea：相交/相切/相离/非法输入', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  assert.equal(geo.rectIntersectionArea(a, a), 10000);
  assert.equal(geo.rectIntersectionArea(a, { x: 50, y: 50, width: 100, height: 100 }), 2500);
  // 边相切，面积 0
  assert.equal(geo.rectIntersectionArea(a, { x: 100, y: 0, width: 100, height: 100 }), 0);
  // 相离
  assert.equal(geo.rectIntersectionArea(a, { x: 200, y: 200, width: 10, height: 10 }), 0);
  // 一个完全包含另一个
  assert.equal(geo.rectIntersectionArea(a, { x: 10, y: 10, width: 20, height: 20 }), 400);
  // 非法输入不抛错
  assert.equal(geo.rectIntersectionArea(null, a), 0);
  assert.equal(geo.rectIntersectionArea(a, undefined), 0);
  assert.equal(geo.rectIntersectionArea({ x: 0, y: 0, width: 0, height: 10 }, a), 0);
  assert.equal(geo.rectIntersectionArea({ x: 0, y: 0, width: NaN, height: 10 }, a), 0);
});

test('rectDistance：重叠/水平/垂直/对角/非法输入', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  assert.equal(geo.rectDistance(a, { x: 10, y: 10, width: 50, height: 50 }), 0);
  assert.equal(geo.rectDistance(a, { x: 100, y: 0, width: 50, height: 50 }), 0);
  assert.equal(geo.rectDistance(a, { x: 130, y: 0, width: 50, height: 50 }), 30);
  assert.equal(geo.rectDistance(a, { x: 0, y: 150, width: 50, height: 50 }), 50);
  assert.equal(geo.rectDistance(a, { x: 103, y: 104, width: 10, height: 10 }), 5);
  assert.equal(geo.rectDistance(null, a), Infinity);
  assert.equal(geo.rectDistance(a, {}), Infinity);
});

test('pointInRect：左闭右开，边界与非法输入', () => {
  const r = { x: 10, y: 20, width: 30, height: 40 };
  assert.equal(geo.pointInRect({ x: 10, y: 20 }, r), true);
  assert.equal(geo.pointInRect({ x: 39, y: 59 }, r), true); // 右下角内侧
  assert.equal(geo.pointInRect({ x: 40, y: 20 }, r), false); // 右边界不含
  assert.equal(geo.pointInRect({ x: 10, y: 60 }, r), false); // 下边界不含
  assert.equal(geo.pointInRect({ x: 9, y: 20 }, r), false);
  assert.equal(geo.pointInRect(null, r), false);
  assert.equal(geo.pointInRect({ x: 10, y: 20 }, null), false);
  assert.equal(geo.pointInRect({ x: NaN, y: 20 }, r), false);
});

test('chooseDisplayForRect：交集最大者胜出', () => {
  const d = geo.chooseDisplayForRect({ x: 1800, y: 100, width: 320, height: 380 }, dualLR);
  assert.equal(d.id, 2, '窗口大部分在右屏应选右屏');
  const d2 = geo.chooseDisplayForRect({ x: 100, y: 100, width: 320, height: 380 }, dualLR);
  assert.equal(d2.id, 1);
  // 跨屏均分（左 160 / 右 160）时仍取其一（交集最大）。
  const d3 = geo.chooseDisplayForRect({ x: 1760, y: 100, width: 320, height: 380 }, dualLR);
  assert.ok(d3 && (d3.id === 1 || d3.id === 2), '跨屏并集必须有明确归属');
});

test('chooseDisplayForRect：与所有屏不相交时选最近屏', () => {
  // 右屏右侧远处
  assert.equal(geo.chooseDisplayForRect({ x: 5000, y: 100, width: 320, height: 380 }, dualLR).id, 2);
  // 左屏左侧远处
  assert.equal(geo.chooseDisplayForRect({ x: -5000, y: 100, width: 320, height: 380 }, dualLR).id, 1);
  // 上下屏：窗口在两屏下方远处
  assert.equal(geo.chooseDisplayForRect({ x: 100, y: 3000, width: 320, height: 380 }, dualTB).id, 2);
  // 上方远处
  assert.equal(geo.chooseDisplayForRect({ x: 100, y: -3000, width: 320, height: 380 }, dualTB).id, 1);
});

test('chooseDisplayForRect：空/非法 displays 与非法 rect 安全', () => {
  assert.equal(geo.chooseDisplayForRect({ x: 0, y: 0, width: 10, height: 10 }, []), null);
  assert.equal(geo.chooseDisplayForRect({ x: 0, y: 0, width: 10, height: 10 }, null), null);
  // 非法 rect：返回首个显示器兜底，不抛
  assert.equal(geo.chooseDisplayForRect(null, dualLR).id, 1);
  // 过滤坏 display 项
  const messy = [null, {}, { bounds: { x: 0, y: 0, width: 0, height: 0 } }, ...single];
  assert.equal(geo.chooseDisplayForRect({ x: 100, y: 100, width: 320, height: 380 }, messy).id, 1);
});

test('chooseDisplayForPoint：workArea 包含优先于 bounds 包含（任务栏区域归该屏）', () => {
  // 任务栏区域（y=1060）在 bounds 内但不在 workArea 内 → 仍归主屏
  const d = geo.chooseDisplayForPoint({ x: 100, y: 1060 }, single);
  assert.equal(d.id, 1);
  // 位于右屏 workArea
  assert.equal(geo.chooseDisplayForPoint({ x: 2000, y: 500 }, dualLR).id, 2);
  // 位于右屏右边界外一点 → 最近 workArea 仍是右屏
  assert.equal(geo.chooseDisplayForPoint({ x: 4000, y: 500 }, dualLR).id, 2);
  // 位于左屏左侧远处 → 左屏
  assert.equal(geo.chooseDisplayForPoint({ x: -500, y: 500 }, dualLR).id, 1);
  // 两屏交界点（1920,500）：左屏 workArea 右边界不含，右屏含 → 右屏
  assert.equal(geo.chooseDisplayForPoint({ x: 1920, y: 500 }, dualLR).id, 2);
  // 上下屏
  assert.equal(geo.chooseDisplayForPoint({ x: 500, y: 1200 }, dualTB).id, 2);
  assert.equal(geo.chooseDisplayForPoint({ x: 500, y: 1040 }, dualTB).id, 1); // 上屏 workArea 下边界外，归上屏
});

test('chooseDisplayForPoint：空/非法输入安全', () => {
  assert.equal(geo.chooseDisplayForPoint({ x: 0, y: 0 }, []), null);
  assert.equal(geo.chooseDisplayForPoint({ x: 0, y: 0 }, null), null);
  assert.equal(geo.chooseDisplayForPoint(null, dualLR).id, 1);
  assert.equal(geo.chooseDisplayForPoint({ x: 'bad', y: 0 }, dualLR).id, 1);
});

test('clampRectIntoWorkArea：整窗可见、贴边、大于工作区贴左上、取整', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1040 };
  // 已在内
  assert.deepEqual(geo.clampRectIntoWorkArea({ x: 100, y: 100, width: 320, height: 380 }, wa), { x: 100, y: 100 });
  // 越右/下
  assert.deepEqual(geo.clampRectIntoWorkArea({ x: 1900, y: 1000, width: 320, height: 380 }, wa), { x: 1600, y: 660 });
  // 越左/上
  assert.deepEqual(geo.clampRectIntoWorkArea({ x: -100, y: -100, width: 320, height: 380 }, wa), { x: 0, y: 0 });
  // 比工作区还大 → 贴左上
  assert.deepEqual(geo.clampRectIntoWorkArea({ x: 50, y: 50, width: 2000, height: 2000 }, wa), { x: 0, y: 0 });
  // 非整数输入取整
  const r = geo.clampRectIntoWorkArea({ x: 10.4, y: 20.6, width: 320, height: 380 }, wa);
  assert.deepEqual(r, { x: 10, y: 21 });
  // 负坐标工作区
  assert.deepEqual(
    geo.clampRectIntoWorkArea({ x: -2500, y: 100, width: 320, height: 380 }, { x: -1920, y: 0, width: 1920, height: 1080 }),
    { x: -1920, y: 100 }
  );
  // 非法输入不抛
  const bad = geo.clampRectIntoWorkArea(null, null);
  assert.equal(typeof bad.x, 'number');
  assert.equal(typeof bad.y, 'number');
});

test('defaultWindowPosition：单屏主屏右下角（含 margin），取整', () => {
  // workArea 1920x1040；320x380；margin 24 → x=1576, y=636
  assert.deepEqual(geo.defaultWindowPosition(SIZE, single), { x: 1576, y: 636, displayId: 1 });
  // 自定义 margin
  assert.deepEqual(geo.defaultWindowPosition(SIZE, single, 0), { x: 1600, y: 660, displayId: 1 });
  assert.deepEqual(geo.defaultWindowPosition(SIZE, single, 50), { x: 1550, y: 610, displayId: 1 });
  // 负 margin 按 0 处理
  assert.deepEqual(geo.defaultWindowPosition(SIZE, single, -10), { x: 1600, y: 660, displayId: 1 });
});

test('defaultWindowPosition：多屏始终选主屏；主屏不在首位也能找到', () => {
  const displays = [
    mkDisplay(2, 1920, 0, 1920, 1080, { taskbar: 0 }),
    mkDisplay(1, 0, 0, 1920, 1080, { primary: true, taskbar: 40 }),
  ];
  assert.deepEqual(geo.defaultWindowPosition(SIZE, displays), { x: 1576, y: 636, displayId: 1 });
  // 主屏是右屏（负坐标布局）
  const rightPrimary = [
    mkDisplay(2, -1920, 0, 1920, 1080, { taskbar: 0 }),
    mkDisplay(1, 0, 0, 1920, 1080, { primary: true, taskbar: 40 }),
  ];
  assert.deepEqual(geo.defaultWindowPosition(SIZE, rightPrimary), { x: 1576, y: 636, displayId: 1 });
});

test('defaultWindowPosition：没有 primary 标记时用第一块屏；屏幕小于窗口时贴左上', () => {
  const noPrimary = [mkDisplay(7, 100, 100, 800, 600, { taskbar: 0 })];
  assert.deepEqual(geo.defaultWindowPosition(SIZE, noPrimary), { x: 100 + 800 - 320 - 24, y: 100 + 600 - 380 - 24, displayId: 7 });
  const tiny = [mkDisplay(3, 50, 60, 200, 200, { taskbar: 0 })];
  assert.deepEqual(geo.defaultWindowPosition(SIZE, tiny), { x: 50, y: 60, displayId: 3 });
});

test('defaultWindowPosition：空 displays 返回原点；非法 size/margin 用默认', () => {
  assert.deepEqual(geo.defaultWindowPosition(SIZE, []), { x: 0, y: 0, displayId: null });
  assert.deepEqual(geo.defaultWindowPosition(SIZE, null), { x: 0, y: 0, displayId: null });
  // 非法 size 回落 320x380；非法 margin 回落 24
  assert.deepEqual(geo.defaultWindowPosition(null, single), { x: 1576, y: 636, displayId: 1 });
  assert.deepEqual(geo.defaultWindowPosition({ width: 0, height: 380 }, single), { x: 1576, y: 636, displayId: 1 });
  assert.deepEqual(geo.defaultWindowPosition(SIZE, single, NaN), { x: 1576, y: 636, displayId: 1 });
});

test('ensureWindowVisible：单屏内位置保持，不标记 clamped', () => {
  const r = geo.ensureWindowVisible({ x: 100, y: 100 }, SIZE, single);
  assert.deepEqual(r, { x: 100, y: 100, displayId: 1, clamped: false });
  // 右下极限合法位置（1600,660）
  assert.deepEqual(geo.ensureWindowVisible({ x: 1600, y: 660 }, SIZE, single), { x: 1600, y: 660, displayId: 1, clamped: false });
  // 贴任务栏上沿合法（y=660 已是最大）
  assert.equal(geo.ensureWindowVisible({ x: 0, y: 660 }, SIZE, single).clamped, false);
});

test('ensureWindowVisible：部分越界回正（右/下/左/上/负坐标）', () => {
  // 右侧越界 200px
  assert.deepEqual(geo.ensureWindowVisible({ x: 1800, y: 600 }, SIZE, single), { x: 1600, y: 600, displayId: 1, clamped: true });
  // 下方越界（覆盖任务栏）
  assert.deepEqual(geo.ensureWindowVisible({ x: 100, y: 900 }, SIZE, single), { x: 100, y: 660, displayId: 1, clamped: true });
  // 左/上越界（负坐标）
  assert.deepEqual(geo.ensureWindowVisible({ x: -100, y: -100 }, SIZE, single), { x: 0, y: 0, displayId: 1, clamped: true });
  // 仅 y 越界
  assert.deepEqual(geo.ensureWindowVisible({ x: 100, y: -50 }, SIZE, single), { x: 100, y: 0, displayId: 1, clamped: true });
});

test('ensureWindowVisible：屏外坐标（-5000,-5000 / 5000,5000）回正到最近屏', () => {
  const farLeft = geo.ensureWindowVisible({ x: -5000, y: -5000 }, SIZE, single);
  assert.deepEqual(farLeft, { x: 0, y: 0, displayId: 1, clamped: true });
  const farRight = geo.ensureWindowVisible({ x: 5000, y: 5000 }, SIZE, single);
  assert.deepEqual(farRight, { x: 1600, y: 660, displayId: 1, clamped: true });
  // 双屏左右：右侧远处应回到右屏
  const r2 = geo.ensureWindowVisible({ x: 6000, y: 100 }, SIZE, dualLR);
  assert.equal(r2.displayId, 2);
  assert.equal(r2.clamped, true);
  assert.ok(r2.x >= 1920 && r2.x + SIZE.width <= 3840, '窗口应完整落在右屏');
});

test('ensureWindowVisible：双屏左右，保留所在屏坐标', () => {
  // 右屏内
  const r = geo.ensureWindowVisible({ x: 2500, y: 300 }, SIZE, dualLR);
  assert.deepEqual(r, { x: 2500, y: 300, displayId: 2, clamped: false });
  // 右屏右下越界 → 夹到右屏右下
  const r2 = geo.ensureWindowVisible({ x: 3800, y: 900 }, SIZE, dualLR);
  assert.deepEqual(r2, { x: 3520, y: 700, displayId: 2, clamped: true });
  // 跨屏（大部分在右屏）→ 归右屏并夹紧
  const r3 = geo.ensureWindowVisible({ x: 1850, y: 100 }, SIZE, dualLR);
  // 左屏交集 70x380=26600，右屏交集 250x380=95000 → 右屏；x=1850 越右屏左界 → 1920
  assert.deepEqual(r3, { x: 1920, y: 100, displayId: 2, clamped: true });
});

test('ensureWindowVisible：双屏上下，保留所在屏；上屏越界夹入上屏', () => {
  const bottom = geo.ensureWindowVisible({ x: 800, y: 1200 }, SIZE, dualTB);
  assert.deepEqual(bottom, { x: 800, y: 1200, displayId: 2, clamped: false });
  const bottomClamp = geo.ensureWindowVisible({ x: 1900, y: 1700 }, SIZE, dualTB);
  assert.deepEqual(bottomClamp, { x: 1600, y: 1700, displayId: 2, clamped: true });
  // 上屏内 y=600
  assert.deepEqual(geo.ensureWindowVisible({ x: 300, y: 600 }, SIZE, dualTB), { x: 300, y: 600, displayId: 1, clamped: false });
});

test('ensureWindowVisible：负坐标副屏（主屏左侧）正常恢复与回正', () => {
  const inside = geo.ensureWindowVisible({ x: -1000, y: 100 }, SIZE, dualNeg);
  assert.deepEqual(inside, { x: -1000, y: 100, displayId: 2, clamped: false });
  // 超出副屏左侧 → 夹到副屏左界 -1920
  const out = geo.ensureWindowVisible({ x: -2500, y: 100 }, SIZE, dualNeg);
  assert.deepEqual(out, { x: -1920, y: 100, displayId: 2, clamped: true });
  // 窗口在副屏右边界越界（x=-100，宽 320 → 跨到主屏 220）→ 归副屏（交集 100 vs 220？实际按面积：副屏 100*380=38000，主屏 220*380=83600 → 主屏）
  const cross = geo.ensureWindowVisible({ x: -100, y: 100 }, SIZE, dualNeg);
  assert.equal(cross.displayId, 1);
  assert.ok(cross.x >= 0);
});

test('ensureWindowVisible：空/非法输入安全不抛', () => {
  const a = geo.ensureWindowVisible({ x: 100, y: 200 }, SIZE, []);
  assert.deepEqual(a, { x: 100, y: 200, displayId: null, clamped: false });
  const b = geo.ensureWindowVisible(null, null, null);
  assert.equal(typeof b.x, 'number');
  assert.equal(typeof b.y, 'number');
  assert.equal(b.displayId, null);
  assert.equal(typeof b.clamped, 'boolean');
  // 非整数取整
  const c = geo.ensureWindowVisible({ x: 100.6, y: 200.4 }, SIZE, single);
  // 取整本身不算「回正」，位置仍完全可见 → clamped=false
  assert.deepEqual(c, { x: 101, y: 200, displayId: 1, clamped: false });
  // 缺 size 时仅保证点落在工作区内
  const d = geo.ensureWindowVisible({ x: 3000, y: 3000 }, null, single);
  assert.equal(d.displayId, 1);
  assert.ok(d.x <= 1920 && d.y <= 1040);
});

test('clampWindowToDisplayAtPoint：夹在光标所在显示器工作区内', () => {
  // 光标在左屏 workArea，窗口被拖到右屏 → 拉回左屏右下
  const r = geo.clampWindowToDisplayAtPoint({ x: 2000, y: 200 }, SIZE, dualLR, { x: 100, y: 100 });
  assert.deepEqual(r, { x: 1600, y: 200, displayId: 1, clamped: true });
  // 光标在右屏，窗口被拖到左侧 → 拉到右屏左界
  const r2 = geo.clampWindowToDisplayAtPoint({ x: 100, y: 200 }, SIZE, dualLR, { x: 2000, y: 500 });
  assert.deepEqual(r2, { x: 1920, y: 200, displayId: 2, clamped: true });
  // 光标在右屏且窗口已在右屏内 → 不夹紧
  const r3 = geo.clampWindowToDisplayAtPoint({ x: 2500, y: 300 }, SIZE, dualLR, { x: 2600, y: 400 });
  assert.deepEqual(r3, { x: 2500, y: 300, displayId: 2, clamped: false });
  // 光标在右屏 workArea 内但窗口 y 低于工作区底 → y 夹到 700
  const r4 = geo.clampWindowToDisplayAtPoint({ x: 2500, y: 900 }, SIZE, dualLR, { x: 2600, y: 950 });
  assert.deepEqual(r4, { x: 2500, y: 700, displayId: 2, clamped: true });
});

test('clampWindowToDisplayAtPoint：光标在任务栏（bounds 内 workArea 外）仍归该屏', () => {
  const r = geo.clampWindowToDisplayAtPoint({ x: 100, y: 900 }, SIZE, single, { x: 100, y: 1070 });
  // 光标 y=1070 在任务栏，归主屏；窗口夹到 y=660
  assert.deepEqual(r, { x: 100, y: 660, displayId: 1, clamped: true });
});

test('clampWindowToDisplayAtPoint：空 displays / 非法 point 安全', () => {
  const a = geo.clampWindowToDisplayAtPoint({ x: 100, y: 200 }, SIZE, [], { x: 0, y: 0 });
  assert.deepEqual(a, { x: 100, y: 200, displayId: null, clamped: false });
  // point 非法 → 退回用窗口位置选屏
  const b = geo.clampWindowToDisplayAtPoint({ x: 2500, y: 300 }, SIZE, dualLR, null);
  assert.equal(b.displayId, 2);
  const c = geo.clampWindowToDisplayAtPoint(null, null, null, null);
  assert.equal(typeof c.x, 'number');
  assert.equal(typeof c.y, 'number');
  // 无 size 时至少保证点落屏
  const d = geo.clampWindowToDisplayAtPoint({ x: 5000, y: 200 }, null, dualLR, { x: 2000, y: 200 });
  assert.equal(d.displayId, 2);
  assert.ok(d.x <= 3840 && d.y <= 1080);
});

test('显示对象 bounds 缺失时回退 workArea；非法尺寸/坐标被过滤', () => {
  const displays = [
    { id: 1, workArea: { x: 0, y: 0, width: 1000, height: 800 } },
    { id: 2, bounds: { x: 1000, y: 0, width: 1000, height: 800 }, workArea: { x: 1000, y: 0, width: 1000, height: 760 } },
    { id: 3, workArea: { x: 'x', y: 0, width: 10, height: 10 } },
  ];
  const d = geo.chooseDisplayForPoint({ x: 500, y: 400 }, displays);
  assert.equal(d.id, 1);
  assert.deepEqual(d.bounds, d.workArea);
  assert.equal(geo.chooseDisplayForPoint({ x: 1500, y: 400 }, displays).id, 2);
});
