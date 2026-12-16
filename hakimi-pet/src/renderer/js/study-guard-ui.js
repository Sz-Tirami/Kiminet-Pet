/* Hakimi 桌宠 · 防摸鱼炸毛常驻警告浮层（Task 3.2 模块 C）
 *
 * 职责：
 *  - 在主窗口 #hiss-banner 中展示抓到摸鱼窗口名、傲娇骂人文案（区分 level 1 初次炸毛 / level 2 二次暴怒炸毛）
 *    与醒目按钮「我错了这就学」；
 *  - 底部 [data-ui-interactive] 声明使警告卡片可点击（其余透明区域保持鼠标穿透），与顶部闹钟浮层互不遮挡；
 *  - 绝不自动消失（本文件不使用任何定时器）：只有点击「我错了这就学」→ 主进程回推 grace/off 事件才收起；
 *  - 收到 hiss 事件且 hissSound 开启时，用纯 Web Audio API 合成短促傲娇警报音（零外部音频依赖）。
 *
 * 浏览器中暴露 window.HakimiStudyGuardUI = { create(options), getHissCopy(level, fish), playHissSound(win, level) }；
 * 同时支持 Node require（纯逻辑单测）。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiStudyGuardUI = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var APOLOGIZE_LABEL = '我错了这就学';

  var HISS_COPY = {
    1: {
      title: '喂！抓到你在摸鱼！',
      lines: ['哼，别以为偷偷点开摸鱼窗口本喵没看见！', '现在、立刻、马上关掉它，滚回去学习！'],
    },
    2: {
      title: '你是不是皮痒了？！',
      lines: [
        '刚才怎么答应本喵的？！才几秒又摸上了，真当本喵是摆设吗！',
        '再不关掉摸鱼页，本喵要哈气到你电脑冒烟！',
      ],
    },
  };

  /**
   * 生成某次炸毛要显示的全部文案。
   * @param {number} level 1=初次炸毛 / 2=二次暴怒炸毛
   * @param {{processName?: string, title?: string}|null} fish 抓到的摸鱼窗口
   */
  function getHissCopy(level, fish) {
    var lv = Number(level) >= 2 ? 2 : 1;
    var base = HISS_COPY[lv];
    var name = '';
    if (fish && typeof fish === 'object') {
      var title = typeof fish.title === 'string' ? fish.title.trim() : '';
      var processName = typeof fish.processName === 'string' ? fish.processName.trim() : '';
      name = title || processName;
    }
    name = name.replace(/\s+/g, ' ').slice(0, 60);
    return {
      level: lv,
      title: base.title,
      fishLabel: name ? '抓包窗口：「' + name + '」' : '抓包窗口：未知窗口',
      text: base.lines.join(' '),
      buttonLabel: APOLOGIZE_LABEL,
    };
  }

  /**
   * 纯 Web Audio API 合成短促傲娇警报音：
   *  - level 1：两声逐级下坠的锯齿短鸣（哼！哼！）；
   *  - level 2：三声更急更响的下坠短鸣（更凶）。
   * 任何环境不支持 / 被自动播放策略拦截时静默失败，返回 boolean。
   */
  function playCustomHissAudio(win, level, customUrl) {
    var target = win || (typeof window !== 'undefined' ? window : null);
    var url = typeof customUrl === 'string' ? customUrl.trim() : '';
    if (!url) return false;
    try {
      var AudioCtor =
        target && typeof target.Audio === 'function'
          ? target.Audio
          : typeof Audio === 'function'
            ? Audio
            : null;
      if (!AudioCtor) return false;
      var audio = new AudioCtor(url);
      var played = audio.play();
      if (played && typeof played.then === 'function') {
        played.then(null, function () {
          playSynthHiss(target, level);
        });
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  function playSynthHiss(win, level) {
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
      var lv = Number(level) >= 2 ? 2 : 1;
      var t0 = (typeof ctx.currentTime === 'number' ? ctx.currentTime : 0) + 0.02;
      var tones =
        lv >= 2
          ? [
              { f0: 980, f1: 320, at: 0, dur: 0.1, gain: 0.2 },
              { f0: 1040, f1: 300, at: 0.12, dur: 0.1, gain: 0.2 },
              { f0: 1120, f1: 220, at: 0.24, dur: 0.18, gain: 0.22 },
            ]
          : [
              { f0: 860, f1: 360, at: 0, dur: 0.11, gain: 0.15 },
              { f0: 760, f1: 240, at: 0.14, dur: 0.16, gain: 0.16 },
            ];
      var lastOsc = null;
      for (var i = 0; i < tones.length; i += 1) {
        var tone = tones[i];
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(tone.f0, t0 + tone.at);
        osc.frequency.exponentialRampToValueAtTime(tone.f1, t0 + tone.at + tone.dur);
        gain.gain.setValueAtTime(0.0001, t0 + tone.at);
        gain.gain.exponentialRampToValueAtTime(tone.gain, t0 + tone.at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + tone.at + tone.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + tone.at);
        osc.stop(t0 + tone.at + tone.dur + 0.03);
        lastOsc = osc;
      }
      if (lastOsc) {
        lastOsc.onended = function () {
          try {
            if (ctx.state !== 'closed' && typeof ctx.close === 'function') ctx.close();
          } catch (e) {
            /* ignore */
          }
        };
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  function playHissSound(win, level, customUrl) {
    if (playCustomHissAudio(win, level, customUrl)) return true;
    return playSynthHiss(win, level);
  }

  function normalizeState(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var src = raw.state && typeof raw.state === 'object' ? raw.state : raw;
    return {
      active: !!src.active,
      status: typeof src.status === 'string' ? src.status : 'off',
      level: Number(src.level) >= 2 ? 2 : Number(src.level) === 1 ? 1 : 0,
      currentFish: src.currentFish && typeof src.currentFish === 'object' ? src.currentFish : null,
      hissSound: src.hissSound !== false,
      todayFishCount: Number(src.todayFishCount) || 0,
      recheckSeconds: Number(src.recheckSeconds) || 0,
    };
  }

  /**
   * @param {{doc?: Document, win?: Window, bridge?: object, onLayoutChange?: Function}} options
   */
  function create(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    var win = opts.win || (typeof window !== 'undefined' ? window : null);
    var bridge = opts.bridge || null;
    var onLayoutChange = typeof opts.onLayoutChange === 'function' ? opts.onLayoutChange : function () {};
    var getCustomSoundUrl =
      typeof opts.getCustomSoundUrl === 'function'
        ? opts.getCustomSoundUrl
        : typeof opts.customSoundUrl === 'string'
          ? function () { return opts.customSoundUrl; }
          : null;

    var banner = doc && typeof doc.getElementById === 'function' ? doc.getElementById('hiss-banner') : null;
    var titleEl = doc && typeof doc.getElementById === 'function' ? doc.getElementById('hiss-title') : null;
    var fishEl = doc && typeof doc.getElementById === 'function' ? doc.getElementById('hiss-fish') : null;
    var textEl = doc && typeof doc.getElementById === 'function' ? doc.getElementById('hiss-text') : null;
    var btn = doc && typeof doc.getElementById === 'function' ? doc.getElementById('hiss-apologize-btn') : null;
    var rootEl = doc && typeof doc.getElementById === 'function' ? doc.getElementById('pet-root') : null;

    var visible = false;
    var currentLevel = 0;
    var busy = false;
    var destroyed = false;
    var unsubscribers = [];

    if (!banner) {
      return {
        refresh: function () {
          return Promise.resolve(null);
        },
        isVisible: function () {
          return false;
        },
        hide: function () {},
        handleEvent: function () {},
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

    function setRootActive(on) {
      if (!rootEl || !rootEl.classList) return;
      try {
        rootEl.classList.toggle('hiss-active', !!on);
      } catch (err) {
        /* ignore */
      }
    }

    function show(level, fish) {
      var lv = Number(level) >= 2 ? 2 : 1;
      var copy = getHissCopy(lv, fish);
      currentLevel = lv;
      visible = true;
      if (titleEl) titleEl.textContent = copy.title;
      if (fishEl) fishEl.textContent = copy.fishLabel;
      if (textEl) textEl.textContent = copy.text;
      if (btn) btn.textContent = copy.buttonLabel;
      if (banner.classList) {
        try {
          banner.classList.toggle('is-level-2', lv >= 2);
        } catch (err) {
          /* ignore */
        }
      }
      banner.setAttribute('data-level', String(lv));
      banner.hidden = false;
      setRootActive(true);
      notifyLayout();
    }

    function hide() {
      if (!visible && banner.hidden) return;
      visible = false;
      currentLevel = 0;
      banner.hidden = true;
      if (banner.classList) {
        try {
          banner.classList.remove('is-level-2');
        } catch (err) {
          /* ignore */
        }
      }
      setRootActive(false);
      notifyLayout();
    }

    function renderFromState(rawState) {
      var st = normalizeState(rawState);
      if (st && st.active && st.status === 'hissing') {
        show(st.level >= 2 ? 2 : 1, st.currentFish);
      } else {
        hide();
      }
    }

    function refresh() {
      if (destroyed || !bridge || typeof bridge.getStudyGuardState !== 'function') {
        return Promise.resolve(null);
      }
      return Promise.resolve()
        .then(function () {
          return bridge.getStudyGuardState();
        })
        .then(
          function (res) {
            if (res && res.ok !== false) {
              renderFromState(res);
            }
            return res || null;
          },
          function () {
            return null;
          }
        );
    }

    function handleEvent(payload) {
      if (destroyed || !payload || typeof payload !== 'object') return;
      var type = typeof payload.type === 'string' ? payload.type : 'sync';
      if (type === 'hiss') {
        var lv = Number(payload.level) >= 2 ? 2 : 1;
        var fish =
          payload.fish ||
          (payload.state && payload.state.currentFish) ||
          null;
        show(lv, fish);
        var soundOn = payload.hissSound !== false;
        if (payload.state && typeof payload.state.hissSound === 'boolean') {
          soundOn = soundOn && payload.state.hissSound !== false;
        }
        if (soundOn) {
          var directUrl = getCustomSoundUrl ? getCustomSoundUrl() : '';
          if (!directUrl && typeof payload.hissSoundUrl === 'string') directUrl = payload.hissSoundUrl;
          if (directUrl || !bridge || typeof bridge.getCustomAssetsState !== 'function') {
            playHissSound(win, lv, directUrl || '');
          } else {
            try {
              Promise.resolve(bridge.getCustomAssetsState()).then(
                function (res) {
                  var slot = res && res.slots ? res.slots['sound:hiss'] : null;
                  var url = slot && slot.customized && typeof slot.url === 'string' ? slot.url : '';
                  playHissSound(win, lv, url);
                },
                function () {
                  playHissSound(win, lv, '');
                }
              );
            } catch (err) {
              playHissSound(win, lv, '');
            }
          }
        }
        return;
      }
      if (type === 'grace' || type === 'calm' || type === 'off') {
        hide();
        return;
      }
      if (payload.state) renderFromState(payload.state);
    }

    function apologize() {
      if (busy) return Promise.resolve(null);
      if (!bridge || typeof bridge.studyGuardApologize !== 'function') {
        return Promise.resolve(null);
      }
      busy = true;
      return Promise.resolve()
        .then(function () {
          return bridge.studyGuardApologize();
        })
        .then(
          function (res) {
            busy = false;
            if (res && res.ok === true) {
              hide();
            }
            return res || null;
          },
          function () {
            busy = false;
            return null;
          }
        );
    }

    function onBannerClick(event) {
      var target = event && event.target ? event.target : null;
      var hit = false;
      var guard = 0;
      while (target && guard < 4) {
        if (target === btn || (target.getAttribute && target.getAttribute('data-hiss-apologize') !== null)) {
          hit = true;
          break;
        }
        target = target.parentElement || target.parentNode || null;
        guard += 1;
      }
      if (!hit) return;
      try {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
      } catch (err) {
        /* ignore */
      }
      apologize();
    }

    if (bridge && typeof bridge.onStudyGuardEvent === 'function') {
      try {
        var unsub = bridge.onStudyGuardEvent(handleEvent);
        if (typeof unsub === 'function') unsubscribers.push(unsub);
      } catch (err) {
        /* ignore */
      }
    }
    if (banner && typeof banner.addEventListener === 'function') {
      banner.addEventListener('click', onBannerClick);
    }
    if (btn) btn.textContent = APOLOGIZE_LABEL;

    hide();
    refresh();

    return {
      refresh: refresh,
      isVisible: function () {
        return visible;
      },
      getLevel: function () {
        return currentLevel;
      },
      hide: hide,
      apologize: apologize,
      handleEvent: handleEvent,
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
        if (banner && typeof banner.removeEventListener === 'function') {
          banner.removeEventListener('click', onBannerClick);
        }
      },
    };
  }

  return {
    create: create,
    getHissCopy: getHissCopy,
    playHissSound: playHissSound,
    playSynthHiss: playSynthHiss,
    normalizeState: normalizeState,
    APOLOGIZE_LABEL: APOLOGIZE_LABEL,
  };
});
