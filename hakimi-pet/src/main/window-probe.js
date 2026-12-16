'use strict';

/**
 * Hakimi 桌宠 · 极速轻量前台窗口探针（v1.1.1 · 零掉帧 + 卡巴斯基/杀软零误报 + Linux niri 支持）
 *
 * 设计要点：
 * - 彻底不拉起 powershell.exe / 隐藏子进程，不使用 -EncodedCommand，不运行时动态编译 C#（Add-Type），
 *   从根源杜绝卡巴斯基、360、火绒、Windows Defender 等杀软的行为误报。
 * - Windows 优先通过进程内 koffi 直调 user32.dll / kernel32.dll（GetForegroundWindow + GetWindowTextW +
 *   QueryFullProcessImageNameW），单次耗时 < 0.2ms，完全不触碰 DWM/GPU 合成管线，切窗口零卡顿、零掉帧，
 *   并可同时获取精确进程名与窗口标题。
 * - Linux + niri 会话下通过纯 Node Unix Socket（niri-ipc.js → $NIRI_SOCKET）读取 FocusedWindow，零子进程、零 Portal 弹窗。
 * - 其它平台或上述通道不可用时，自动平滑回退到 Electron 内置 desktopCapturer.getSources({ types: ['window'],
 *   thumbnailSize: { width: 0, height: 0 } })。
 * - 依赖可注入（getForegroundWindow / queryFocusedWindow / getSources / setInterval / clearInterval / 回调），
 *   纯 Node 单测可脱离 Electron 完整验证。
 */

const path = require('path');
const niriIpc = require('./niri-ipc.js');

const PROBE_INTERVAL_MS = 2000;
const MAX_CONSECUTIVE_ERRORS_DEFAULT = 5;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const OWN_PROCESS_NAME_RE = /^(?:electron|hakimi|kiminet|基米奈)/i;

// 过滤桌宠自身窗口与 Windows 系统不可见壳层窗口，避免把桌宠自己或桌面壳层误当作用户窗口
const IGNORED_TITLE_PATTERNS = Object.freeze([
  /kiminet/i,
  /^kiminet-pet$/i,
  /hakimi/i,
  /基米奈/,
  /^program manager$/i,
  /^windows input experience$/i,
  /^default ime$/i,
  /^msctfime ui$/i,
  /^task switching$/i,
  /^任务切换$/,
  /^nvidia geforce overlay$/i,
  /^microsoft text input application$/i,
]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function positiveInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.round(value);
}

function nonNegativeInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/** 判断窗口标题是否为桌宠自身或系统壳层杂项窗口。 */
function isIgnoredWindowTitle(title) {
  const text = typeof title === 'string' ? title.trim() : '';
  if (!text) return true;
  for (let i = 0; i < IGNORED_TITLE_PATTERNS.length; i += 1) {
    if (IGNORED_TITLE_PATTERNS[i].test(text)) return true;
  }
  return false;
}

/**
 * 从 desktopCapturer 返回的窗口列表中挑出最前面的用户活跃窗口。
 * @param {Array<{name?: string, id?: string}>} sources
 * @returns {{ processName: string, title: string } | null}
 */
function pickForegroundWindow(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  for (let i = 0; i < sources.length; i += 1) {
    const item = sources[i];
    const title = item && typeof item.name === 'string' ? item.name.trim() : '';
    if (!title || isIgnoredWindowTitle(title)) continue;
    return { processName: '', title };
  }
  return null;
}

function resolveDefaultGetSources() {
  try {
    const electron = require('electron');
    if (electron && electron.desktopCapturer && typeof electron.desktopCapturer.getSources === 'function') {
      return (opts) => electron.desktopCapturer.getSources(opts);
    }
  } catch (_) {
    // 非 Electron 环境（如纯 Node 单测）静默返回 null
  }
  return null;
}

// ------------------------------------------------------------------ Windows 极速直读（koffi，零子进程、零 DWM 卡顿）

let win32BindingState = 'unloaded'; // 'unloaded' | 'ready' | 'unavailable'
let win32Api = null;
const WIN32_TITLE_BUF = Buffer.alloc(1024); // 512 UTF-16LE chars
const WIN32_EXE_BUF = Buffer.alloc(1024);   // 512 UTF-16LE chars

function initWin32Binding() {
  if (win32BindingState === 'ready') return win32Api;
  if (win32BindingState === 'unavailable') return null;
  if (process.platform !== 'win32') {
    win32BindingState = 'unavailable';
    return null;
  }
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    win32Api = {
      GetForegroundWindow: user32.func('void* __stdcall GetForegroundWindow()'),
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(void* hWnd, uint16* lpString, int nMaxCount)'),
      GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(void* hWnd, _Out_ uint32* lpdwProcessId)'),
      OpenProcess: kernel32.func('void* __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'),
      QueryFullProcessImageNameW: kernel32.func('bool __stdcall QueryFullProcessImageNameW(void* hProcess, uint32 dwFlags, uint16* lpExeName, _Inout_ uint32* lpdwSize)'),
      CloseHandle: kernel32.func('bool __stdcall CloseHandle(void* hObject)'),
    };
    win32BindingState = 'ready';
    return win32Api;
  } catch (_) {
    win32BindingState = 'unavailable';
    win32Api = null;
    return null;
  }
}

/** 判断进程名是否为桌宠自身进程（electron / hakimi / kiminet / 基米奈）。 */
function isIgnoredProcessName(processName) {
  const name = typeof processName === 'string' ? processName.trim() : '';
  if (!name) return false;
  return OWN_PROCESS_NAME_RE.test(name);
}

/**
 * Windows 极速同步读取当前前台窗口（<0.2ms，不触碰 DWM/GPU 渲染管线）。
 * 失败或不可用时返回 undefined（交由调用方回退 desktopCapturer）；
 * 成功但无有效前台窗口或命中过滤规则时返回 null。
 */
function readWin32ForegroundWindow() {
  const api = initWin32Binding();
  if (!api) return undefined;
  const hwnd = api.GetForegroundWindow();
  if (!hwnd) return null;

  const titleLen = api.GetWindowTextW(hwnd, WIN32_TITLE_BUF, 512);
  const title = titleLen > 0 ? WIN32_TITLE_BUF.subarray(0, titleLen * 2).toString('utf16le').trim() : '';

  let processName = '';
  const pidOut = [0];
  api.GetWindowThreadProcessId(hwnd, pidOut);
  if (pidOut[0]) {
    const hProc = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pidOut[0]);
    if (hProc) {
      try {
        const sizeArr = [512];
        if (api.QueryFullProcessImageNameW(hProc, 0, WIN32_EXE_BUF, sizeArr) && sizeArr[0] > 0) {
          const fullPath = WIN32_EXE_BUF.subarray(0, sizeArr[0] * 2).toString('utf16le');
          processName = path.basename(fullPath).replace(/\.exe$/i, '').trim();
        }
      } finally {
        api.CloseHandle(hProc);
      }
    }
  }

  if (isIgnoredProcessName(processName)) return null;
  if (!title && !processName) return null;
  if (title && isIgnoredWindowTitle(title)) return null;
  return { processName, title };
}

function normalizeForegroundResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const processName = typeof raw.processName === 'string' ? raw.processName.trim() : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (isIgnoredProcessName(processName)) return null;
  if (!title && !processName) return null;
  if (title && isIgnoredWindowTitle(title)) return null;
  return { processName, title };
}

/**
 * 创建温和内置前台窗口探针。
 * @param {{
 *   intervalMs?: number,
 *   platform?: string,
 *   env?: Record<string, string>,
 *   getForegroundWindow?: Function,
 *   queryFocusedWindow?: Function,
 *   getSources?: Function,
 *   maxConsecutiveErrors?: number,
 *   onSample?: (sample: {processName:string,title:string,at:number}) => void,
 *   onError?: (err: Error, info?: object) => void,
 *   warn?: (message: string) => void,
 *   setInterval?: Function,
 *   clearInterval?: Function,
 * }} options
 */
function createWindowProbe(options) {
  const opts = isPlainObject(options) ? options : {};
  const intervalMs = positiveInt(opts.intervalMs, PROBE_INTERVAL_MS);
  const maxErrors = nonNegativeInt(
    opts.maxConsecutiveErrors !== undefined ? opts.maxConsecutiveErrors : opts.maxRestarts,
    MAX_CONSECUTIVE_ERRORS_DEFAULT
  );
  const onSample = typeof opts.onSample === 'function' ? opts.onSample : null;
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  const warn =
    typeof opts.warn === 'function'
      ? opts.warn
      : (message) => {
          try {
            console.warn(message);
          } catch (_) {
            // ignore
          }
        };
  const setIntervalFn = typeof opts.setInterval === 'function' ? opts.setInterval : setInterval;
  const clearIntervalFn = typeof opts.clearInterval === 'function' ? opts.clearInterval : clearInterval;

  let running = false;
  let timer = null;
  let inFlight = false;
  let consecutiveErrors = 0;
  let lastError = null;
  let lastSampleAt = 0;
  const stats = { pollCount: 0, sampleCount: 0, errorCount: 0 };

  function logWarn(message, err) {
    try {
      const detail = err && err.message ? err.message : err ? String(err) : '';
      warn(`[window-probe] ${message}${detail ? `: ${detail}` : ''}`);
    } catch (_) {
      // ignore
    }
  }

  function getSourcesFn() {
    if (typeof opts.getSources === 'function') return opts.getSources;
    return resolveDefaultGetSources();
  }

  function getForegroundFn() {
    if (typeof opts.getForegroundWindow === 'function') return opts.getForegroundWindow;
    if (typeof opts.getSources === 'function' || typeof opts.queryFocusedWindow === 'function') return null;
    const targetPlatform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
    if (targetPlatform === 'win32' && initWin32Binding()) {
      return readWin32ForegroundWindow;
    }
    return null;
  }

  function getNiriQueryFn() {
    if (typeof opts.getSources === 'function' || typeof opts.getForegroundWindow === 'function') return null;
    if (typeof opts.queryFocusedWindow === 'function') return opts.queryFocusedWindow;
    if (niriIpc.isNiriSession({ platform: opts.platform, env: opts.env })) {
      return () => niriIpc.queryFocusedWindow({ env: opts.env });
    }
    return null;
  }

  async function pollOnce() {
    if (!running || inFlight) return null;
    const foregroundFn = getForegroundFn();
    const niriQuery = foregroundFn ? null : getNiriQueryFn();
    const fetchSources = foregroundFn || niriQuery ? null : getSourcesFn();
    if (!foregroundFn && !niriQuery && typeof fetchSources !== 'function') {
      return null;
    }

    inFlight = true;
    stats.pollCount += 1;
    try {
      let picked = null;
      if (foregroundFn) {
        const raw = await Promise.resolve(foregroundFn());
        if (!running) return null;
        picked = normalizeForegroundResult(raw);
      } else if (niriQuery) {
        const res = await Promise.resolve(niriQuery());
        if (!running) return null;
        if (res && res.ok === false) {
          throw new Error(res.error || 'niri-query-failed');
        }
        const fw = res && res.window ? res.window : null;
        const title = fw && typeof fw.title === 'string' ? fw.title.trim() : '';
        const processName = fw && typeof fw.processName === 'string' ? fw.processName.trim() : '';
        if (
          (title || processName) &&
          !isIgnoredProcessName(processName) &&
          (!title || !isIgnoredWindowTitle(title)) &&
          (!processName || !isIgnoredWindowTitle(processName))
        ) {
          picked = { processName, title };
        }
      } else {
        const sources = await Promise.resolve(
          fetchSources({
            types: ['window'],
            thumbnailSize: { width: 0, height: 0 },
            fetchWindowIcons: false,
          })
        );
        if (!running) return null;
        picked = pickForegroundWindow(sources);
      }
      consecutiveErrors = 0;
      const sample = {
        processName: picked ? picked.processName : '',
        title: picked ? picked.title : '',
        at: Date.now(),
      };
      stats.sampleCount += 1;
      lastSampleAt = sample.at;
      if (onSample) {
        try {
          onSample(sample);
        } catch (err) {
          logWarn('onSample 回调异常', err);
        }
      }
      return sample;
    } catch (err) {
      consecutiveErrors += 1;
      stats.errorCount += 1;
      lastError = err && err.message ? err.message : String(err || 'poll-error');
      logWarn(`获取前台窗口列表失败（第 ${consecutiveErrors} 次）`, err);
      if (onError) {
        try {
          onError(err instanceof Error ? err : new Error(lastError), { consecutiveErrors, maxErrors });
        } catch (_) {
          // ignore
        }
      }
      if (maxErrors > 0 && consecutiveErrors >= maxErrors) {
        logWarn(`连续失败达到上限（${maxErrors} 次），已暂停本次巡逻以避免持续报错`);
        stop();
      }
      return null;
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (running) return { ok: true, alreadyRunning: true };
    running = true;
    consecutiveErrors = 0;
    inFlight = false;
    // 启动后立即采集一次，随后按 intervalMs 轮询
    void pollOnce();
    timer = setIntervalFn(() => {
      if (!running) return;
      void pollOnce();
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return { ok: true, alreadyRunning: false };
  }

  function stop() {
    const wasRunning = running;
    running = false;
    if (timer) {
      try {
        clearIntervalFn(timer);
      } catch (_) {
        // ignore
      }
      timer = null;
    }
    return { ok: true, wasRunning };
  }

  function dispose() {
    stop();
  }

  function isRunning() {
    return running;
  }

  function getStats() {
    return {
      running,
      pollCount: stats.pollCount,
      sampleCount: stats.sampleCount,
      errorCount: stats.errorCount,
      consecutiveErrors,
      lastError,
      lastSampleAt,
    };
  }

  return {
    start,
    stop,
    dispose,
    isRunning,
    pollOnce,
    getStats,
  };
}

module.exports = {
  createWindowProbe,
  pickForegroundWindow,
  readWin32ForegroundWindow,
  isIgnoredWindowTitle,
  isIgnoredProcessName,
  IGNORED_TITLE_PATTERNS,
  PROBE_INTERVAL_MS,
  MAX_CONSECUTIVE_ERRORS_DEFAULT,
};
