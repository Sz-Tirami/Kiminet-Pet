/* Hakimi 桌宠 · 交互控制（契约 §8 / §9）
 *
 * 职责：
 *  - mousemove（rAF 节流）：命中测试 → body.pet-hover 光标 + 期望 ignore；
 *    经 shared createIgnoreGate(初始 true，与主进程初始 true 对齐) 去重，仅变化时调用 window.hakimi.setIgnoreMouseEvents；
 *  - mousedown（左键且命中）：
 *      · 命中聊天 UI（[data-ui-interactive]，由 hitTest.isUiAt / elementFromPoint 判定）→ 只确保 ignore=false、
 *        不改光标、不 preventDefault，直接放行让输入框/按钮获得焦点与原生点击；
 *      · 命中宠物本体 → preventDefault，进入 pending，保持 ignore=false；
 *  - pending 下位移超过 settings.window.dragThresholdPx → dragging：调用 dragBegin()，body.is-dragging；
 *    拖拽期间不再逐帧 IPC（主进程轮询光标）；
 *  - mouseup：dragging → dragEnd() 并重算命中/光标；否则进入双击判定（不依赖原生 dblclick），
 *    double → onDoubleClick 流程；single → 可选 onSingleClick；
 *  - document.documentElement mouseleave（非拖拽）立即 ignore=true；blur / visibilitychange(hidden) 结束拖拽并兜底；
 *  - 不阻止 contextmenu；阻止 selectstart / dragstart；所有桥调用 catch + console.warn，不产生未处理拒绝；
 *  - 不使用 -webkit-app-region，不依赖原生 dblclick。
 *
 * 浏览器中暴露 window.HakimiInteraction = { create(options) }；同时支持 Node require。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiInteraction = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 共享交互逻辑缺失时的内置兜底（正常路径始终使用 src/shared/interaction-logic.js）
  var FALLBACK_LOGIC = {
    exceedsDragThreshold: function (startX, startY, currentX, currentY, threshold) {
      var limit = typeof threshold === 'number' && isFinite(threshold) && threshold >= 0 ? threshold : 4;
      var dx = currentX - startX;
      var dy = currentY - startY;
      return dx * dx + dy * dy > limit * limit;
    },
    computeDesiredIgnore: function (input) {
      var interactive = !!(input && input.interactive);
      var dragging = !!(input && input.dragging);
      return !(interactive || dragging);
    },
    createIgnoreGate: function (initial) {
      var sent = initial !== false;
      return {
        update: function (ignore) {
          var next = !!ignore;
          var previous = sent;
          if (next === sent) return { ignore: sent, changed: false, previous: previous };
          sent = next;
          return { ignore: sent, changed: true, previous: previous };
        },
        get: function () {
          return sent;
        },
        reset: function (value) {
          sent = value === undefined ? true : !!value;
          return sent;
        },
      };
    },
    createDoubleClickTracker: function (options) {
      var opts = options || {};
      var windowMs =
        typeof opts.windowMs === 'number' && isFinite(opts.windowMs) && opts.windowMs > 0 ? opts.windowMs : 320;
      var distancePx =
        typeof opts.distancePx === 'number' && isFinite(opts.distancePx) && opts.distancePx >= 0
          ? opts.distancePx
          : 6;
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
            if (dt >= 0 && dt <= windowMs && dx * dx + dy * dy <= distancePx * distancePx) {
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
    },
  };

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function readNumber(value, fallback, min, max) {
    if (!isFiniteNumber(value)) return fallback;
    if (value < min || value > max) return fallback;
    return value;
  }

  function create(options) {
    var opts = options || {};
    var win = opts.window || (typeof window !== 'undefined' ? window : null);
    var doc = opts.document || (typeof document !== 'undefined' ? document : null);
    var consoleObj = opts.console || (typeof console !== 'undefined' ? console : null);
    var bridge = opts.bridge !== undefined ? opts.bridge : win && win.hakimi;
    var hitTest = opts.hitTest || null;
    var onDoubleClick = typeof opts.onDoubleClick === 'function' ? opts.onDoubleClick : null;
    var onSingleClick = typeof opts.onSingleClick === 'function' ? opts.onSingleClick : null;
    var onHoverChange = typeof opts.onHoverChange === 'function' ? opts.onHoverChange : null;
    var body = (doc && doc.body) || null;
    var docEl = (doc && (doc.documentElement || doc)) || null;

    var settings = {};
    if (typeof opts.getSettings === 'function') {
      try {
        settings = opts.getSettings() || {};
      } catch (err) {
        settings = {};
      }
    } else if (opts.settings && typeof opts.settings === 'object') {
      settings = opts.settings;
    }
    var windowSettings = settings.window || {};
    var petSettings = settings.pet || {};
    var dragThreshold = readNumber(windowSettings.dragThresholdPx, 4, 0, 1000);
    var doubleClickWindowMs = readNumber(petSettings.doubleClickWindowMs, 320, 1, 60000);
    var doubleClickDistancePx = readNumber(petSettings.doubleClickDistancePx, 6, 0, 1000);

    var logic = opts.logic || (win && win.HakimiShared && win.HakimiShared.interaction) || null;
    var fallbackLogicUsed = false;
    if (
      !logic ||
      typeof logic.exceedsDragThreshold !== 'function' ||
      typeof logic.computeDesiredIgnore !== 'function' ||
      typeof logic.createIgnoreGate !== 'function' ||
      typeof logic.createDoubleClickTracker !== 'function'
    ) {
      logic = FALLBACK_LOGIC;
      fallbackLogicUsed = true;
    }

    var ignoreGate = logic.createIgnoreGate(true);
    var tracker = logic.createDoubleClickTracker({
      windowMs: doubleClickWindowMs,
      distancePx: doubleClickDistancePx,
    });

    var rafId = null;
    var dragState = 'idle'; // 'idle' | 'pending' | 'dragging'
    var press = null; // { startX, startY, startTime }
    var pointer = null; // 最近一次鼠标客户端坐标 { x, y }
    var hovering = false;
    var destroyed = false;
    var warnedOnce = {};

    function warn(message, err) {
      if (!consoleObj || typeof consoleObj.warn !== 'function') return;
      try {
        if (err !== undefined && err !== null) {
          consoleObj.warn('[Hakimi] ' + message + '：' + (err && err.message ? err.message : String(err)));
        } else {
          consoleObj.warn('[Hakimi] ' + message);
        }
      } catch (e) {
        /* ignore */
      }
    }

    function warnOnce(key, message, err) {
      if (warnedOnce[key]) return;
      warnedOnce[key] = true;
      warn(message, err);
    }

    if (fallbackLogicUsed) warn('共享交互逻辑 window.HakimiShared.interaction 不可用，使用内置兜底实现');

    /** 调用 window.hakimi 的异步方法：同步异常与 Promise 拒绝都被捕获并 warn，绝不产生未处理拒绝。 */
    function callBridge(method, arg) {
      if (!bridge || typeof bridge[method] !== 'function') {
        warnOnce('missing:' + method, 'window.hakimi.' + method + ' 不可用，已跳过该调用');
        return Promise.resolve(null);
      }
      var result;
      try {
        result = arguments.length > 1 ? bridge[method](arg) : bridge[method]();
      } catch (err) {
        warnOnce('fail:' + method + ':' + (err && err.message ? err.message : String(err)), '调用 window.hakimi.' + method + ' 失败', err);
        return Promise.resolve(null);
      }
      return Promise.resolve(result).then(
        function (value) {
          return value;
        },
        function (err) {
          warnOnce(
            'fail:' + method + ':' + (err && err.message ? err.message : String(err)),
            '调用 window.hakimi.' + method + ' 失败',
            err
          );
          return null;
        }
      );
    }

    function isHit(x, y) {
      if (!hitTest || typeof hitTest.isInteractiveAt !== 'function') return false;
      try {
        return !!hitTest.isInteractiveAt(x, y);
      } catch (err) {
        warnOnce('hit-error', '命中测试异常，按未命中处理', err);
        return false;
      }
    }

    /** 是否落在聊天 UI 上：优先 hitTest.isUiAt，缺失时用 elementFromPoint 兜底。 */
    function isUiAt(x, y) {
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) return false;
      if (hitTest && typeof hitTest.isUiAt === 'function') {
        try {
          return !!hitTest.isUiAt(x, y);
        } catch (err) {
          warnOnce('hit-ui-error', '聊天界面命中测试异常，按非界面处理', err);
        }
      }
      if (!doc || typeof doc.elementFromPoint !== 'function') return false;
      try {
        var el = doc.elementFromPoint(x, y);
        if (!el || typeof el.closest !== 'function') return false;
        return !!el.closest('[data-ui-interactive]');
      } catch (err) {
        return false;
      }
    }

    function setHover(next) {
      next = !!next;
      if (hovering === next) return;
      hovering = next;
      if (body && body.classList) {
        try {
          if (next) body.classList.add('pet-hover');
          else body.classList.remove('pet-hover');
        } catch (err) {
          /* ignore */
        }
      }
      if (onHoverChange) {
        try {
          onHoverChange(next);
        } catch (err) {
          warnOnce('hover-callback-error', '悬停状态回调执行失败', err);
        }
      }
    }

    function setDraggingClass(next) {
      if (!body || !body.classList) return;
      try {
        if (next) body.classList.add('is-dragging');
        else body.classList.remove('is-dragging');
      } catch (err) {
        /* ignore */
      }
    }

    function applyIgnore(desired) {
      var result = ignoreGate.update(!!desired);
      if (result && result.changed) callBridge('setIgnoreMouseEvents', result.ignore);
      return result;
    }

    function cancelScheduledUpdate() {
      if (rafId === null) return;
      if (win && typeof win.cancelAnimationFrame === 'function') {
        try {
          win.cancelAnimationFrame(rafId);
        } catch (err) {
          /* ignore */
        }
      } else {
        clearTimeout(rafId);
      }
      rafId = null;
    }

    function scheduleUpdate() {
      if (rafId !== null) return;
      if (win && typeof win.requestAnimationFrame === 'function') {
        rafId = win.requestAnimationFrame(function () {
          rafId = null;
          runUpdate();
        });
      } else {
        rafId = setTimeout(function () {
          rafId = null;
          runUpdate();
        }, 16);
      }
    }

    /** 依据坐标刷新光标与穿透期望；pending（按下未拖动）期间保持 ignore=false。 */
    function refreshAt(x, y) {
      var ui = isUiAt(x, y);
      var hit = isHit(x, y);
      setHover(hit && !ui); // 鼠标在聊天 UI 上不显示 grab 光标
      var interactive = hit || ui || dragState === 'pending';
      applyIgnore(
        logic.computeDesiredIgnore({
          interactive: interactive,
          dragging: dragState === 'dragging',
        })
      );
    }

    function runUpdate() {
      if (destroyed || dragState === 'dragging' || !pointer) return;
      if (
        dragState === 'pending' &&
        press &&
        logic.exceedsDragThreshold(press.startX, press.startY, pointer.x, pointer.y, dragThreshold)
      ) {
        beginDrag();
        return;
      }
      refreshAt(pointer.x, pointer.y);
    }

    function beginDrag() {
      dragState = 'dragging';
      setHover(false);
      setDraggingClass(true);
      applyIgnore(false); // 已在 pending 保持 false；此处仅兜底（gate 去重，不会重复 IPC）
      tracker.reset();
      callBridge('dragBegin');
    }

    function endDrag() {
      dragState = 'idle';
      press = null;
      setDraggingClass(false);
      tracker.reset();
      callBridge('dragEnd');
    }

    function onMouseMove(ev) {
      if (destroyed || !ev) return;
      var x = ev.clientX;
      var y = ev.clientY;
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) return;
      pointer = { x: x, y: y };
      if (dragState === 'dragging') return; // 拖拽由主进程轮询光标；渲染层不再逐帧处理/IPC
      scheduleUpdate();
    }

    function onMouseDown(ev) {
      if (destroyed || !ev || ev.button !== 0) return; // 只处理左键；右键/中键不拦截
      if (dragState !== 'idle') return;
      var x = ev.clientX;
      var y = ev.clientY;
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) return;
      pointer = { x: x, y: y };
      if (isUiAt(x, y)) {
        // 聊天 UI：绝不 preventDefault / 不进入 pending/drag，让输入框/按钮正常聚焦与点击
        setHover(false);
        applyIgnore(false);
        return;
      }
      var hit = isHit(x, y);
      if (!hit) {
        // 正常 ignore=true 时不会收到；若因状态残留/合成事件到达，立即恢复穿透并放行
        setHover(false);
        applyIgnore(true);
        return;
      }
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      press = { startX: x, startY: y, startTime: Date.now() };
      dragState = 'pending';
      setHover(true);
      applyIgnore(false); // 保持/确保 ignore=false（gate 已 false 时不发 IPC）
    }

    function onMouseUp(ev) {
      if (destroyed || !ev || ev.button !== 0) return;
      if (dragState === 'idle') return;
      var x = ev.clientX;
      var y = ev.clientY;
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
        x = pointer ? pointer.x : 0;
        y = pointer ? pointer.y : 0;
      }
      pointer = { x: x, y: y };
      if (dragState === 'dragging') {
        endDrag();
        refreshAt(x, y);
        return;
      }
      // pending → 点击（未超过拖拽阈值）
      dragState = 'idle';
      var now = Date.now();
      var result = 'single';
      try {
        result = tracker.register({ x: x, y: y, time: now });
      } catch (err) {
        warnOnce('tracker-error', '双击判定异常', err);
        result = 'single';
      }
      if (result === 'double') {
        if (onDoubleClick) {
          try {
            onDoubleClick(x, y, now);
          } catch (err) {
            warnOnce('doubleclick-callback-error', '双击回调执行失败', err);
          }
        }
      } else if (onSingleClick) {
        try {
          onSingleClick(x, y, now);
        } catch (err) {
          warnOnce('singleclick-callback-error', '单击回调执行失败', err);
        }
      }
      refreshAt(x, y);
    }

    /** 鼠标离开窗口：非拖拽时立即 ignore=true；pending 视为取消，避免收不到 mouseup 而卡住。 */
    function onMouseLeave() {
      if (destroyed) return;
      pointer = null;
      cancelScheduledUpdate();
      if (dragState === 'dragging') return; // 拖拽中窗口跟随光标，不在这里终止
      if (dragState === 'pending') {
        press = null;
        tracker.reset();
      }
      dragState = 'idle';
      setHover(false);
      applyIgnore(true);
    }

    /** blur / visibilitychange(hidden) 兜底：结束拖拽、清理按下态、恢复穿透。 */
    function handleInterruption(reason) {
      if (destroyed) return;
      var wasDragging = dragState === 'dragging';
      cancelScheduledUpdate();
      pointer = null;
      press = null;
      dragState = 'idle';
      setDraggingClass(false);
      setHover(false);
      tracker.reset();
      if (wasDragging) callBridge('dragEnd');
      applyIgnore(true);
    }

    function onBlur() {
      handleInterruption('blur');
    }

    function onVisibilityChange() {
      if (destroyed) return;
      if (doc && doc.hidden) handleInterruption('visibility');
    }

    function blockDefault(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    }

    /** 状态/皮肤变化后，用最近一次鼠标位置重新评估命中与光标（避免轮廓变化后残留响应）。 */
    function reevaluate() {
      if (destroyed || dragState === 'dragging' || !pointer) return;
      refreshAt(pointer.x, pointer.y);
    }

    function getDebugInfo() {
      return {
        dragState: dragState,
        pointer: pointer ? { x: pointer.x, y: pointer.y } : null,
        hovering: hovering,
        ignore: ignoreGate.get(),
        fallbackLogic: fallbackLogicUsed,
      };
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelScheduledUpdate();
      var wasDragging = dragState === 'dragging';
      dragState = 'idle';
      press = null;
      pointer = null;
      setDraggingClass(false);
      setHover(false);
      tracker.reset();
      if (wasDragging) callBridge('dragEnd');
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('mousemove', onMouseMove, false);
        win.removeEventListener('mousedown', onMouseDown, false);
        win.removeEventListener('mouseup', onMouseUp, false);
        win.removeEventListener('blur', onBlur, false);
      }
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange, false);
        doc.removeEventListener('selectstart', blockDefault, true);
        doc.removeEventListener('dragstart', blockDefault, true);
      }
      if (docEl && typeof docEl.removeEventListener === 'function') {
        docEl.removeEventListener('mouseleave', onMouseLeave, false);
      }
    }

    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('mousemove', onMouseMove, false);
      win.addEventListener('mousedown', onMouseDown, false);
      win.addEventListener('mouseup', onMouseUp, false);
      win.addEventListener('blur', onBlur, false);
    }
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange, false);
      doc.addEventListener('selectstart', blockDefault, true);
      doc.addEventListener('dragstart', blockDefault, true);
    }
    if (docEl && typeof docEl.addEventListener === 'function') {
      docEl.addEventListener('mouseleave', onMouseLeave, false);
    }

    return {
      reevaluate: reevaluate,
      getDebugInfo: getDebugInfo,
      destroy: destroy,
    };
  }

  return {
    create: create,
  };
});
