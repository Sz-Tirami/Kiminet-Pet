/* Hakimi 桌宠 · 微信风多轮对话窗渲染脚本（Task 2.2-polish 模块 B）
 *
 * 职责：
 * - 通过 window.hakimiChat 与主进程对话窗控制器通信（发送 / 清空 / 上报交互状态 / 收起）；
 * - 微信风左右气泡：主人消息在右、基米奈在左，保留本会话多轮记录，新消息自动滚到底部，可选中复制；
 * - 输入框正上方紧凑工具栏醒目摆放「👁️ 查看屏幕」开关：点亮后发送下一条消息时携带 withScreen=true，
 *   发送瞬间自动熄灭复位（截屏由主进程同时隐身主窗与对话窗后完成）；
 * - Enter 发送 / Shift+Enter 换行 / Esc 收起；输入法组词中不误发送；
 * - 鼠标进入/离开窗口、输入框聚焦/失焦、钉住开关实时上报主进程，供智能防误关判定。
 */
(function () {
  'use strict';

  var win = window;
  var doc = document;
  var bridge = win.hakimiChat || null;

  var FALLBACK_REPLY = '哼……本喵这会儿没回应，稍后再试一次啦。';
  var BUSY_REPLY = '本喵还在想上一句呢，别催啦！';
  var EMPTY_HINT = '和基米奈说点什么吧～\n点亮下面「👁️ 查看屏幕」，本喵还能帮你看题目和报错。';

  var shellEl = doc.getElementById('chat-shell');
  var titleEl = doc.getElementById('chat-title');
  var statusEl = doc.getElementById('chat-status');
  var pinBtn = doc.getElementById('chat-pin-btn');
  var clearBtn = doc.getElementById('chat-clear-btn');
  var closeBtn = doc.getElementById('chat-close-btn');
  var messagesEl = doc.getElementById('chat-messages');
  var visionBtn = doc.getElementById('chat-vision-btn');
  var visionHintEl = doc.getElementById('chat-vision-hint');
  var formEl = doc.getElementById('chat-form');
  var inputEl = doc.getElementById('chat-input');
  var sendBtn = doc.getElementById('chat-send');
  var docEl = doc.documentElement || doc.body;

  var pinned = false;
  var visionArmed = false;
  var sending = false;
  var pointerInside = false;
  var lastInputFocus = false;
  var planBar = null;
  var currentAvatarUrl = '';

  function warnOnce(key, message, err) {
    warnOnce.keys = warnOnce.keys || {};
    if (warnOnce.keys[key]) return;
    warnOnce.keys[key] = true;
    try {
      if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
        console.warn('[Hakimi] ' + message + (err && err.message ? '：' + err.message : ''));
      }
    } catch (e) {
      /* ignore */
    }
  }

  function postUi(patch) {
    if (!bridge || typeof bridge.setUiState !== 'function') return;
    try {
      var res = bridge.setUiState(patch);
      if (res && typeof res.then === 'function') {
        res.catch(function (err) {
          warnOnce('set-ui-state-fail', '上报对话窗状态失败', err);
        });
      }
    } catch (err) {
      warnOnce('set-ui-state-fail', '上报对话窗状态失败', err);
    }
  }

  // ------------------------------------------------------------------ 气泡渲染

  function scrollToBottom() {
    if (!messagesEl) return;
    try {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } catch (err) {
      /* ignore */
    }
  }

  function hasMessages() {
    if (!messagesEl) return false;
    return !!messagesEl.querySelector('.msg-row');
  }

  function renderEmpty() {
    if (!messagesEl) return;
    messagesEl.textContent = '';
    var empty = doc.createElement('div');
    empty.className = 'chat-empty';
    empty.id = 'chat-empty';
    empty.textContent = EMPTY_HINT;
    messagesEl.appendChild(empty);
  }

  function applyAvatar(url) {
    currentAvatarUrl = typeof url === 'string' && url ? url : '';
    var src = currentAvatarUrl || '../assets/app-icon.png';
    try {
      var imgs = doc.querySelectorAll
        ? doc.querySelectorAll('.chat-avatar-img, .msg-avatar-img')
        : [];
      for (var i = 0; i < imgs.length; i += 1) {
        if (imgs[i] && typeof imgs[i].setAttribute === 'function') imgs[i].setAttribute('src', src);
      }
    } catch (err) {
      /* ignore */
    }
  }

  function appendMessage(role, text, options) {
    if (!messagesEl) return null;
    var opts = options && typeof options === 'object' ? options : {};
    var existingEmpty = doc.getElementById('chat-empty');
    if (existingEmpty && existingEmpty.parentNode === messagesEl) {
      messagesEl.removeChild(existingEmpty);
    }
    var row = doc.createElement('div');
    row.className = 'msg-row ' + (role === 'user' ? 'is-user' : 'is-bot');
    row.setAttribute('data-role', role === 'user' ? 'user' : 'bot');

    if (role !== 'user') {
      var avatar = doc.createElement('span');
      avatar.className = 'msg-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      var avatarImg = doc.createElement('img');
      avatarImg.className = 'msg-avatar-img';
      avatarImg.setAttribute('src', currentAvatarUrl || '../assets/app-icon.png');
      avatarImg.setAttribute('alt', '');
      avatar.appendChild(avatarImg);
      row.appendChild(avatar);
    }

    var bubble = doc.createElement('div');
    bubble.className = 'msg-bubble' + (opts.error ? ' is-error' : '') + (opts.pending ? ' is-pending' : '');
    bubble.textContent = typeof text === 'string' ? text : String(text == null ? '' : text);
    row.appendChild(bubble);

    messagesEl.appendChild(row);
    scrollToBottom();
    return row;
  }

  function renderHistory(history) {
    if (!messagesEl) return;
    if (!Array.isArray(history) || history.length === 0) {
      renderEmpty();
      return;
    }
    messagesEl.textContent = '';
    for (var i = 0; i < history.length; i += 1) {
      var item = history[i];
      if (!item || typeof item !== 'object') continue;
      var role = item.role === 'assistant' ? 'assistant' : 'user';
      var content = typeof item.content === 'string' ? item.content : '';
      if (!content.trim()) continue;
      appendMessage(role === 'assistant' ? 'bot' : 'user', content);
    }
    if (!hasMessages()) renderEmpty();
    scrollToBottom();
  }

  // ------------------------------------------------------------------ 标题栏状态

  function renderThinking() {
    if (statusEl) {
      try {
        statusEl.hidden = !sending;
        statusEl.textContent = sending ? '正在思考…' : '';
      } catch (err) {
        /* ignore */
      }
    }
    if (titleEl) {
      try {
        titleEl.style.opacity = sending ? '0.85' : '1';
      } catch (err) {
        /* ignore */
      }
    }
    if (sendBtn) {
      try {
        sendBtn.disabled = !!sending;
        sendBtn.textContent = sending ? '思考中…' : '发送';
      } catch (err) {
        /* ignore */
      }
    }
  }

  function renderPinButton() {
    if (!pinBtn) return;
    try {
      pinBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
      pinBtn.textContent = pinned ? '📌 已钉住' : '📌 钉住';
      pinBtn.title = pinned ? '已钉住：鼠标移开也不会自动收起（点击取消）' : '钉住：鼠标移开也不自动收起';
    } catch (err) {
      /* ignore */
    }
  }

  function renderVisionButton() {
    if (visionBtn) {
      try {
        visionBtn.setAttribute('aria-pressed', visionArmed ? 'true' : 'false');
        if (visionArmed) visionBtn.classList.add('is-armed');
        else visionBtn.classList.remove('is-armed');
        visionBtn.title = visionArmed
          ? '已点亮：发送下一条消息会自动看全屏（再点一下取消）'
          : '点亮后，发送下一条消息会自动拍全屏给基米奈看（发送后自动熄灭）';
      } catch (err) {
        /* ignore */
      }
    }
    if (visionHintEl) {
      try {
        visionHintEl.textContent = visionArmed
          ? '已点亮：发送下一条会自动看全屏'
          : '点亮后，发送下一条会自动看全屏';
        if (visionArmed) visionHintEl.classList.add('is-armed');
        else visionHintEl.classList.remove('is-armed');
      } catch (err) {
        /* ignore */
      }
    }
  }

  function setVisionArmed(next) {
    visionArmed = !!next;
    renderVisionButton();
  }

  // ------------------------------------------------------------------ 输入框

  function autoResize() {
    if (!inputEl) return;
    try {
      inputEl.style.height = 'auto';
      inputEl.style.height = Math.min(92, Math.max(34, inputEl.scrollHeight)) + 'px';
    } catch (err) {
      /* ignore */
    }
  }

  function focusInput() {
    if (!inputEl) return;
    try {
      if (typeof inputEl.focus === 'function') inputEl.focus();
    } catch (err) {
      /* ignore */
    }
  }

  // ------------------------------------------------------------------ 发送 / 清空 / 收起

  function sendCurrent() {
    if (sending) return;
    if (!inputEl) return;
    var value = typeof inputEl.value === 'string' ? inputEl.value.trim() : '';
    if (!value) return;

    var useVision = visionArmed;
    if (visionArmed) setVisionArmed(false);

    inputEl.value = '';
    autoResize();
    appendMessage('user', value);

    sending = true;
    renderThinking();
    scrollToBottom();

    var request;
    try {
      if (bridge && typeof bridge.send === 'function') {
        request = Promise.resolve(bridge.send(value, { withScreen: useVision }));
      } else {
        request = Promise.resolve({ ok: false, error: 'unavailable' });
      }
    } catch (err) {
      warnOnce('send-fail', '发送消息失败', err);
      request = Promise.resolve({ ok: false, error: 'unavailable' });
    }

    request
      .then(
        function (res) {
          return res;
        },
        function (err) {
          warnOnce('send-fail', '发送消息失败', err);
          return { ok: false, error: 'unavailable' };
        }
      )
      .then(function (res) {
        sending = false;
        renderThinking();
        var ok = !!(res && res.ok === true && typeof res.reply === 'string' && res.reply.trim());
        var replyText;
        if (ok) {
          replyText = res.reply.trim();
        } else if (res && res.error === 'busy') {
          replyText = BUSY_REPLY;
        } else {
          replyText = FALLBACK_REPLY;
        }
        appendMessage('bot', replyText, { error: !ok });
        scrollToBottom();
        focusInput();
        if (planBar && typeof planBar.refresh === 'function') {
          try {
            planBar.refresh();
          } catch (err) {
            /* ignore */
          }
        }
      });
  }

  function clearConversation() {
    if (bridge && typeof bridge.clear === 'function') {
      try {
        var res = bridge.clear();
        if (res && typeof res.then === 'function') {
          res.catch(function (err) {
            warnOnce('clear-fail', '清空对话失败', err);
          });
        }
      } catch (err) {
        warnOnce('clear-fail', '清空对话失败', err);
      }
    }
    renderEmpty();
    focusInput();
  }

  function requestClose() {
    if (bridge && typeof bridge.close === 'function') {
      try {
        var res = bridge.close();
        if (res && typeof res.then === 'function') {
          res.catch(function (err) {
            warnOnce('close-fail', '收起对话窗失败', err);
          });
        }
      } catch (err) {
        warnOnce('close-fail', '收起对话窗失败', err);
      }
    }
  }

  function togglePin() {
    pinned = !pinned;
    renderPinButton();
    postUi({ pinned: pinned });
  }

  function toggleVision() {
    setVisionArmed(!visionArmed);
    focusInput();
  }

  // ------------------------------------------------------------------ 事件绑定

  function bindEvents() {
    if (formEl) {
      formEl.addEventListener(
        'submit',
        function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          sendCurrent();
        },
        false
      );
    }
    if (inputEl) {
      inputEl.addEventListener(
        'keydown',
        function (ev) {
          if (!ev) return;
          if (ev.isComposing || ev.keyCode === 229) return;
          var key = ev.key;
          if (key === 'Escape' || key === 'Esc' || ev.keyCode === 27) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            requestClose();
            return;
          }
          var isEnter = key === 'Enter' || ev.keyCode === 13;
          if (isEnter && !ev.shiftKey) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            sendCurrent();
          }
        },
        false
      );
      inputEl.addEventListener(
        'input',
        function () {
          autoResize();
        },
        false
      );
      inputEl.addEventListener(
        'focus',
        function () {
          if (lastInputFocus) return;
          lastInputFocus = true;
          postUi({ inputFocused: true });
        },
        false
      );
      inputEl.addEventListener(
        'blur',
        function () {
          if (!lastInputFocus) return;
          lastInputFocus = false;
          postUi({ inputFocused: false });
        },
        false
      );
    }
    if (visionBtn) {
      visionBtn.addEventListener(
        'click',
        function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          toggleVision();
        },
        false
      );
    }
    if (pinBtn) {
      pinBtn.addEventListener(
        'click',
        function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          togglePin();
        },
        false
      );
    }
    if (clearBtn) {
      clearBtn.addEventListener(
        'click',
        function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          clearConversation();
        },
        false
      );
    }
    if (closeBtn) {
      closeBtn.addEventListener(
        'click',
        function (ev) {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          requestClose();
        },
        false
      );
    }
    if (docEl) {
      var enter = function () {
        if (pointerInside) return;
        pointerInside = true;
        postUi({ pointerInside: true });
      };
      var leave = function () {
        if (!pointerInside) return;
        pointerInside = false;
        postUi({ pointerInside: false });
      };
      docEl.addEventListener('mouseenter', enter, false);
      docEl.addEventListener('mousemove', enter, false);
      docEl.addEventListener('mouseleave', leave, false);
    }
    win.addEventListener(
      'blur',
      function () {
        if (lastInputFocus) {
          lastInputFocus = false;
          postUi({ inputFocused: false });
          if (inputEl && typeof doc.activeElement !== 'undefined' && doc.activeElement === inputEl) {
            try {
              inputEl.blur();
            } catch (err) {
              /* ignore */
            }
          }
        }
      },
      false
    );
    win.addEventListener(
      'beforeunload',
      function () {
        if (pointerInside || lastInputFocus) postUi({ pointerInside: false, inputFocused: false });
      },
      false
    );
  }

  // ------------------------------------------------------------------ 初始化

  function loadInitialState() {
    renderPinButton();
    renderVisionButton();
    renderThinking();
    autoResize();
    renderEmpty();
    if (!bridge || typeof bridge.getState !== 'function') {
      warnOnce('no-bridge', 'window.hakimiChat 不可用，对话窗以离线状态运行');
      return;
    }
    if (typeof bridge.onAvatarChange === 'function') {
      try {
        bridge.onAvatarChange(function (payload) {
          if (payload && typeof payload.avatarUrl === 'string') applyAvatar(payload.avatarUrl);
        });
      } catch (err) {
        /* ignore */
      }
    }
    try {
      Promise.resolve(bridge.getState()).then(
        function (res) {
          if (!res || typeof res !== 'object') return;
          if (typeof res.avatarUrl === 'string') applyAvatar(res.avatarUrl);
          if (typeof res.pinned === 'boolean' && res.pinned !== pinned) {
            pinned = res.pinned;
            renderPinButton();
          }
          if (Array.isArray(res.history) && res.history.length) {
            renderHistory(res.history);
          }
        },
        function (err) {
          warnOnce('get-state-fail', '读取对话窗初始状态失败', err);
        }
      );
    } catch (err) {
      warnOnce('get-state-fail', '读取对话窗初始状态失败', err);
    }
  }

  function initStudyPlanBar() {
    if (!win.HakimiStudyPlanBar || typeof win.HakimiStudyPlanBar.createStudyPlanBar !== 'function') return;
    if (!bridge) return;
    try {
      planBar = win.HakimiStudyPlanBar.createStudyPlanBar({ doc: doc, bridge: bridge });
      planBar.init();
    } catch (err) {
      warnOnce('study-plan-bar-fail', '初始化学习打卡清单失败', err);
    }
  }

  if (shellEl) shellEl.setAttribute('data-ready', 'true');
  bindEvents();
  initStudyPlanBar();
  loadInitialState();
})();
