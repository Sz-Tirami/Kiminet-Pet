/* Hakimi 桌宠 · 引导与公共 API（契约 §8 / §9）
 *
 * 启动：getBootstrap() → 状态机 / 皮肤视图 / 命中测试 / 交互控制 → 应用初始状态（source:'init'）
 *       → 应用引导期间排队的状态 → ready resolve。
 * 对外：window.HakimiPet（同步创建；setState 可早于 ready 排队，最后写入者生效）。
 * 事件：
 *   - window 上 CustomEvent('hakimi:statechange', {detail:{state, previous, source}})（初始也触发：previous:null, source:'init'）
 *   - window 上 CustomEvent('hakimi:doubleclick', {detail:{x,y,timestamp}, cancelable:true})（可 preventDefault 抑制默认反馈）
 *   - window 上 CustomEvent('hakimi:skinschange', {detail:{skins, activeSource, state}})
 * 异常降级：bootstrap 失败/桥不可用时使用内置默认配置继续显示矢量图并 console.warn；正常路径控制台保持干净。
 */
(function () {
  'use strict';

  var win = window;
  var doc = document;

  var FALLBACK_STATES = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];
  var FALLBACK_LABELS = {
    idle: '待机',
    chatting: '思考回话',
    focus: '监督专注',
    praise: '开心夸夸',
    hiss: '炸毛哈气',
    remind: '闹钟提醒',
  };
  var FALLBACK_DESCRIPTIONS = {
    idle: '安静待机，轻轻呼吸，偶尔眨眨眼。',
    chatting: '托腮思考、准备回话的状态。',
    focus: '认真监督你专注做事的状态。',
    praise: '被夸奖后开心到冒星星的状态。',
    hiss: '被惹毛、炸毛哈气的警戒状态。',
    remind: '闹钟响起、提醒你该做事的 ringing 状态。',
  };
  var DEFAULT_VERSION = '0.1.0';
  var PULSE_DURATION_MS = 520;
  var DEFAULT_SETTINGS = {
    window: {
      width: 320,
      height: 380,
      defaultMargin: 24,
      dragThresholdPx: 4,
      dragIntervalMs: 8,
      alwaysOnTop: true,
    },
    pet: {
      defaultState: 'idle',
      doubleClickFeedback: 'praise',
      doubleClickPraiseMs: 1400,
      doubleClickWindowMs: 320,
      doubleClickDistancePx: 6,
      hitAlphaThreshold: 24,
    },
    shortcuts: { panicQuit: 'Ctrl+Shift+Q' },
  };

  // ---------- 基础工具 ----------
  var warnedOnce = {};

  function warn(message, err) {
    try {
      if (err !== undefined && err !== null) {
        console.warn('[Hakimi] ' + message + '：' + (err && err.message ? err.message : String(err)));
      } else {
        console.warn('[Hakimi] ' + message);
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

  function noop() {}

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function numberInRange(value, fallback, min, max) {
    if (!isFiniteNumber(value)) return fallback;
    if (value < min || value > max) return fallback;
    return value;
  }

  function cloneSettings(source) {
    var src = source || DEFAULT_SETTINGS;
    return {
      window: {
        width: src.window.width,
        height: src.window.height,
        defaultMargin: src.window.defaultMargin,
        dragThresholdPx: src.window.dragThresholdPx,
        dragIntervalMs: src.window.dragIntervalMs,
        alwaysOnTop: src.window.alwaysOnTop,
      },
      pet: {
        defaultState: src.pet.defaultState,
        doubleClickFeedback: src.pet.doubleClickFeedback,
        doubleClickPraiseMs: src.pet.doubleClickPraiseMs,
        doubleClickWindowMs: src.pet.doubleClickWindowMs,
        doubleClickDistancePx: src.pet.doubleClickDistancePx,
        hitAlphaThreshold: src.pet.hitAlphaThreshold,
      },
      shortcuts: { panicQuit: src.shortcuts.panicQuit },
    };
  }

  // ---------- 共享模块 ----------
  var shared = win.HakimiShared || {};
  var sharedStates = shared.states && typeof shared.states.normalizeState === 'function' ? shared.states : null;
  var sharedInteraction = shared.interaction || null;

  function normalizeState(value) {
    if (sharedStates) {
      try {
        return sharedStates.normalizeState(value);
      } catch (err) {
        /* fall through */
      }
    }
    return FALLBACK_STATES.indexOf(value) !== -1 ? value : 'idle';
  }

  var petStates = FALLBACK_STATES.slice();
  if (sharedStates && Array.isArray(sharedStates.PET_STATES) && sharedStates.PET_STATES.length) {
    petStates = sharedStates.PET_STATES.slice();
  }
  var statesFrozen = Object.freeze(petStates.slice());

  function labelsFromStates() {
    var labels = {};
    var i;
    for (i = 0; i < statesFrozen.length; i++) {
      var key = statesFrozen[i];
      labels[key] =
        sharedStates && sharedStates.STATE_LABELS && sharedStates.STATE_LABELS[key]
          ? sharedStates.STATE_LABELS[key]
          : FALLBACK_LABELS[key] || key;
    }
    return labels;
  }

  // ---------- DOM 引用 ----------
  var rootEl = doc.getElementById('pet-root');
  var stageEl = doc.getElementById('pet-stage');
  var vectorEl = doc.getElementById('pet-vector');
  var imageEl = doc.getElementById('pet-image');
  var a11yEl = doc.getElementById('pet-a11y');

  if (!rootEl) warn('页面骨架缺少 #pet-root，桌宠界面将无法显示');

  // ---------- 运行时状态 ----------
  var runtime = {
    bridge: win.hakimi || null,
    boot: null,
    settings: cloneSettings(DEFAULT_SETTINGS),
    stateController: null,
    skinView: null,
    hitTest: null,
    interaction: null,
    chatUI: null,
    alarmUI: null,
    studyGuardUI: null,
    lastSkinApply: null,
    pulseTimer: null,
  };

  var phase = 'booting'; // 'booting' | 'initializing' | 'ready'
  var pendingState = null; // 引导期间排队的状态请求（最后写入者生效）
  var started = false;
  var readySettled = false;
  var resolveReady = null;
  var readyPromise = new Promise(function (resolve) {
    resolveReady = resolve;
  });
  var doubleClickListeners = [];
  var skinsListeners = [];

  // ---------- 事件监听器注册（返回取消订阅函数） ----------
  function addListener(list, fn) {
    if (typeof fn !== 'function') return noop;
    list.push(fn);
    var removed = false;
    return function unsubscribe() {
      if (removed) return;
      removed = true;
      var index = list.indexOf(fn);
      if (index !== -1) list.splice(index, 1);
    };
  }

  // ---------- 皮肤应用（状态变化 / 引导兜底共用） ----------
  function applySkinFor(state, options) {
    if (!runtime.skinView) return;
    try {
      var result = runtime.skinView.applyState(state, options);
      if (result && typeof result.then === 'function') {
        runtime.lastSkinApply = result;
        result.catch(function (err) {
          warnOnce('skin-apply-fail', '应用皮肤失败', err);
        });
      }
    } catch (err) {
      warnOnce('skin-apply-fail', '应用皮肤失败', err);
    }
  }

  function reportState(state) {
    var bridge = runtime.bridge;
    if (!bridge || typeof bridge.reportState !== 'function') return;
    try {
      Promise.resolve(bridge.reportState(state)).then(noop, function (err) {
        warnOnce('report-state-fail', '同步状态到主进程失败', err);
      });
    } catch (err) {
      warnOnce('report-state-fail', '同步状态到主进程失败', err);
    }
  }

  /** 状态机应用回调：先同步 DOM/皮肤/命中，再派发事件（事件监听器看到的是最新界面）。 */
  function handleStateApplied(state) {
    applySkinFor(state);
    if (runtime.hitTest) {
      try {
        runtime.hitTest.invalidate();
      } catch (err) {
        /* ignore */
      }
    }
    if (runtime.interaction) {
      try {
        runtime.interaction.reevaluate();
      } catch (err) {
        warnOnce('reevaluate-fail', '状态变化后重算命中失败', err);
      }
    }
    reportState(state);
  }

  function createStateController() {
    var factory = win.HakimiStateController;
    if (!factory || typeof factory.create !== 'function') {
      warn('状态机模块 window.HakimiStateController 不可用');
      return null;
    }
    try {
      return factory.create({
        root: rootEl,
        a11y: a11yEl,
        states: sharedStates || undefined,
        onApply: handleStateApplied,
      });
    } catch (err) {
      warn('初始化状态机失败', err);
      return null;
    }
  }

  // ---------- 轻量反馈：is-pulse（Ping / 双击默认反馈共用；不改变状态） ----------
  function pulse() {
    if (!rootEl || !rootEl.classList) return;
    if (runtime.pulseTimer) {
      clearTimeout(runtime.pulseTimer);
      runtime.pulseTimer = null;
    }
    rootEl.classList.remove('is-pulse');
    // 强制重排，确保连续触发时 CSS 动画可重新开始
    try {
      void rootEl.offsetWidth;
    } catch (err) {
      /* ignore */
    }
    rootEl.classList.add('is-pulse');
    runtime.pulseTimer = setTimeout(function () {
      runtime.pulseTimer = null;
      try {
        rootEl.classList.remove('is-pulse');
      } catch (err) {
        /* ignore */
      }
    }, PULSE_DURATION_MS);
  }

  function handlePing() {
    // 第二实例启动时的轻微反馈：只弹跳，不改变状态、不派发状态事件
    pulse();
  }

  /**
   * 双击流程（契约 §8）：
   * 1) 派发可取消的 CustomEvent('hakimi:doubleclick')；
   * 2) 调用 onDoubleClick 监听器（任一返回 false 或事件 preventDefault → 抑制默认反馈）；
   * 3) 否则按 settings.pet.doubleClickFeedback 执行：praise（瞬态 + is-pulse）/ bounce（is-pulse）/ none。
   */
  // Task 5.2：左键单击弹出/切换对话窗（动态读取 doubleClickWindowMs + 10ms 余量，杜绝 240ms < 320ms 双击抢跑误弹两窗）
  var SINGLE_CLICK_DELAY_MS = 240;
  var pendingSingleClickTimer = null;

  function resolveSingleClickDelayMs() {
    var petCfg = runtime.settings && runtime.settings.pet;
    var dblWin =
      petCfg && typeof petCfg.doubleClickWindowMs === 'number' && isFinite(petCfg.doubleClickWindowMs)
        ? petCfg.doubleClickWindowMs
        : DEFAULT_SETTINGS.pet.doubleClickWindowMs;
    return Math.max(SINGLE_CLICK_DELAY_MS, dblWin + 10);
  }

  function cancelPendingSingleClick() {
    if (pendingSingleClickTimer) {
      try {
        clearTimeout(pendingSingleClickTimer);
      } catch (err) {
        /* ignore */
      }
      pendingSingleClickTimer = null;
    }
  }

  function toggleChatWindowFromPet() {
    var bridge = runtime.bridge;
    if (bridge && typeof bridge.toggleChatWindow === 'function') {
      try {
        Promise.resolve(bridge.toggleChatWindow()).then(noop, function (err) {
          warnOnce('toggle-chat-window-fail', '切换对话窗失败', err);
        });
      } catch (err) {
        warnOnce('toggle-chat-window-fail', '切换对话窗失败', err);
      }
      return;
    }
    if (runtime.chatUI) {
      try {
        runtime.chatUI.toggle();
      } catch (err) {
        warn('切换聊天输入框失败', err);
      }
    }
  }

  /** 左键单击桌宠本体：等待超过双击窗口后再弹出/切换对话窗（拖拽松手与正常双击均不会误触）。 */
  function handleSingleClick() {
    cancelPendingSingleClick();
    pendingSingleClickTimer = setTimeout(function () {
      pendingSingleClickTimer = null;
      toggleChatWindowFromPet();
    }, resolveSingleClickDelayMs());
  }

  function handleDoubleClick(x, y, timestamp) {
    cancelPendingSingleClick();
    var detail = { x: x, y: y, timestamp: timestamp };
    var event = null;
    var suppressed = false;
    var EventCtor = win.CustomEvent || (typeof CustomEvent !== 'undefined' ? CustomEvent : null);
    if (EventCtor) {
      try {
        event = new EventCtor('hakimi:doubleclick', { detail: detail, cancelable: true });
        win.dispatchEvent(event);
      } catch (err) {
        warnOnce('doubleclick-event-fail', '派发 hakimi:doubleclick 失败', err);
      }
    } else {
      warnOnce('doubleclick-event-fail', '当前环境不支持 CustomEvent，跳过 hakimi:doubleclick 派发');
    }
    if (event && event.defaultPrevented) suppressed = true;

    var snapshot = doubleClickListeners.slice();
    for (var i = 0; i < snapshot.length; i++) {
      try {
        var ret = snapshot[i](detail);
        if (ret === false) suppressed = true;
      } catch (err) {
        warn('双击监听器执行失败', err);
      }
    }
    if (suppressed) return;

    var petSettings = (runtime.settings && runtime.settings.pet) || DEFAULT_SETTINGS.pet;
    var feedback = petSettings.doubleClickFeedback;
    if (feedback === 'praise') {
      if (runtime.stateController) {
        try {
          runtime.stateController.startPraiseTransient({ durationMs: petSettings.doubleClickPraiseMs });
        } catch (err) {
          warnOnce('praise-transient-fail', '启动 praise 瞬态反馈失败', err);
        }
      }
      pulse();
    } else if (feedback === 'bounce') {
      pulse();
    }
    // 'none'（或未知值）：仅派发事件/调用监听器，不做默认反馈
  }

  // ---------- 引导数据归一化（主进程已校验；渲染层再做防御式兜底） ----------
  function normalizeSettings(raw) {
    var fallback = cloneSettings(DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return fallback;
    var w = raw.window && typeof raw.window === 'object' ? raw.window : {};
    var p = raw.pet && typeof raw.pet === 'object' ? raw.pet : {};
    var s = raw.shortcuts && typeof raw.shortcuts === 'object' ? raw.shortcuts : {};
    var feedback =
      p.doubleClickFeedback === 'praise' || p.doubleClickFeedback === 'bounce' || p.doubleClickFeedback === 'none'
        ? p.doubleClickFeedback
        : fallback.pet.doubleClickFeedback;
    return {
      window: {
        width: numberInRange(w.width, fallback.window.width, 240, 800),
        height: numberInRange(w.height, fallback.window.height, 280, 900),
        defaultMargin: numberInRange(w.defaultMargin, fallback.window.defaultMargin, 0, 200),
        dragThresholdPx: numberInRange(w.dragThresholdPx, fallback.window.dragThresholdPx, 1, 40),
        dragIntervalMs: numberInRange(w.dragIntervalMs, fallback.window.dragIntervalMs, 8, 50),
        alwaysOnTop: typeof w.alwaysOnTop === 'boolean' ? w.alwaysOnTop : fallback.window.alwaysOnTop,
      },
      pet: {
        defaultState: normalizeState(p.defaultState !== undefined ? p.defaultState : fallback.pet.defaultState),
        doubleClickFeedback: feedback,
        doubleClickPraiseMs: numberInRange(p.doubleClickPraiseMs, fallback.pet.doubleClickPraiseMs, 200, 10000),
        doubleClickWindowMs: numberInRange(p.doubleClickWindowMs, fallback.pet.doubleClickWindowMs, 150, 1000),
        doubleClickDistancePx: numberInRange(p.doubleClickDistancePx, fallback.pet.doubleClickDistancePx, 0, 100),
        hitAlphaThreshold: numberInRange(p.hitAlphaThreshold, fallback.pet.hitAlphaThreshold, 1, 254),
      },
      shortcuts: {
        panicQuit:
          typeof s.panicQuit === 'string' && s.panicQuit.trim()
            ? s.panicQuit.trim()
            : fallback.shortcuts.panicQuit,
      },
    };
  }

  function buildFallbackBootstrap() {
    return {
      app: {
        name: 'Hakimi 桌宠',
        version: DEFAULT_VERSION,
        platform: (runtime.bridge && runtime.bridge.platform) || 'win32',
        isDev: false,
        isSelfTest: false,
      },
      states: statesFrozen.slice(),
      labels: labelsFromStates(),
      state: 'idle',
      settings: cloneSettings(DEFAULT_SETTINGS),
      skins: {},
      skinDir: '',
      dataDir: '',
    };
  }

  function normalizeBootstrap(raw) {
    var fallback = buildFallbackBootstrap();
    if (!raw || typeof raw !== 'object') return fallback;
    var settings = normalizeSettings(raw.settings);
    var rawApp = raw.app && typeof raw.app === 'object' ? raw.app : {};
    var appInfo = {
      name: typeof rawApp.name === 'string' && rawApp.name ? rawApp.name : fallback.app.name,
      version: typeof rawApp.version === 'string' && rawApp.version ? rawApp.version : fallback.app.version,
      platform: typeof rawApp.platform === 'string' && rawApp.platform ? rawApp.platform : fallback.app.platform,
      isDev: !!rawApp.isDev,
      isSelfTest: !!rawApp.isSelfTest,
    };
    return {
      app: appInfo,
      states: statesFrozen.slice(),
      labels: labelsFromStates(),
      state: normalizeState(raw.state !== undefined ? raw.state : settings.pet.defaultState),
      settings: settings,
      skins: raw.skins && typeof raw.skins === 'object' ? raw.skins : {},
      skinDir: typeof raw.skinDir === 'string' ? raw.skinDir : '',
      dataDir: typeof raw.dataDir === 'string' ? raw.dataDir : '',
    };
  }

  // ---------- 模块装配 ----------
  function createSkinView() {
    var factory = win.HakimiSkinView;
    if (!factory || typeof factory.create !== 'function') {
      warn('皮肤视图模块 window.HakimiSkinView 不可用');
      return null;
    }
    try {
      return factory.create({
        root: rootEl,
        stageEl: stageEl,
        vectorEl: vectorEl,
        imageEl: imageEl,
        states: sharedStates || undefined,
        art: win.HakimiArt || null,
        skins: runtime.boot && runtime.boot.skins ? runtime.boot.skins : {},
        state: runtime.boot ? runtime.boot.state : 'idle',
        onDisplayChange: function () {
          if (runtime.hitTest) {
            try {
              runtime.hitTest.invalidate();
            } catch (err) {
              /* ignore */
            }
          }
          if (runtime.interaction) {
            try {
              runtime.interaction.reevaluate();
            } catch (err) {
              /* ignore */
            }
          }
        },
      });
    } catch (err) {
      warn('初始化皮肤视图失败', err);
      return null;
    }
  }

  function createHitTest() {
    var factory = win.HakimiHitTest;
    if (!factory || typeof factory.create !== 'function') {
      warn('命中测试模块 window.HakimiHitTest 不可用');
      return null;
    }
    try {
      return factory.create({
        root: rootEl,
        stageEl: stageEl,
        vectorEl: vectorEl,
        imageEl: imageEl,
        skinView: runtime.skinView,
        alphaThreshold: runtime.settings.pet.hitAlphaThreshold,
      });
    } catch (err) {
      warn('初始化命中测试失败', err);
      return null;
    }
  }

  function reportPetHover(hovering) {
    var bridge = runtime.bridge;
    if (!bridge || typeof bridge.petHover !== 'function') return;
    try {
      Promise.resolve(bridge.petHover(!!hovering)).then(noop, function (err) {
        warnOnce('pet-hover-fail', '上报悬停状态失败', err);
      });
    } catch (err) {
      warnOnce('pet-hover-fail', '上报悬停状态失败', err);
    }
  }

  function createInteraction() {
    var factory = win.HakimiInteraction;
    if (!factory || typeof factory.create !== 'function') {
      warn('交互模块 window.HakimiInteraction 不可用');
      return null;
    }
    try {
      return factory.create({
        bridge: runtime.bridge,
        hitTest: runtime.hitTest,
        settings: runtime.settings,
        logic: sharedInteraction || undefined,
        onDoubleClick: handleDoubleClick,
        onSingleClick: handleSingleClick,
        onHoverChange: reportPetHover,
      });
    } catch (err) {
      warn('初始化交互控制失败', err);
      return null;
    }
  }

  function createChatUI() {
    var factory = win.HakimiChatUI;
    if (!factory || typeof factory.create !== 'function') {
      warnOnce('chat-ui-unavailable', '聊天界面模块 window.HakimiChatUI 不可用，双击聊天功能已降级');
      return null;
    }
    try {
      return factory.create({
        doc: doc,
        win: win,
        bridge: runtime.bridge,
        petApi: {
          getState: function () {
            return apiGetState();
          },
          setState: function (state, options) {
            return apiSetState(state, options);
          },
          onStateChange: function (fn) {
            return apiOnStateChange(fn);
          },
        },
        onLayoutChange: function () {
          if (runtime.interaction) {
            try {
              runtime.interaction.reevaluate();
            } catch (err) {
              /* ignore */
            }
          }
        },
      });
    } catch (err) {
      warn('初始化聊天界面失败', err);
      return null;
    }
  }

  /** Task 3.1：口语闹钟常驻提醒浮层（到点显示「收到啦」卡片，不点不消失）。 */
  function createAlarmUI() {
    var factory = win.HakimiAlarmUI;
    if (!factory || typeof factory.create !== 'function') {
      warnOnce('alarm-ui-unavailable', '闹钟提醒界面模块 window.HakimiAlarmUI 不可用，到点提醒浮层已降级');
      return null;
    }
    try {
      return factory.create({
        doc: doc,
        win: win,
        bridge: runtime.bridge,
        onLayoutChange: function () {
          if (runtime.hitTest) {
            try {
              runtime.hitTest.invalidate();
            } catch (err) {
              /* ignore */
            }
          }
          if (runtime.interaction) {
            try {
              runtime.interaction.reevaluate();
            } catch (err) {
              /* ignore */
            }
          }
        },
      });
    } catch (err) {
      warn('初始化闹钟提醒界面失败', err);
      return null;
    }
  }

  /** Task 3.2：防摸鱼炸毛常驻警告浮层（「我错了这就学」按钮，不点不消失）。 */
  function createStudyGuardUI() {
    var factory = win.HakimiStudyGuardUI;
    if (!factory || typeof factory.create !== 'function') {
      warnOnce('study-guard-ui-unavailable', '防摸鱼警告界面模块 window.HakimiStudyGuardUI 不可用，炸毛气泡已降级');
      return null;
    }
    try {
      return factory.create({
        doc: doc,
        win: win,
        bridge: runtime.bridge,
        onLayoutChange: function () {
          if (runtime.hitTest) {
            try {
              runtime.hitTest.invalidate();
            } catch (err) {
              /* ignore */
            }
          }
          if (runtime.interaction) {
            try {
              runtime.interaction.reevaluate();
            } catch (err) {
              /* ignore */
            }
          }
        },
      });
    } catch (err) {
      warn('初始化防摸鱼警告界面失败', err);
      return null;
    }
  }

  /** 极端异常时的降级显示：至少保证矢量图可见、data-skin-source 一致。 */
  function degradeDisplay() {
    if (runtime.skinView) {
      applySkinFor(normalizeState(runtime.boot ? runtime.boot.state : 'idle'));
      return;
    }
    try {
      if (rootEl) rootEl.setAttribute('data-skin-source', 'vector');
      if (imageEl) imageEl.hidden = true;
      if (vectorEl) {
        vectorEl.hidden = false;
        if (!vectorEl.firstElementChild) {
          var artApi = win.HakimiArt;
          var svg = null;
          if (artApi && typeof artApi.render === 'function') {
            try {
              svg = artApi.render(normalizeState(runtime.boot ? runtime.boot.state : 'idle'));
            } catch (err) {
              svg = null;
            }
          }
          if (typeof svg === 'string' && svg) vectorEl.innerHTML = svg;
        }
      }
    } catch (err) {
      /* ignore */
    }
  }

  function fetchBootstrap() {
    var bridge = runtime.bridge;
    if (!bridge || typeof bridge.getBootstrap !== 'function') {
      return Promise.reject(new Error('window.hakimi.getBootstrap 不可用'));
    }
    try {
      return Promise.resolve(bridge.getBootstrap());
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** 等待初始/排队状态对应的皮肤加载稳定（外部图 load/error 后），避免 ready 后立即读取到旧 DOM。 */
  function waitForSkinSettled() {
    var attempts = 0;
    function wait() {
      var pending = runtime.lastSkinApply;
      if (!pending || typeof pending.then !== 'function' || attempts >= 10) return Promise.resolve();
      attempts += 1;
      return pending.then(
        function () {
          if (runtime.lastSkinApply !== pending) return wait();
          return undefined;
        },
        function () {
          if (runtime.lastSkinApply !== pending) return wait();
          return undefined;
        }
      );
    }
    return wait();
  }

  function initWithBootstrap(boot) {
    runtime.boot = boot;
    runtime.settings = boot.settings;
    try {
      runtime.skinView = createSkinView();
      runtime.hitTest = createHitTest();
      runtime.interaction = createInteraction();
      runtime.chatUI = createChatUI();
      runtime.alarmUI = createAlarmUI();
      runtime.studyGuardUI = createStudyGuardUI();
      // Task 3.3 / 5.2：左键单击桌宠本体弹出（切换）微信风对话窗；左键双击打开（或置前）基础设置面板；
      // 双击监听内取消待触发的单击定时，避免双击时误弹对话窗；悬停不再自动弹出对话窗。
      apiOnDoubleClick(function () {
        var bridge = runtime.bridge;
        if (bridge && typeof bridge.openSettings === 'function') {
          try {
            Promise.resolve(bridge.openSettings()).then(noop, function (err) {
              warnOnce('open-settings-fail', '打开基础设置失败', err);
            });
          } catch (err) {
            warnOnce('open-settings-fail', '打开基础设置失败', err);
          }
          return false;
        }
        // 桥尚未升级时退回旧行为：切换微信风对话窗 / 迷你聊天框
        if (bridge && typeof bridge.toggleChatWindow === 'function') {
          try {
            Promise.resolve(bridge.toggleChatWindow()).then(noop, function (err) {
              warnOnce('toggle-chat-window-fail', '切换对话窗失败', err);
            });
          } catch (err) {
            warnOnce('toggle-chat-window-fail', '切换对话窗失败', err);
          }
          return;
        }
        if (runtime.chatUI) {
          try {
            runtime.chatUI.toggle();
          } catch (err) {
            warn('切换聊天输入框失败', err);
          }
        }
      });

      phase = 'initializing';
      var initial = normalizeState(boot.state);
      if (runtime.stateController) {
        runtime.stateController.applyInitial(initial); // → DOM + 皮肤 + init 事件
      } else {
        // 状态机模块异常时仍尽量展示初始状态
        applySkinFor(initial);
        if (rootEl) {
          try {
            rootEl.setAttribute('data-state', initial);
            rootEl.setAttribute('aria-label', 'Hakimi 桌宠 · ' + (FALLBACK_LABELS[initial] || initial));
          } catch (err) {
            /* ignore */
          }
        }
        if (doc.body && doc.body.dataset) {
          try {
            doc.body.dataset.petState = initial;
          } catch (err) {
            /* ignore */
          }
        }
      }

      // 应用引导期间排队的请求（提前 setState / 主进程 pet:set-state / init 监听器内 setState）
      var guard = 0;
      while (pendingState && guard < 20) {
        var queued = pendingState;
        pendingState = null;
        guard += 1;
        if (runtime.stateController) {
          runtime.stateController.setState(queued.state, { source: queued.source });
        } else {
          break;
        }
      }
      if (pendingState) {
        pendingState = null;
        warn('引导期间排队的状态请求过多，已丢弃剩余请求');
      }
    } catch (err) {
      warn('初始化渲染层失败，降级显示', err);
      try {
        degradeDisplay();
      } catch (err2) {
        /* ignore */
      }
      phase = 'ready';
      return Promise.resolve();
    }
    phase = 'ready';
    return waitForSkinSettled().catch(function () {
      return undefined;
    });
  }

  function finishReady() {
    if (readySettled) return;
    readySettled = true;
    if (!runtime.boot) {
      try {
        runtime.boot = normalizeBootstrap(null);
        runtime.settings = runtime.boot.settings;
      } catch (err) {
        /* ignore */
      }
    }
    if (typeof resolveReady === 'function') {
      try {
        resolveReady();
      } catch (err) {
        /* ignore */
      }
    }
  }

  function start() {
    if (started) return;
    started = true;
    fetchBootstrap()
      .then(
        function (raw) {
          return normalizeBootstrap(raw);
        },
        function (err) {
          warnOnce('bootstrap-fail', '获取初始配置失败，使用内置降级配置', err);
          return normalizeBootstrap(null);
        }
      )
      .then(function (boot) {
        return initWithBootstrap(boot);
      })
      .then(
        function () {
          finishReady();
        },
        function (err) {
          warn('启动流程异常', err);
          try {
            degradeDisplay();
          } catch (err2) {
            /* ignore */
          }
          phase = 'ready';
          finishReady();
        }
      );
  }

  // ---------- 公共 API 实现（契约 §8） ----------
  function apiSetState(state, options) {
    var normalized = normalizeState(state);
    var source =
      options && typeof options.source === 'string' && options.source.trim() ? options.source.trim() : 'api';
    if (phase !== 'ready') {
      // 早于 ready（或处于初始状态应用期间）：排队，引导完成后按最后写入者应用
      pendingState = { state: normalized, source: source };
      return normalized;
    }
    if (runtime.stateController) {
      try {
        runtime.stateController.setState(normalized, { source: source });
      } catch (err) {
        warnOnce('set-state-fail', '切换状态失败', err);
      }
    }
    return normalized;
  }

  function apiGetState() {
    if (runtime.stateController) return runtime.stateController.getState();
    if (pendingState) return pendingState.state;
    return 'idle';
  }

  function apiOnStateChange(fn) {
    if (typeof fn !== 'function') return noop;
    if (runtime.stateController) return runtime.stateController.onStateChange(fn);
    warnOnce('no-state-controller', '状态机不可用，onStateChange 监听未注册');
    return noop;
  }

  function apiOnDoubleClick(fn) {
    return addListener(doubleClickListeners, fn);
  }

  function apiOnSkinsChange(fn) {
    return addListener(skinsListeners, fn);
  }

  function emptySkinsInfo() {
    var info = { skins: {}, activeSource: 'vector', state: apiGetState() };
    for (var i = 0; i < statesFrozen.length; i++) info.skins[statesFrozen[i]] = null;
    return info;
  }

  function apiGetSkinsInfo() {
    if (runtime.skinView) {
      try {
        var snapshot = runtime.skinView.getSkinsInfo();
        return {
          skins: snapshot.skins,
          activeSource: snapshot.activeSource,
          state: apiGetState(),
        };
      } catch (err) {
        warnOnce('skins-info-fail', '读取皮肤信息失败', err);
      }
    }
    return emptySkinsInfo();
  }

  function dispatchSkinsChange() {
    var info = apiGetSkinsInfo();
    var eventInfo = { skins: info.skins, activeSource: info.activeSource, state: info.state };
    var EventCtor = win.CustomEvent || (typeof CustomEvent !== 'undefined' ? CustomEvent : null);
    if (EventCtor) {
      try {
        win.dispatchEvent(new EventCtor('hakimi:skinschange', { detail: eventInfo }));
      } catch (err) {
        warnOnce('skinschange-event-fail', '派发 hakimi:skinschange 失败', err);
      }
    }
    var snapshot = skinsListeners.slice();
    for (var i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i](eventInfo);
      } catch (err) {
        warn('皮肤监听器执行失败', err);
      }
    }
    return { skins: eventInfo.skins, activeSource: eventInfo.activeSource };
  }

  function applyReloadedSkins(skins) {
    var state = apiGetState();
    var settled;
    if (runtime.skinView) {
      try {
        runtime.skinView.setSkins(skins);
        settled = runtime.skinView.applyState(state, { force: true });
        if (settled && typeof settled.then === 'function') runtime.lastSkinApply = settled;
      } catch (err) {
        warn('应用新皮肤失败', err);
        settled = null;
      }
    } else {
      settled = null;
    }
    return Promise.resolve(settled)
      .catch(function (err) {
        warn('应用新皮肤失败', err);
      })
      .then(function () {
        if (runtime.hitTest) {
          try {
            runtime.hitTest.invalidate();
          } catch (err) {
            /* ignore */
          }
        }
        if (runtime.interaction) {
          try {
            runtime.interaction.reevaluate();
          } catch (err) {
            /* ignore */
          }
        }
        return dispatchSkinsChange();
      });
  }

  function apiReloadSkins() {
    var bridge = runtime.bridge;
    if (!bridge || typeof bridge.reloadSkins !== 'function') {
      warnOnce('reload-skins-unavailable', 'window.hakimi.reloadSkins 不可用，保留当前皮肤');
      var info = apiGetSkinsInfo();
      return Promise.resolve({ skins: info.skins, activeSource: info.activeSource });
    }
    return Promise.resolve()
      .then(function () {
        return bridge.reloadSkins();
      })
      .then(
        function (result) {
          if (!result || typeof result !== 'object' || !result.skins || typeof result.skins !== 'object') {
            warn('重新加载皮肤返回异常数据，保留当前皮肤');
            var info2 = apiGetSkinsInfo();
            return { skins: info2.skins, activeSource: info2.activeSource };
          }
          return applyReloadedSkins(result.skins);
        },
        function (err) {
          warn('重新加载皮肤失败，保留当前皮肤', err);
          var info3 = apiGetSkinsInfo();
          return { skins: info3.skins, activeSource: info3.activeSource };
        }
      );
  }

  function apiQuit() {
    var bridge = runtime.bridge;
    if (!bridge || typeof bridge.quit !== 'function') {
      warnOnce('quit-unavailable', 'window.hakimi.quit 不可用');
      return Promise.resolve();
    }
    try {
      return Promise.resolve(bridge.quit()).then(
        function () {
          return undefined;
        },
        function (err) {
          warn('退出请求失败', err);
          return undefined;
        }
      );
    } catch (err) {
      warn('退出请求失败', err);
      return Promise.resolve();
    }
  }

  function apiVersion() {
    if (runtime.boot && runtime.boot.app && typeof runtime.boot.app.version === 'string' && runtime.boot.app.version) {
      return runtime.boot.app.version;
    }
    return DEFAULT_VERSION;
  }

  // ---------- 同步创建状态机 + window.HakimiPet（脚本执行时即存在） ----------
  runtime.stateController = createStateController();

  var api = {};
  Object.defineProperty(api, 'version', {
    enumerable: true,
    get: apiVersion,
  });
  api.ready = readyPromise;
  api.states = statesFrozen;
  api.setState = apiSetState;
  api.getState = apiGetState;
  api.onStateChange = apiOnStateChange;
  api.onDoubleClick = apiOnDoubleClick;
  api.onSkinsChange = apiOnSkinsChange;
  api.reloadSkins = apiReloadSkins;
  api.getSkinsInfo = apiGetSkinsInfo;
  api.quit = apiQuit;
  // Task 1.2 聊天辅助入口（供自检 / 后续扩展调用；正常交互走双击与输入框）
  api.openChat = function () {
    if (runtime.chatUI && typeof runtime.chatUI.open === 'function') runtime.chatUI.open();
  };
  api.closeChat = function () {
    if (runtime.chatUI && typeof runtime.chatUI.close === 'function') runtime.chatUI.close();
  };
  api.toggleChat = function () {
    if (runtime.chatUI && typeof runtime.chatUI.toggle === 'function') runtime.chatUI.toggle();
  };
  api.isChatOpen = function () {
    return !!(runtime.chatUI && typeof runtime.chatUI.isOpen === 'function' && runtime.chatUI.isOpen());
  };
  api.sendChat = function (text) {
    if (runtime.chatUI && typeof runtime.chatUI.send === 'function') return runtime.chatUI.send(text);
    return Promise.resolve({ ok: false, error: 'unavailable' });
  };
  win.HakimiPet = api;

  // ---------- 主进程 → 渲染层消息 ----------
  function wireBridge() {
    var bridge = runtime.bridge;
    if (!bridge) return;
    if (typeof bridge.onSetState === 'function') {
      try {
        bridge.onSetState(function (payload) {
          try {
            var state = payload && payload.state;
            var source =
              payload && typeof payload.source === 'string' && payload.source ? payload.source : 'main';
            apiSetState(state, { source: source });
          } catch (err) {
            warn('处理主进程状态消息失败', err);
          }
        });
      } catch (err) {
        warn('订阅主进程状态消息失败', err);
      }
    }
    if (typeof bridge.onSkinsUpdated === 'function') {
      try {
        bridge.onSkinsUpdated(function () {
          try {
            apiReloadSkins();
          } catch (err) {
            warn('处理皮肤更新通知失败', err);
          }
        });
      } catch (err) {
        warn('订阅皮肤更新通知失败', err);
      }
    }
    if (typeof bridge.onPing === 'function') {
      try {
        bridge.onPing(function () {
          try {
            handlePing();
          } catch (err) {
            warn('处理主进程 Ping 失败', err);
          }
        });
      } catch (err) {
        warn('订阅主进程 Ping 失败', err);
      }
    }
    if (typeof bridge.onStudyPlanEvent === 'function') {
      try {
        bridge.onStudyPlanEvent(function (payload) {
          try {
            if (!payload || typeof payload !== 'object') return;
            var type = payload.type;
            var text = typeof payload.bubbleText === 'string' ? payload.bubbleText.trim() : '';
            if (
              text &&
              runtime.chatUI &&
              typeof runtime.chatUI.showBubble === 'function' &&
              (type === 'remind' || type === 'hiss' || (type === 'praise' && payload.via === 'ui'))
            ) {
              runtime.chatUI.showBubble(text);
            }
            if (
              type === 'hiss' &&
              payload.playSound &&
              win.HakimiStudyGuardUI &&
              typeof win.HakimiStudyGuardUI.playHissSound === 'function'
            ) {
              if (typeof bridge.getCustomAssetsState === 'function') {
                Promise.resolve(bridge.getCustomAssetsState())
                  .then(function (st) {
                    var slot = st && st.slots && st.slots['sound:hiss'];
                    var customUrl = slot && slot.customized && typeof slot.url === 'string' ? slot.url : '';
                    win.HakimiStudyGuardUI.playHissSound(win, 1, customUrl);
                  })
                  .catch(function () {
                    win.HakimiStudyGuardUI.playHissSound(win, 1, '');
                  });
              } else {
                win.HakimiStudyGuardUI.playHissSound(win, 1, '');
              }
            }
          } catch (err) {
            warn('处理学习计划提醒事件失败', err);
          }
        });
      } catch (err) {
        warn('订阅学习计划提醒事件失败', err);
      }
    }
  }

  wireBridge();
  start();
})();
