/* Hakimi 桌宠 · 命中测试（契约 §8）
 *
 * 两种模式：
 *  - 矢量模式（data-skin-source != "external" 或图片未就绪）：
 *      document.elementFromPoint(x, y) → closest('[data-hit]')，且该元素位于 #pet-vector 内。
 *      pointer-events 规则由 art.css 负责（svg 根 none、[data-hit] auto），装饰不参与命中。
 *  - 外部图片模式（data-skin-source="external" 且图片已加载）：
 *      对当前显示的图片做 alpha 通道采样（离屏 canvas 缓存 ImageData）：
 *        · 按 object-fit: contain 把客户端坐标换算到图片自然坐标；
 *        · alpha >= settings.pet.hitAlphaThreshold → 命中；GIF 取绘制时的当前帧即可；
 *        · 采样画布最长边限制在 1024px 内（内存保护；小图不缩放）；
 *        · 图片未加载完 / 画布不可读（被 taint）/ 无 2D 上下文 → 回退到图片显示矩形（contain 区域）。
 *  - 聊天 UI（[data-ui-interactive]）：elementFromPoint(x,y).closest('[data-ui-interactive]') 命中即可交互，
 *    优先于矢量/alpha 判定；isUiAt(x,y) 供 interaction 区分 UI 点击与宠物本体拖拽/双击手势。
 *
 * 浏览器中暴露 window.HakimiHitTest = { create(options) }，同时支持 Node require。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiHitTest = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_ALPHA_THRESHOLD = 24;
  var MIN_ALPHA_THRESHOLD = 1;
  var MAX_ALPHA_THRESHOLD = 254;
  var MAX_SAMPLE_DIM = 1024; // 采样画布最长边：避免超大皮肤图撑爆内存

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function normalizeThreshold(value) {
    if (!isFiniteNumber(value)) return DEFAULT_ALPHA_THRESHOLD;
    if (value < MIN_ALPHA_THRESHOLD) return MIN_ALPHA_THRESHOLD;
    if (value > MAX_ALPHA_THRESHOLD) return MAX_ALPHA_THRESHOLD;
    return Math.round(value);
  }

  function create(options) {
    var opts = options || {};
    var doc = opts.document || (typeof document !== 'undefined' ? document : null);
    var win = opts.window || (typeof window !== 'undefined' ? window : null);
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
    var stageEl =
      opts.stageEl ||
      (doc && typeof doc.getElementById === 'function' ? doc.getElementById('pet-stage') : null);
    var skinView = opts.skinView || null;
    var threshold = normalizeThreshold(opts.alphaThreshold);

    var alphaEntry = null; // { key, data: Uint8ClampedArray, width, height } 或 { key, failed: true }
    var warnedAlphaFailure = false;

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

    function getStageRect() {
      if (stageEl && typeof stageEl.getBoundingClientRect === 'function') {
        try {
          var rect = stageEl.getBoundingClientRect();
          if (rect && rect.width > 0 && rect.height > 0) {
            return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
          }
        } catch (err) {
          /* fall through */
        }
      }
      var width = (win && isFiniteNumber(win.innerWidth) && win.innerWidth) || 0;
      var height = (win && isFiniteNumber(win.innerHeight) && win.innerHeight) || 0;
      if ((!width || !height) && doc && doc.documentElement) {
        width = width || doc.documentElement.clientWidth || 0;
        height = height || doc.documentElement.clientHeight || 0;
      }
      return { left: 0, top: 0, width: width, height: height };
    }

    /** object-fit: contain + object-position: 50% 50% 时，图片在舞台内的实际显示矩形（客户端坐标）。 */
    function getContainRect(naturalWidth, naturalHeight) {
      if (!(naturalWidth > 0 && naturalHeight > 0)) return null;
      var stage = getStageRect();
      if (!(stage.width > 0 && stage.height > 0)) return null;
      var scale = Math.min(stage.width / naturalWidth, stage.height / naturalHeight);
      if (!(scale > 0) || !isFinite(scale)) return null;
      var width = naturalWidth * scale;
      var height = naturalHeight * scale;
      return {
        left: stage.left + (stage.width - width) / 2,
        top: stage.top + (stage.height - height) / 2,
        width: width,
        height: height,
      };
    }

    function getDisplayedSkinInfo() {
      if (!skinView || typeof skinView.getDisplayedSkin !== 'function') return null;
      try {
        return skinView.getDisplayedSkin();
      } catch (err) {
        return null;
      }
    }

    /**
     * 当前外部图片展示信息；未处于外部图模式 / 图片未加载完成时返回 null。
     * 稳态下优先采样 #pet-image 本身；外部图切换的短暂过渡期（新图加载中而旧图仍显示）
     * 由 skinView 提供已加载的旧图，保证命中与画面一致。
     */
    function getExternalInfo() {
      if (!rootEl || typeof rootEl.getAttribute !== 'function') return null;
      if (rootEl.getAttribute('data-skin-source') !== 'external') return null;
      var displayed = getDisplayedSkinInfo();
      var img = null;
      var url = '';
      if (displayed && displayed.image) {
        var dImg = displayed.image;
        if (dImg.naturalWidth > 0 && dImg.naturalHeight > 0) {
          img = dImg;
          url = displayed.url || '';
        }
      }
      if (!img && imageEl && !imageEl.hidden && imageEl.complete) {
        if (imageEl.naturalWidth > 0 && imageEl.naturalHeight > 0) {
          img = imageEl;
          url =
            imageEl.currentSrc ||
            imageEl.src ||
            (typeof imageEl.getAttribute === 'function' ? imageEl.getAttribute('src') : '') ||
            '';
        }
      }
      if (!img) return null;
      var naturalWidth = img.naturalWidth;
      var naturalHeight = img.naturalHeight;
      if (!(naturalWidth > 0 && naturalHeight > 0)) return null;
      var safeUrl = typeof url === 'string' && url ? url : 'external';
      return {
        url: safeUrl,
        img: img,
        naturalWidth: naturalWidth,
        naturalHeight: naturalHeight,
        key: safeUrl + '|' + naturalWidth + 'x' + naturalHeight,
      };
    }

    /** 对当前图片做 alpha 采样并缓存；失败（taint/无上下文/异常）返回 null。 */
    function ensureAlpha(info) {
      if (!info) return null;
      if (alphaEntry) {
        if (alphaEntry.key === info.key) {
          if (alphaEntry.failed) return null;
          if (alphaEntry.data) return alphaEntry;
        } else {
          alphaEntry = null; // 只保留当前图的缓存，控制内存
        }
      }
      var naturalWidth = info.naturalWidth;
      var naturalHeight = info.naturalHeight;
      var maxSide = Math.max(naturalWidth, naturalHeight);
      var scale = maxSide > MAX_SAMPLE_DIM ? MAX_SAMPLE_DIM / maxSide : 1;
      var canvasWidth = Math.max(1, Math.round(naturalWidth * scale));
      var canvasHeight = Math.max(1, Math.round(naturalHeight * scale));

      try {
        var canvas = doc.createElement('canvas');
        canvas.width = canvasWidth;
        canvas.height = canvasHeight;
        var ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('2D canvas context unavailable');
        ctx.clearRect(0, 0, canvasWidth, canvasHeight);
        ctx.drawImage(info.img, 0, 0, canvasWidth, canvasHeight);
        var imageData = ctx.getImageData(0, 0, canvasWidth, canvasHeight);
        // 采样完成后立即释放画布像素，只保留紧凑的 alpha 数据数组
        canvas.width = 0;
        canvas.height = 0;
        alphaEntry = {
          key: info.key,
          failed: false,
          data: imageData.data,
          width: canvasWidth,
          height: canvasHeight,
        };
        return alphaEntry;
      } catch (err) {
        alphaEntry = { key: info.key, failed: true };
        if (!warnedAlphaFailure) {
          warnedAlphaFailure = true;
          warn('无法读取外部皮肤像素，命中测试回退为图片显示区域', err);
        }
        return null;
      }
    }

    function hitVector(x, y) {
      if (!vectorEl || vectorEl.hidden) return false;
      if (!doc || typeof doc.elementFromPoint !== 'function') return false;
      var element = null;
      try {
        element = doc.elementFromPoint(x, y);
      } catch (err) {
        return false;
      }
      if (!element || typeof element.closest !== 'function') return false;
      var hitEl = null;
      try {
        hitEl = element.closest('[data-hit]');
      } catch (err) {
        hitEl = null;
      }
      if (!hitEl) return false;
      if (typeof vectorEl.contains === 'function' && !vectorEl.contains(hitEl)) return false;
      return true;
    }

    function hitAlpha(info, entry, x, y) {
      var rect = getContainRect(info.naturalWidth, info.naturalHeight);
      if (!rect) return false;
      if (x < rect.left || x > rect.left + rect.width || y < rect.top || y > rect.top + rect.height) {
        return false;
      }
      var u = (x - rect.left) / rect.width;
      var v = (y - rect.top) / rect.height;
      if (!isFinite(u) || !isFinite(v)) return false;
      var px = Math.floor(u * entry.width);
      var py = Math.floor(v * entry.height);
      if (px < 0) px = 0;
      if (px >= entry.width) px = entry.width - 1;
      if (py < 0) py = 0;
      if (py >= entry.height) py = entry.height - 1;
      var alpha = entry.data[(py * entry.width + px) * 4 + 3];
      return alpha >= threshold;
    }

    function hitRect(info, x, y) {
      var rect = getContainRect(info.naturalWidth, info.naturalHeight);
      if (!rect) return false;
      return (
        x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height
      );
    }

    /** 元素自身或其祖先带 hidden 属性/属性节点时视为隐藏（elementFromPoint 正常不会返回隐藏元素，作防御）。 */
    function isHiddenElement(el) {
      var node = el;
      var guard = 0;
      while (node && guard < 32) {
        guard += 1;
        try {
          if (node.hidden === true) return true;
          if (typeof node.getAttribute === 'function' && node.getAttribute('hidden') !== null) {
            return true;
          }
        } catch (err) {
          return false;
        }
        node = node.parentElement || null;
      }
      return false;
    }

    /**
     * 聊天 UI 命中：elementFromPoint(x, y) 顶层元素向上 closest('[data-ui-interactive]')。
     * 气泡 / 输入框 / 发送按钮 / 关闭按钮的任意位置都算可交互（隐藏时 elementFromPoint 不会返回）。
     */
    function findUiTarget(x, y) {
      if (!doc || typeof doc.elementFromPoint !== 'function') return false;
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) return false;
      var element = null;
      try {
        element = doc.elementFromPoint(x, y);
      } catch (err) {
        return false;
      }
      if (!element || typeof element.closest !== 'function') return false;
      var uiEl = null;
      try {
        uiEl = element.closest('[data-ui-interactive]');
      } catch (err) {
        uiEl = null;
      }
      if (!uiEl) return false;
      if (isHiddenElement(uiEl)) return false;
      return true;
    }

    /**
     * 客户端坐标 (x, y) 是否落在可交互区域。
     * 聊天 UI（气泡/输入框等）优先命中；否则外部图模式：alpha 命中；alpha 不可用 → 显示矩形；
     * 非外部图 → 矢量 data-hit。
     */
    function isInteractiveAt(x, y) {
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) return false;
      if (findUiTarget(x, y)) return true;
      var info = getExternalInfo();
      if (!info) return hitVector(x, y);
      var entry = ensureAlpha(info);
      if (entry && entry.data) return hitAlpha(info, entry, x, y);
      return hitRect(info, x, y);
    }

    /** 客户端坐标 (x, y) 是否落在聊天 UI（[data-ui-interactive]）上；供 interaction 区分 UI 与宠物本体手势。 */
    function isUiAt(x, y) {
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) return false;
      return findUiTarget(x, y);
    }

    /** 当前命中模式：'vector' | 'alpha' | 'rect'（外部图但无法采样 alpha 时的显示矩形兜底）。 */
    function getMode() {
      var info = getExternalInfo();
      if (!info) return 'vector';
      var entry = ensureAlpha(info);
      return entry && entry.data ? 'alpha' : 'rect';
    }

    /** 清空 alpha 缓存（reloadSkins / 图片内容变化时调用）。 */
    function invalidate() {
      alphaEntry = null;
    }

    function getAlphaThreshold() {
      return threshold;
    }

    return {
      isInteractiveAt: isInteractiveAt,
      isUiAt: isUiAt,
      getMode: getMode,
      invalidate: invalidate,
      getAlphaThreshold: getAlphaThreshold,
    };
  }

  return {
    create: create,
    DEFAULT_ALPHA_THRESHOLD: DEFAULT_ALPHA_THRESHOLD,
    MAX_SAMPLE_DIM: MAX_SAMPLE_DIM,
  };
});
