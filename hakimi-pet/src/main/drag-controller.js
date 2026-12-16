'use strict';

/**
 * Hakimi 桌宠 · 主进程光标轮询拖拽控制器（纯逻辑，依赖可注入，可脱离 Electron 单测）
 *
 * 拖拽模型：进入拖拽时记录「光标 - 窗口」相对偏移 offset；之后按 intervalMs（默认 8ms）轮询光标，
 * 期望窗口位置 = 光标 + offset；再按光标所在显示器工作区夹紧（shared/geometry.js）。
 * 夹紧导致期望位置变化时，同步调整 offset = 夹紧后位置 - 光标，使光标保持贴合窗口；
 * 位置未变化时不调用 setPosition。
 *
 * 性能优化：start() 时一次性缓存显示器列表与窗口尺寸（避免每帧 getAllDisplays() 系统调用）；
 * 仅当显示器拓扑变化等事件发生时由外部调用 refreshCache()（或 invalidateCache() 懒刷新）更新缓存。
 */

const geometry = require('../shared/geometry.js');

const DEFAULT_INTERVAL_MS = 8;

/** 兼容 [w,h] 与 {width,height} 两种窗口尺寸返回。 */
function normalizeSize(size) {
  if (Array.isArray(size)) {
    const width = Number(size[0]);
    const height = Number(size[1]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
    return null;
  }
  if (size && typeof size === 'object') {
    const width = Number(size.width);
    const height = Number(size.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  return null;
}

/** 兼容 Electron Point {x,y} 与 [x,y]。 */
function normalizePoint(value) {
  if (!value) return null;
  let rawX;
  let rawY;
  if (Array.isArray(value)) {
    rawX = value[0];
    rawY = value[1];
  } else if (typeof value === 'object') {
    rawX = value.x;
    rawY = value.y;
  } else {
    return null;
  }
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

/**
 * @param {{
 *   getCursor: () => ({x:number,y:number}|[number,number]),
 *   getPosition: () => ({x:number,y:number}|[number,number]),
 *   setPosition: (pos:{x:number,y:number}) => void,
 *   getDisplays: () => Array<object>,
 *   getSize: () => ([number,number]|{width:number,height:number}),
 *   intervalMs?: number,
 *   now?: () => number,
 *   setIntervalFn?: (fn:Function, ms:number) => any,
 *   clearIntervalFn?: (handle:any) => void,
 * }} options
 */
function createDragController(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.getCursor !== 'function') {
    throw new TypeError('createDragController: getCursor 必须是函数');
  }
  if (typeof opts.getPosition !== 'function') {
    throw new TypeError('createDragController: getPosition 必须是函数');
  }
  if (typeof opts.setPosition !== 'function') {
    throw new TypeError('createDragController: setPosition 必须是函数');
  }
  if (typeof opts.getDisplays !== 'function') {
    throw new TypeError('createDragController: getDisplays 必须是函数');
  }
  if (typeof opts.getSize !== 'function') {
    throw new TypeError('createDragController: getSize 必须是函数');
  }

  const requestedInterval = Number(opts.intervalMs);
  const intervalMs =
    Number.isFinite(requestedInterval) && requestedInterval > 0
      ? Math.max(1, Math.round(requestedInterval))
      : DEFAULT_INTERVAL_MS;
  const setIntervalFn =
    typeof opts.setIntervalFn === 'function'
      ? opts.setIntervalFn
      : (fn, ms) => setInterval(fn, ms);
  const clearIntervalFn =
    typeof opts.clearIntervalFn === 'function'
      ? opts.clearIntervalFn
      : (handle) => clearInterval(handle);

  let active = false;
  let timer = null;
  let offset = { x: 0, y: 0 };
  let lastPosition = null;
  let lastCursor = null;
  let lastMoved = false;
  // 拖拽期缓存：start() 时读取一次；display-metrics-changed 等事件由外部调用 refreshCache()
  let cachedDisplays = null;
  let cachedSize = null;
  let displayReadCount = 0;
  let sizeReadCount = 0;

  function readCursor() {
    try {
      return normalizePoint(opts.getCursor());
    } catch (err) {
      return null;
    }
  }

  function readPosition() {
    try {
      return normalizePoint(opts.getPosition());
    } catch (err) {
      return null;
    }
  }

  function readDisplays() {
    displayReadCount += 1;
    try {
      const displays = opts.getDisplays();
      return Array.isArray(displays) ? displays : [];
    } catch (err) {
      return [];
    }
  }

  function readSize() {
    sizeReadCount += 1;
    try {
      return normalizeSize(opts.getSize());
    } catch (err) {
      return null;
    }
  }

  /** 重新读取并缓存显示器列表与窗口尺寸（开始拖拽 / 显示器变更 / 缩放变化时调用）。 */
  function refreshCache() {
    cachedDisplays = readDisplays();
    cachedSize = readSize();
    return {
      displayCount: cachedDisplays.length,
      size: cachedSize ? { width: cachedSize.width, height: cachedSize.height } : null,
    };
  }

  /** 清空缓存，下次 tick 时懒读取一次（拖拽结束时清理）。 */
  function invalidateCache() {
    cachedDisplays = null;
    cachedSize = null;
  }

  function getCachedDisplays() {
    if (cachedDisplays === null) cachedDisplays = readDisplays();
    return cachedDisplays;
  }

  function getCachedSize() {
    if (cachedSize === null) cachedSize = readSize();
    return cachedSize;
  }

  function snapshot() {
    return lastPosition ? { x: lastPosition.x, y: lastPosition.y } : null;
  }

  /**
   * 单次轮询：跟随光标 → 夹紧 → 仅在位置变化时 setPosition。
   * @returns {{x:number|null, y:number|null, moved:boolean}}
   */
  function tick() {
    if (!active) {
      const pos = snapshot();
      return { x: pos ? pos.x : null, y: pos ? pos.y : null, moved: false };
    }

    const cursor = readCursor();
    if (!cursor) {
      const pos = snapshot();
      return { x: pos ? pos.x : null, y: pos ? pos.y : null, moved: false };
    }
    lastCursor = cursor;

    const desired = { x: cursor.x + offset.x, y: cursor.y + offset.y };
    // 每帧只读缓存：不再每帧调用 getDisplays()/getSize()（避免系统调用与布局读取开销）
    const displays = getCachedDisplays();
    const size = getCachedSize();

    let next = desired;
    if (displays.length > 0) {
      const clamped = geometry.clampWindowToDisplayAtPoint(desired, size || undefined, displays, cursor);
      next = { x: clamped.x, y: clamped.y };
      if (next.x !== desired.x || next.y !== desired.y) {
        // 夹紧后同步调整 offset：把光标钉在夹紧瞬间相对窗口的位置上，
        // 反向移动时窗口立即跟随光标，不会出现光标"脱手"的滞后。
        offset = { x: next.x - cursor.x, y: next.y - cursor.y };
      }
    } else {
      next = { x: Math.round(desired.x), y: Math.round(desired.y) };
    }

    let moved = false;
    if (!lastPosition || next.x !== lastPosition.x || next.y !== lastPosition.y) {
      let applied = true;
      try {
        opts.setPosition({ x: next.x, y: next.y });
      } catch (err) {
        applied = false;
      }
      if (applied) {
        lastPosition = { x: next.x, y: next.y };
        moved = true;
      }
    }
    lastMoved = moved;
    return { x: next.x, y: next.y, moved };
  }

  /** 开始拖拽：记录初始光标与窗口偏移，启动定时器并立即 tick 一次（幂等）。 */
  function start() {
    if (active) return snapshot();
    const cursor = readCursor() || { x: 0, y: 0 };
    const position = readPosition() || { x: 0, y: 0 };
    offset = { x: position.x - cursor.x, y: position.y - cursor.y };
    lastCursor = cursor;
    lastPosition = { x: position.x, y: position.y };
    lastMoved = false;
    // 开始拖拽时缓存一次显示器列表与窗口尺寸，整个拖拽期 tick 不再重复读取
    refreshCache();
    active = true;
    timer = setIntervalFn(() => {
      if (active) tick();
    }, intervalMs);
    tick();
    return snapshot();
  }

  /**
   * 结束拖拽：先 tick 一次捕获最后位置，再停止定时器（幂等）。
   * @returns {{x:number,y:number}|null} 最终窗口位置
   */
  function stop() {
    if (!active) return snapshot();
    tick();
    active = false;
    invalidateCache();
    if (timer !== null) {
      try {
        clearIntervalFn(timer);
      } catch (err) {
        // ignore
      }
      timer = null;
    }
    return snapshot();
  }

  return {
    start,
    stop,
    tick,
    isActive: () => active,
    getOffset: () => ({ x: offset.x, y: offset.y }),
    getLastPosition: snapshot,
    getLastCursor: () => (lastCursor ? { x: lastCursor.x, y: lastCursor.y } : null),
    getIntervalMs: () => intervalMs,
    getLastMoved: () => lastMoved,
    refreshCache,
    invalidateCache,
    getCacheInfo: () => ({
      cached: cachedDisplays !== null || cachedSize !== null,
      displayCount: cachedDisplays ? cachedDisplays.length : 0,
      hasSize: !!cachedSize,
      displayReadCount,
      sizeReadCount,
    }),
  };
}

module.exports = {
  createDragController,
  normalizeSize,
  normalizePoint,
  DEFAULT_INTERVAL_MS,
};
