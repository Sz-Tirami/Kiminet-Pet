/* Hakimi 桌宠 · 皮肤视图（契约 §8）
 *
 * 外部皮肤优先：
 *  - 按当前 state 从 skins[state] 取外部图（png/gif，hakimi://pet/skin/...）；
 *  - 预加载（离屏 Image）完成后，把同一 URL 赋给 #pet-image 并等待其 load；
 *  - 成功 → #pet-image 显示、#pet-vector 隐藏、#pet-root[data-skin-source="external"]；
 *  - 无图 / 加载失败 → 显示矢量（window.HakimiArt.render(state) 注入 #pet-vector）、
 *    data-skin-source="vector"，仅加载失败时 console.warn；
 *  - 状态切换用 token 丢弃过期加载结果；已加载 URL 走内存缓存，避免重复闪；
 *  - 切换期间保持旧画面可见（矢量或旧外部图），直到新图真正就绪，避免闪烁；
 *  - 通过 getDisplayedSkin() 把「当前真正在显示的图」交给 hit-test 做 alpha 采样。
 *
 * 浏览器中暴露 window.HakimiSkinView = { create(options) }，同时支持 Node require。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiSkinView = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FALLBACK_STATES = Object.freeze(['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']);

  function resolveStatesApi(injected) {
    if (injected && Array.isArray(injected.PET_STATES)) return injected;
    if (
      typeof window !== 'undefined' &&
      window.HakimiShared &&
      window.HakimiShared.states &&
      Array.isArray(window.HakimiShared.states.PET_STATES)
    ) {
      return window.HakimiShared.states;
    }
    return {
      PET_STATES: FALLBACK_STATES,
      normalizeState: function (value) {
        return FALLBACK_STATES.indexOf(value) !== -1 ? value : 'idle';
      },
    };
  }

  // 仅当 art 模块缺失/抛错时使用的极简降级剪影（不是正式美术；正式 6 态由 pet-art.js 提供）
  function fallbackSvg() {
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 380" width="320" height="380" role="presentation" ' +
      'style="display:block;width:100%;height:100%;pointer-events:none">' +
      '<g data-hit="body" style="pointer-events:auto">' +
      '<ellipse cx="160" cy="252" rx="74" ry="98" fill="#6f78f5"/>' +
      '<circle cx="160" cy="148" r="68" fill="#a9b2ff"/>' +
      '<path d="M98 112 L112 44 L150 96 Z" fill="#7f88ff"/>' +
      '<path d="M222 112 L208 44 L170 96 Z" fill="#7f88ff"/>' +
      '<circle cx="136" cy="146" r="10" fill="#ffffff"/>' +
      '<circle cx="184" cy="146" r="10" fill="#ffffff"/>' +
      '<circle cx="138" cy="148" r="5" fill="#2b2f6b"/>' +
      '<circle cx="182" cy="148" r="5" fill="#2b2f6b"/>' +
      '<path d="M142 174 Q160 188 178 174" fill="none" stroke="#2b2f6b" stroke-width="4" stroke-linecap="round"/>' +
      '</g></svg>'
    );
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
    var vectorEl =
      opts.vectorEl ||
      (doc && typeof doc.getElementById === 'function' ? doc.getElementById('pet-vector') : null);
    var imageEl =
      opts.imageEl ||
      (doc && typeof doc.getElementById === 'function' ? doc.getElementById('pet-image') : null);
    var onDisplayChange = typeof opts.onDisplayChange === 'function' ? opts.onDisplayChange : null;
    var injectedArt = opts.art || null;

    var petStates = Array.prototype.slice.call(statesApi.PET_STATES || FALLBACK_STATES);

    var currentState = normalizeState(opts.state !== undefined ? opts.state : 'idle');
    var skinsMap = normalizeSkinsMap(opts.skins);

    var activeSource = 'vector'; // 当前实际展示来源：'vector' | 'external'
    var displayed = null; // { url, norm, image } 当前真正展示的外部图
    var vectorRenderedKey = null; // `${state}:art` 或 `${state}:fallback`
    var loadToken = 0;
    var preloadCache = {}; // url -> { status: 'loading'|'loaded', image, promise }
    var warnedLoadFailures = {};
    var warnedArtMissing = false;
    var warnedArtKeys = {};
    var elementLoadCleanup = null;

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

    function warnOnceTable(table, key, message, err) {
      if (table[key]) return;
      table[key] = true;
      warn(message, err);
    }

    function normalizeState(value) {
      if (typeof statesApi.normalizeState === 'function') {
        try {
          return statesApi.normalizeState(value);
        } catch (err) {
          /* fall through */
        }
      }
      return petStates.indexOf(value) !== -1 ? value : 'idle';
    }

    function normalizeUrl(url) {
      if (typeof url !== 'string' || !url) return '';
      try {
        if (win && win.location && win.location.href && typeof URL === 'function') {
          return new URL(url, win.location.href).href;
        }
      } catch (err) {
        /* ignore */
      }
      return url;
    }

    function normalizeSkinEntry(entry) {
      if (!entry || typeof entry !== 'object') return null;
      var url = typeof entry.url === 'string' ? entry.url.trim() : '';
      if (!url) return null;
      var ext = entry.ext === 'gif' || entry.ext === 'png' ? entry.ext : /\.gif($|[?#])/i.test(url) ? 'gif' : 'png';
      var filename = typeof entry.filename === 'string' && entry.filename ? entry.filename : '';
      if (!filename) {
        var tail = url.split('?')[0].split('#')[0].split('/').pop() || '';
        try {
          filename = decodeURIComponent(tail);
        } catch (err) {
          filename = tail;
        }
      }
      var mime =
        typeof entry.mime === 'string' && entry.mime
          ? entry.mime
          : ext === 'gif'
          ? 'image/gif'
          : 'image/png';
      return { url: url, filename: filename, ext: ext, mime: mime, source: 'external' };
    }

    function normalizeSkinsMap(raw) {
      var result = {};
      for (var i = 0; i < petStates.length; i++) {
        var state = petStates[i];
        result[state] = normalizeSkinEntry(raw && typeof raw === 'object' ? raw[state] : null);
      }
      return result;
    }

    function cloneSkinsMap() {
      var result = {};
      for (var i = 0; i < petStates.length; i++) {
        var state = petStates[i];
        var entry = skinsMap[state];
        if (entry) {
          result[state] = {
            url: entry.url,
            filename: entry.filename,
            ext: entry.ext,
            mime: entry.mime,
            source: 'external',
          };
        } else {
          result[state] = null;
        }
      }
      return result;
    }

    function getArt() {
      if (injectedArt && typeof injectedArt.render === 'function') return injectedArt;
      if (win && win.HakimiArt && typeof win.HakimiArt.render === 'function') return win.HakimiArt;
      return null;
    }

    function getSkinForState(state) {
      var entry = skinsMap[state];
      if (!entry || !entry.url) return null;
      return entry;
    }

    function notifyDisplayChange() {
      if (!onDisplayChange) return;
      try {
        onDisplayChange(getSkinsInfo());
      } catch (err) {
        warn('皮肤显示变更回调失败', err);
      }
    }

    function renderVector(state) {
      var artApi = getArt();
      var html = null;
      var usedFallback = false;
      if (artApi) {
        try {
          html = artApi.render(state);
        } catch (err) {
          warnOnceTable(warnedArtKeys, 'render:' + state, '矢量美术渲染失败（' + state + '），使用内置降级图形', err);
        }
        if (typeof html !== 'string' || !html.trim()) {
          warnOnceTable(warnedArtKeys, 'empty:' + state, '矢量美术返回空内容（' + state + '），使用内置降级图形');
          html = null;
        }
      } else if (!warnedArtMissing) {
        warnedArtMissing = true;
        warn('矢量美术模块 window.HakimiArt 不可用，使用内置降级图形');
      }
      if (typeof html !== 'string' || !html.trim()) {
        html = fallbackSvg();
        usedFallback = true;
      }
      if (!vectorEl) return;
      var renderKey = state + (usedFallback ? ':fallback' : ':art');
      if (vectorRenderedKey !== renderKey || !vectorEl.firstElementChild) {
        try {
          vectorEl.innerHTML = html;
          vectorRenderedKey = renderKey;
        } catch (err) {
          warn('注入矢量图失败', err);
        }
      }
    }

    function setVectorDom() {
      if (vectorEl) vectorEl.hidden = false;
      if (imageEl) imageEl.hidden = true;
      if (rootEl) rootEl.setAttribute('data-skin-source', 'vector');
    }

    function setExternalDom() {
      if (imageEl) {
        imageEl.hidden = false;
        try {
          imageEl.draggable = false;
          if (typeof imageEl.setAttribute === 'function') imageEl.setAttribute('draggable', 'false');
        } catch (err) {
          /* ignore */
        }
      }
      if (vectorEl) vectorEl.hidden = true;
      if (rootEl) rootEl.setAttribute('data-skin-source', 'external');
    }

    /** 显示矢量兜底（或外部图为空时的正常路径）；不打印 warn（缺失皮肤是正常情况）。 */
    function showVector(state) {
      abortPendingElementLoad();
      activeSource = 'vector';
      displayed = null;
      renderVector(state);
      setVectorDom();
      notifyDisplayChange();
    }

    /** 中止仍在等待 #pet-image load/error 的旧加载（避免旧 Promise 悬挂与监听器残留）。 */
    function abortPendingElementLoad() {
      if (!elementLoadCleanup) return;
      var abort = elementLoadCleanup;
      elementLoadCleanup = null;
      try {
        abort();
      } catch (err) {
        /* ignore */
      }
    }

    function isDisplayedHealthy(entry, norm) {
      if (!imageEl || imageEl.hidden) return false;
      var raw = imageEl.getAttribute ? imageEl.getAttribute('src') : '';
      var src = imageEl.currentSrc || imageEl.src || raw || '';
      if (!src || normalizeUrl(src) !== norm) return false;
      return !!(imageEl.complete && imageEl.naturalWidth > 0 && imageEl.naturalHeight > 0);
    }

    /** 预加载图片（离屏 Image），成功缓存；失败清除缓存以便下次重试。 */
    function preloadImage(url, bypassCache) {
      var existing = preloadCache[url];
      if (!bypassCache && existing) {
        if (existing.status === 'loaded' && existing.image) return Promise.resolve(existing.image);
        if (existing.status === 'loading' && existing.promise) return existing.promise;
      }
      var img = doc.createElement('img');
      img.alt = '';
      img.draggable = false;
      var promise = new Promise(function (resolve, reject) {
        img.onload = function () {
          img.onload = null;
          img.onerror = null;
          if (!(img.naturalWidth > 0 && img.naturalHeight > 0)) {
            delete preloadCache[url];
            reject(new Error('图片尺寸无效'));
            return;
          }
          preloadCache[url] = { status: 'loaded', image: img, promise: null };
          resolve(img);
        };
        img.onerror = function () {
          img.onload = null;
          img.onerror = null;
          delete preloadCache[url];
          reject(new Error('图片加载失败'));
        };
        try {
          img.src = url;
        } catch (err) {
          img.onload = null;
          img.onerror = null;
          delete preloadCache[url];
          reject(err);
        }
      });
      preloadCache[url] = { status: 'loading', image: null, promise: promise };
      return promise;
    }

    function fallbackToVector(skin, err) {
      var url = skin && skin.url ? skin.url : '(unknown)';
      if (!warnedLoadFailures[url]) {
        warnedLoadFailures[url] = true;
        warn('外部皮肤加载失败，回退内置矢量图：' + url, err);
      }
      showVector(currentState);
    }

    function commitExternal(url, norm, loaded, token) {
      if (token !== loadToken) return;
      displayed = { url: url, norm: norm, image: loaded };
      activeSource = 'external';
      setExternalDom();
      notifyDisplayChange();
    }

    /** 把已预加载的 URL 赋给 #pet-image，等待其 load 后再切换显示（避免空白帧）。 */
    function loadIntoElement(loaded, url, norm, token, force) {
      return new Promise(function (resolve) {
        if (token !== loadToken) {
          resolve();
          return;
        }
        if (!imageEl) {
          fallbackToVector(getSkinForState(currentState) || { url: url }, new Error('缺少 #pet-image 元素'));
          resolve();
          return;
        }
        abortPendingElementLoad();
        var finished = false;

        function cleanup() {
          if (typeof imageEl.removeEventListener === 'function') {
            imageEl.removeEventListener('load', onLoad, false);
            imageEl.removeEventListener('error', onError, false);
          }
          if (elementLoadCleanup === abortRef) elementLoadCleanup = null;
        }
        function finish() {
          if (finished) return;
          finished = true;
          cleanup();
          resolve();
        }
        function onLoad() {
          if (finished) return;
          if (token !== loadToken) {
            finish();
            return;
          }
          if (!(imageEl.naturalWidth > 0 && imageEl.naturalHeight > 0)) {
            onError();
            return;
          }
          commitExternal(url, norm, loaded, token);
          finish();
        }
        function onError() {
          if (finished) return;
          if (token === loadToken) {
            fallbackToVector(getSkinForState(currentState) || { url: url }, new Error('图片元素加载失败'));
          }
          finish();
        }
        function abortRef() {
          finish();
        }
        elementLoadCleanup = abortRef;

        try {
          if (typeof imageEl.addEventListener === 'function') {
            imageEl.addEventListener('load', onLoad, false);
            imageEl.addEventListener('error', onError, false);
          }
          var currentRaw = imageEl.getAttribute ? imageEl.getAttribute('src') : '';
          var currentNorm = normalizeUrl(currentRaw || imageEl.src || '');
          // 同一 URL 需要重新加载（强制刷新 / 上次未完成）时先移除 src，确保触发新的 load 事件
          if ((force || (currentNorm && currentNorm === norm)) && typeof imageEl.removeAttribute === 'function') {
            imageEl.removeAttribute('src');
          }
          imageEl.draggable = false;
          if (typeof imageEl.setAttribute === 'function') imageEl.setAttribute('draggable', 'false');
          imageEl.src = url;
        } catch (err) {
          if (token === loadToken) {
            fallbackToVector(getSkinForState(currentState) || { url: url }, err);
          }
          finish();
        }
      });
    }

    function showExternal(skin, token, force) {
      var url = skin.url;
      var norm = normalizeUrl(url);
      if (
        !force &&
        activeSource === 'external' &&
        displayed &&
        displayed.url === url &&
        isDisplayedHealthy(displayed, norm)
      ) {
        setExternalDom(); // 已展示同一图：只做幂等同步，不重新加载，避免无谓闪烁
        return Promise.resolve();
      }
      if (force) delete preloadCache[url];
      return preloadImage(url, force)
        .then(function (loaded) {
          if (token !== loadToken) return undefined;
          return loadIntoElement(loaded, url, norm, token, force);
        })
        .catch(function (err) {
          if (token !== loadToken) return;
          fallbackToVector(skin, err);
        });
    }

    /**
     * 应用状态（state-controller 在状态变化时调用）。幂等；返回的 Promise 在展示结果稳定后 resolve，
     * 永不 reject（加载失败会回退矢量）。
     */
    function applyState(state, applyOptions) {
      var force = !!(applyOptions && applyOptions.force);
      currentState = normalizeState(state);
      var token = ++loadToken;
      var skin = getSkinForState(currentState);
      if (!skin) {
        showVector(currentState);
        return Promise.resolve();
      }
      return showExternal(skin, token, force).catch(function (err) {
        // 双保险：理论上 showExternal 内部已处理
        if (token !== loadToken) return;
        fallbackToVector(skin, err);
      });
    }

    function setSkins(skins) {
      skinsMap = normalizeSkinsMap(skins);
      warnedLoadFailures = {};
      return cloneSkinsMap();
    }

    function pickSampleImage(entry) {
      if (imageEl) {
        var raw = imageEl.getAttribute ? imageEl.getAttribute('src') : '';
        var src = imageEl.currentSrc || imageEl.src || raw || '';
        var normSrc = normalizeUrl(src);
        if (
          normSrc &&
          normSrc === entry.norm &&
          imageEl.complete &&
          imageEl.naturalWidth > 0 &&
          imageEl.naturalHeight > 0
        ) {
          return imageEl;
        }
      }
      var cached = preloadCache[entry.url];
      if (cached && cached.status === 'loaded' && cached.image && cached.image.naturalWidth > 0) {
        return cached.image;
      }
      if (entry.image && entry.image.naturalWidth > 0 && entry.image.naturalHeight > 0) return entry.image;
      return null;
    }

    /**
     * 当前真正在展示的外部图（供 hit-test alpha 采样）；矢量模式/未就绪返回 null。
     * 稳态返回 #pet-image 本身；外部图切换过渡期返回仍在显示的旧图（缓存 Image）。
     */
    function getDisplayedSkin() {
      if (activeSource !== 'external' || !displayed) return null;
      var img = pickSampleImage(displayed);
      if (!img) return null;
      var naturalWidth = img.naturalWidth || 0;
      var naturalHeight = img.naturalHeight || 0;
      if (!(naturalWidth > 0 && naturalHeight > 0)) return null;
      return {
        url: displayed.url,
        image: img,
        naturalWidth: naturalWidth,
        naturalHeight: naturalHeight,
      };
    }

    function getSkinsInfo() {
      return { skins: cloneSkinsMap(), activeSource: activeSource, state: currentState };
    }

    function getSkins() {
      return cloneSkinsMap();
    }

    function getActiveSource() {
      return activeSource;
    }

    function getState() {
      return currentState;
    }

    function destroy() {
      loadToken += 1;
      abortPendingElementLoad();
      preloadCache = {};
    }

    return {
      applyState: applyState,
      setSkins: setSkins,
      getSkins: getSkins,
      getSkinsInfo: getSkinsInfo,
      getDisplayedSkin: getDisplayedSkin,
      getActiveSource: getActiveSource,
      getState: getState,
      destroy: destroy,
    };
  }

  return {
    create: create,
    fallbackSvg: fallbackSvg,
  };
});
