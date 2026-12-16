'use strict';

/* 单元测试：src/renderer/js/chat-ui.js 阅读体验增强（长回复延长时间 / 悬停暂停 / 调试与回归）
 * 轻量纯 Node：使用假 DOM 对象与注入的伪定时器，不依赖 jsdom、不真实等待计时器。 */
const test = require('node:test');
const assert = require('node:assert/strict');

const chat = require('../../src/renderer/js/chat-ui.js');
const {
  create,
  computeBubbleAutoHideMs,
  FALLBACK_REPLY,
  DEFAULT_REPLY_DELAY_MS,
  DEFAULT_BUBBLE_AUTO_HIDE_MS,
  DEFAULT_FADE_MS,
} = chat;

function repeat(ch, n) {
  return new Array(n + 1).join(ch);
}

function createFakeElement(extra) {
  const listeners = {};
  const classes = new Set();
  const el = {
    hidden: false,
    textContent: '',
    value: '',
    disabled: false,
    scrollTop: 40,
    classList: {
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
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatch(type, ev) {
      const list = (listeners[type] || []).slice();
      for (let i = 0; i < list.length; i += 1) list[i](ev || {});
    },
    listenerCount(type) {
      return (listeners[type] || []).length;
    },
    focus() {},
    blur() {},
  };
  if (extra) Object.assign(el, extra);
  return el;
}

/**
 * 构造假环境：伪 setTimeout/clearTimeout 记录 { id, fn, delay, cleared }，测试手动 runTimer 触发。
 */
function makeRig(overrides) {
  const elements = {
    layerEl: createFakeElement(),
    bubbleEl: createFakeElement({ hidden: true }),
    bubbleTextEl: createFakeElement(),
    bubbleCloseEl: createFakeElement(),
    formEl: createFakeElement({ hidden: true }),
    inputEl: createFakeElement(),
    sendEl: createFakeElement(),
  };
  const timers = [];
  let nextId = 0;
  function setT(fn, ms) {
    const id = (nextId += 1);
    timers.push({ id, fn, delay: ms, cleared: false });
    return id;
  }
  function clearT(id) {
    for (let i = 0; i < timers.length; i += 1) {
      if (timers[i].id === id) {
        timers[i].cleared = true;
        return;
      }
    }
  }
  const opts = Object.assign(
    {
      win: null,
      doc: null,
      bridge: null,
      petApi: null,
      console: { warn() {} },
      onLayoutChange() {},
      setTimeout: setT,
      clearTimeout: clearT,
      fadeMs: 0,
    },
    elements,
    overrides || {}
  );
  const api = create(opts);
  function activeTimers(delay) {
    return timers.filter(function (t) {
      return !t.cleared && (delay === undefined || t.delay === delay);
    });
  }
  function runTimer(t) {
    assert.ok(t && !t.cleared, '定时器应处于待触发状态');
    t.cleared = true;
    t.fn();
  }
  return { api, elements, timers, activeTimers, runTimer };
}

test('导出常量保持兼容，并新增 computeBubbleAutoHideMs', () => {
  assert.equal(FALLBACK_REPLY, '哼……本喵现在没心情理你，等下再说啦。');
  assert.equal(DEFAULT_REPLY_DELAY_MS, 400);
  assert.equal(DEFAULT_BUBBLE_AUTO_HIDE_MS, 6000);
  assert.equal(DEFAULT_FADE_MS, 240);
  assert.equal(typeof computeBubbleAutoHideMs, 'function');
});

test('computeBubbleAutoHideMs：短文本用 base、超 36 字逐字递增、上限 24000、base=0 返回 0', () => {
  assert.equal(computeBubbleAutoHideMs('短', 6000), 6000);
  assert.equal(computeBubbleAutoHideMs(repeat('字', 36), 6000), 6000);
  assert.equal(computeBubbleAutoHideMs('', 6000), 6000);
  assert.equal(computeBubbleAutoHideMs(null, 6000), 6000);
  // 37 字：多 1 字 +90ms
  assert.equal(computeBubbleAutoHideMs(repeat('字', 37), 6000), 6090);
  // 60 字：多 24 字 +2160ms
  assert.equal(computeBubbleAutoHideMs(repeat('字', 60), 6000), 8160);
  // 0 基础：不自动隐藏
  assert.equal(computeBubbleAutoHideMs(repeat('字', 200), 0), 0);
  assert.equal(computeBubbleAutoHideMs('短', 0), 0);
  // 上限 max(base, 24000)
  assert.equal(computeBubbleAutoHideMs(repeat('字', 400), 6000), 24000);
  assert.equal(computeBubbleAutoHideMs(repeat('字', 240), 6000), 24000);
  // base 大于 24000 时上限为 base 本身（不缩短也不延长）
  assert.equal(computeBubbleAutoHideMs(repeat('字', 100), 30000), 30000);
  // 自定义基础值同样递增
  assert.equal(computeBubbleAutoHideMs(repeat('字', 40), 1000), 1360);
  // 缺省 base 按默认 6000 处理
  assert.equal(computeBubbleAutoHideMs(repeat('字', 40)), 6360);
});

test('showBubble 长文本自动隐藏延迟被延长（伪定时器捕获 delay 并触发后隐藏）', () => {
  const rig = makeRig();
  const { api, elements, activeTimers, runTimer } = rig;
  const longText = repeat('喵', 60);
  assert.equal(api.showBubble(longText), true);

  const autoHide = activeTimers(8160);
  assert.equal(autoHide.length, 1, '应按 8160ms 安排自动隐藏定时器');
  const showTimer = activeTimers(0);
  assert.equal(showTimer.length, 1, 'is-visible 仍由 0ms 定时器触发');
  runTimer(showTimer[0]);
  assert.ok(elements.bubbleEl.classList.contains('is-visible'));
  assert.equal(elements.bubbleTextEl.scrollTop, 0, '新文本写入后滚动位置归零');
  assert.equal(elements.bubbleEl.hidden, false);

  runTimer(autoHide[0]);
  assert.equal(elements.bubbleEl.hidden, true, '延长后的定时器触发后气泡隐藏');
  assert.ok(!elements.bubbleEl.classList.contains('is-visible'));
});

test('短文本仍按基础 bubbleAutoHideMs 计时；bubbleAutoHideMs=0 不安排自动隐藏', () => {
  const rig = makeRig();
  rig.api.showBubble('短回复');
  assert.equal(rig.activeTimers(6000).length, 1);
  assert.equal(rig.activeTimers(8160).length, 0);

  const rig0 = makeRig({ bubbleAutoHideMs: 0 });
  rig0.api.showBubble(repeat('喵', 120));
  const delays = rig0.activeTimers().map(function (t) {
    return t.delay;
  });
  assert.deepEqual(delays, [0], '仅 is-visible 的 0ms 定时器，无自动隐藏定时器');
});

test('悬停暂停自动隐藏，移出后按当前文本重新计时并最终隐藏', () => {
  const rig = makeRig();
  const { api, elements, activeTimers, runTimer } = rig;
  const longText = repeat('喵', 60);
  api.showBubble(longText);
  runTimer(activeTimers(0)[0]);
  const oldAutoHide = activeTimers(8160)[0];
  assert.ok(oldAutoHide);

  // 悬停：清除定时器、不隐藏、状态标记
  elements.bubbleEl.dispatch('mouseenter');
  assert.equal(oldAutoHide.cleared, true, 'mouseenter 应清除自动隐藏定时器');
  assert.equal(activeTimers(8160).length, 0);
  assert.equal(api.getDebugInfo().bubbleHovered, true);
  assert.ok(elements.bubbleEl.classList.contains('is-hovered'));

  // 即使旧回调被误触发，悬停中也不隐藏
  oldAutoHide.fn();
  assert.equal(elements.bubbleEl.hidden, false, '悬停中不得隐藏气泡');
  assert.ok(elements.bubbleEl.classList.contains('is-visible'));

  // 移出：重新安排定时器（延迟仍按长文本计算）
  elements.bubbleEl.dispatch('mouseleave');
  assert.equal(api.getDebugInfo().bubbleHovered, false);
  assert.ok(!elements.bubbleEl.classList.contains('is-hovered'));
  const newAutoHide = activeTimers(8160);
  assert.equal(newAutoHide.length, 1, 'mouseleave 后应按当前文本重新计时');
  assert.notEqual(newAutoHide[0].id, oldAutoHide.id);

  runTimer(newAutoHide[0]);
  assert.equal(elements.bubbleEl.hidden, true);
  assert.equal(api.getDebugInfo().bubbleVisible, false);
});

test('showBubble 新消息重置悬停状态并重新计时；已隐藏时 mouseleave 不再计时', () => {
  const rig = makeRig();
  const { api, elements, activeTimers, runTimer } = rig;
  api.showBubble(repeat('喵', 60));
  runTimer(activeTimers(0)[0]);
  elements.bubbleEl.dispatch('mouseenter');
  assert.equal(api.getDebugInfo().bubbleHovered, true);

  // 新消息到来：悬停态重置，旧 class 清理，重新安排延长后的自动隐藏
  api.showBubble(repeat('喵', 37));
  const info = api.getDebugInfo();
  assert.equal(info.bubbleHovered, false);
  assert.equal(info.bubbleText, repeat('喵', 37));
  assert.ok(!elements.bubbleEl.classList.contains('is-hovered'));
  const reScheduled = activeTimers(6090);
  assert.equal(reScheduled.length, 1, '新消息应按新文本长度 6090ms 重新计时');

  // 先隐藏，再 mouseleave：不应重新计时
  api.hideBubble(true);
  elements.bubbleEl.dispatch('mouseleave');
  assert.equal(activeTimers().length, 0, '气泡已隐藏时 mouseleave 不应安排定时器');
  assert.equal(api.getDebugInfo().bubbleHovered, false);
});

test('getDebugInfo 包含 bubbleHovered 且保持原有字段', () => {
  const rig = makeRig();
  const info = rig.api.getDebugInfo();
  for (const key of ['open', 'sending', 'bubbleVisible', 'bubbleText', 'bubbleHovered', 'lastStableState', 'lastReply']) {
    assert.ok(key in info, `getDebugInfo 缺少字段 ${key}`);
  }
  assert.equal(info.bubbleHovered, false);
  rig.elements.bubbleEl.dispatch('mouseenter');
  assert.equal(rig.api.getDebugInfo().bubbleHovered, true);
  rig.elements.bubbleEl.dispatch('mouseleave');
  assert.equal(rig.api.getDebugInfo().bubbleHovered, false);
});

test('destroy 移除 mouseenter/mouseleave 监听、清理定时器且回调不再隐藏', () => {
  const rig = makeRig();
  const { api, elements, activeTimers, runTimer } = rig;
  assert.equal(elements.bubbleEl.listenerCount('mouseenter'), 1);
  assert.equal(elements.bubbleEl.listenerCount('mouseleave'), 1);

  api.showBubble(repeat('喵', 60));
  runTimer(activeTimers(0)[0]);
  const autoHide = activeTimers(8160)[0];
  elements.bubbleEl.dispatch('mouseenter');
  api.showBubble(repeat('喵', 60)); // 重置 hover 并重新计时

  api.destroy();
  assert.equal(elements.bubbleEl.listenerCount('mouseenter'), 0, 'destroy 应移除 mouseenter 监听');
  assert.equal(elements.bubbleEl.listenerCount('mouseleave'), 0, 'destroy 应移除 mouseleave 监听');
  assert.equal(api.getDebugInfo().bubbleHovered, false);
  assert.equal(activeTimers().length, 0, 'destroy 应清理全部定时器');
  assert.equal(elements.bubbleEl.hidden, true);

  // 旧定时器回调 / 旧事件分发在 destroy 后不得再改变气泡
  autoHide.fn();
  elements.bubbleEl.dispatch('mouseenter');
  elements.bubbleEl.dispatch('mouseleave');
  assert.equal(elements.bubbleEl.hidden, true);
  assert.equal(api.getDebugInfo().bubbleHovered, false);
  assert.equal(api.showBubble('销毁后'), false);
  assert.equal(activeTimers().length, 0);
});

test('基本回归：showBubble 写 textContent、0ms 后加 is-visible，hideBubble(true) 立即隐藏', () => {
  const rig = makeRig();
  const { api, elements, activeTimers, runTimer } = rig;
  assert.equal(api.showBubble('  你好呀  '), true);
  assert.equal(elements.bubbleTextEl.textContent, '你好呀', '仅用 textContent 写入并 trim');
  assert.equal(elements.bubbleEl.hidden, false);
  assert.ok(!elements.bubbleEl.classList.contains('is-visible'), '下一 tick 前不带 is-visible');
  const info1 = api.getDebugInfo();
  assert.equal(info1.bubbleVisible, false);
  assert.equal(info1.bubbleText, '你好呀');
  assert.equal(info1.lastReply, '你好呀');

  runTimer(activeTimers(0)[0]);
  assert.ok(elements.bubbleEl.classList.contains('is-visible'));
  assert.equal(api.getDebugInfo().bubbleVisible, true);

  api.hideBubble(true);
  assert.equal(elements.bubbleEl.hidden, true);
  assert.ok(!elements.bubbleEl.classList.contains('is-visible'));
  assert.equal(api.getDebugInfo().bubbleVisible, false);
  assert.equal(activeTimers().length, 0, 'hideBubble 应清理所有气泡定时器');

  // 空文本不展示
  assert.equal(api.showBubble('   '), false);
  assert.equal(api.showBubble(null), false);
});

test('滚动位置：每次新文本写入后 scrollTop 归零，长文本仍直接写入 textContent', () => {
  const rig = makeRig();
  const longText = repeat('长文本，', 30) + '\n第二段';
  rig.elements.bubbleTextEl.scrollTop = 120;
  assert.equal(rig.api.showBubble(longText), true);
  assert.equal(rig.elements.bubbleTextEl.scrollTop, 0);
  assert.equal(rig.elements.bubbleTextEl.textContent, longText);
});
