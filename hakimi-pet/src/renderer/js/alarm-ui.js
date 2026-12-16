/* Hakimi 桌宠 · 口语闹钟常驻提醒浮层（Task 3.1）
 *
 * 职责：
 *  - 在主窗口 #alarm-banner 中展示所有正在响铃（ringing）的闹钟：事项标题 + 到点时间 + 「收到啦」按钮；
 *  - 底层 [data-ui-interactive] 声明使提醒卡片可点击（其余透明区域保持鼠标穿透）；
 *  - 绝不自动消失：只有用户点击「收到啦」（主进程确认并回推 sync/alarms 变更）才收起；
 *  - 支持多条到点闹钟同屏展示、逐条确认；
 *  - 收到 ring 事件且主进程告知提示音开启时，用纯 Web Audio API 合成轻柔双音风铃（零外部音频依赖）。
 *
 * 浏览器中暴露 window.HakimiAlarmUI = { create(options), ... }；同时支持 Node require（纯逻辑单测）。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiAlarmUI = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FALLBACK_TITLE = '时间到啦！';

  function pad2(value) {
    var n = Number(value);
    if (!isFinite(n)) n = 0;
    n = Math.floor(n);
    return n < 10 ? '0' + n : String(n);
  }

  /** 把 triggerAt（毫秒）格式化为 HH:MM（非法值回落 '--:--'）。 */
  function formatClock(triggerAt) {
    var d = new Date(Number(triggerAt));
    if (!isFinite(d.getTime())) return '--:--';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** 格式化到点时间：当天只显示 HH:MM，跨天显示 M月D日 HH:MM（同窗口内紧凑展示）。 */
  function formatTrigger(triggerAt, now) {
    var d = new Date(Number(triggerAt));
    if (!isFinite(d.getTime())) return '--:--';
    var base = now instanceof Date && isFinite(now.getTime()) ? now : new Date();
    var sameDay =
      d.getFullYear() === base.getFullYear() &&
      d.getMonth() === base.getMonth() &&
      d.getDate() === base.getDate();
    var clock = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (sameDay) return clock;
    return d.getMonth() + 1 + '月' + d.getDate() + '日 ' + clock;
  }

  /**
   * 用纯 Web Audio API 合成轻柔双音风铃（叮—咚 + 尾音）。
   * 任何环境不支持 / 被自动播放策略拦截时静默失败，返回 boolean。
   */
  function playChime(win) {
    try {
      var target = win || (typeof window !== 'undefined' ? window : null);
      if (!target) return false;
      var Ctx = target.AudioContext || target.webkitAudioContext;
      if (typeof Ctx !== 'function') return false;
      var ctx = new Ctx();
      try {
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          Promise.resolve(ctx.resume()).catch(function () {});
        }
      } catch (e) {
        /* ignore */
      }
      var t0 = (typeof ctx.currentTime === 'number' ? ctx.currentTime : 0) + 0.03;
      var tones = [
        { f: 1318.51, at: 0, dur: 0.5, gain: 0.12 },
        { f: 987.77, at: 0.26, dur: 0.72, gain: 0.11 },
        { f: 1567.98, at: 0.55, dur: 0.85, gain: 0.07 },
      ];
      for (var i = 0; i < tones.length; i += 1) {
        var tone = tones[i];
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(tone.f, t0 + tone.at);
        gain.gain.setValueAtTime(0.0001, t0 + tone.at);
        gain.gain.exponentialRampToValueAtTime(tone.gain, t0 + tone.at + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.at + tone.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + tone.at);
        osc.stop(t0 + tone.at + tone.dur + 0.05);
      }
      setTimeout(function () {
        try {
          if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close();
        } catch (e) {
          /* ignore */
        }
      }, 1900);
      return true;
    } catch (err) {
      return false;
    }
  }

  /** 若提供自定义音频 URL，优先用 new Audio(url).play() 播放，失败自动兜底原 Web Audio 合成音。 */
  function playAlarmSound(win, customUrl) {
    var target = win || (typeof window !== 'undefined' ? window : null);
    var url = typeof customUrl === 'string' ? customUrl.trim() : '';
    if (!url) return playChime(target);
    try {
      var AudioCtor =
        target && typeof target.Audio === 'function'
          ? target.Audio
          : typeof Audio === 'function'
            ? Audio
            : null;
      if (!AudioCtor) return playChime(target);
      var audio = new AudioCtor(url);
      var played = audio.play();
      if (played && typeof played.then === 'function') {
        played.then(null, function () {
          playChime(target);
        });
      }
      return true;
    } catch (err) {
      return playChime(target);
    }
  }

  function normalizeAlarms(list) {
    if (!Array.isArray(list)) return [];
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id !== 'string' || !item.id) continue;
      out.push({
        id: item.id,
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : FALLBACK_TITLE,
        triggerAt: Number(item.triggerAt) || 0,
        status: typeof item.status === 'string' ? item.status : 'ringing',
      });
    }
    return out;
  }

  /**
   * @param {{doc?: Document, win?: Window, bridge?: object, onLayoutChange?: Function, now?: () => Date}} options
   */
  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    var win = opts.win || (typeof window !== 'undefined' ? window : null);
    var bridge = opts.bridge || null;
    var onLayoutChange = typeof opts.onLayoutChange === 'function' ? opts.onLayoutChange : function () {};
    var nowFn = typeof opts.now === 'function' ? opts.now : function () { return new Date(); };
    var getCustomSoundUrl =
      typeof opts.getCustomSoundUrl === 'function'
        ? opts.getCustomSoundUrl
        : typeof opts.customSoundUrl === 'string'
          ? function () { return opts.customSoundUrl; }
          : null;

    var banner = doc && typeof doc.getElementById === 'function' ? doc.getElementById('alarm-banner') : null;
    var listEl = doc && typeof doc.getElementById === 'function' ? doc.getElementById('alarm-list') : null;
    // Task 5.2：免打扰结束后逐条回放的错过提醒气泡
    var dndBanner = doc && typeof doc.getElementById === 'function' ? doc.getElementById('dnd-banner') : null;
    var dndProgress = doc && typeof doc.getElementById === 'function' ? doc.getElementById('dnd-progress') : null;
    var dndTitle = doc && typeof doc.getElementById === 'function' ? doc.getElementById('dnd-reminder-title') : null;
    var dndMessage = doc && typeof doc.getElementById === 'function' ? doc.getElementById('dnd-reminder-message') : null;
    var dndAckBtn = doc && typeof doc.getElementById === 'function' ? doc.getElementById('dnd-ack-btn') : null;
    var alarms = [];
    var alarmSound = true;
    var dndReminder = null;
    var dndProgressText = '';
    var unsubscribers = [];
    var destroyed = false;

    if (!banner || !listEl) {
      return {
        render: function () {},
        getAlarms: function () { return []; },
        refresh: function () { return Promise.resolve([]); },
        playChime: function () { return playChime(win); },
        destroy: function () {},
      };
    }

    function notifyLayout() {
      try {
        onLayoutChange();
      } catch (err) {
        /* ignore */
      }
    }

    function render(next) {
      alarms = normalizeAlarms(typeof next === 'undefined' ? alarms : next);
      while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
      var now = nowFn();
      for (var i = 0; i < alarms.length; i += 1) {
        var alarm = alarms[i];
        var li = doc.createElement('li');
        li.className = 'alarm-item';
        li.setAttribute('data-alarm-id', alarm.id);

        var main = doc.createElement('div');
        main.className = 'alarm-item-main';

        var title = doc.createElement('p');
        title.className = 'alarm-item-title';
        title.textContent = alarm.title;
        main.appendChild(title);

        var time = doc.createElement('p');
        time.className = 'alarm-item-time';
        time.textContent = '到点时间 ' + formatTrigger(alarm.triggerAt, now);
        main.appendChild(time);

        var btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'alarm-ack-btn';
        btn.setAttribute('data-alarm-ack', alarm.id);
        btn.setAttribute('aria-label', '收到啦：确认闹钟 ' + alarm.title);
        btn.textContent = '收到啦';

        li.appendChild(main);
        li.appendChild(btn);
        listEl.appendChild(li);
      }
      banner.hidden = alarms.length === 0;
      notifyLayout();
    }

    function applyState(result) {
      if (!result || typeof result !== 'object') return;
      if (typeof result.alarmSound === 'boolean') alarmSound = result.alarmSound;
      if (Array.isArray(result.alarms)) render(result.alarms);
    }

    function refresh() {
      if (destroyed || !bridge || typeof bridge.getAlarmState !== 'function') {
        return Promise.resolve(alarms.slice());
      }
      return Promise.resolve()
        .then(function () {
          return bridge.getAlarmState();
        })
        .then(
          function (res) {
            if (res && res.ok === true) {
              if (typeof res.alarmSound === 'boolean') alarmSound = res.alarmSound;
              render(res.alarms);
            }
            return alarms.slice();
          },
          function () {
            return alarms.slice();
          }
        );
    }

    function playRing(payload) {
      var directUrl = getCustomSoundUrl ? getCustomSoundUrl() : '';
      if (!directUrl && payload && typeof payload.alarmSoundUrl === 'string') {
        directUrl = payload.alarmSoundUrl;
      }
      if (directUrl || !bridge || typeof bridge.getCustomAssetsState !== 'function') {
        playAlarmSound(win, directUrl || '');
        return;
      }
      try {
        Promise.resolve(bridge.getCustomAssetsState()).then(
          function (res) {
            var slot = res && res.slots ? res.slots['sound:alarm'] : null;
            var url = slot && slot.customized && typeof slot.url === 'string' ? slot.url : '';
            playAlarmSound(win, url);
          },
          function () {
            playAlarmSound(win, '');
          }
        );
      } catch (err) {
        playAlarmSound(win, '');
      }
    }

    function handleAlarmEvent(payload) {
      if (destroyed || !payload || typeof payload !== 'object') return;
      if (typeof payload.alarmSound === 'boolean') alarmSound = payload.alarmSound;
      render(payload.alarms);
      if (payload.type === 'ring' && alarmSound) {
        playRing(payload);
      }
    }

    function acknowledge(id) {
      if (!bridge || typeof bridge.acknowledgeAlarm !== 'function') return Promise.resolve(null);
      return Promise.resolve()
        .then(function () {
          return bridge.acknowledgeAlarm(id);
        })
        .then(
          function (res) {
            if (res && res.ok === true) {
              if (Array.isArray(res.remainingRinging)) {
                render(res.remainingRinging);
              } else {
                render(
                  alarms.filter(function (a) {
                    return a.id !== id;
                  })
                );
              }
              return res;
            }
            // 失败时回读主进程状态，保证界面与持久化一致
            return refresh().then(function () {
              return res;
            });
          },
          function () {
            return null;
          }
        );
    }

    function findAckId(target) {
      var el = target;
      var guard = 0;
      while (el && guard < 6) {
        if (typeof el.getAttribute === 'function') {
          var id = el.getAttribute('data-alarm-ack');
          if (id) return id;
        }
        el = el.parentElement || el.parentNode || null;
        guard += 1;
      }
      return '';
    }

    function onClick(event) {
      var target = event && event.target ? event.target : null;
      var id = findAckId(target);
      if (!id) return;
      try {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      } catch (err) {
        /* ignore */
      }
      acknowledge(id);
    }

    // ------------------------------------------------------------ Task 5.2：免打扰错过提醒逐条回放
    function renderDnd(reminder, progressText) {
      dndReminder = reminder && typeof reminder === 'object' ? reminder : null;
      dndProgressText = typeof progressText === 'string' ? progressText : '';
      if (!dndBanner) return;
      if (!dndReminder) {
        dndBanner.hidden = true;
        notifyLayout();
        return;
      }
      if (dndProgress) dndProgress.textContent = dndProgressText || '免打扰期间错过的提醒';
      if (dndTitle) dndTitle.textContent = typeof dndReminder.title === 'string' ? dndReminder.title : '错过的提醒';
      if (dndMessage) {
        dndMessage.textContent = typeof dndReminder.message === 'string' ? dndReminder.message : '';
      }
      dndBanner.hidden = false;
      notifyLayout();
    }

    function refreshDnd() {
      if (destroyed || !bridge || typeof bridge.getDndState !== 'function') {
        return Promise.resolve(dndReminder);
      }
      return Promise.resolve()
        .then(function () {
          return bridge.getDndState();
        })
        .then(
          function (res) {
            if (res && res.ok !== false) {
              if (res.replaying && res.currentReminder) {
                renderDnd(res.currentReminder, res.progressText);
              } else {
                renderDnd(null, '');
              }
            }
            return dndReminder;
          },
          function () {
            return dndReminder;
          }
        );
    }

    function handleDndEvent(payload) {
      if (destroyed || !payload || typeof payload !== 'object') return;
      var type = typeof payload.type === 'string' ? payload.type : '';
      if (type === 'dnd-reminder') {
        var reminder = payload.reminder || (payload.state && payload.state.currentReminder) || null;
        renderDnd(reminder, payload.progressText || (payload.state && payload.state.progressText) || '');
        if (alarmSound) playRing(payload);
        return;
      }
      if (type === 'dnd-replay-done' || type === 'dnd-stopped' || type === 'dnd-started') {
        renderDnd(null, '');
      }
    }

    function ackDnd() {
      if (!bridge || typeof bridge.ackDndReminder !== 'function') {
        renderDnd(null, '');
        return Promise.resolve(null);
      }
      return Promise.resolve()
        .then(function () {
          return bridge.ackDndReminder();
        })
        .then(
          function (res) {
            if (res && res.ok === true) {
              if (res.hasNext && res.reminder) renderDnd(res.reminder, res.progressText);
              else renderDnd(null, '');
              return res;
            }
            return refreshDnd().then(function () {
              return res;
            });
          },
          function () {
            return null;
          }
        );
    }

    if (bridge && typeof bridge.onAlarmEvent === 'function') {
      try {
        var unsub = bridge.onAlarmEvent(handleAlarmEvent);
        if (typeof unsub === 'function') unsubscribers.push(unsub);
      } catch (err) {
        /* ignore */
      }
    }
    if (bridge && typeof bridge.onDndEvent === 'function') {
      try {
        var unsubDnd = bridge.onDndEvent(handleDndEvent);
        if (typeof unsubDnd === 'function') unsubscribers.push(unsubDnd);
      } catch (err) {
        /* ignore */
      }
    }
    if (typeof listEl.addEventListener === 'function') {
      listEl.addEventListener('click', onClick);
    }
    if (dndAckBtn && typeof dndAckBtn.addEventListener === 'function') {
      dndAckBtn.addEventListener('click', function (event) {
        try {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
        } catch (err) {
          /* ignore */
        }
        ackDnd();
      });
    }

    render([]);
    refresh();
    refreshDnd();

    return {
      render: render,
      getAlarms: function () {
        return alarms.slice();
      },
      refresh: refresh,
      acknowledge: acknowledge,
      handleAlarmEvent: handleAlarmEvent,
      renderDnd: renderDnd,
      refreshDnd: refreshDnd,
      handleDndEvent: handleDndEvent,
      ackDnd: ackDnd,
      getDndReminder: function () {
        return dndReminder;
      },
      playChime: function () {
        return playChime(win);
      },
      playAlarmSound: function (url) {
        return playAlarmSound(win, typeof url === 'string' ? url : getCustomSoundUrl ? getCustomSoundUrl() : '');
      },
      destroy: function () {
        if (destroyed) return;
        destroyed = true;
        for (var i = 0; i < unsubscribers.length; i += 1) {
          try {
            unsubscribers[i]();
          } catch (err) {
            /* ignore */
          }
        }
        unsubscribers.length = 0;
        if (typeof listEl.removeEventListener === 'function') {
          listEl.removeEventListener('click', onClick);
        }
      },
    };
  }

  return {
    create: create,
    formatClock: formatClock,
    formatTrigger: formatTrigger,
    playChime: playChime,
    playAlarmSound: playAlarmSound,
    normalizeAlarms: normalizeAlarms,
  };
});
