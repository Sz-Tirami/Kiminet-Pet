/* Hakimi 桌宠 · 交互纯逻辑：拖拽阈值、双击判定、穿透状态去重（UMD） */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiShared = root.HakimiShared || {};
    root.HakimiShared.interaction = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_DRAG_THRESHOLD_PX = 4;
  var DEFAULT_DOUBLE_CLICK_WINDOW_MS = 320;
  var DEFAULT_DOUBLE_CLICK_DISTANCE_PX = 6;

  function exceedsDragThreshold(startX, startY, currentX, currentY, threshold) {
    var limit = typeof threshold === 'number' && isFinite(threshold) && threshold >= 0 ? threshold : DEFAULT_DRAG_THRESHOLD_PX;
    var dx = currentX - startX;
    var dy = currentY - startY;
    return dx * dx + dy * dy > limit * limit;
  }

  function computeDesiredIgnore(input) {
    var interactive = !!(input && input.interactive);
    var dragging = !!(input && input.dragging);
    return !(interactive || dragging);
  }

  /**
   * 鼠标穿透状态闸门：只有期望值变化时才报告 changed，避免 mousemove 高频刷 IPC。
   */
  function createIgnoreGate(initial) {
    var sent = initial !== false;
    var changes = 0;
    return {
      update: function (ignore) {
        var next = !!ignore;
        var previous = sent;
        if (next === sent) {
          return { ignore: sent, changed: false, previous: previous };
        }
        sent = next;
        changes += 1;
        return { ignore: sent, changed: true, previous: previous };
      },
      get: function () {
        return sent;
      },
      set: function (value) {
        sent = !!value;
        return sent;
      },
      getChanges: function () {
        return changes;
      },
      reset: function (value) {
        sent = value === undefined ? true : !!value;
        changes = 0;
        return sent;
      },
    };
  }

  /**
   * 双击判定：不依赖原生 dblclick；第一次点击返回 single，窗口内同位置第二次返回 double。
   */
  function createDoubleClickTracker(options) {
    var opts = options || {};
    var windowMs = typeof opts.windowMs === 'number' && isFinite(opts.windowMs) && opts.windowMs > 0 ? opts.windowMs : DEFAULT_DOUBLE_CLICK_WINDOW_MS;
    var distancePx = typeof opts.distancePx === 'number' && isFinite(opts.distancePx) && opts.distancePx >= 0 ? opts.distancePx : DEFAULT_DOUBLE_CLICK_DISTANCE_PX;
    var last = null;
    return {
      register: function (click) {
        var x = click && typeof click.x === 'number' ? click.x : 0;
        var y = click && typeof click.y === 'number' ? click.y : 0;
        var time = click && typeof click.time === 'number' ? click.time : Date.now();
        if (last) {
          var dt = time - last.time;
          var dx = x - last.x;
          var dy = y - last.y;
          var withinTime = dt >= 0 && dt <= windowMs;
          var withinDistance = dx * dx + dy * dy <= distancePx * distancePx;
          if (withinTime && withinDistance) {
            last = null;
            return 'double';
          }
        }
        last = { x: x, y: y, time: time };
        return 'single';
      },
      getLast: function () {
        return last ? { x: last.x, y: last.y, time: last.time } : null;
      },
      reset: function () {
        last = null;
      },
    };
  }

  return {
    DEFAULT_DRAG_THRESHOLD_PX: DEFAULT_DRAG_THRESHOLD_PX,
    DEFAULT_DOUBLE_CLICK_WINDOW_MS: DEFAULT_DOUBLE_CLICK_WINDOW_MS,
    DEFAULT_DOUBLE_CLICK_DISTANCE_PX: DEFAULT_DOUBLE_CLICK_DISTANCE_PX,
    exceedsDragThreshold: exceedsDragThreshold,
    computeDesiredIgnore: computeDesiredIgnore,
    createIgnoreGate: createIgnoreGate,
    createDoubleClickTracker: createDoubleClickTracker,
  };
});
