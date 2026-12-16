/* Hakimi 桌宠 · 迷你聊天框 + 傲娇气泡 UI（模块 B）
 *
 * 职责：
 *  - 打开/关闭底部迷你输入框（#chat-form），请求窗口焦点并聚焦输入框；
 *  - 发送消息：经 window.hakimi.sendChat 请求回复（主进程 chat-service 本地模拟，后续可替换真实大模型）；
 *    发送期间宠物切到 chatting（至少保持 replyDelayMs），结束后恢复发送前状态（source:'restore'）；
 *  - 显示/隐藏傲娇气泡（#chat-bubble）：淡入、自动淡出（bubbleAutoHideMs，0 为不自动隐藏）、手动关闭；
 *    长回复按字数自动延长停留（computeBubbleAutoHideMs），鼠标悬停气泡时暂停自动隐藏、移出后重新计时；
 *    新气泡写入后把 #chat-bubble-text 滚动位置归零，长文本可滚轮阅读（不拦截 wheel）；
 *  - 仅通过 textContent 写入文本；不直接操作鼠标穿透（由 interaction.js 统一评估）；
 *    布局变化通过 onLayoutChange 通知 app（app 接到 interaction.reevaluate）。
 *
 * 浏览器中暴露 window.HakimiChatUI = { create(options) }；同时支持 Node require（便于纯逻辑单测）。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiChatUI = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FALLBACK_REPLY = '哼……本喵现在没心情理你，等下再说啦。';
  var DEFAULT_REPLY_DELAY_MS = 400;
  var DEFAULT_BUBBLE_AUTO_HIDE_MS = 6000;
  var DEFAULT_FADE_MS = 240;

  // 长回复自动延长气泡停留：超过 36 字后每多 1 字 +90ms，上限 max(baseMs, 24000)
  var LONG_REPLY_THRESHOLD_CHARS = 36;
  var LONG_REPLY_EXTRA_MS_PER_CHAR = 90;
  var LONG_REPLY_MAX_AUTO_HIDE_MS = 24000;

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function computeBubbleAutoHideMs(text, baseMs) {
    var base = isFiniteNumber(baseMs) ? baseMs : DEFAULT_BUBBLE_AUTO_HIDE_MS;
    if (base <= 0) return 0;
    var str = text === undefined || text === null ? '' : String(text);
    var length = str.length;
    if (length <= LONG_REPLY_THRESHOLD_CHARS) return base;
    var extra = (length - LONG_REPLY_THRESHOLD_CHARS) * LONG_REPLY_EXTRA_MS_PER_CHAR;
    var cap = Math.max(base, LONG_REPLY_MAX_AUTO_HIDE_MS);
    return Math.round(Math.min(base + extra, cap));
  }

  function readDuration(value, fallback, min) {
    if (!isFiniteNumber(value)) return fallback;
    if (value < min) return min;
    return value;
  }

  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var win = opts.win || (typeof window !== 'undefined' ? window : null);
    var doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    var bridge = opts.bridge !== undefined ? opts.bridge : (win && win.hakimi) || null;
    var petApi = opts.petApi !== undefined ? opts.petApi : (win && win.HakimiPet) || null;
    var consoleObj =
      opts.console || (win && win.console) || (typeof console !== 'undefined' ? console : null);
    var onLayoutChange = typeof opts.onLayoutChange === 'function' ? opts.onLayoutChange : null;

    var replyDelayMs = readDuration(opts.replyDelayMs, DEFAULT_REPLY_DELAY_MS, 0);
    var bubbleAutoHideMs = readDuration(opts.bubbleAutoHideMs, DEFAULT_BUBBLE_AUTO_HIDE_MS, 0);
    var fadeMs = readDuration(opts.fadeMs, DEFAULT_FADE_MS, 0);

    var setT =
      typeof opts.setTimeout === 'function'
        ? opts.setTimeout
        : win && typeof win.setTimeout === 'function'
        ? function (fn, ms) {
            return win.setTimeout(fn, ms);
          }
        : function (fn, ms) {
            return setTimeout(fn, ms);
          };
    var clearT =
      typeof opts.clearTimeout === 'function'
        ? opts.clearTimeout
        : win && typeof win.clearTimeout === 'function'
        ? function (id) {
            win.clearTimeout(id);
          }
        : function (id) {
            clearTimeout(id);
          };

    // ---------- 告警（一次/类，带 [Hakimi] 前缀，绝不抛错） ----------
    var warnedKeys = {};

    function warnOnce(key, message, err) {
      if (warnedKeys[key]) return;
      warnedKeys[key] = true;
      try {
        if (!consoleObj || typeof consoleObj.warn !== 'function') return;
        if (err !== undefined && err !== null) {
          consoleObj.warn(
            '[Hakimi] ' + message + '：' + (err && err.message ? err.message : String(err))
          );
        } else {
          consoleObj.warn('[Hakimi] ' + message);
        }
      } catch (e) {
        /* ignore */
      }
    }

    // ---------- DOM 引用 ----------
    function byId(id) {
      if (!doc || typeof doc.getElementById !== 'function') return null;
      try {
        return doc.getElementById(id);
      } catch (err) {
        return null;
      }
    }

    var layerEl = opts.layerEl !== undefined ? opts.layerEl : byId('chat-layer');
    var bubbleEl = opts.bubbleEl !== undefined ? opts.bubbleEl : byId('chat-bubble');
    var bubbleTextEl =
      opts.bubbleTextEl !== undefined ? opts.bubbleTextEl : byId('chat-bubble-text');
    var bubbleCloseEl =
      opts.bubbleCloseEl !== undefined ? opts.bubbleCloseEl : byId('chat-bubble-close');
    var formEl = opts.formEl !== undefined ? opts.formEl : byId('chat-form');
    var inputEl = opts.inputEl !== undefined ? opts.inputEl : byId('chat-input');
    var sendEl = opts.sendEl !== undefined ? opts.sendEl : byId('chat-send');
    var visionBtnEl = opts.visionBtnEl !== undefined ? opts.visionBtnEl : byId('chat-vision-btn');

    var missingEls = [];
    if (!bubbleEl) missingEls.push('#chat-bubble');
    if (!bubbleTextEl) missingEls.push('#chat-bubble-text');
    if (!bubbleCloseEl) missingEls.push('#chat-bubble-close');
    if (!formEl) missingEls.push('#chat-form');
    if (!inputEl) missingEls.push('#chat-input');
    if (!sendEl) missingEls.push('#chat-send');
    if (missingEls.length) {
      warnOnce(
        'missing-elements',
        '聊天界面元素缺失（' + missingEls.join('、') + '），相关交互将安全跳过'
      );
    }

    // ---------- class / 状态工具 ----------
    function addClass(el, name) {
      if (!el || !el.classList || typeof el.classList.add !== 'function') return;
      try {
        el.classList.add(name);
      } catch (err) {
        /* ignore */
      }
    }

    function removeClass(el, name) {
      if (!el || !el.classList || typeof el.classList.remove !== 'function') return;
      try {
        el.classList.remove(name);
      } catch (err) {
        /* ignore */
      }
    }

    function hasClass(el, name) {
      if (!el || !el.classList || typeof el.classList.contains !== 'function') return false;
      try {
        return !!el.classList.contains(name);
      } catch (err) {
        return false;
      }
    }

    function notifyLayout() {
      if (!onLayoutChange) return;
      try {
        onLayoutChange();
      } catch (err) {
        warnOnce('layout-callback-fail', '聊天界面布局变化回调执行失败', err);
      }
    }

    // ---------- 运行时状态 ----------
    var destroyed = false;
    var opened = false;
    var isSending = false;
    var lastStableState = 'idle';
    var lastReply = '';
    var bubbleText = '';
    var bubbleHovered = false;
    // Task 2.2：小眼睛开关（点亮后下一条发送自动截屏识图，发完自动熄灭复位）
    var visionArmed = false;
    var unsubscribeState = null;
    var listenersBound = false;
    var timers = { focus: null, bubbleShow: null, bubbleAutoHide: null, bubbleFade: null };

    function clearTimer(key) {
      if (timers[key] === null || timers[key] === undefined) return;
      var id = timers[key];
      timers[key] = null;
      try {
        clearT(id);
      } catch (err) {
        /* ignore */
      }
    }

    function clearAllTimers() {
      clearTimer('focus');
      clearTimer('bubbleShow');
      clearTimer('bubbleAutoHide');
      clearTimer('bubbleFade');
    }

    // 气泡是否处于显示中（正在淡入或已可见）；隐藏/淡出中不重新计时
    function isBubbleActive() {
      if (!bubbleEl) return false;
      if (bubbleEl.hidden) return false;
      return hasClass(bubbleEl, 'is-visible') || timers.bubbleShow !== null;
    }

    function scrollBubbleToTop() {
      if (!bubbleTextEl) return;
      try {
        bubbleTextEl.scrollTop = 0;
      } catch (err) {
        /* ignore */
      }
    }

    function scheduleBubbleAutoHide() {
      if (destroyed || !bubbleEl) return;
      if (bubbleAutoHideMs <= 0) return;
      if (bubbleHovered) return;
      if (!bubbleText) return;
      if (!isBubbleActive()) return;
      clearTimer('bubbleAutoHide');
      var delay = computeBubbleAutoHideMs(bubbleText, bubbleAutoHideMs);
      if (delay <= 0) return;
      try {
        timers.bubbleAutoHide = setT(function () {
          timers.bubbleAutoHide = null;
          if (destroyed || bubbleHovered) return;
          hideBubble(false);
        }, delay);
      } catch (err) {
        timers.bubbleAutoHide = null;
      }
    }

    // ---------- 状态机交互（window.HakimiPet） ----------
    function readPetState() {
      if (petApi && typeof petApi.getState === 'function') {
        try {
          return petApi.getState();
        } catch (err) {
          warnOnce('get-state-fail', '读取宠物状态失败', err);
        }
      }
      return 'idle';
    }

    function applyPetState(state, options) {
      if (!petApi || typeof petApi.setState !== 'function') return;
      try {
        petApi.setState(state, options);
      } catch (err) {
        warnOnce('set-state-fail', '切换宠物状态失败', err);
      }
    }

    (function initStableState() {
      var initial = readPetState();
      if (typeof initial === 'string' && initial && initial !== 'chatting' && initial !== 'praise') {
        lastStableState = initial;
      }
    })();

    if (petApi && typeof petApi.onStateChange === 'function') {
      try {
        var off = petApi.onStateChange(function (detail) {
          try {
            if (!detail || typeof detail !== 'object') return;
            var state = detail.state;
            if (typeof state !== 'string' || !state) return;
            if (state === 'chatting' || state === 'praise') return;
            if (detail.source === 'doubleclick') return;
            lastStableState = state;
          } catch (err) {
            warnOnce('statechange-handler-fail', '处理状态变化失败', err);
          }
        });
        if (typeof off === 'function') unsubscribeState = off;
      } catch (err) {
        warnOnce('subscribe-state-fail', '订阅状态变化失败', err);
      }
    }

    // ---------- 小眼睛识图开关 ----------
    function renderVisionButton() {
      if (!visionBtnEl) return;
      try {
        visionBtnEl.setAttribute('aria-pressed', visionArmed ? 'true' : 'false');
      } catch (err) {
        /* ignore */
      }
      if (visionArmed) addClass(visionBtnEl, 'is-armed');
      else removeClass(visionBtnEl, 'is-armed');
      try {
        visionBtnEl.title = visionArmed
          ? '小眼睛已点亮：下一条消息会自动看屏幕识图（再点一下取消）'
          : '点亮小眼睛：下一条消息自动截屏识图';
      } catch (err) {
        /* ignore */
      }
    }

    function setVisionArmed(next) {
      if (destroyed) return false;
      visionArmed = !!next;
      renderVisionButton();
      return visionArmed;
    }

    function toggleVision() {
      if (destroyed) return false;
      visionArmed = !visionArmed;
      renderVisionButton();
      if (opened) focusInput();
      return visionArmed;
    }

    function onVisionClick(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      toggleVision();
    }

    // ---------- 输入框打开/关闭 ----------
    function focusInput() {
      if (!inputEl || !opened) return;
      try {
        if (typeof inputEl.focus === 'function') inputEl.focus();
      } catch (err) {
        /* ignore */
      }
      clearTimer('focus');
      try {
        timers.focus = setT(function () {
          timers.focus = null;
          if (destroyed || !opened || !inputEl || typeof inputEl.focus !== 'function') return;
          try {
            var active = doc && 'activeElement' in doc ? doc.activeElement : null;
            if (active !== inputEl) inputEl.focus();
          } catch (err) {
            /* ignore */
          }
        }, 0);
      } catch (err) {
        /* ignore */
      }
    }

    function open() {
      if (destroyed || !formEl) return false;
      if (opened) {
        focusInput();
        return false;
      }
      opened = true;
      try {
        formEl.hidden = false;
      } catch (err) {
        /* ignore */
      }
      addClass(formEl, 'is-open');
      addClass(layerEl, 'is-open');
      if (bridge && typeof bridge.focusWindow === 'function') {
        try {
          var res = bridge.focusWindow();
          if (res && typeof res.then === 'function') {
            Promise.resolve(res).catch(function (err) {
              warnOnce('focus-window-fail', '请求窗口焦点失败', err);
            });
          }
        } catch (err) {
          warnOnce('focus-window-fail', '请求窗口焦点失败', err);
        }
      }
      focusInput();
      notifyLayout();
      return true;
    }

    function close() {
      if (destroyed) return false;
      clearTimer('focus');
      var wasOpen = opened;
      opened = false;
      visionArmed = false;
      renderVisionButton();
      if (formEl) {
        try {
          formEl.hidden = true;
        } catch (err) {
          /* ignore */
        }
        removeClass(formEl, 'is-open');
      }
      removeClass(layerEl, 'is-open');
      if (inputEl && typeof inputEl.blur === 'function') {
        try {
          inputEl.blur();
        } catch (err) {
          /* ignore */
        }
      }
      if (wasOpen) notifyLayout();
      return wasOpen;
    }

    function toggle() {
      if (destroyed) return false;
      if (opened) {
        close();
        return false;
      }
      open();
      return opened;
    }

    function isOpenFn() {
      return !!opened;
    }

    // ---------- 气泡 ----------
    function showBubble(text) {
      if (destroyed || !bubbleEl || !bubbleTextEl) return false;
      var value = text === undefined || text === null ? '' : String(text).trim();
      if (!value) return false;
      bubbleText = value;
      lastReply = value;
      try {
        bubbleTextEl.textContent = value;
      } catch (err) {
        /* ignore */
      }
      // 新消息到来：滚动回顶部，并以新气泡状态重新计时
      scrollBubbleToTop();
      bubbleHovered = false;
      removeClass(bubbleEl, 'is-hovered');
      var wasHidden = !!bubbleEl.hidden;
      var wasVisible = !wasHidden && hasClass(bubbleEl, 'is-visible');
      clearTimer('bubbleShow');
      clearTimer('bubbleAutoHide');
      clearTimer('bubbleFade');
      try {
        bubbleEl.hidden = false;
      } catch (err) {
        /* ignore */
      }
      if (!wasVisible) {
        // 先以 opacity:0 / translateY(6px) 布局，下一 tick 再加 is-visible 触发过渡
        removeClass(bubbleEl, 'is-visible');
        try {
          timers.bubbleShow = setT(function () {
            timers.bubbleShow = null;
            if (destroyed) return;
            addClass(bubbleEl, 'is-visible');
          }, 0);
        } catch (err) {
          addClass(bubbleEl, 'is-visible');
        }
      }
      scheduleBubbleAutoHide();
      notifyLayout();
      return true;
    }

    function hideBubble(immediate) {
      if (destroyed || !bubbleEl) return;
      var wasActive =
        !bubbleEl.hidden ||
        hasClass(bubbleEl, 'is-visible') ||
        timers.bubbleShow !== null ||
        timers.bubbleAutoHide !== null ||
        timers.bubbleFade !== null;
      clearTimer('bubbleShow');
      clearTimer('bubbleAutoHide');
      clearTimer('bubbleFade');
      bubbleHovered = false;
      removeClass(bubbleEl, 'is-hovered');
      removeClass(bubbleEl, 'is-visible');
      var finishNow = function () {
        try {
          bubbleEl.hidden = true;
        } catch (err) {
          /* ignore */
        }
      };
      if (immediate || fadeMs <= 0 || bubbleEl.hidden) {
        finishNow();
      } else {
        try {
          timers.bubbleFade = setT(function () {
            timers.bubbleFade = null;
            if (destroyed) return;
            if (hasClass(bubbleEl, 'is-visible') || timers.bubbleShow !== null) return;
            finishNow();
            notifyLayout();
          }, fadeMs);
        } catch (err) {
          finishNow();
        }
      }
      if (wasActive) notifyLayout();
    }

    // ---------- 发送消息 ----------
    function requestReply(value, useVision) {
      var request;
      try {
        if (bridge && typeof bridge.sendChat === 'function') {
          var pending =
            useVision === true ? bridge.sendChat(value, { withScreen: true }) : bridge.sendChat(value);
          request = Promise.resolve(pending);
        } else {
          warnOnce('missing-send-chat', 'window.hakimi.sendChat 不可用，使用兜底回复');
          request = Promise.resolve({ ok: false, error: 'unavailable' });
        }
      } catch (err) {
        warnOnce('send-chat-fail', '发送聊天消息失败', err);
        request = Promise.resolve({ ok: false, error: 'unavailable' });
      }
      var safeRequest = request.then(
        function (res) {
          return res;
        },
        function (err) {
          warnOnce('send-chat-fail', '发送聊天消息失败', err);
          return { ok: false, error: 'unavailable' };
        }
      );
      var waited;
      try {
        waited = new Promise(function (resolve) {
          setT(resolve, replyDelayMs);
        });
      } catch (err) {
        waited = Promise.resolve();
      }
      return Promise.all([safeRequest, waited]).then(
        function (list) {
          return list[0];
        },
        function () {
          return null;
        }
      );
    }

    async function send(text, options) {
      if (destroyed) return { ok: false, error: 'destroyed' };
      if (isSending) return { ok: false, error: 'busy' };
      var value = typeof text === 'string' ? text.trim() : '';
      if (!value) return { ok: false, error: 'empty' };

      // 发完自动熄灭复位：点亮小眼睛后，本条消息带截屏识图，发送瞬间复位按钮
      var useVision = !!(options && options.withScreen === true) || visionArmed;
      if (visionArmed) {
        visionArmed = false;
        renderVisionButton();
      }

      isSending = true;
      var prevRaw = readPetState();
      var baseState = typeof prevRaw === 'string' && prevRaw ? prevRaw : 'idle';
      var restoreState =
        baseState === 'chatting' || baseState === 'praise' ? lastStableState || 'idle' : baseState;

      applyPetState('chatting', { source: 'chat' });
      addClass(formEl, 'is-sending');
      if (inputEl) {
        try {
          inputEl.disabled = true;
        } catch (err) {
          /* ignore */
        }
      }
      if (sendEl) {
        try {
          sendEl.disabled = true;
        } catch (err) {
          /* ignore */
        }
      }

      var res = null;
      try {
        res = await requestReply(value, useVision);
      } catch (err) {
        warnOnce('send-internal-fail', '处理聊天回复失败', err);
        res = null;
      }

      // 先恢复发送前状态（chatting 已保持至少 replyDelayMs），再展示回复
      applyPetState(restoreState, { source: 'restore' });

      var ok = !!(res && res.ok && typeof res.reply === 'string' && res.reply.trim());
      var replyText = ok ? res.reply.trim() : FALLBACK_REPLY;
      lastReply = replyText;
      showBubble(replyText);

      isSending = false;
      if (!destroyed) {
        removeClass(formEl, 'is-sending');
        if (inputEl) {
          try {
            inputEl.disabled = false;
          } catch (err) {
            /* ignore */
          }
          try {
            inputEl.value = '';
          } catch (err) {
            /* ignore */
          }
        }
        if (sendEl) {
          try {
            sendEl.disabled = false;
          } catch (err) {
            /* ignore */
          }
        }
        if (opened && inputEl) {
          try {
            if (typeof inputEl.focus === 'function') inputEl.focus();
          } catch (err) {
            /* ignore */
          }
        }
      }

      var out = { ok: ok, reply: replyText, state: readPetState() };
      if (!ok) {
        out.error = res && typeof res.error === 'string' && res.error ? res.error : 'unavailable';
      }
      return out;
    }

    function submitCurrent() {
      if (destroyed || !inputEl || isSending) return;
      var value = typeof inputEl.value === 'string' ? inputEl.value : '';
      if (!value.trim()) return;
      var pending = send(value);
      if (pending && typeof pending.then === 'function') {
        pending.then(
          function () {},
          function (err) {
            warnOnce('send-internal-fail', '发送聊天消息失败', err);
          }
        );
      }
    }

    // ---------- 事件 ----------
    function onFormSubmit(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      submitCurrent();
    }

    function onInputKeyDown(ev) {
      if (!ev) return;
      if (ev.isComposing || ev.keyCode === 229) return; // 输入法组词中不处理
      var key = ev.key;
      var isEscape = key === 'Escape' || key === 'Esc' || ev.keyCode === 27;
      if (isEscape) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        close();
        return;
      }
      var isEnter = key === 'Enter' || ev.keyCode === 13;
      if (isEnter) {
        // 统一由这里提交并阻止默认行为，避免与原生隐式提交重复触发
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        submitCurrent();
      }
    }

    function onBubbleCloseClick(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      hideBubble(true);
    }

    // 悬停气泡时暂停自动隐藏（清除定时器、不隐藏），移出后按当前文本重新计时
    function onBubbleMouseEnter() {
      if (destroyed) return;
      bubbleHovered = true;
      clearTimer('bubbleAutoHide');
      addClass(bubbleEl, 'is-hovered');
    }

    function onBubbleMouseLeave() {
      if (destroyed) return;
      bubbleHovered = false;
      removeClass(bubbleEl, 'is-hovered');
      scheduleBubbleAutoHide();
    }

    function bindEvents() {
      if (listenersBound) return;
      listenersBound = true;
      if (formEl && typeof formEl.addEventListener === 'function') {
        try {
          formEl.addEventListener('submit', onFormSubmit, false);
        } catch (err) {
          warnOnce('bind-submit-fail', '绑定聊天发送事件失败', err);
        }
      }
      if (inputEl && typeof inputEl.addEventListener === 'function') {
        try {
          inputEl.addEventListener('keydown', onInputKeyDown, false);
        } catch (err) {
          warnOnce('bind-keydown-fail', '绑定聊天输入按键事件失败', err);
        }
      }
      if (visionBtnEl && typeof visionBtnEl.addEventListener === 'function') {
        try {
          visionBtnEl.addEventListener('click', onVisionClick, false);
        } catch (err) {
          warnOnce('bind-vision-fail', '绑定小眼睛按钮事件失败', err);
        }
      }
      if (bubbleCloseEl && typeof bubbleCloseEl.addEventListener === 'function') {
        try {
          bubbleCloseEl.addEventListener('click', onBubbleCloseClick, false);
        } catch (err) {
          warnOnce('bind-close-fail', '绑定气泡关闭事件失败', err);
        }
      }
      if (bubbleEl && typeof bubbleEl.addEventListener === 'function') {
        try {
          bubbleEl.addEventListener('mouseenter', onBubbleMouseEnter, false);
        } catch (err) {
          warnOnce('bind-bubble-hover-fail', '绑定气泡悬停事件失败', err);
        }
        try {
          bubbleEl.addEventListener('mouseleave', onBubbleMouseLeave, false);
        } catch (err) {
          warnOnce('bind-bubble-hover-fail', '绑定气泡悬停事件失败', err);
        }
      }
    }

    bindEvents();
    renderVisionButton();

    // ---------- 调试与销毁 ----------
    function getBubbleVisible() {
      if (!bubbleEl) return false;
      return !bubbleEl.hidden && hasClass(bubbleEl, 'is-visible');
    }

    function getDebugInfo() {
      return {
        open: opened,
        sending: isSending,
        bubbleVisible: getBubbleVisible(),
        bubbleText: bubbleText,
        bubbleHovered: bubbleHovered,
        visionArmed: visionArmed,
        lastStableState: lastStableState,
        lastReply: lastReply,
      };
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearAllTimers();
      if (unsubscribeState) {
        try {
          unsubscribeState();
        } catch (err) {
          /* ignore */
        }
        unsubscribeState = null;
      }
      if (formEl && typeof formEl.removeEventListener === 'function') {
        try {
          formEl.removeEventListener('submit', onFormSubmit, false);
        } catch (err) {
          /* ignore */
        }
      }
      if (inputEl && typeof inputEl.removeEventListener === 'function') {
        try {
          inputEl.removeEventListener('keydown', onInputKeyDown, false);
        } catch (err) {
          /* ignore */
        }
      }
      if (bubbleCloseEl && typeof bubbleCloseEl.removeEventListener === 'function') {
        try {
          bubbleCloseEl.removeEventListener('click', onBubbleCloseClick, false);
        } catch (err) {
          /* ignore */
        }
      }
      if (visionBtnEl && typeof visionBtnEl.removeEventListener === 'function') {
        try {
          visionBtnEl.removeEventListener('click', onVisionClick, false);
        } catch (err) {
          /* ignore */
        }
      }
      if (bubbleEl && typeof bubbleEl.removeEventListener === 'function') {
        try {
          bubbleEl.removeEventListener('mouseenter', onBubbleMouseEnter, false);
        } catch (err) {
          /* ignore */
        }
        try {
          bubbleEl.removeEventListener('mouseleave', onBubbleMouseLeave, false);
        } catch (err) {
          /* ignore */
        }
      }
      bubbleHovered = false;
      visionArmed = false;
      renderVisionButton();
      opened = false;
      isSending = false;
      if (formEl) {
        try {
          formEl.hidden = true;
        } catch (err) {
          /* ignore */
        }
        removeClass(formEl, 'is-open');
      }
      removeClass(layerEl, 'is-open');
      if (bubbleEl) {
        try {
          bubbleEl.hidden = true;
        } catch (err) {
          /* ignore */
        }
        removeClass(bubbleEl, 'is-visible');
        removeClass(bubbleEl, 'is-hovered');
      }
    }

    return {
      isOpen: isOpenFn,
      open: open,
      close: close,
      toggle: toggle,
      send: send,
      showBubble: showBubble,
      hideBubble: hideBubble,
      toggleVision: toggleVision,
      setVisionArmed: setVisionArmed,
      isVisionArmed: function () {
        return !!visionArmed;
      },
      getDebugInfo: getDebugInfo,
      destroy: destroy,
    };
  }

  return {
    create: create,
    FALLBACK_REPLY: FALLBACK_REPLY,
    DEFAULT_REPLY_DELAY_MS: DEFAULT_REPLY_DELAY_MS,
    DEFAULT_BUBBLE_AUTO_HIDE_MS: DEFAULT_BUBBLE_AUTO_HIDE_MS,
    DEFAULT_FADE_MS: DEFAULT_FADE_MS,
    computeBubbleAutoHideMs: computeBubbleAutoHideMs,
  };
});
