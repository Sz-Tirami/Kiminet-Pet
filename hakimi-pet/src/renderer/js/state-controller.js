/* Hakimi 桌宠 · 状态机（渲染层）
 * 职责（契约 §8）：
 *  - 6 态校验与归一化（非法 → idle）；
 *  - 同步 #pet-root[data-state]、body.dataset.petState、aria-label 与 #pet-a11y 文案；
 *  - 派发 window 上的 CustomEvent('hakimi:statechange') 并调用 onStateChange 监听器（初始也触发一次：previous:null, source:'init'）；
 *  - 瞬态 praise（双击默认反馈）：先切 praise（source:'doubleclick'），到期恢复此前状态（source:'restore'）；
 *    期间任何显式 setState（api/main 等）都会取消未到期的恢复；重复触发会延长本次瞬态并保留最初的恢复目标。
 *
 * 浏览器中暴露 window.HakimiStateController = { create(options) }；同时支持 Node require（便于纯逻辑单测）。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiStateController = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FALLBACK_STATES = Object.freeze(['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']);
  var FALLBACK_LABELS = Object.freeze({
    idle: '待机',
    chatting: '思考回话',
    focus: '监督专注',
    praise: '开心夸夸',
    hiss: '炸毛哈气',
    remind: '闹钟提醒',
  });
  var FALLBACK_DESCRIPTIONS = Object.freeze({
    idle: '安静待机，轻轻呼吸，偶尔眨眨眼。',
    chatting: '托腮思考、准备回话的状态。',
    focus: '认真监督你专注做事的状态。',
    praise: '被夸奖后开心到冒星星的状态。',
    hiss: '被惹毛、炸毛哈气的警戒状态。',
    remind: '闹钟响起、提醒你该做事的 ringing 状态。',
  });

  var DEFAULT_PRAISE_MS = 1400;
  var MIN_PRAISE_MS = 200;
  var MAX_PRAISE_MS = 10000;
  var SOURCE_INIT = 'init';
  var SOURCE_API = 'api';
  var SOURCE_RESTORE = 'restore';
  var SOURCE_DOUBLECLICK = 'doubleclick';

  function resolveStatesApi(injected) {
    if (injected && typeof injected.normalizeState === 'function') return injected;
    if (
      typeof window !== 'undefined' &&
      window.HakimiShared &&
      window.HakimiShared.states &&
      typeof window.HakimiShared.states.normalizeState === 'function'
    ) {
      return window.HakimiShared.states;
    }
    return {
      PET_STATES: FALLBACK_STATES,
      STATE_LABELS: FALLBACK_LABELS,
      STATE_DESCRIPTIONS: FALLBACK_DESCRIPTIONS,
      isValidState: function (value) {
        return typeof value === 'string' && FALLBACK_STATES.indexOf(value) !== -1;
      },
      normalizeState: function (value, fallback) {
        if (typeof value === 'string' && FALLBACK_STATES.indexOf(value) !== -1) return value;
        if (typeof fallback === 'string' && FALLBACK_STATES.indexOf(fallback) !== -1) return fallback;
        return 'idle';
      },
    };
  }

  function normalizeSource(value, fallback) {
    if (typeof value === 'string') {
      var trimmed = value.trim();
      if (trimmed) return trimmed;
    }
    return fallback;
  }

  function normalizePraiseDuration(value) {
    if (typeof value !== 'number' || !isFinite(value)) return DEFAULT_PRAISE_MS;
    if (value < MIN_PRAISE_MS) return MIN_PRAISE_MS;
    if (value > MAX_PRAISE_MS) return MAX_PRAISE_MS;
    return Math.round(value);
  }

  function create(options) {
    var opts = options || {};
    var statesApi = resolveStatesApi(opts.states);
    var win = opts.window || (typeof window !== 'undefined' ? window : null);
    var doc = opts.document || (typeof document !== 'undefined' ? document : null);
    var consoleObj = opts.console || (typeof console !== 'undefined' ? console : null);
    var rootEl =
      opts.root ||
      (doc && typeof doc.getElementById === 'function' ? doc.getElementById('pet-root') : null);
    var a11yEl =
      opts.a11y !== undefined
        ? opts.a11y
        : doc && typeof doc.getElementById === 'function'
        ? doc.getElementById('pet-a11y')
        : null;
    var onApply = typeof opts.onApply === 'function' ? opts.onApply : null;
    var EventCtor =
      opts.CustomEvent ||
      (win && win.CustomEvent) ||
      (typeof CustomEvent !== 'undefined' ? CustomEvent : null);

    var listeners = [];
    var initialized = false;
    var current = normalizeState(rootEl && typeof rootEl.getAttribute === 'function' ? rootEl.getAttribute('data-state') : 'idle');
    var transient = null;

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

    function normalizeState(value) {
      if (typeof statesApi.normalizeState === 'function') {
        try {
          return statesApi.normalizeState(value);
        } catch (err) {
          /* fall through */
        }
      }
      var list = statesApi.PET_STATES || FALLBACK_STATES;
      if (typeof value === 'string' && list.indexOf(value) !== -1) return value;
      return 'idle';
    }

    function labelFor(state) {
      var labels = statesApi.STATE_LABELS || FALLBACK_LABELS;
      return labels[state] || state || '';
    }

    function descriptionFor(state) {
      var descriptions = statesApi.STATE_DESCRIPTIONS || FALLBACK_DESCRIPTIONS;
      return descriptions[state] || '';
    }

    function updateDom(state) {
      var label = labelFor(state);
      var description = descriptionFor(state);
      if (rootEl) {
        try {
          if (typeof rootEl.setAttribute === 'function') {
            rootEl.setAttribute('data-state', state);
            rootEl.setAttribute('aria-label', 'Hakimi 桌宠 · ' + label);
          } else if (rootEl.dataset) {
            rootEl.dataset.state = state;
          }
        } catch (err) {
          warn('同步 #pet-root 状态失败', err);
        }
      }
      if (doc && doc.body) {
        try {
          if (doc.body.dataset) doc.body.dataset.petState = state;
          else if (typeof doc.body.setAttribute === 'function') doc.body.setAttribute('data-pet-state', state);
        } catch (err) {
          warn('同步 body.dataset.petState 失败', err);
        }
      }
      if (a11yEl) {
        try {
          a11yEl.textContent = '当前状态：' + label + '。' + (description ? description : '');
        } catch (err) {
          warn('同步无障碍播报失败', err);
        }
      }
    }

    function emitChange(state, previous, source) {
      var detail = { state: state, previous: previous === undefined ? null : previous, source: source };
      if (win && typeof win.dispatchEvent === 'function' && EventCtor) {
        try {
          win.dispatchEvent(new EventCtor('hakimi:statechange', { detail: detail }));
        } catch (err) {
          warn('派发 hakimi:statechange 失败', err);
        }
      }
      var snapshot = listeners.slice();
      for (var i = 0; i < snapshot.length; i++) {
        try {
          snapshot[i](detail);
        } catch (err) {
          warn('状态监听器执行失败', err);
        }
      }
    }

    function commit(state, previous, source, isInitial) {
      current = state;
      initialized = true;
      updateDom(state);
      if (onApply) {
        try {
          onApply(state, previous, source, { initial: !!isInitial });
        } catch (err) {
          warn('状态应用回调失败', err);
        }
      }
      emitChange(state, previous, source);
    }

    function clearTransient() {
      if (!transient) return;
      var entry = transient;
      transient = null;
      try {
        clearTimeout(entry.timer);
      } catch (err) {
        /* ignore */
      }
    }

    function restoreFromTransient() {
      if (!transient) return;
      var target = normalizeState(transient.restoreState);
      transient = null;
      if (initialized && target === current) return;
      var previous = initialized ? current : null;
      commit(target, previous, SOURCE_RESTORE, !initialized);
    }

    function scheduleTransientTimer(token, durationMs) {
      transient.timer = setTimeout(function () {
        if (!transient || transient.token !== token) return;
        try {
          restoreFromTransient();
        } catch (err) {
          warn('恢复瞬态状态失败', err);
        }
      }, durationMs);
    }

    /** 应用初始状态：previous 固定为 null，source 固定为 'init'（契约 §8）。 */
    function applyInitial(state) {
      var target = normalizeState(state);
      var previous = initialized ? current : null;
      clearTransient();
      commit(target, previous, SOURCE_INIT, true);
      return target;
    }

    /**
     * 显式切换状态：立即返回归一化结果；非法 → idle。
     * 任何显式调用都会取消未到期的瞬态恢复（即使目标与当前状态相同）。
     */
    function setState(state, setOptions) {
      var target = normalizeState(state);
      var source = normalizeSource(setOptions && setOptions.source, SOURCE_API);
      clearTransient();
      if (initialized && target === current) return target;
      var previous = initialized ? current : null;
      commit(target, previous, source, !initialized);
      return target;
    }

    /**
     * 进入 praise 瞬态（双击默认反馈）。source 固定为 'doubleclick'；到期以 source:'restore' 回到此前状态。
     * 若已处于瞬态，则延长计时并保留最初的恢复目标；若当前本就在 praise，则只挂计时、不重复派发状态事件。
     */
    function startPraiseTransient(praiseOptions) {
      var durationMs = normalizePraiseDuration(praiseOptions && praiseOptions.durationMs);
      if (transient) {
        try {
          clearTimeout(transient.timer);
        } catch (err) {
          /* ignore */
        }
        var extendToken = {};
        transient.token = extendToken;
        scheduleTransientTimer(extendToken, durationMs);
        return current;
      }
      var restoreState = current;
      var token = {};
      transient = { restoreState: restoreState, token: token, timer: null };
      scheduleTransientTimer(token, durationMs);
      if (current !== 'praise') {
        commit('praise', current, SOURCE_DOUBLECLICK, false);
      }
      return current;
    }

    /** 注册状态变化监听器；返回幂等的取消订阅函数。 */
    function onStateChange(fn) {
      if (typeof fn !== 'function') return function noop() {};
      listeners.push(fn);
      var removed = false;
      return function unsubscribe() {
        if (removed) return;
        removed = true;
        var index = listeners.indexOf(fn);
        if (index !== -1) listeners.splice(index, 1);
      };
    }

    function getState() {
      return current;
    }

    function isTransient() {
      return !!transient;
    }

    function getRestoreState() {
      return transient ? transient.restoreState : null;
    }

    function destroy() {
      clearTransient();
      listeners.length = 0;
    }

    return {
      applyInitial: applyInitial,
      setState: setState,
      getState: getState,
      onStateChange: onStateChange,
      startPraiseTransient: startPraiseTransient,
      cancelTransient: clearTransient,
      isTransient: isTransient,
      getRestoreState: getRestoreState,
      destroy: destroy,
    };
  }

  return {
    create: create,
    DEFAULT_PRAISE_MS: DEFAULT_PRAISE_MS,
  };
});
