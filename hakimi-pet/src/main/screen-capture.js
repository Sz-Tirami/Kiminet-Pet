'use strict';

/**
 * Hakimi 桌宠 · 一句话看屏幕识图（Task 2.2 模块 A）
 *
 * - detectVisionIntent(text)：纯函数关键词识别（看屏幕 / 看下这题 / 看这题 / 看这个报错 / 看报错 / 帮我看看屏幕 等）
 * - createScreenCapture(deps).capture()：0.1 秒无感隐身直拍 → 主进程隐藏桌宠窗口（setOpacity(0)）→ 等 80~100ms
 *   → Electron 内置 desktopCapturer.getSources({ types:['screen'] }) 截主屏 → 等比压缩到最长边 ≤ 1280px
 *   → JPEG 质量 0.8 → `data:image/jpeg;base64,...`
 *   **无论成功失败，都在 finally 中立即恢复 win.setOpacity(1)**
 * - 依赖全部可注入（electron / desktopCapturer / screen / getWindow），纯 Node 可单测，不依赖第三方库。
 * - Linux 下默认不隐藏桌宠窗口（hideBeforeCapture: false），niri 会话下优先走 $NIRI_SOCKET 原生无弹窗截屏。
 */

const niriIpc = require('./niri-ipc.js');

const DEFAULT_HIDE_DELAY_MS = 90;
const DEFAULT_MAX_EDGE = 1280;
const DEFAULT_JPEG_QUALITY = 80;
const MAX_CAPTURE_EDGE = 2560;

const VISION_KEYWORD_PATTERNS = Object.freeze([
  /看.{0,4}屏幕/,
  /看下这题/,
  /看这题/,
  /看看这.{0,2}题/,
  /看.{0,2}报错/,
  /帮我看看(?:这个|这题|屏幕|一下)/,
  /屏幕截图/,
  /截个屏/,
]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * 消息是否包含「看屏幕 / 看题 / 看报错」类识图意图（忽略空白）。
 * @param {*} text
 * @returns {boolean}
 */
function detectVisionIntent(text) {
  if (typeof text !== 'string') return false;
  const compact = text.replace(/\s+/g, '');
  if (!compact) return false;
  if (/^(?:不要|别|不用|别帮我)/.test(compact)) return false;
  for (const pattern of VISION_KEYWORD_PATTERNS) {
    if (pattern.test(compact)) return true;
  }
  return false;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 创建截屏器。
 * @param {{
 *   electron?: object,
 *   getWindow?: () => object|null,
 *   window?: object,
 *   desktopCapturer?: object,
 *   screen?: object,
 *   hideDelayMs?: number,
 *   maxEdge?: number,
 *   jpegQuality?: number
 * }} [options]
 */
function createScreenCapture(options) {
  const opts = isPlainObject(options) ? options : {};
  const hideBeforeCapture = opts.hideBeforeCapture !== false;
  const hideDelayMs = clampNumber(opts.hideDelayMs, 0, 1000, DEFAULT_HIDE_DELAY_MS);
  const maxEdge = Math.round(clampNumber(opts.maxEdge, 320, 2048, DEFAULT_MAX_EDGE));
  const jpegQuality = Math.round(clampNumber(opts.jpegQuality, 30, 100, DEFAULT_JPEG_QUALITY));
  const niriCapture =
    typeof opts.niriCapture === 'function'
      ? opts.niriCapture
      : opts.useNiriCapture
        ? () => niriIpc.captureScreenViaNiri()
        : null;

  function resolveElectron() {
    if (isPlainObject(opts.electron)) return opts.electron;
    try {
      // eslint-disable-next-line global-require
      const electron = require('electron');
      return electron && typeof electron === 'object' ? electron : null;
    } catch (err) {
      return null;
    }
  }

  function resolveWindow(electron) {
    try {
      let win = null;
      if (typeof opts.getWindow === 'function') win = opts.getWindow();
      else if (opts.window) win = opts.window;
      else if (electron && electron.BrowserWindow && typeof electron.BrowserWindow.getFocusedWindow === 'function') {
        win = electron.BrowserWindow.getFocusedWindow();
      }
      if (!win) return null;
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return null;
      return win;
    } catch (err) {
      return null;
    }
  }

  /** 收集需要一并隐身的窗口（桌宠主窗口 + 微信风对话窗口等），去重且过滤已销毁窗口。 */
  function resolveWindows(electron) {
    const out = [];
    const push = (w) => {
      try {
        if (!w || typeof w !== 'object') return;
        if (typeof w.isDestroyed === 'function' && w.isDestroyed()) return;
        if (out.indexOf(w) === -1) out.push(w);
      } catch (err) {
        // ignore
      }
    };
    if (typeof opts.getWindows === 'function') {
      try {
        const list = opts.getWindows();
        if (Array.isArray(list)) {
          for (const item of list) push(item);
        }
      } catch (err) {
        // ignore
      }
    }
    if (!out.length) {
      push(resolveWindow(electron));
    } else if (typeof opts.getWindow === 'function') {
      // 兼容：getWindows 未包含主窗时补上
      try {
        push(opts.getWindow());
      } catch (err) {
        // ignore
      }
    }
    return out;
  }

  /**
   * 截取主屏幕：先把桌宠主窗口与微信风对话窗口一并隐身（setOpacity(0)）避免挡字，
   * 拍完后在 finally 中一并恢复 setOpacity(1)。
   * @returns {Promise<{ok:true, dataUrl:string, width:number, height:number, bytes:number}|{ok:false, code:string, message:string}>}
   */
  async function capture() {
    let windows = [];
    let hiddenTried = false;
    try {
      const electron = resolveElectron();
      windows = resolveWindows(electron);
      const desktopCapturer =
        opts.desktopCapturer || (electron && electron.desktopCapturer) || null;
      const screenApi = opts.screen || (electron && electron.screen) || null;

      if (!windows.length) {
        return { ok: false, code: 'no-window', message: '桌宠窗口暂时不可用' };
      }
      const canUseNiri = !!niriCapture && !opts.desktopCapturer;
      if (!canUseNiri && (!desktopCapturer || typeof desktopCapturer.getSources !== 'function')) {
        return { ok: false, code: 'capturer-unavailable', message: '当前环境不支持屏幕截取' };
      }

      let display = null;
      try {
        if (screenApi && typeof screenApi.getPrimaryDisplay === 'function') {
          display = screenApi.getPrimaryDisplay();
        }
      } catch (err) {
        display = null;
      }
      const displaySize =
        display && display.size && display.size.width > 0 && display.size.height > 0
          ? display.size
          : { width: 1280, height: 720 };
      const scaleFactor =
        display && typeof display.scaleFactor === 'number' && display.scaleFactor > 0
          ? display.scaleFactor
          : 1;
      const thumbWidth = Math.min(MAX_CAPTURE_EDGE, Math.max(1, Math.round(displaySize.width * scaleFactor)));
      const thumbHeight = Math.min(MAX_CAPTURE_EDGE, Math.max(1, Math.round(displaySize.height * scaleFactor)));

      // 0.1 秒隐身（Windows）：先把桌宠主窗口与微信风对话窗口一并隐藏，避免挡住屏幕文字；Linux 暂不支持截图隐身
      if (hideBeforeCapture) {
        for (const w of windows) {
          if (typeof w.setOpacity === 'function') {
            hiddenTried = true;
            try {
              w.setOpacity(0);
            } catch (err) {
              // 隐藏失败不阻塞截屏，finally 仍会尝试恢复
            }
          }
        }
        if (hideDelayMs > 0) await delay(hideDelayMs);
      }

      let image = null;
      let currentSize = { width: thumbWidth, height: thumbHeight };

      if (canUseNiri) {
        try {
          const niriRes = await niriCapture();
          if (
            niriRes &&
            niriRes.ok &&
            niriRes.buffer &&
            electron &&
            electron.nativeImage &&
            typeof electron.nativeImage.createFromBuffer === 'function'
          ) {
            const decoded = electron.nativeImage.createFromBuffer(niriRes.buffer);
            const empty = decoded && typeof decoded.isEmpty === 'function' && decoded.isEmpty();
            if (decoded && !empty) {
              image = decoded;
            }
          }
        } catch (_) {
          image = null;
        }
      }

      if (!image) {
        if (!desktopCapturer || typeof desktopCapturer.getSources !== 'function') {
          return { ok: false, code: 'capturer-unavailable', message: '当前环境不支持屏幕截取' };
        }
        let sources = null;
        try {
          sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: thumbWidth, height: thumbHeight },
            fetchWindowIcons: false,
          });
        } catch (err) {
          return {
            ok: false,
            code: 'capture-failed',
            message: `屏幕截取失败（${err && err.message ? err.message : '未知错误'}）`,
          };
        }
        if (!Array.isArray(sources) || sources.length === 0) {
          return { ok: false, code: 'no-source', message: '没有找到可用的屏幕画面' };
        }

        let source = null;
        if (display && display.id !== undefined && display.id !== null) {
          for (const candidate of sources) {
            if (candidate && String(candidate.display_id) === String(display.id)) {
              source = candidate;
              break;
            }
          }
        }
        if (!source) source = sources[0];

        image = source && source.thumbnail ? source.thumbnail : null;
        if (!image) {
          return { ok: false, code: 'no-thumbnail', message: '屏幕画面为空，请稍后重试' };
        }
      }

      // 等比压缩至最长边 ≤ maxEdge
      if (typeof image.getSize === 'function') {
        try {
          const sz = image.getSize();
          if (sz && sz.width > 0 && sz.height > 0) currentSize = sz;
        } catch (err) {
          // 保留请求尺寸
        }
      }
      const longest = Math.max(currentSize.width, currentSize.height);
      if (longest > maxEdge && typeof image.resize === 'function') {
        const ratio = maxEdge / longest;
        const targetW = Math.max(1, Math.round(currentSize.width * ratio));
        const targetH = Math.max(1, Math.round(currentSize.height * ratio));
        try {
          image = image.resize({ width: targetW, height: targetH, quality: 'good' });
          currentSize = { width: targetW, height: targetH };
        } catch (err) {
          // 压缩失败时继续尝试直接编码
        }
      }

      if (typeof image.toJPEG !== 'function') {
        return { ok: false, code: 'encode-failed', message: '屏幕画面编码失败' };
      }
      let jpeg = null;
      try {
        jpeg = image.toJPEG(jpegQuality);
      } catch (err) {
        jpeg = null;
      }
      if (!jpeg || !jpeg.length) {
        return { ok: false, code: 'encode-failed', message: '屏幕画面编码失败' };
      }

      return {
        ok: true,
        dataUrl: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`,
        width: currentSize.width,
        height: currentSize.height,
        bytes: jpeg.length,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'capture-failed',
        message: `截屏失败（${err && err.message ? err.message : '未知错误'}）`,
      };
    } finally {
      // 底线：无论成功失败立即恢复所有已隐身窗口的透明度（主窗口 + 对话窗口）
      if (hideBeforeCapture) {
        const restoreList = windows.length
          ? windows
          : (() => {
              try {
                return resolveWindows(resolveElectron());
              } catch (err) {
                return [];
              }
            })();
        for (const w of restoreList) {
          if (w && typeof w.setOpacity === 'function' && (hiddenTried || windows.length)) {
            try {
              w.setOpacity(1);
            } catch (err) {
              // ignore
            }
          }
        }
      }
    }
  }

  return { capture };
}

module.exports = {
  createScreenCapture,
  detectVisionIntent,
  DEFAULT_HIDE_DELAY_MS,
  DEFAULT_MAX_EDGE,
  DEFAULT_JPEG_QUALITY,
  VISION_KEYWORD_PATTERNS,
};
