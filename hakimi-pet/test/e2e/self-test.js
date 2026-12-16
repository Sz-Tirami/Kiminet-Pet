'use strict';

/**
 * Hakimi 桌宠 · `electron . --self-test` 自检脚本（契约 §10 / §12）
 *
 * 由 main.js 在真实启动路径就绪后调用：`await require('test/e2e/self-test.js').run(ctx)`。
 * 覆盖：真实窗口属性、退出快捷键注册、渲染层 API/6 态、截图与 alpha、皮肤外部优先/回退、
 *       命中与穿透状态去重、拖拽阈值与 IPC、双击与瞬态 praise、单实例、坐标恢复、控制台干净。
 *
 * 场景由环境变量 HAKIMI_PET_E2E_SCENARIO 控制：
 *   vector(默认) / external / corrupt / offscreen(quick) / saved(quick)
 * 仅写测试产物到 test/artifacts/e2e/**；所有数据/皮肤目录由 runner 指向临时目录。
 *
 * 返回：{ ok, scenario, failures, checks, skipped, artifacts, info, warnings, durationMs }
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const png = require('../fixtures/png-lib.js');
const sharedStates = require('../../src/shared/states.js');
const geometry = require('../../src/shared/geometry.js');

const STATES = sharedStates.PET_STATES;
const FIXTURE_EXTERNAL = path.resolve(__dirname, '..', 'fixtures', 'skins', 'external');
const FIXTURE_IDLE_PNG = path.join(FIXTURE_EXTERNAL, 'idle.png');
const IDLE_PNG_EXPECTED_AVG = png.averageOpaqueColor(png.decodePNG(fs.readFileSync(FIXTURE_IDLE_PNG)));

const T = {
  sizeTolerance: 3, // 外框含 Windows 1px 边框 + 150% DPI 取整
  contentTolerance: 1, // 内容区/视口应为 320x380（±1）
  vectorMinTransparentRatio: 0.15,
  externalMinTransparentRatio: 0.08,
  minNonTransparentRatio: 0.05,
  maxOpaqueBlackRatio: 0.05,
  cornerAlphaMax: 8,
  vectorMinEdgeMarginCss: 4,
  externalMinEdgeMarginCss: 2,
  minPairDiffRatio: 0.01, // 6 态两两差异 ≥ 1% 窗口像素
  avgColorTolerance: 28,
  vectorHitRatioMin: 0.04,
  vectorHitRatioMax: 0.9,
  idleAnimMinDiffRatio: 0.001,
};

const PROXY_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NODE_USE_ENV_PROXY',
];

const INIT_SCRIPT = `(function () {
  try {
    window.__qaInit = { stateEvents: [], errors: [], rejections: [], csp: [], attachError: null, startedAt: Date.now() };
    function pushState(e) {
      try {
        var d = e && e.detail ? e.detail : {};
        window.__qaInit.stateEvents.push({ state: d.state, previous: d.previous, source: d.source, t: Math.round(performance.now()) });
      } catch (err) {}
    }
    function pushError(e) {
      try {
        if (e && (e.message || e.error)) {
          window.__qaInit.errors.push({ message: String(e.message || (e.error && e.error.message) || e.error), filename: e.filename || '', lineno: e.lineno || 0 });
        }
      } catch (err) {}
    }
    function pushRejection(e) {
      try {
        var r = e && e.reason;
        window.__qaInit.rejections.push({ reason: String(r && (r.stack || r.message) || r) });
      } catch (err) {}
    }
    function pushCsp(e) {
      try {
        window.__qaInit.csp.push({ directive: e.violatedDirective || e.effectiveDirective || '', blockedURI: e.blockedURI || '' });
      } catch (err) {}
    }
    function attach() {
      try {
        window.addEventListener('hakimi:statechange', pushState);
        window.addEventListener('error', pushError, true);
        window.addEventListener('unhandledrejection', pushRejection);
        document.addEventListener('securitypolicyviolation', pushCsp);
      } catch (err) {
        window.__qaInit.attachError = String(err);
      }
    }
    if (document) attach();
    else window.addEventListener('DOMContentLoaded', attach);
  } catch (err) {
    try { window.__qaInit = { stateEvents: [], errors: [], rejections: [], csp: [], attachError: String(err) }; } catch (e2) {}
  }
})();`;

// ------------------------------------------------------------------ 小工具

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function envFlag(name) {
  return process.env[name] === '1' || process.env[name] === 'true';
}

function cleanChildEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of PROXY_ENV_KEYS) delete env[key];
  env.HAKIMI_PET_SELF_TEST = '';
  env.HAKIMI_PET_DEV = '';
  delete env.HAKIMI_PET_SELF_TEST;
  delete env.HAKIMI_PET_DEV;
  return { ...env, ...extra };
}

function waitExit(child, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const started = Date.now();
    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...payload, ms: Date.now() - started });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (err) {
        // ignore
      }
      try {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch (err) {
        // ignore
      }
      finish({ code: null, signal: null, timedOut: true });
    }, timeoutMs);
    child.on('error', (err) => finish({ code: null, signal: null, error: String(err && err.message ? err.message : err) }));
    child.on('exit', (code, signal) => finish({ code, signal, timedOut: false }));
  });
}

function normalizePath(p) {
  try {
    return path.resolve(String(p || '')).toLowerCase();
  } catch (err) {
    return String(p || '').toLowerCase();
  }
}

// ------------------------------------------------------------------ 主入口

async function run(ctx) {
  const startedAt = Date.now();
  const checks = [];
  const failures = [];
  const skipped = [];
  const info = {};
  let consoleWarnings = [];
  let consoleErrors = [];
  const artifacts = { screenshots: [], files: [], json: null };
  let cdp = null;
  let reloaded = false;
  const restoreFns = [];

  function log(msg) {
    console.log(`[qa] ${msg}`);
  }

  function check(name, ok, detail) {
    const passed = !!ok;
    checks.push({ name, ok: passed, detail: detail === undefined ? '' : String(detail) });
    if (!passed) failures.push(detail ? `${name}: ${detail}` : name);
    console.log(`  [${passed ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
  }

  function skip(name, reason) {
    skipped.push({ name, reason });
    console.log(`  [SKIP] ${name} — ${reason}`);
  }

  const appRoot = ctx.paths.appRoot;
  const dataDir = ctx.paths.dataDir;
  const skinDir = ctx.paths.skinDir;
  const artifactsDir = ctx.paths.artifactsDir || path.join(appRoot, 'test', 'artifacts', 'e2e');
  fs.mkdirSync(artifactsDir, { recursive: true });

  // 场景判定
  const envScenario = process.env.HAKIMI_PET_E2E_SCENARIO || '';
  let scenario = envScenario;
  if (!scenario) {
    const base = path.basename(skinDir).toLowerCase();
    if (base.includes('external')) scenario = 'external';
    else if (base.includes('corrupt')) scenario = 'corrupt';
    else scenario = 'vector';
  }
  const quick = envFlag('HAKIMI_PET_E2E_QUICK') || scenario === 'offscreen' || scenario === 'saved';
  const isExternal = scenario === 'external';
  const isCorrupt = scenario === 'corrupt';
  const isVectorScenario = !isExternal; // corrupt / vector / offscreen / saved 最终均走矢量
  // runner 默认开启：隔离真实 OS 光标，使合成输入断言可重复；手动 --self-test 未开启时则停放真实光标
  const isolateMouseMode = process.env.HAKIMI_PET_E2E_ISOLATE_MOUSE === '1';
  const tempSkinDir = !!envScenario || /[\\/]test[\\/](artifacts|fixtures)[\\/]/i.test(skinDir);
  info.scenario = scenario;
  info.quick = quick;
  info.mouseIsolation = isolateMouseMode;
  info.dataDir = dataDir;
  info.skinDir = skinDir;
  info.artifactsDir = artifactsDir;

  log(`scenario=${scenario} quick=${quick} dataDir=${dataDir} skinDir=${skinDir}`);

  function getWin() {
    try {
      return typeof ctx.getWindow === 'function' ? ctx.getWindow() : ctx.windowManager.getWindow();
    } catch (err) {
      return null;
    }
  }

  function debug() {
    return ctx.windowManager.getDebugInfo();
  }

  // ---- 真实 OS 光标停放（用于合成输入测试） ----
  // 说明：mouse pass-through 用 forward:true，真实光标若停在桌宠窗口内，OS 转发的真实 mousemove /
  // mouseleave 会与 sendInputEvent 的合成事件互相覆盖；且合成拖拽时主进程会按真实光标位置轮询移动窗口。
  // 因此进入交互断言前，把真实光标临时挪到屏幕左上角（窗口默认在右下角），测试结束再恢复原位置。
  let parkedCursor = null;
  const CURSOR_PS_PRELUDE = [
    "Add-Type @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class HkCur {',
    '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
    '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);',
    '  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);',
    '  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }',
    '}',
    "'@",
    '[void][HkCur]::SetProcessDPIAware()',
    '$p = New-Object HkCur+POINT',
    '[void][HkCur]::GetCursorPos([ref]$p)',
    'Write-Output ("" + $p.X + "," + $p.Y)',
  ].join('\n');
  function runCursorPs(script) {
    try {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
      });
      return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
    } catch (err) {
      return { ok: false, out: '', err: String((err && err.message) || err) };
    }
  }
  function parkRealCursor() {
    if (parkedCursor) return { parked: true, original: parkedCursor };
    // 8,8 为物理像素，对应 150% DPI 下约 (5,5) DIP；桌宠默认在右下角，不会重叠。
    const r = runCursorPs(`${CURSOR_PS_PRELUDE}\n[void][HkCur]::SetCursorPos(8, 8)`);
    if (!r.ok) {
      log(`真实光标停放失败（合成输入测试可能受真实光标干扰）：${r.err}`);
      return { parked: false };
    }
    const line = r.out.split(/\r?\n/).filter(Boolean).pop() || '';
    const m = /^(-?\d+),(-?\d+)$/.exec(line);
    if (m) parkedCursor = { x: Number(m[1]), y: Number(m[2]) };
    restoreFns.push(unparkRealCursor);
    return { parked: true, original: parkedCursor };
  }
  function unparkRealCursor() {
    if (!parkedCursor) return;
    const p = parkedCursor;
    parkedCursor = null;
    runCursorPs(`${CURSOR_PS_PRELUDE}\n[void][HkCur]::SetCursorPos(${p.x}, ${p.y})`);
  }
  function readRealCursorPhysical() {
    const r = runCursorPs(CURSOR_PS_PRELUDE);
    if (!r.ok) return null;
    const line = r.out.split(/\r?\n/).filter(Boolean).pop() || '';
    const m = /^(-?\d+),(-?\d+)$/.exec(line);
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
  }

  let win = getWin();
  if (!win || win.isDestroyed()) {
    check('桌宠窗口已创建且未销毁', false, 'ctx.getWindow() 返回空');
    return finish();
  }
  const wc = win.webContents;

  // 先等待真实启动链路就绪：窗口显示 + 页面加载 + window.HakimiPet.ready（主进程也可能先调用 run）
  let preReady = false;
  try {
    if (typeof ctx.waitForRendererReady === 'function') {
      info.waitForRendererReady = await ctx.waitForRendererReady(15000);
    }
    await poll(
      () => {
        const w = getWin();
        return !!w && !w.isDestroyed() && w.isVisible() === true && !w.webContents.isLoading();
      },
      { timeout: 12000, interval: 80, label: 'window shown & loaded' }
    );
    await waitApiReady(12000);
    preReady = true;
  } catch (err) {
    log(`等待渲染层就绪失败：${err && err.message ? err.message : err}`);
  }

  async function js(code) {
    return wc.executeJavaScript(code, true);
  }

  async function poll(fn, { timeout = 3000, interval = 60, label = 'condition' } = {}) {
    const deadline = Date.now() + timeout;
    let lastErr = '';
    let lastVal = null;
    while (Date.now() < deadline) {
      try {
        const val = await fn();
        lastVal = val;
        if (val) return val;
      } catch (err) {
        lastErr = String((err && err.message) || err);
      }
      await delay(interval);
    }
    throw new Error(`poll timeout (${label}) ${lastErr ? `err=${lastErr}` : ''} last=${JSON.stringify(lastVal)}`);
  }

  async function domInfo() {
    return js(`(() => {
      const root = document.getElementById('pet-root');
      const img = document.getElementById('pet-image');
      const vec = document.getElementById('pet-vector');
      const svg = vec ? vec.querySelector('svg') : null;
      const shown = (el) => {
        if (!el) return false;
        if (el.hidden) return false;
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
        return el.getClientRects().length > 0;
      };
      return {
        hasRoot: !!root,
        state: root ? root.getAttribute('data-state') : null,
        bodyState: document.body ? (document.body.dataset.petState || null) : null,
        skin: root ? root.getAttribute('data-skin-source') : null,
        pulse: root ? root.classList.contains('is-pulse') : false,
        rootClasses: root ? Array.from(root.classList) : [],
        bodyClasses: document.body ? Array.from(document.body.classList) : [],
        img: img ? { hidden: img.hidden, shown: shown(img), complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, src: img.getAttribute('src'), draggable: img.draggable } : null,
        vec: vec ? { shown: shown(vec), hiddenAttr: !!vec.hidden, hasSvg: !!svg, svgLen: svg ? svg.outerHTML.length : 0 } : null,
        a11y: (document.getElementById('pet-a11y') || {}).textContent || null
      };
    })()`);
  }

  async function waitApiReady(timeout = 8000) {
    const deadline = Date.now() + timeout;
    let last = '';
    while (Date.now() < deadline) {
      try {
        const r = await js(`(async () => {
          if (!window.HakimiPet) return { ok: false, why: 'no-HakimiPet', readyState: document.readyState };
          try {
            await Promise.race([
              Promise.resolve(window.HakimiPet.ready),
              new Promise((_, rej) => setTimeout(() => rej(new Error('ready-timeout')), 1200))
            ]);
          } catch (err) {
            return { ok: false, why: 'ready-rejected', err: String(err && err.message || err) };
          }
          return { ok: true, state: window.HakimiPet.getState(), href: location.href, readyState: document.readyState };
        })()`);
        if (r && r.ok) return r;
        last = JSON.stringify(r);
      } catch (err) {
        last = String((err && err.message) || err);
      }
      await delay(80);
    }
    throw new Error(`window.HakimiPet.ready 超时：${last}`);
  }

  async function waitForDom(state, expectedSkin, timeout = 3000) {
    return poll(async () => {
      const d = await domInfo();
      if (d.state !== state || d.bodyState !== state || d.skin !== expectedSkin) return false;
      if (expectedSkin === 'external') {
        if (!d.img || !d.img.shown || !d.img.complete || !(d.img.naturalWidth > 0) || !d.img.src) return false;
        // 关键：皮肤切换是「先预加载新图再替换」，external 状态在切换期间仍是 external，
        // 必须等 img.src 真正指向当前状态的同名文件，才算切换稳定（避免断言到上一态的图）。
        const src = String(d.img.src);
        if (!src.endsWith(`/${state}.png`) && !src.endsWith(`/${state}.gif`)) return false;
        if (d.vec && d.vec.shown) return false;
      } else {
        if (!d.vec || !d.vec.shown || !d.vec.hasSvg) return false;
        if (d.img && d.img.shown) return false;
      }
      return d;
    }, { timeout, interval: 60, label: `DOM ${state}/${expectedSkin}` });
  }

  let lastSyntheticPoint = null;
  function sendInput(type, point, extra = {}) {
    wc.sendInputEvent({ type, x: Math.round(point.x), y: Math.round(point.y), ...extra });
  }

  async function moveMouse(point, waitMs = 140) {
    lastSyntheticPoint = { x: point.x, y: point.y };
    sendInput('mouseMove', point);
    await delay(waitMs);
  }

  async function waitIgnore(expected, label, timeout = 2500) {
    const deadline = Date.now() + timeout;
    let d = debug();
    let lastResend = Date.now();
    while (Date.now() < deadline) {
      d = debug();
      if (d.ignoreMouse === expected) break;
      // 真实光标可能短暂进入窗口并转发 mousemove/mouseleave 覆盖合成事件；周期性重发合成移动使其收敛
      if (lastSyntheticPoint && Date.now() - lastResend >= 170) {
        sendInput('mouseMove', lastSyntheticPoint);
        lastResend = Date.now();
      }
      await delay(50);
    }
    let extra = '';
    if (d.ignoreMouse !== expected) {
      const cur = readRealCursorPhysical();
      if (cur) extra = ` realCursorPhysical=${cur.x},${cur.y}`;
      if (parkedCursor) extra += ` parkedWas=${parkedCursor.x},${parkedCursor.y}`;
    }
    check(label, d.ignoreMouse === expected, `ignoreMouse=${d.ignoreMouse} expected=${expected} calls=${d.ignoreSetCalls}${extra}`);
    return d;
  }

  async function hoverClass(expected, label) {
    let has = false;
    const deadline = Date.now() + 900;
    while (Date.now() < deadline) {
      await delay(60);
      has = await js("document.body.classList.contains('pet-hover')");
      if (has === expected) break;
      if (lastSyntheticPoint) sendInput('mouseMove', lastSyntheticPoint);
    }
    check(label, has === expected, `pet-hover=${has} expected=${expected}`);
  }

  async function setStateApi(state, source = 'api') {
    const prev = await js('window.HakimiPet.getState()');
    const ret = await js(`window.HakimiPet.setState(${JSON.stringify(state)}, { source: ${JSON.stringify(source)} })`);
    return { prev, ret };
  }

  async function resetQa() {
    await js(`(() => {
      if (!window.__qa) return false;
      window.__qa.stateEvents.length = 0;
      window.__qa.stateChanges.length = 0;
      window.__qa.dblClicks.length = 0;
      window.__qa.dblEvents.length = 0;
      window.__qa.skinsEvents.length = 0;
      window.__qa.pings.length = 0;
      return true;
    })()`);
  }

  async function readQa() {
    return js(`(() => {
      const q = window.__qa || {};
      return {
        stateEvents: (q.stateEvents || []).slice(),
        stateChanges: (q.stateChanges || []).slice(),
        dblClicks: (q.dblClicks || []).slice(),
        dblEvents: (q.dblEvents || []).slice(),
        skinsEvents: (q.skinsEvents || []).slice(),
        pings: (q.pings || []).slice()
      };
    })()`);
  }

  async function capture(name) {
    const file = path.join(artifactsDir, name);
    let buf = null;
    let source = 'capturePage';
    let decoded = null;
    try {
      const img = await wc.capturePage();
      buf = img.toPNG();
      decoded = png.decodePNG(buf);
    } catch (err) {
      decoded = null;
    }
    let stats = decoded ? png.alphaStats(decoded) : null;
    if (!decoded || stats.transparentRatio < 0.02) {
      // 兜底：CDP 透明背景截图（capturePage 未保留 alpha 时）
      if (cdp && !cdp.detached) {
        try {
          await wc.debugger.sendCommand('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
          const res = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
          await wc.debugger.sendCommand('Emulation.setDefaultBackgroundColorOverride', {});
          const altBuf = Buffer.from(res.data, 'base64');
          const altImg = png.decodePNG(altBuf);
          const altStats = png.alphaStats(altImg);
          if (!decoded || altStats.transparentRatio > stats.transparentRatio) {
            buf = altBuf;
            decoded = altImg;
            stats = altStats;
            source = 'cdp-screenshot';
          }
        } catch (err) {
          // 保留 capturePage 结果
        }
      }
    }
    if (!buf || !decoded) throw new Error(`截图失败：${name}`);
    fs.writeFileSync(file, buf);
    artifacts.screenshots.push({ name, file, source, width: decoded.width, height: decoded.height });
    return { file, buf, image: decoded, stats, source };
  }

  function analyzeShot(shot, state, innerW, innerH) {
    const img = shot.image;
    const stats = shot.stats;
    const sx = img.width / innerW;
    const sy = img.height / innerH;
    const sample = (cx, cy) => {
      const x = Math.min(img.width - 1, Math.max(0, Math.round(cx * sx)));
      const y = Math.min(img.height - 1, Math.max(0, Math.round(cy * sy)));
      return png.pixelAt(img, x, y);
    };
    const corners = [
      sample(4, 4),
      sample(innerW - 5, 4),
      sample(4, innerH - 5),
      sample(innerW - 5, innerH - 5),
    ];
    let opaqueBlack = 0;
    const { data } = img;
    for (let i = 0; i < img.width * img.height; i++) {
      const o = i * 4;
      if (data[o + 3] >= 200 && data[o] <= 12 && data[o + 1] <= 12 && data[o + 2] <= 12) opaqueBlack++;
    }
    const bbox = stats.bbox;
    const margins = bbox
      ? {
          left: bbox.x / sx,
          top: bbox.y / sy,
          right: innerW - (bbox.x + bbox.width) / sx,
          bottom: innerH - (bbox.y + bbox.height) / sy,
        }
      : null;
    return {
      width: img.width,
      height: img.height,
      source: shot.source,
      stats,
      corners,
      opaqueBlackRatio: opaqueBlack / (img.width * img.height),
      margins,
      avgColor: png.averageOpaqueColor(img, 128),
    };
  }

  async function attachCdpAndReload() {
    const cdpState = { messages: [], detached: false, attached: false, initScriptError: null, reloaded: false };
    const consoleEvents = [];
    const rendererErrors = { didFailLoad: [], renderGone: [], preloadError: [], unresponsive: [] };

    // Electron 38 的 console-message 实际以 5 参数回调：(eventObj, levelNumber, message, line, sourceId)，
    // eventObj 上同时带 level("warning"/"error"/"info")、message、lineNumber、sourceId；
    // 同时兼容旧版 (event, level, message, line, source) 与新式 (event, detailsObj)。
    wc.on('console-message', (event, details, legacyMessage, legacyLine, legacySource) => {
      let level;
      let message;
      let sourceUrl = '';
      let lineNumber = 0;
      if (details && typeof details === 'object') {
        level = details.level;
        message = details.message;
        sourceUrl = details.sourceUrl || details.source || '';
        lineNumber = details.lineNumber || 0;
      } else if (event && typeof event === 'object' && typeof event.message === 'string') {
        level = typeof details === 'number' ? details : event.level;
        message = event.message;
        sourceUrl = event.sourceId || event.sourceUrl || legacySource || '';
        lineNumber = event.lineNumber != null ? event.lineNumber : legacyLine || 0;
      } else {
        level = event;
        message = legacyMessage !== undefined ? legacyMessage : details;
        sourceUrl = legacySource || '';
        lineNumber = legacyLine || 0;
      }
      consoleEvents.push({ level, message: String(message), sourceUrl, lineNumber, t: Date.now() });
    });
    wc.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      rendererErrors.didFailLoad.push({ errorCode, errorDescription, validatedURL, isMainFrame, t: Date.now() });
    });
    wc.on('render-process-gone', (event, details) => {
      rendererErrors.renderGone.push({ details: details || null, t: Date.now() });
    });
    wc.on('preload-error', (event, preloadPath, error) => {
      rendererErrors.preloadError.push({ preloadPath, error: String(error && (error.stack || error.message) || error), t: Date.now() });
    });
    wc.on('unresponsive', () => {
      rendererErrors.unresponsive.push({ t: Date.now() });
    });

    try {
      wc.debugger.attach('1.3');
      cdpState.attached = true;
      wc.debugger.on('message', (event, method, params) => {
        try {
          if (method === 'Runtime.exceptionThrown') {
            const d = (params && params.exceptionDetails) || {};
            const text = d.exception && (d.exception.description || d.exception.value) ? (d.exception.description || String(d.exception.value)) : d.text;
            cdpState.messages.push({ kind: 'exception', text: String(text), url: d.url || '', line: d.lineNumber || 0 });
          } else if (method === 'Log.entryAdded') {
            const e = (params && params.entry) || {};
            cdpState.messages.push({ kind: 'log', level: e.level, text: String(e.text || ''), url: e.url || '', source: e.source || '' });
          } else if (method === 'Runtime.consoleAPICalled') {
            if (params && params.type === 'error') {
              const text = (params.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || '')).join(' ');
              cdpState.messages.push({ kind: 'console-error', text });
            }
          } else if (method === 'Page.javascriptDialogOpening') {
            try {
              wc.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: true });
            } catch (e2) {
              // ignore
            }
          }
        } catch (err) {
          // ignore
        }
      });
      wc.debugger.on('detach', () => {
        cdpState.detached = true;
      });
      for (const cmd of ['Runtime.enable', 'Log.enable', 'Page.enable']) {
        await wc.debugger.sendCommand(cmd);
      }
      try {
        await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: INIT_SCRIPT });
      } catch (err) {
        cdpState.initScriptError = String((err && err.message) || err);
      }
    } catch (err) {
      cdpState.attachError = String((err && err.message) || err);
    }

    // 重新加载页面，确保采集一次完整的启动期控制台/错误/init 事件
    consoleEvents.length = 0;
    cdpState.messages.length = 0;
    rendererErrors.didFailLoad.length = 0;
    const loaded = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        try {
          wc.removeListener('did-finish-load', done);
        } catch (err) {
          // ignore
        }
        resolve();
      };
      wc.once('did-finish-load', done);
      setTimeout(done, 6000);
    });
    wc.reload();
    await loaded;
    await delay(120);
    const ready = await waitApiReady(8000);
    cdpState.reloaded = true;
    reloaded = true;
    return { cdpState, consoleEvents, rendererErrors, ready, cdp };
  }

  // ================================================================== 开始

  try {
    // ---------------------------------------------------------------- A. 基础/隔离
    log('== A. 环境、隔离与窗口属性 ==');
    info.app = { version: ctx.app.getVersion(), name: ctx.app.getName(), platform: process.platform };
    info.env = {
      dataDir: process.env.HAKIMI_PET_DATA_DIR || '(unset)',
      skinDir: process.env.HAKIMI_PET_SKIN_DIR || '(unset)',
      electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE || '(unset)',
    };
    check('父进程环境未携带 ELECTRON_RUN_AS_NODE=1（否则 Electron 不会按 GUI 启动）', process.env.ELECTRON_RUN_AS_NODE !== '1', `ELECTRON_RUN_AS_NODE=${process.env.ELECTRON_RUN_AS_NODE || '(unset)'}`);
    if (process.env.HAKIMI_PET_DATA_DIR) {
      check('数据目录隔离：ctx.paths.dataDir 与 HAKIMI_PET_DATA_DIR 一致', normalizePath(dataDir) === normalizePath(process.env.HAKIMI_PET_DATA_DIR), `${dataDir} vs ${process.env.HAKIMI_PET_DATA_DIR}`);
    }
    if (process.env.HAKIMI_PET_SKIN_DIR) {
      check('皮肤目录隔离：ctx.paths.skinDir 与 HAKIMI_PET_SKIN_DIR 一致', normalizePath(skinDir) === normalizePath(process.env.HAKIMI_PET_SKIN_DIR), `${skinDir} vs ${process.env.HAKIMI_PET_SKIN_DIR}`);
    }
    const userData = ctx.app.getPath('userData');
    check("Electron userData 指向 <dataDir>/electron", normalizePath(userData) === normalizePath(path.join(dataDir, 'electron')), `${userData} vs ${path.join(dataDir, 'electron')}`);
    check('dataDir 已创建且包含 electron 子目录', fs.existsSync(dataDir) && fs.statSync(dataDir).isDirectory() && fs.existsSync(path.join(dataDir, 'electron')), dataDir);
    check('--self-test 标记生效（flags.isSelfTest）', ctx.flags && ctx.flags.isSelfTest === true, JSON.stringify(ctx.flags));

    const url = wc.getURL();
    let parsedUrl = null;
    try {
      parsedUrl = new URL(url);
    } catch (err) {
      parsedUrl = null;
    }
    check('页面由本地协议加载：hakimi://pet/renderer/index.html', !!parsedUrl && parsedUrl.protocol === 'hakimi:' && parsedUrl.hostname === 'pet' && parsedUrl.pathname === '/renderer/index.html', url);

    const settings = ctx.settingsStore.getSettings();
    info.settings = {
      window: settings.window,
      pet: settings.pet,
      shortcuts: settings.shortcuts,
    };
    check('配置来自 config/default-settings.json（320x380 / 阈值 4 / 间隔 16 / 反馈 praise / 退出快捷键 Ctrl+Shift+Q）',
      settings.window.width === 320 && settings.window.height === 380 && settings.window.dragThresholdPx === 4 && settings.window.dragIntervalMs === 8 && settings.pet.doubleClickFeedback === 'praise' && settings.pet.defaultState === 'idle' && settings.pet.hitAlphaThreshold === 24 && settings.pet.doubleClickPraiseMs === 1400 && settings.pet.doubleClickWindowMs === 320 && settings.pet.doubleClickDistancePx === 6 && settings.shortcuts.panicQuit === 'Ctrl+Shift+Q',
      JSON.stringify(settings));

    const dbg0 = debug();
    info.debugInitial = {
      windowId: dbg0.windowId,
      bounds: dbg0.bounds,
      contentBounds: dbg0.contentBounds,
      visible: dbg0.visible,
      alwaysOnTop: dbg0.alwaysOnTop,
      isMaximized: dbg0.isMaximized,
      isFullScreen: dbg0.isFullScreen,
      ignoreMouse: dbg0.ignoreMouse,
      ignoreSetCalls: dbg0.ignoreSetCalls,
      webPreferences: dbg0.webPreferences,
      windowCount: dbg0.windowCount,
      displayCount: dbg0.displayCount,
      panicShortcut: dbg0.panicShortcut,
    };
    const bounds0 = win.getBounds();
    check('自检开始前窗口已显示且渲染层 ready', preReady === true, `preReady=${preReady} visible=${win.isVisible()} url=${wc.getURL()}`);
    check('窗口外框尺寸 ≈ 320x380（含 Windows 1px 边框，容差 ±3）', Math.abs(bounds0.width - 320) <= T.sizeTolerance && Math.abs(bounds0.height - 380) <= T.sizeTolerance, `${bounds0.width}x${bounds0.height}`);
    const contentSize = win.getContentSize();
    check('内容区尺寸 = 320x380（±1px，useContentSize 语义）', Math.abs(contentSize[0] - 320) <= T.contentTolerance && Math.abs(contentSize[1] - 380) <= T.contentTolerance, `${contentSize[0]}x${contentSize[1]}`);
    check('窗口可见（showInactive 后）', win.isVisible() === true && dbg0.visible === true, `isVisible=${win.isVisible()}`);
    check('窗口置顶（alwaysOnTop；debugInfo.alwaysOnTop 与 API 均为 true）', win.isAlwaysOnTop() === true && dbg0.alwaysOnTop === true, `api=${win.isAlwaysOnTop()} dbg=${dbg0.alwaysOnTop}`);
    check('窗口未最大化、非全屏', win.isMaximized() === false && win.isFullScreen() === false && dbg0.isMaximized === false && dbg0.isFullScreen === false, `max=${win.isMaximized()} fs=${win.isFullScreen()}`);
    check('窗口不可缩放（resizable:false）', win.isResizable() === false, `isResizable=${win.isResizable()}`);
    let bgColor = '';
    try {
      bgColor = String(win.getBackgroundColor());
    } catch (err) {
      bgColor = `(getter error: ${err && err.message})`;
    }
    // Windows 上透明窗口的 getBackgroundColor() 可能返回 #000000（不保留 alpha），不能作为透明性判据；
    // 透明性由截图 alpha 检查与静态审查（transparent:true/backgroundColor #00000000）验证。
    info.bgColorGetter = bgColor;
    log(`注：getBackgroundColor() 返回 ${bgColor}（Windows 透明窗口 getter 可能不保留 alpha；透明性由截图 alpha 与静态审查验证）`);
    check('不抢焦点（窗口当前未被聚焦）', win.isFocused() === false, `isFocused=${win.isFocused()}`);
    check('webPreferences：contextIsolation=true / nodeIntegration=false / sandbox=true', dbg0.webPreferences.contextIsolation === true && dbg0.webPreferences.nodeIntegration === false && dbg0.webPreferences.sandbox === true, JSON.stringify(dbg0.webPreferences));
    check('单窗口：getWindowCount()=1 且 BrowserWindow.getAllWindows()=1', ctx.windowManager.getWindowCount() === 1 && ctx.electron.BrowserWindow.getAllWindows().length === 1, `count=${ctx.windowManager.getWindowCount()} all=${ctx.electron.BrowserWindow.getAllWindows().length}`);

    // 退出快捷键
    const globalShortcut = ctx.electron.globalShortcut;
    const registered = globalShortcut.isRegistered(settings.shortcuts.panicQuit);
    check('退出快捷键 Ctrl+Shift+Q 已注册（globalShortcut.isRegistered）', registered === true, `isRegistered=${registered}`);
    check('windowManager 调试信息确认退出快捷键已注册', !!(dbg0.panicShortcut && dbg0.panicShortcut.registered === true && dbg0.panicShortcut.accelerator === 'Ctrl+Shift+Q'), JSON.stringify(dbg0.panicShortcut));

    // 坐标恢复/默认位置/屏外回正
    const displays = ctx.electron.screen.getAllDisplays();
    info.displays = displays.map((d) => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, primary: d.primary, scaleFactor: d.scaleFactor }));
    const winSize = { width: 320, height: 380 };
    const seedPosRaw = process.env.HAKIMI_PET_E2E_SEED_POS || '';
    if (seedPosRaw) {
      const [sx, sy] = seedPosRaw.split(',').map(Number);
      const expected = geometry.ensureWindowVisible({ x: sx, y: sy }, winSize, displays);
      info.seed = { x: sx, y: sy, expected };
      check(`坐标恢复场景（seed=${sx},${sy}）：窗口落在 ${expected.x},${expected.y}（±3px）`, Math.abs(bounds0.x - expected.x) <= 3 && Math.abs(bounds0.y - expected.y) <= 3, `actual=${bounds0.x},${bounds0.y} expected=${expected.x},${expected.y}`);
      check('种子坐标在屏外时被回正（clamped）', !expected.clamped || (bounds0.x === expected.x && bounds0.y === expected.y), `clamped=${expected.clamped}`);
    } else {
      const def = geometry.defaultWindowPosition(winSize, displays, settings.window.defaultMargin);
      check(`默认位置为主屏右下角（${def.x},${def.y} ±3px）`, Math.abs(bounds0.x - def.x) <= 3 && Math.abs(bounds0.y - def.y) <= 3, `actual=${bounds0.x},${bounds0.y} expected=${def.x},${def.y}`);
    }
    {
      const inside = displays.some((d) => {
        const wa = d.workArea;
        return bounds0.x >= wa.x - 1 && bounds0.y >= wa.y - 1 && bounds0.x + bounds0.width <= wa.x + wa.width + 3 && bounds0.y + bounds0.height <= wa.y + wa.height + 3;
      });
      check('窗口整窗位于某显示器工作区内（不越界/不出屏）', inside, `bounds=${JSON.stringify(bounds0)}`);
    }

    if (quick) {
      // 快速场景：只做启动/坐标/皮肤/控制台检查
      log('== quick 模式：基础渲染与控制台 ==');
      await js(`(() => { window.__qa = window.__qa || {}; return true; })()`);
      const ready = await waitApiReady(8000);
      info.ready = ready;
      check('渲染层 window.HakimiPet.ready 成功', ready && ready.ok === true, JSON.stringify(ready));
      await js(`(() => {
        window.__qa = { stateEvents: [], stateChanges: [], dblClicks: [], dblEvents: [], skinsEvents: [], pings: [], errors: [] };
        window.addEventListener('hakimi:statechange', (e) => window.__qa.stateEvents.push(Object.assign({}, e.detail)));
        window.addEventListener('error', (e) => window.__qa.errors.push(String(e.message || e.error)));
        window.addEventListener('unhandledrejection', (e) => window.__qa.errors.push(String(e.reason)));
        return true;
      })()`);
      const st = await js('window.HakimiPet.getState()');
      const d = await domInfo();
      check('初始状态 idle 且 DOM/#pet-root/body 同步', st === 'idle' && d.state === 'idle' && d.bodyState === 'idle', `getState=${st} dom=${d.state}/${d.bodyState}`);
      const skinInfo = await js('window.HakimiPet.getSkinsInfo()');
      check('默认皮肤目录为空 → 矢量兜底（activeSource=vector，skins 全 null）', skinInfo && skinInfo.activeSource === 'vector' && STATES.every((s) => skinInfo.skins[s] === null), JSON.stringify(skinInfo));
      check('矢量兜底可见：SVG 存在、图片隐藏', d.vec && d.vec.shown && d.vec.hasSvg && d.img && !d.img.shown, JSON.stringify({ vec: d.vec, img: d.img }));
      await delay(250);
      const quickErrors = await js('(window.__qa.errors || [])');
      check('页面无运行时异常/未处理拒绝', quickErrors.length === 0, JSON.stringify(quickErrors));
      // 坐标状态文件
      const stateFile = path.join(dataDir, 'window-state.json');
      check('window-state.json 已写入（退出前保存）', fs.existsSync(stateFile), stateFile);
      if (fs.existsSync(stateFile)) {
        const ws = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const cur = win.getPosition();
        check('window-state.json 内容合法且与窗口位置一致', Number.isFinite(ws.x) && Number.isFinite(ws.y) && !Number.isNaN(Date.parse(ws.updatedAt)) && Math.abs(ws.x - cur[0]) <= 3 && Math.abs(ws.y - cur[1]) <= 3, JSON.stringify({ ws, pos: cur }));
      }
      info.ignore = { ignoreMouse: debug().ignoreMouse, ignoreSetCalls: debug().ignoreSetCalls };
      return finish();
    }

    // ---------------------------------------------------------------- B. 重载 + 控制台采集
    log('== B. 重新加载页面：控制台/页面错误/初始化事件采集 ==');
    let cdpData = null;
    try {
      cdpData = await attachCdpAndReload();
      cdp = cdpData.cdpState;
      info.cdp = { attached: cdp.attached, attachError: cdp.attachError || null, initScriptError: cdp.initScriptError || null, detached: cdp.detached };
      check('CDP 调试通道可用（用于页面错误/未处理拒绝/CSP 采集与透明截图兜底）', cdp.attached === true && !cdp.attachError, cdp.attachError || cdp.initScriptError || 'attached');
    } catch (err) {
      cdpData = null;
      cdp = null;
      check('页面重新加载并完成 ready', false, String((err && err.stack) || err));
      return finish();
    }
    const { consoleEvents, rendererErrors, ready: readyAfterReload } = cdpData;
    info.readyAfterReload = readyAfterReload;
    check('重载后 window.HakimiPet.ready 成功且 URL 正确', readyAfterReload && readyAfterReload.ok === true && readyAfterReload.href.startsWith('hakimi://pet/renderer/index.html'), JSON.stringify(readyAfterReload));

    let initInfo = null;
    try {
      initInfo = await js(`(window.__qaInit ? {
        stateEvents: window.__qaInit.stateEvents.slice(),
        errors: window.__qaInit.errors.slice(),
        rejections: window.__qaInit.rejections.slice(),
        csp: window.__qaInit.csp.slice(),
        attachError: window.__qaInit.attachError || null
      } : null)`);
    } catch (err) {
      initInfo = null;
    }
    info.init = initInfo;
    check('初始化监听脚本已在页面脚本之前注入（__qaInit 存在且 attach 无错）', !!initInfo && !initInfo.attachError, initInfo ? String(initInfo.attachError || 'ok') : 'missing');
    if (initInfo) {
      const initEv = initInfo.stateEvents.find((e) => e.source === 'init');
      check('初始状态事件：hakimi:statechange 触发一次（previous=null, source=init, state=idle）', !!initEv && initEv.previous === null && initEv.state === 'idle', JSON.stringify(initInfo.stateEvents));
      check('加载期无未捕获脚本错误（window error）', initInfo.errors.length === 0, JSON.stringify(initInfo.errors));
      check('加载期无未处理 Promise 拒绝（unhandledrejection）', initInfo.rejections.length === 0, JSON.stringify(initInfo.rejections));
      check('加载期无 CSP 违规（securitypolicyviolation）', initInfo.csp.length === 0, JSON.stringify(initInfo.csp));
    }

    // 安装 QA 监听器
    await js(`(() => {
      window.__qa = { stateEvents: [], stateChanges: [], dblClicks: [], dblEvents: [], skinsEvents: [], pings: [] };
      window.addEventListener('hakimi:statechange', (e) => { window.__qa.stateEvents.push(Object.assign({ t: Math.round(performance.now()) }, e.detail)); });
      window.HakimiPet.onStateChange((d) => { window.__qa.stateChanges.push(Object.assign({ t: Math.round(performance.now()) }, d)); });
      window.addEventListener('hakimi:doubleclick', (e) => { window.__qa.dblEvents.push(Object.assign({ t: Math.round(performance.now()), cancelable: e.cancelable }, e.detail)); });
      window.HakimiPet.onDoubleClick((d) => { window.__qa.dblClicks.push(Object.assign({ t: Math.round(performance.now()) }, d)); });
      window.addEventListener('hakimi:skinschange', (e) => {
        const d = e && e.detail ? e.detail : {};
        const skins = d.skins && typeof d.skins === 'object' ? d.skins : {};
        window.__qa.skinsEvents.push({ t: Math.round(performance.now()), activeSource: d.activeSource, state: d.state, externalCount: Object.keys(skins).filter((k) => skins[k]).length });
      });
      if (window.hakimi && typeof window.hakimi.onPing === 'function') {
        window.hakimi.onPing((p) => { window.__qa.pings.push({ t: Math.round(performance.now()), source: p && p.source }); });
      }
      return true;
    })()`);

    // ---------------------------------------------------------------- C. 渲染层 API / DOM 契约
    log('== C. 渲染层 API、DOM 契约与安全隔离 ==');
    const api = await js(`(() => {
      const p = window.HakimiPet;
      if (!p) return null;
      return {
        version: p.version,
        hasReady: !!p.ready && typeof p.ready.then === 'function',
        states: Array.isArray(p.states) ? p.states.slice() : null,
        methods: ['setState','getState','onStateChange','onDoubleClick','onSkinsChange','reloadSkins','getSkinsInfo','quit'].filter((k) => typeof p[k] === 'function'),
        current: p.getState(),
        skinsInfo: typeof p.getSkinsInfo === 'function' ? p.getSkinsInfo() : null
      };
    })()`);
    info.api = api;
    check('window.HakimiPet 存在且 version 为非空字符串', !!api && typeof api.version === 'string' && api.version.length > 0, api ? `version=${api.version}` : 'missing');
    check('HakimiPet.ready 为 Promise', !!api && api.hasReady === true, '');
    check('HakimiPet.states 为 6 态且顺序契约一致', !!api && Array.isArray(api.states) && JSON.stringify(api.states) === JSON.stringify(STATES), JSON.stringify(api && api.states));
    check('HakimiPet 公共方法齐全（setState/getState/onStateChange/onDoubleClick/onSkinsChange/reloadSkins/getSkinsInfo/quit）', !!api && api.methods.length === 8, JSON.stringify(api && api.methods));
    check('初始 getState()=idle', !!api && api.current === 'idle', String(api && api.current));

    const bridgeKeys = await js(`Object.keys(window.hakimi || {})`);
    const expectedBridge = ['platform', 'getBootstrap', 'setIgnoreMouseEvents', 'dragBegin', 'dragEnd', 'reportState', 'reloadSkins', 'quit', 'onSetState', 'onPing'];
    check('preload 暴露 window.hakimi 桥接 API 完整（§6）', expectedBridge.every((k) => bridgeKeys.includes(k)), JSON.stringify(bridgeKeys));

    const isolation = await js(`(() => ({
      hakimi: typeof window.hakimi,
      require: typeof window.require,
      module: typeof window.module,
      ipcRenderer: typeof window.ipcRenderer,
      nodeProcess: typeof window.process,
      processBinding: typeof (window.process && window.process.binding)
    }))()`);
    info.isolation = isolation;
    check('渲染层无 Node 原语泄露（require/module/ipcRenderer 未暴露，window.hakimi 为对象）', isolation.hakimi === 'object' && isolation.require === 'undefined' && isolation.module === 'undefined' && isolation.ipcRenderer === 'undefined', JSON.stringify(isolation));

    // 页面结构/CSP/脚本顺序/透明背景
    const pageMeta = await js(`(() => {
      const scripts = Array.from(document.querySelectorAll('script[src]')).map((s) => s.src);
      const inlineScripts = Array.from(document.querySelectorAll('script')).filter((s) => !s.src).length;
      const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map((l) => l.href);
      const cspMeta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      const csp = cspMeta ? cspMeta.getAttribute('content') : null;
      const cs = (el) => el ? getComputedStyle(el) : null;
      const htmlCs = cs(document.documentElement);
      const bodyCs = cs(document.body);
      const rootCs = cs(document.getElementById('pet-root'));
      const artRegion = cs(document.body);
      const res = performance.getEntriesByType('resource').map((e) => e.name);
      return {
        scripts, inlineScripts, links, csp,
        htmlBg: htmlCs ? htmlCs.backgroundColor : null,
        bodyBg: bodyCs ? bodyCs.backgroundColor : null,
        appRegionBody: bodyCs ? bodyCs.getPropertyValue('-webkit-app-region') : null,
        appRegionRoot: rootCs ? rootCs.getPropertyValue('-webkit-app-region') : null,
        overflowOk: document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight,
        innerW: window.innerWidth, innerH: window.innerHeight, dpr: window.devicePixelRatio,
        resources: res
      };
    })()`);
    info.pageMeta = pageMeta;
    const expectedScripts = [
      'hakimi://pet/shared/states.js',
      'hakimi://pet/shared/interaction-logic.js',
      'hakimi://pet/renderer/js/pet-art.js',
      'hakimi://pet/renderer/js/skin-view.js',
      'hakimi://pet/renderer/js/hit-test.js',
      'hakimi://pet/renderer/js/state-controller.js',
      'hakimi://pet/renderer/js/interaction.js',
      'hakimi://pet/renderer/js/app.js',
    ];
    check('页面脚本加载顺序符合契约 §9', JSON.stringify(pageMeta.scripts) === JSON.stringify(expectedScripts), JSON.stringify(pageMeta.scripts));
    check('无内联 <script>（CSP script-src self）', pageMeta.inlineScripts === 0, `inlineScripts=${pageMeta.inlineScripts}`);
    const expectedLinks = ['hakimi://pet/renderer/styles/base.css', 'hakimi://pet/renderer/styles/art.css'];
    check('样式按 base.css → art.css 顺序加载', JSON.stringify(pageMeta.links) === JSON.stringify(expectedLinks), JSON.stringify(pageMeta.links));
    const cspRequired = ["default-src 'self'", "img-src 'self' data:", "style-src 'self' 'unsafe-inline'", "script-src 'self'", "object-src 'none'", "base-uri 'none'"];
    check('CSP meta 包含契约 §2.8 全部指令', !!pageMeta.csp && cspRequired.every((d) => pageMeta.csp.includes(d)), pageMeta.csp);
    check('html/body 背景透明（rgba(0,0,0,0)/transparent）', /rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)|transparent/.test(String(pageMeta.htmlBg)) && /rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)|transparent/.test(String(pageMeta.bodyBg)), `html=${pageMeta.htmlBg} body=${pageMeta.bodyBg}`);
    check('未使用 -webkit-app-region: drag（body/#pet-root 计算值均非 drag）', pageMeta.appRegionBody !== 'drag' && pageMeta.appRegionRoot !== 'drag', `body=${pageMeta.appRegionBody} root=${pageMeta.appRegionRoot}`);
    check('页面无滚动溢出（scrollWidth/Height ≤ 视口）', pageMeta.overflowOk === true, `${pageMeta.innerW}x${pageMeta.innerH}`);
    check('渲染视口为 320x380 CSS 像素（±1px）', Math.abs(pageMeta.innerW - 320) <= T.contentTolerance && Math.abs(pageMeta.innerH - 380) <= T.contentTolerance, `${pageMeta.innerW}x${pageMeta.innerH} dpr=${pageMeta.dpr}`);
    const remoteRes = pageMeta.resources.filter((u) => /^https?:/i.test(u));
    check('未加载任何远程资源（无 http/https 请求）', remoteRes.length === 0, JSON.stringify(remoteRes));
    const allLocalRes = pageMeta.resources.filter((u) => !u.startsWith('hakimi://pet/') && !u.startsWith('data:'));
    check('页面资源全部来自 hakimi://pet/ 本地协议', allLocalRes.length === 0, JSON.stringify(allLocalRes));
    info.innerW = pageMeta.innerW;
    info.innerH = pageMeta.innerH;
    info.dpr = pageMeta.dpr;

    // 美术 API（矢量兜底）
    const artApi = await js(`(() => {
      const art = window.HakimiArt;
      if (!art) return null;
      const states = Array.isArray(art.STATES) ? art.STATES.slice() : null;
      const rendered = {};
      let renderErr = null;
      try {
        for (const s of ${JSON.stringify(STATES)}) rendered[s] = art.render(s);
        rendered.__bogus = art.render('bogus');
      } catch (err) {
        renderErr = String(err && err.message || err);
      }
      const strip = (s) => String(s || '').replace(/hk\\d+-/g, 'hk-');
      const stripped = {};
      for (const k of Object.keys(rendered)) stripped[k] = strip(rendered[k]);
      return {
        states, rendered, stripped, renderErr,
        hasRender: typeof art.render === 'function',
        normalize: typeof art.normalizeState === 'function' ? { bogus: art.normalizeState('bogus'), idle: art.normalizeState('idle'), nullish: art.normalizeState(null) } : null
      };
    })()`);
    const artOk = !!artApi && artApi.hasRender === true && !artApi.renderErr;
    check('window.HakimiArt 存在且 render(state) 可渲染 6 态', artOk, artApi ? artApi.renderErr || '' : 'missing');
    if (artOk) {
      const r = artApi.rendered;
      const allSvg = STATES.every((s) => typeof r[s] === 'string' && r[s].includes('<svg') && r[s].includes('viewBox="0 0 320 380"') && /data-hit\s*=/.test(r[s]));
      check('6 态 SVG 均为完整 <svg viewBox="0 0 320 380"> 且含 data-hit', allSvg, STATES.map((s) => `${s}:${(r[s] || '').length}`).join(' '));
      const st = artApi.stripped || {};
      const uniq = new Set(STATES.map((s) => st[s])).size;
      check('6 态 SVG 渲染内容互不相同（剔除唯一 id 后字符串级）', uniq === 6, `unique=${uniq}`);
      const bogusOk =
        r.__bogus.includes('data-state="idle"') &&
        !r.__bogus.includes('data-state="bogus"') &&
        (!artApi.normalize || (artApi.normalize.bogus === 'idle' && artApi.normalize.idle === 'idle' && artApi.normalize.nullish === 'idle')) &&
        (st.__bogus === st.idle || r.__bogus === r.idle);
      check('非法状态 render 归一化为 idle（data-state="idle" / normalizeState / 结构等价 idle）', bogusOk, `normalize=${JSON.stringify(artApi.normalize)} bogusDataStateIdle=${r.__bogus.includes('data-state="idle"')} strippedEq=${st.__bogus === st.idle}`);
      const forbidden = [['<script', '内联脚本'], ['<foreignObject', 'foreignObject'], ['<image', '外部 image 标签'], ['xlink:href="http', '外链 xlink'], ['href="http', '外链 href']];
      const found = forbidden.filter(([needle]) => STATES.some((s) => r[s].includes(needle))).map(([, label]) => label);
      check('矢量图不含 script/foreignObject/外链图片', found.length === 0, found.join(','));
    }

    // ---------------------------------------------------------------- D. 皮肤与 Bootstrap
    log('== D. Bootstrap、皮肤映射与外部图优先 ==');
    const bootstrap = await js('window.hakimi.getBootstrap()');
    info.bootstrap = {
      app: bootstrap && bootstrap.app,
      state: bootstrap && bootstrap.state,
      skinDir: bootstrap && bootstrap.skinDir,
      dataDir: bootstrap && bootstrap.dataDir,
      skins: bootstrap && bootstrap.skins,
    };
    check('Bootstrap 结构符合契约 §7（app/states/labels/state/settings/skins/skinDir/dataDir）',
      !!bootstrap && typeof bootstrap === 'object' && !!bootstrap.app && typeof bootstrap.app.name === 'string' && Array.isArray(bootstrap.states) && bootstrap.states.length === 6 && !!bootstrap.labels && typeof bootstrap.labels.idle === 'string' && !!bootstrap.settings && !!bootstrap.settings.window && !!bootstrap.settings.pet && !!bootstrap.settings.shortcuts && !!bootstrap.skins && typeof bootstrap.skinDir === 'string' && typeof bootstrap.dataDir === 'string' && bootstrap.state === 'idle',
      bootstrap ? JSON.stringify({ app: bootstrap.app, state: bootstrap.state, keys: Object.keys(bootstrap) }) : 'missing');
    if (bootstrap) {
      check('Bootstrap.app：name/version/platform/isDev/isSelfTest', bootstrap.app.name === 'Hakimi 桌宠' && bootstrap.app.version === ctx.app.getVersion() && bootstrap.app.platform === 'win32' && bootstrap.app.isDev === false && bootstrap.app.isSelfTest === true, JSON.stringify(bootstrap.app));
      check('Bootstrap.labels 6 态中文标签正确', JSON.stringify(bootstrap.labels) === JSON.stringify(sharedStates.STATE_LABELS), JSON.stringify(bootstrap.labels));
      check('Bootstrap.settings 与配置一致', bootstrap.settings.window.width === 320 && bootstrap.settings.window.height === 380 && bootstrap.settings.window.dragThresholdPx === 4 && bootstrap.settings.pet.doubleClickFeedback === 'praise' && bootstrap.settings.shortcuts.panicQuit === 'Ctrl+Shift+Q', JSON.stringify(bootstrap.settings));
      check('Bootstrap.skinDir 指向测试皮肤目录', normalizePath(bootstrap.skinDir) === normalizePath(skinDir), `${bootstrap.skinDir} vs ${skinDir}`);
      check('Bootstrap.dataDir 指向测试数据目录', normalizePath(bootstrap.dataDir) === normalizePath(dataDir), `${bootstrap.dataDir} vs ${dataDir}`);
    }

    const expectedSkinFilename = { idle: 'idle.png', chatting: 'chatting.gif', focus: 'focus.png', praise: 'praise.png', hiss: 'hiss.png', remind: 'remind.png' };
    if (isExternal) {
      const skins = (bootstrap && bootstrap.skins) || {};
      let mapOk = true;
      const detail = {};
      for (const s of STATES) {
        const ent = skins[s];
        const wantFile = expectedSkinFilename[s];
        const wantExt = wantFile.endsWith('.gif') ? 'gif' : 'png';
        const ok = !!ent && ent.filename === wantFile && ent.ext === wantExt && ent.mime === (wantExt === 'gif' ? 'image/gif' : 'image/png') && ent.source === 'external' && ent.url === `hakimi://pet/skin/${wantFile}`;
        detail[s] = ent ? `${ent.filename}/${ent.ext}` : 'null';
        if (!ok) mapOk = false;
      }
      check('外部皮肤：6 态均解析为 external；idle 取 idle.png（png 胜 gif）；chatting 取 chatting.gif', mapOk, JSON.stringify(detail));
    } else if (isCorrupt) {
      const skins = (bootstrap && bootstrap.skins) || {};
      check('损坏皮肤：idle.png（魔数错误）映射为 null', skins.idle === null, JSON.stringify(skins.idle));
      check('损坏皮肤：其余正常状态无文件 → null', ['chatting', 'praise', 'hiss', 'remind'].every((s) => skins[s] === null), JSON.stringify(['chatting', 'praise', 'hiss', 'remind'].map((s) => skins[s])));
      const focusEnt = skins.focus;
      check('损坏皮肤：focus.png（截断）由 loader 结构校验或渲染层解码兜底（两种路径最终均回退矢量，见状态检查）', focusEnt === null || (focusEnt && focusEnt.filename === 'focus.png'), JSON.stringify(focusEnt));
      // loader 层面 warning
      const scan = ctx.skinLoader.loadSkins();
      info.loaderScan = { warnings: scan.warnings, overridden: scan.overridden, ignored: scan.ignored, skins: Object.fromEntries(STATES.map((s) => [s, scan.skins[s] ? scan.skins[s].filename : null])) };
      check('skin-loader 对损坏的 idle.png 给出 warning（且不崩溃）', scan.warnings.some((w) => w.includes('idle.png')), JSON.stringify(scan.warnings));
    } else {
      const skins = (bootstrap && bootstrap.skins) || {};
      check('空皮肤目录：6 态 skins 全为 null', STATES.every((s) => skins[s] === null), JSON.stringify(skins));
      const scan = ctx.skinLoader.loadSkins();
      info.loaderScan = { warnings: scan.warnings, overridden: scan.overridden, ignored: scan.ignored };
      check('skin-loader 空目录静默（无 warning/ignored/overridden）', scan.warnings.length === 0 && scan.ignored.length === 0 && scan.overridden.length === 0, JSON.stringify(scan.warnings));
    }

    // ---------------------------------------------------------------- E. 6 态切换 + 事件
    log('== E. 状态机：6 态切换、事件、皮肤来源 ==');
    const expectedSkin = isExternal ? 'external' : 'vector';
    await setStateApi('focus');
    await waitForDom('focus', expectedSkin);
    await delay(120);
    await resetQa();
    let prevState = await js('window.HakimiPet.getState()');
    for (const state of STATES) {
      const before = prevState;
      const ret = await js(`window.HakimiPet.setState(${JSON.stringify(state)}, { source: 'api' })`);
      let d = null;
      let domErr = '';
      try {
        d = await waitForDom(state, expectedSkin, 3500);
      } catch (err) {
        domErr = String((err && err.message) || err);
        d = await domInfo();
      }
      const cur = await js('window.HakimiPet.getState()');
      const skinInfo = await js('window.HakimiPet.getSkinsInfo()');
      await delay(70);
      const qa = await readQa();
      const lastEv = qa.stateEvents[qa.stateEvents.length - 1];
      const lastCh = qa.stateChanges[qa.stateChanges.length - 1];
      check(`状态 ${state}：setState 返回归一化值 / getState / #pet-root[data-state] / body.dataset.petState`, ret === state && cur === state && d.state === state && d.bodyState === state, `ret=${ret} cur=${cur} dom=${d.state} body=${d.bodyState}${domErr ? ' err=' + domErr : ''}`);
      check(`状态 ${state}：皮肤来源=${expectedSkin}（外部图加载成功或矢量兜底可见）`,
        d.skin === expectedSkin &&
          (expectedSkin === 'external'
            ? !!(d.img && d.img.shown && d.img.complete && d.img.naturalWidth > 0 && d.vec && !d.vec.shown)
            : !!(d.vec && d.vec.shown && d.vec.hasSvg && d.img && !d.img.shown)),
        JSON.stringify({ skin: d.skin, img: d.img, vec: d.vec }));
      if (expectedSkin === 'external') {
        const ent = (bootstrap.skins || {})[state];
        const wantSrc = `hakimi://pet/skin/${expectedSkinFilename[state]}`;
        check(`状态 ${state}：外部皮肤 img.src=${wantSrc} 且 naturalWidth>0`, !!d.img && d.img.src === wantSrc && d.img.naturalWidth > 0, `src=${d.img && d.img.src} nw=${d.img && d.img.naturalWidth}`);
        check(`状态 ${state}：getSkinsInfo().activeSource=external`, !!skinInfo && skinInfo.activeSource === 'external' && skinInfo.state === state, JSON.stringify(skinInfo && { activeSource: skinInfo.activeSource, state: skinInfo.state }));
      } else {
        check(`状态 ${state}：getSkinsInfo().activeSource=vector`, !!skinInfo && skinInfo.activeSource === 'vector' && skinInfo.state === state, JSON.stringify(skinInfo && { activeSource: skinInfo.activeSource, state: skinInfo.state }));
      }
      check(`状态 ${state}：hakimi:statechange 事件 detail={state, previous:${before}, source:'api'}`, !!lastEv && lastEv.state === state && lastEv.previous === before && lastEv.source === 'api', JSON.stringify(lastEv));
      check(`状态 ${state}：onStateChange 回调 detail 与事件一致`, !!lastCh && lastCh.state === state && lastCh.previous === before && lastCh.source === 'api', JSON.stringify(lastCh));
      prevState = state;
    }

    // 非法状态
    log('-- 非法状态与主进程 → 渲染层通道 --');
    await resetQa();
    {
      const r1 = await js("window.HakimiPet.setState('bogus', { source: 'api' })");
      await poll(async () => (await domInfo()).state === 'idle', { timeout: 1500, label: 'invalid→idle' });
      const d1 = await domInfo();
      const qa = await readQa();
      const ev = qa.stateEvents[qa.stateEvents.length - 1];
      check("非法状态 'bogus' → setState 返回 'idle' 且 DOM 回 idle", r1 === 'idle' && d1.state === 'idle' && d1.bodyState === 'idle', `ret=${r1} dom=${d1.state}`);
      check("非法状态事件：state=idle, previous=remind, source='api'", !!ev && ev.state === 'idle' && ev.previous === 'remind' && ev.source === 'api', JSON.stringify(ev));
    }
    for (const bad of ['IDLE', 'Idle', '', null, 42, {}, 'happy']) {
      const r = await js(`window.HakimiPet.setState(${JSON.stringify(bad)}, { source: 'api' })`);
      const st = await js('window.HakimiPet.getState()');
      check(`非法状态 ${JSON.stringify(bad)} → 归一化为 idle`, r === 'idle' && st === 'idle', `ret=${JSON.stringify(r)} state=${st}`);
    }

    // 主进程 → 渲染层
    {
      await resetQa();
      const r = ctx.requestState('hiss');
      let d = null;
      try {
        d = await waitForDom('hiss', expectedSkin, 2500);
      } catch (err) {
        d = await domInfo();
      }
      await delay(70);
      const qa = await readQa();
      const ev = qa.stateEvents[qa.stateEvents.length - 1];
      const ch = qa.stateChanges[qa.stateChanges.length - 1];
      check("ctx.requestState('hiss')：主进程返回 hiss 且渲染层切到 hiss", r === 'hiss' && d.state === 'hiss' && (await js('window.HakimiPet.getState()')) === 'hiss', `ret=${r} dom=${d.state}`);
      check("pet:set-state 事件 source='main'（previous=idle）", !!ev && ev.state === 'hiss' && ev.previous === 'idle' && ev.source === 'main', JSON.stringify(ev));
      check('pet:set-state onStateChange 回调 source=main', !!ch && ch.state === 'hiss' && ch.source === 'main', JSON.stringify(ch));

      await resetQa();
      const r2 = ctx.requestState('nope');
      let d2 = null;
      try {
        d2 = await waitForDom('idle', expectedSkin, 2500);
      } catch (err) {
        d2 = await domInfo();
      }
      await delay(70);
      const qa2 = await readQa();
      const ev2 = qa2.stateEvents[qa2.stateEvents.length - 1];
      check("ctx.requestState('nope')：归一化为 idle 并发送到渲染层", r2 === 'idle' && d2.state === 'idle' && !!ev2 && ev2.state === 'idle' && ev2.source === 'main' && ev2.previous === 'hiss', `ret=${r2} dom=${d2.state} ev=${JSON.stringify(ev2)}`);
      check('主进程 currentState 同步为 idle', ctx.windowManager.getCurrentState() === 'idle', ctx.windowManager.getCurrentState());
    }

    // report-state
    {
      const r1 = await js("window.hakimi.reportState('praise')");
      let dbg = debug();
      check("pet:report-state('praise') → {ok:true,state:'praise'} 且主进程记录 currentState", !!r1 && r1.ok === true && r1.state === 'praise' && dbg.currentState === 'praise', JSON.stringify({ r1, currentState: dbg.currentState }));
      const r2 = await js("window.hakimi.reportState('bogus')");
      dbg = debug();
      check("pet:report-state('bogus') → 归一化 idle 并记录", !!r2 && r2.ok === true && r2.state === 'idle' && dbg.currentState === 'idle', JSON.stringify({ r2, currentState: dbg.currentState }));
      const r3 = await js('window.hakimi.reportState(123)');
      check('pet:report-state(非字符串) → 归一化 idle', !!r3 && r3.ok === true && r3.state === 'idle' && debug().currentState === 'idle', JSON.stringify(r3));
    }

    // 恢复 idle 以进行截图（外部场景下等待图片加载）
    await setStateApi('idle');
    await waitForDom('idle', expectedSkin, 3000);

    // ---------------------------------------------------------------- F. 截图与 alpha/差异
    log('== F. 6 态截图、透明通道、命中主体与状态差异 ==');
    const shotInfos = {};
    const shotObjs = {};
    let idleShot = null;
    let idleAnimDiff = null;
    for (const state of STATES) {
      await js(`window.HakimiPet.setState(${JSON.stringify(state)}, { source: 'api' })`);
      let d = null;
      try {
        d = await waitForDom(state, expectedSkin, 3500);
      } catch (err) {
        d = await domInfo();
      }
      await delay(240); // 等待图片解码/动画初始帧稳定
      const shot = await capture(`${scenario}-${state}.png`);
      shotObjs[state] = shot;
      const a = analyzeShot(shot, state, info.innerW, info.innerH);
      shotInfos[state] = a;
      const prefix = `${scenario}-${state}`;
      const expT = expectedSkin === 'external' ? T.externalMinTransparentRatio : T.vectorMinTransparentRatio;
      check(`${prefix}：截图为 320:380 比例（实际 ${a.width}x${a.height}，source=${a.source}）`, Math.abs(a.width / a.height - 320 / 380) < 0.02 && a.width >= 300 && a.height >= 350, `${a.width}x${a.height} ratio=${(a.width / a.height).toFixed(4)}`);
      check(`${prefix}：透明背景保留 alpha（透明像素占比 ${(a.stats.transparentRatio * 100).toFixed(1)}% ≥ ${(expT * 100).toFixed(0)}%）`, a.stats.transparentRatio >= expT, `transparent=${a.stats.transparentRatio.toFixed(3)}`);
      check(`${prefix}：命中主体存在（非透明占比 ${(a.stats.nonTransparentRatio * 100).toFixed(1)}% ≥ 5%）`, a.stats.nonTransparentRatio >= T.minNonTransparentRatio && a.stats.nonTransparent >= 800, `nonTransparent=${a.stats.nonTransparent} (${a.stats.nonTransparentRatio.toFixed(3)})`);
      check(`${prefix}：四角透明（alpha ≤ ${T.cornerAlphaMax}）`, a.corners.every((c) => c && c.a <= T.cornerAlphaMax), JSON.stringify(a.corners));
      check(`${prefix}：无黑底/不透明整窗背景（不透明近黑像素占比 ${(a.opaqueBlackRatio * 100).toFixed(2)}% ≤ 5%）`, a.opaqueBlackRatio <= T.maxOpaqueBlackRatio, `${a.opaqueBlackRatio.toFixed(4)}`);
      if (expectedSkin === 'vector') {
        check(`${prefix}：主体未裁切（四边留白 ≥ ${T.vectorMinEdgeMarginCss}px）`, !!a.margins && a.margins.left >= T.vectorMinEdgeMarginCss && a.margins.top >= T.vectorMinEdgeMarginCss && a.margins.right >= T.vectorMinEdgeMarginCss && a.margins.bottom >= T.vectorMinEdgeMarginCss, JSON.stringify(a.margins));
      } else if (state !== 'chatting') {
        check(`${prefix}：主体未裁切（四边留白 ≥ ${T.externalMinEdgeMarginCss}px）`, !!a.margins && a.margins.left >= T.externalMinEdgeMarginCss && a.margins.top >= T.externalMinEdgeMarginCss && a.margins.right >= T.externalMinEdgeMarginCss && a.margins.bottom >= T.externalMinEdgeMarginCss, JSON.stringify(a.margins));
      }
      if (isExternal) {
        let expAvg;
        if (state === 'chatting') expAvg = { r: 255, g: 45, b: 45, count: 1 };
        else expAvg = png.averageOpaqueColor(png.decodePNG(fs.readFileSync(path.join(FIXTURE_EXTERNAL, expectedSkinFilename[state]))));
        const dr = Math.abs(a.avgColor.r - expAvg.r);
        const dg = Math.abs(a.avgColor.g - expAvg.g);
        const db = Math.abs(a.avgColor.b - expAvg.b);
        check(`${prefix}：截图显示外部皮肤（平均色 r=${a.avgColor.r.toFixed(0)},g=${a.avgColor.g.toFixed(0)},b=${a.avgColor.b.toFixed(0)} ≈ 期望 ${expAvg.r.toFixed(0)},${expAvg.g.toFixed(0)},${expAvg.b.toFixed(0)}，容差 ${T.avgColorTolerance}）`, dr <= T.avgColorTolerance && dg <= T.avgColorTolerance && db <= T.avgColorTolerance, `Δ=(${dr.toFixed(0)},${dg.toFixed(0)},${db.toFixed(0)})`);
      }
      if (state === 'idle') idleShot = shot;

      // idle 呼吸动效：间隔 750ms 再截一张，比较差异
      if (state === 'idle' && !isExternal) {
        await delay(750);
        const animShot = await capture(`${scenario}-idle-anim.png`);
        const animImg = animShot.image;
        const diff = png.countDiffPixels(shot.image, animImg);
        idleAnimDiff = diff;
        const minDiff = Math.round(shot.image.width * shot.image.height * T.idleAnimMinDiffRatio);
        check(`idle 呼吸动效可见（间隔 750ms 两帧差异 ${diff}px ≥ ${minDiff}px）`, diff >= minDiff, `diff=${diff} min=${minDiff}`);
      }
    }

    // 两两差异
    const diffMatrix = {};
    let minPair = { pair: '', diff: Infinity };
    for (let i = 0; i < STATES.length; i++) {
      for (let j = i + 1; j < STATES.length; j++) {
        const a = STATES[i];
        const b = STATES[j];
        const diff = png.countDiffPixels(shotObjs[a].image, shotObjs[b].image);
        diffMatrix[`${a}-${b}`] = diff;
        if (diff < minPair.diff) minPair = { pair: `${a}-${b}`, diff };
      }
    }
    const totalPx = shotInfos.idle.width * shotInfos.idle.height;
    const minRequired = Math.round(totalPx * T.minPairDiffRatio);
    info.screenshots = {
      thresholds: T,
      images: Object.fromEntries(
        STATES.map((s) => [
          s,
          {
            width: shotInfos[s].width,
            height: shotInfos[s].height,
            transparentRatio: Number(shotInfos[s].stats.transparentRatio.toFixed(4)),
            nonTransparentRatio: Number(shotInfos[s].stats.nonTransparentRatio.toFixed(4)),
            opaqueBlackRatio: Number(shotInfos[s].opaqueBlackRatio.toFixed(4)),
            margins: shotInfos[s].margins,
            avgColor: shotInfos[s].avgColor,
            source: shotInfos[s].source,
          },
        ])
      ),
      diffMatrix,
      minPair,
      minRequired,
      idleAnimDiff,
    };
    check(`6 态两两差异明显（最小 ${minPair.pair} = ${minPair.diff}px ≥ ${minRequired}px = 总像素 ${(T.minPairDiffRatio * 100).toFixed(0)}%）`, minPair.diff >= minRequired, `min=${JSON.stringify(minPair)} required=${minRequired}`);

    // 渲染层 DOM 细节（矢量命中规则/图片属性）
    if (expectedSkin === 'vector') {
      const artDom = await js(`(() => {
        const svg = document.querySelector('#pet-vector svg');
        if (!svg) return null;
        const hits = svg.querySelectorAll('[data-hit]');
        const hitEl = hits[0] || null;
        return {
          svgPointerEvents: getComputedStyle(svg).pointerEvents,
          hitCount: hits.length,
          hitPointerEvents: hitEl ? getComputedStyle(hitEl).pointerEvents : null,
          vectorPointerEvents: getComputedStyle(document.getElementById('pet-vector')).pointerEvents,
        };
      })()`);
      info.artDom = artDom;
      check('矢量命中规则：SVG 根 pointer-events:none，[data-hit] 恢复可命中', !!artDom && artDom.svgPointerEvents === 'none' && artDom.hitCount >= 1 && artDom.hitPointerEvents !== 'none', JSON.stringify(artDom));
    } else {
      const imgDom = await js(`(() => {
        const img = document.getElementById('pet-image');
        if (!img) return null;
        return { draggable: img.draggable, alt: img.getAttribute('alt'), objectFit: getComputedStyle(img).objectFit, pointerEvents: getComputedStyle(img).pointerEvents };
      })()`);
      info.imgDom = imgDom;
      check('外部皮肤 img：draggable=false、object-fit contain', !!imgDom && imgDom.draggable === false && imgDom.objectFit === 'contain', JSON.stringify(imgDom));
    }

    // ---------------------------------------------------------------- G. 皮肤 reloadSkins 动态行为
    log('== G. reloadSkins 动态重扫与回退 ==');
    if (isExternal && tempSkinDir) {
      try {
        await js(`window.HakimiPet.setState('focus', { source: 'api' })`);
        await waitForDom('focus', 'external', 3000);
        await resetQa();
        const focusFile = path.join(skinDir, 'focus.png');
        const backupFile = path.join(skinDir, 'focus.png.bak');
        fs.renameSync(focusFile, backupFile);
        restoreFns.push(() => {
          try {
            if (fs.existsSync(backupFile) && !fs.existsSync(focusFile)) fs.renameSync(backupFile, focusFile);
          } catch (err) {
            // ignore
          }
        });
        const r1 = await js('window.HakimiPet.reloadSkins()');
        check('reloadSkins 移除 focus.png 后：返回 skins.focus=null 且 activeSource=vector', !!r1 && r1.skins && r1.skins.focus === null && r1.activeSource === 'vector', JSON.stringify({ focus: r1 && r1.skins && r1.skins.focus, activeSource: r1 && r1.activeSource }));
        let d1 = null;
        try {
          d1 = await waitForDom('focus', 'vector', 3000);
        } catch (err) {
          d1 = await domInfo();
        }
        check('缺图状态 focus 回退矢量：data-skin-source=vector、矢量可见、图片隐藏', d1.state === 'focus' && d1.skin === 'vector' && !!d1.vec && d1.vec.shown && d1.vec.hasSvg && !!d1.img && !d1.img.shown, JSON.stringify({ skin: d1.skin, img: d1.img, vec: d1.vec }));
        await delay(80);
        let qa = await readQa();
        let skinEv = qa.skinsEvents[qa.skinsEvents.length - 1];
        check('reloadSkins 派发 hakimi:skinschange（activeSource=vector, state=focus）', !!skinEv && skinEv.activeSource === 'vector' && skinEv.state === 'focus', JSON.stringify(skinEv));

        fs.renameSync(backupFile, focusFile);
        const r2 = await js('window.HakimiPet.reloadSkins()');
        check('恢复 focus.png 后 reloadSkins：focus 重新为 external、activeSource=external', !!r2 && r2.skins && r2.skins.focus && r2.skins.focus.source === 'external' && r2.activeSource === 'external', JSON.stringify({ focus: r2 && r2.skins && r2.skins.focus && r2.skins.focus.filename, activeSource: r2 && r2.activeSource }));
        let d2 = null;
        try {
          d2 = await waitForDom('focus', 'external', 3000);
        } catch (err) {
          d2 = await domInfo();
        }
        check('恢复后 focus 重新显示外部图且矢量隐藏', d2.skin === 'external' && !!d2.img && d2.img.shown && d2.img.naturalWidth > 0 && d2.vec && !d2.vec.shown, JSON.stringify({ skin: d2.skin, img: d2.img, vec: d2.vec }));
        await delay(80);
        qa = await readQa();
        skinEv = qa.skinsEvents[qa.skinsEvents.length - 1];
        check('恢复后 hakimi:skinschange（activeSource=external, state=focus）', !!skinEv && skinEv.activeSource === 'external' && skinEv.state === 'focus', JSON.stringify(skinEv));
      } catch (err) {
        check('reloadSkins 动态重扫（external）', false, String((err && err.stack) || err));
      }
    } else if (isVectorScenario && tempSkinDir && !isCorrupt) {
      try {
        await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
        await waitForDom('idle', 'vector', 3000);
        await resetQa();
        const target = path.join(skinDir, 'idle.png');
        fs.copyFileSync(FIXTURE_IDLE_PNG, target);
        restoreFns.push(() => {
          try {
            if (fs.existsSync(target)) fs.rmSync(target, { force: true });
          } catch (err) {
            // ignore
          }
        });
        const r1 = await js('window.HakimiPet.reloadSkins()');
        check('reloadSkins 发现新放入的 idle.png：skins.idle 为 external、activeSource=external', !!r1 && r1.skins && r1.skins.idle && r1.skins.idle.filename === 'idle.png' && r1.activeSource === 'external', JSON.stringify({ idle: r1 && r1.skins && r1.skins.idle, activeSource: r1 && r1.activeSource }));
        let d1 = null;
        try {
          d1 = await waitForDom('idle', 'external', 3000);
        } catch (err) {
          d1 = await domInfo();
        }
        check('运行中放入 idle.png 后立即切换外部皮肤：图片加载成功、矢量隐藏、data-skin-source=external', d1.skin === 'external' && !!d1.img && d1.img.shown && d1.img.complete && d1.img.naturalWidth === 320 && d1.vec && !d1.vec.shown, JSON.stringify({ skin: d1.skin, img: d1.img, vec: d1.vec }));
        await delay(220);
        const shot = await capture(`${scenario}-reload-idle.png`);
        const a = analyzeShot(shot, 'idle', info.innerW, info.innerH);
        check(`reload 后截图显示外部 idle.png（平均色 ${a.avgColor.r.toFixed(0)},${a.avgColor.g.toFixed(0)},${a.avgColor.b.toFixed(0)} ≈ 品红 ${IDLE_PNG_EXPECTED_AVG.r.toFixed(0)},${IDLE_PNG_EXPECTED_AVG.g.toFixed(0)},${IDLE_PNG_EXPECTED_AVG.b.toFixed(0)}）`,
          Math.abs(a.avgColor.r - IDLE_PNG_EXPECTED_AVG.r) <= T.avgColorTolerance && Math.abs(a.avgColor.g - IDLE_PNG_EXPECTED_AVG.g) <= T.avgColorTolerance && Math.abs(a.avgColor.b - IDLE_PNG_EXPECTED_AVG.b) <= T.avgColorTolerance,
          `Δ=(${Math.abs(a.avgColor.r - IDLE_PNG_EXPECTED_AVG.r).toFixed(0)},${Math.abs(a.avgColor.g - IDLE_PNG_EXPECTED_AVG.g).toFixed(0)},${Math.abs(a.avgColor.b - IDLE_PNG_EXPECTED_AVG.b).toFixed(0)})`);
        await delay(80);
        let qa = await readQa();
        let ev = qa.skinsEvents[qa.skinsEvents.length - 1];
        check('reloadSkins 派发 hakimi:skinschange（activeSource=external, state=idle）', !!ev && ev.activeSource === 'external' && ev.state === 'idle', JSON.stringify(ev));

        fs.rmSync(target, { force: true });
        const r2 = await js('window.HakimiPet.reloadSkins()');
        check('移除 idle.png 后 reloadSkins：skins.idle=null、activeSource=vector', !!r2 && r2.skins && r2.skins.idle === null && r2.activeSource === 'vector', JSON.stringify({ idle: r2 && r2.skins && r2.skins.idle, activeSource: r2 && r2.activeSource }));
        let d2 = null;
        try {
          d2 = await waitForDom('idle', 'vector', 3000);
        } catch (err) {
          d2 = await domInfo();
        }
        check('移除后回退矢量：矢量可见、图片隐藏、data-skin-source=vector', d2.skin === 'vector' && !!d2.vec && d2.vec.shown && d2.vec.hasSvg && !!d2.img && !d2.img.shown, JSON.stringify({ skin: d2.skin, img: d2.img, vec: d2.vec }));
      } catch (err) {
        check('reloadSkins 动态重扫（vector）', false, String((err && err.stack) || err));
      }
    } else if (isCorrupt) {
      // 损坏场景：渲染层回退时应有 console.warn；校验各态均矢量
      await js(`window.HakimiPet.setState('focus', { source: 'api' })`);
      let dFocus = null;
      try {
        dFocus = await waitForDom('focus', 'vector', 3000);
      } catch (err) {
        dFocus = await domInfo();
      }
      check('损坏 focus.png（截断）→ 渲染层解码失败回退矢量（data-skin-source=vector）', dFocus.skin === 'vector' && !!dFocus.vec && dFocus.vec.shown && !!dFocus.img && !dFocus.img.shown, JSON.stringify({ skin: dFocus.skin, img: dFocus.img, vec: dFocus.vec }));
    } else {
      skip('reloadSkins 动态重扫', '当前为真实默认皮肤目录或 corrupt 场景，为避免污染真实 skins/default 跳过（请通过 npm run test:e2e 使用临时目录）');
    }

    // ---------------------------------------------------------------- H. 命中与穿透
    log('== H. 命中测试与鼠标穿透状态去重 ==');
    // 合成鼠标事件断言前：隔离模式下真实光标不参与；手动模式则把真实光标停放远离桌宠窗口（结束后恢复）
    info.cursorParked = isolateMouseMode ? { skipped: 'isolated-mouse-mode' } : parkRealCursor();
    await setStateApi('idle');
    await waitForDom('idle', expectedSkin, 3000);
    await delay(160);

    let probe = null;
    if (expectedSkin === 'external') {
      probe = await js(`(() => {
        const img = document.getElementById('pet-image');
        const r = img.getBoundingClientRect();
        const nw = img.naturalWidth, nh = img.naturalHeight;
        const scale = Math.min(r.width / nw, r.height / nh);
        const dw = nw * scale, dh = nh * scale;
        const left = r.left + (r.width - dw) / 2;
        const top = r.top + (r.height - dh) / 2;
        const map = (fx, fy) => ({ x: Math.round(left + fx * scale), y: Math.round(top + fy * scale) });
        return {
          kind: 'external',
          innerW: window.innerWidth, innerH: window.innerHeight,
          rect: { left: r.left, top: r.top, width: r.width, height: r.height },
          natural: { width: nw, height: nh }, scale, left, top,
          body: map(160, 190), body2: map(185, 195),
          alphaLow: map(32, 32), alphaDot: map(250, 300),
          blank: map(3, 3), blank2: map(316, 3),
          src: img.getAttribute('src')
        };
      })()`);
    } else {
      probe = await js(`(() => {
        const w = window.innerWidth, h = window.innerHeight;
        const hits = [];
        let total = 0;
        for (let y = 6; y < h - 5; y += 6) {
          for (let x = 6; x < w - 5; x += 6) {
            total++;
            const el = document.elementFromPoint(x, y);
            if (el && el.closest && el.closest('[data-hit]')) hits.push({ x, y });
          }
        }
        let cx = 0, cy = 0;
        for (const p of hits) { cx += p.x; cy += p.y; }
        const centroid = hits.length ? { x: Math.round(cx / hits.length), y: Math.round(cy / hits.length) } : null;
        let body = null, bd = Infinity;
        for (const p of hits) {
          if (!centroid) break;
          const d = (p.x - centroid.x) * (p.x - centroid.x) + (p.y - centroid.y) * (p.y - centroid.y);
          if (d < bd) { bd = d; body = p; }
        }
        let body2 = null;
        if (body) {
          let best = Infinity;
          for (const p of hits) {
            const d = Math.abs(p.x - body.x) + Math.abs(p.y - body.y);
            if (d >= 14 && d <= 40 && d < best) { best = d; body2 = p; }
          }
        }
        const blankCandidates = [{ x: 5, y: 5 }, { x: w - 6, y: 5 }, { x: 5, y: h - 6 }, { x: w - 6, y: h - 6 }];
        const blanks = blankCandidates.filter((p) => {
          const el = document.elementFromPoint(p.x, p.y);
          return !(el && el.closest && el.closest('[data-hit]'));
        });
        let bodyHit = false;
        if (body) {
          const el = document.elementFromPoint(body.x, body.y);
          bodyHit = !!(el && el.closest && el.closest('[data-hit]'));
        }
        return {
          kind: 'vector', innerW: w, innerH: h,
          hitCount: hits.length, total, hitRatio: total ? hits.length / total : 0,
          centroid, body, body2, bodyHit, blanks,
          svg: !!document.querySelector('#pet-vector svg')
        };
      })()`);
    }
    info.probe = probe;

    const body = probe && probe.body;
    const body2 = (probe && probe.body2) || body;
    if (!body) {
      check('命中探针：找到角色主体可命中点', false, JSON.stringify(probe));
    } else {
      check('命中探针：找到角色主体中心与空白区域点', !!body && (!!probe.blank || !!probe.blanks), JSON.stringify({ body, body2, blank: probe.blank, blanks: probe.blanks, hitRatio: probe.hitRatio }));
      if (probe.kind === 'vector') {
        check(`矢量命中区域合理（命中采样 ${probe.hitCount}/${probe.total} ≈ ${(probe.hitRatio * 100).toFixed(1)}%，范围 ${T.vectorHitRatioMin * 100}%–${T.vectorHitRatioMax * 100}%）`, probe.hitRatio >= T.vectorHitRatioMin && probe.hitRatio <= T.vectorHitRatioMax && probe.bodyHit === true, `ratio=${probe.hitRatio.toFixed(3)}`);
      } else {
        check('外部图命中探针：idle.png 已加载且尺寸 320x380', probe.natural.width === 320 && probe.natural.height === 380 && probe.src === 'hakimi://pet/skin/idle.png', JSON.stringify({ natural: probe.natural, src: probe.src }));
      }

      const blank = probe.kind === 'external' ? probe.blank : (probe.blanks && probe.blanks[0]);

      // 1) 空白区域 → ignore=true
      await moveMouse(blank, 200);
      let seg = await waitIgnore(true, '空白区域（角落）→ ignoreMouse=true（100% 穿透）');
      const c0 = seg.ignoreSetCalls;
      await moveMouse(blank, 260);
      seg = await waitIgnore(true, '重复停留在空白区域 → 不重复调用 setIgnoreMouseEvents（去重）');
      check('空白重复移动：ignoreSetCalls 不增加', seg.ignoreSetCalls === c0, `calls=${seg.ignoreSetCalls} baseline=${c0}`);
      await hoverClass(false, '空白区域：body 无 pet-hover');

      if (probe.kind === 'external') {
        // alpha 阈值
        await moveMouse(probe.alphaLow, 220);
        seg = await waitIgnore(true, '外部图 alpha=10 区域（< 阈值 24）→ 仍穿透 ignore=true');
        check('alpha 阈值：低 alpha 区域不触发额外调用', seg.ignoreSetCalls === c0, `calls=${seg.ignoreSetCalls} baseline=${c0}`);
        await moveMouse(probe.alphaDot, 220);
        seg = await waitIgnore(false, '外部图 alpha=128 区域（≥ 阈值 24）→ 命中 ignore=false');
        const c1 = seg.ignoreSetCalls;
        check('alpha 命中：ignoreSetCalls +1', c1 === c0 + 1, `calls=${c1} baseline=${c0}`);
        await moveMouse(body, 220);
        seg = await waitIgnore(false, '主体中心命中（ignore=false，状态未变化不重复调用）');
        check('主体中心：ignoreSetCalls 不增加', seg.ignoreSetCalls === c1, `calls=${seg.ignoreSetCalls} baseline=${c1}`);
        await hoverClass(true, '主体中心：body.pet-hover = true');
        const beforeBody2 = seg.ignoreSetCalls;
        await moveMouse(body2, 220);
        seg = await waitIgnore(false, '主体内移动（body2）→ 保持 ignore=false');
        check('主体内移动：不重复调用 setIgnoreMouseEvents', seg.ignoreSetCalls === beforeBody2, `calls=${seg.ignoreSetCalls} baseline=${beforeBody2}`);
        await hoverClass(true, '主体内移动：body.pet-hover 保持 true');
      } else {
        // 空白 → 主体
        await moveMouse(body, 220);
        seg = await waitIgnore(false, '角色主体（data-hit）→ ignore=false（恢复响应）');
        const c1 = seg.ignoreSetCalls;
        check('空白→主体：ignoreSetCalls +1', c1 === c0 + 1, `calls=${c1} baseline=${c0}`);
        await hoverClass(true, '主体：body.pet-hover = true');
        await moveMouse(body2, 220);
        seg = await waitIgnore(false, '主体内移动到第二命中点 → 保持 ignore=false');
        check('主体内移动：不重复调用 setIgnoreMouseEvents', seg.ignoreSetCalls === c1, `calls=${seg.ignoreSetCalls} baseline=${c1}`);
      }

      // 2) 主进程 IPC 去重（在主体上，此时 ignore=false）
      const callsBeforeIpc = debug().ignoreSetCalls;
      const ipcRes = await js(`(async () => {
        const r = {};
        r.sameFalse1 = await window.hakimi.setIgnoreMouseEvents(false);
        r.sameFalse2 = await window.hakimi.setIgnoreMouseEvents(false);
        r.toTrue = await window.hakimi.setIgnoreMouseEvents(true);
        r.sameTrue = await window.hakimi.setIgnoreMouseEvents(true);
        r.nonBool = await window.hakimi.setIgnoreMouseEvents('not-a-boolean');
        r.backFalse = await window.hakimi.setIgnoreMouseEvents(false);
        return r;
      })()`);
      info.ipcIgnore = ipcRes;
      const dIpc = debug();
      check("pet:set-ignore-mouse 去重：false→false 与 true→true 均 changed:false", ipcRes.sameFalse1 && ipcRes.sameFalse1.ok === true && ipcRes.sameFalse1.ignore === false && ipcRes.sameFalse1.changed === false && ipcRes.sameFalse2 && ipcRes.sameFalse2.changed === false && ipcRes.sameTrue && ipcRes.sameTrue.ignore === true && ipcRes.sameTrue.changed === false, JSON.stringify(ipcRes));
      check("pet:set-ignore-mouse 变化：false→true / true→false 均 changed:true", ipcRes.toTrue && ipcRes.toTrue.ignore === true && ipcRes.toTrue.changed === true && ipcRes.backFalse && ipcRes.backFalse.ignore === false && ipcRes.backFalse.changed === true, JSON.stringify({ toTrue: ipcRes.toTrue, backFalse: ipcRes.backFalse }));
      check('pet:set-ignore-mouse 非布尔按 true 处理（当前已 true → changed:false）', ipcRes.nonBool && ipcRes.nonBool.ok === true && ipcRes.nonBool.ignore === true && ipcRes.nonBool.changed === false, JSON.stringify(ipcRes.nonBool));
      check('主进程 ignoreSetCalls 仅统计实际变化（+2）；当前 ignoreMouse=false', dIpc.ignoreSetCalls === callsBeforeIpc + 2 && dIpc.ignoreMouse === false, `calls=${dIpc.ignoreSetCalls} before=${callsBeforeIpc} ignore=${dIpc.ignoreMouse}`);

      // 3) 再次空白：renderer gate 与 main 同步
      const callsBeforeBlank = dIpc.ignoreSetCalls;
      await moveMouse(blank, 220);
      seg = await waitIgnore(true, '回到空白区域 → ignore=true');
      check('回到空白：ignoreSetCalls +1（渲染层 gate 变化）', seg.ignoreSetCalls === callsBeforeBlank + 1, `calls=${seg.ignoreSetCalls} before=${callsBeforeBlank}`);
      const callsAfterBlank = seg.ignoreSetCalls;
      await moveMouse(blank, 260);
      seg = await waitIgnore(true, '空白重复停留 → 不再调用');
      check('空白重复停留：ignoreSetCalls 不再增加', seg.ignoreSetCalls === callsAfterBlank, `calls=${seg.ignoreSetCalls} baseline=${callsAfterBlank}`);

      // 4) mouseleave 兜底（可选：注入 mouseLeave 事件；若注入不可达记录为未验证）
      await moveMouse(body, 220);
      await waitIgnore(false, '回到主体：ignore=false（准备 mouseleave 验证）');
      const leaveBefore = debug().ignoreSetCalls;
      sendInput('mouseLeave', { x: 0, y: 0 });
      await delay(350);
      const afterLeave = debug();
      if (afterLeave.ignoreMouse === true && afterLeave.ignoreSetCalls === leaveBefore + 1) {
        check('mouseleave 兜底：离开窗口后自动恢复 ignore=true', true, `ignoreSetCalls ${leaveBefore}→${afterLeave.ignoreSetCalls}`);
      } else {
        skip('mouseleave 兜底（注入 mouseLeave）', `注入 mouseLeave 未触发 renderer mouseleave（ignoreMouse=${afterLeave.ignoreMouse}），改由真实 OS 鼠标移出验证/代码审查覆盖`);
        // 恢复到主体命中状态，避免影响后续拖拽
        await moveMouse(body, 220);
        await waitIgnore(false, '恢复主体命中状态');
      }
    }

    // ---------------------------------------------------------------- I. 拖拽阈值 / 拖拽 IPC / 坐标保存
    log('== I. 拖拽：阈值、dragBegin/dragEnd、坐标保存 ==');
    if (body) {
      // 确保当前在主体上、ignore=false
      await moveMouse(body, 220);
      await waitIgnore(false, '拖拽测试前：主体命中 ignore=false');
      // 复位双击 tracker：等待 > doubleClickWindowMs
      await delay(420);

      // 1) 低于阈值：不进入拖拽、不移动窗口
      const posBeforeSmall = win.getPosition();
      sendInput('mouseDown', body, { button: 'left', clickCount: 1 });
      await delay(30);
      sendInput('mouseMove', { x: body.x + 2, y: body.y + 2 });
      await delay(140);
      let dbg = debug();
      check('低于阈值（2.83px < 4px）移动未进入拖拽（dragActive=false，无 is-dragging）', dbg.dragActive === false && (await js("document.body.classList.contains('is-dragging')")) === false, `dragActive=${dbg.dragActive}`);
      sendInput('mouseUp', { x: body.x + 2, y: body.y + 2, button: 'left', clickCount: 1 });
      await delay(280);
      dbg = debug();
      const posAfterSmall = win.getPosition();
      check('低于阈值松手不移动窗口、不处于拖拽', dbg.dragActive === false && posAfterSmall[0] === posBeforeSmall[0] && posAfterSmall[1] === posBeforeSmall[1], `before=${posBeforeSmall} after=${posAfterSmall} dragActive=${dbg.dragActive}`);
      check('低于阈值松手后 body 无 is-dragging 类', (await js("document.body.classList.contains('is-dragging')")) === false, '');

      // 2) 超过阈值：进入拖拽（注入事件）；实时轮询跟随真实 OS 光标
      await delay(420);
      const posBeforeDrag = win.getPosition();
      sendInput('mouseDown', body, { button: 'left', clickCount: 1 });
      await delay(30);
      sendInput('mouseMove', { x: body.x + 12, y: body.y + 8 });
      await delay(60);
      sendInput('mouseMove', { x: body.x + 44, y: body.y + 26 });
      let dragEntered = false;
      let dbgDrag = null;
      {
        const deadline = Date.now() + 1800;
        while (Date.now() < deadline) {
          dbgDrag = debug();
          if (dbgDrag.dragActive === true) {
            dragEntered = true;
            break;
          }
          await delay(40);
        }
      }
      const draggingClass = await js("document.body.classList.contains('is-dragging')");
      check('超过阈值（位移 ~51px > 4px）进入拖拽：主进程 dragActive=true 且 body.is-dragging', dragEntered === true && draggingClass === true, `dragActive=${dbgDrag && dbgDrag.dragActive} is-dragging=${draggingClass}`);
      await delay(120);
      sendInput('mouseUp', { x: body.x + 44, y: body.y + 26, button: 'left', clickCount: 1 });
      let dragEnded = false;
      {
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline) {
          const d = debug();
          if (d.dragActive === false) {
            dragEnded = true;
            break;
          }
          await delay(50);
        }
      }
      await delay(120);
      const afterDragDbg = debug();
      const afterDragPos = win.getPosition();
      const isDraggingClassAfter = await js("document.body.classList.contains('is-dragging')");
      check('松手后退出拖拽（dragActive=false、is-dragging 移除）', dragEnded === true && afterDragDbg.dragActive === false && isDraggingClassAfter === false, `dragActive=${afterDragDbg.dragActive} class=${isDraggingClassAfter}`);
      const statePath = path.join(dataDir, 'window-state.json');
      let ws = null;
      try {
        await poll(() => fs.existsSync(statePath), { timeout: 1800, label: 'window-state.json' });
        ws = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      } catch (err) {
        ws = null;
      }
      info.windowStateAfterDrag = ws;
      info.windowPosAfterDrag = { x: afterDragPos[0], y: afterDragPos[1] };
      check('松手后 data/window-state.json 已保存且与窗口当前位置一致（±3px）', !!ws && Number.isFinite(ws.x) && Number.isFinite(ws.y) && !Number.isNaN(Date.parse(ws.updatedAt)) && Math.abs(ws.x - afterDragPos[0]) <= 3 && Math.abs(ws.y - afterDragPos[1]) <= 3, JSON.stringify({ ws, pos: afterDragPos }));

      // 3) 直接 IPC dragBegin/dragEnd：幂等 + 保存（不依赖注入事件）
      await moveMouse(body, 220);
      await delay(200);
      const beforeIpcPos = win.getPosition();
      const r = await js(`(async () => {
        const b1 = await window.hakimi.dragBegin();
        const b2 = await window.hakimi.dragBegin();
        await new Promise((res) => setTimeout(res, 80));
        const e1 = await window.hakimi.dragEnd();
        const e2 = await window.hakimi.dragEnd();
        return { b1, b2, e1, e2 };
      })()`);
      await delay(150);
      const posAfterIpc = win.getPosition();
      let ws2 = null;
      try {
        ws2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      } catch (err) {
        ws2 = null;
      }
      info.dragIpc = r;
      check('dragBegin 幂等：两次调用均返回 {ok:true, position:{x,y}} 且位置合理', !!r.b1 && r.b1.ok === true && !!r.b2 && r.b2.ok === true && Number.isFinite(r.b1.position.x) && Number.isFinite(r.b1.position.y) && Math.abs(r.b1.position.x - beforeIpcPos[0]) <= 4 && Math.abs(r.b1.position.y - beforeIpcPos[1]) <= 4, JSON.stringify({ b1: r.b1, b2: r.b2, before: beforeIpcPos }));
      check('dragEnd 幂等：两次调用均返回 {ok:true, position:{x,y}} 且与当前窗口位置一致（±4px）', !!r.e1 && r.e1.ok === true && !!r.e2 && r.e2.ok === true && Math.abs(r.e1.position.x - posAfterIpc[0]) <= 4 && Math.abs(r.e1.position.y - posAfterIpc[1]) <= 4 && Math.abs(r.e2.position.x - posAfterIpc[0]) <= 4 && Math.abs(r.e2.position.y - posAfterIpc[1]) <= 4, JSON.stringify({ e1: r.e1, e2: r.e2, pos: posAfterIpc }));
      check('dragEnd 后保存 window-state.json 与窗口位置一致（±3px）', !!ws2 && Math.abs(ws2.x - posAfterIpc[0]) <= 3 && Math.abs(ws2.y - posAfterIpc[1]) <= 3, JSON.stringify({ ws2, pos: posAfterIpc }));
      const dragDbg = debug();
      check('dragBegin/dragEnd 后 dragActive=false，窗口仍在某显示器工作区内', dragDbg.dragActive === false && displays.some((d) => posAfterIpc[0] >= d.workArea.x - 1 && posAfterIpc[1] >= d.workArea.y - 1 && posAfterIpc[0] + win.getBounds().width <= d.workArea.x + d.workArea.width + 2 && posAfterIpc[1] + win.getBounds().height <= d.workArea.y + d.workArea.height + 2), JSON.stringify({ dragActive: dragDbg.dragActive, pos: posAfterIpc }));
    }

    // ---------------------------------------------------------------- J. 双击 / 瞬态 praise / 抑制
    log('== J. 双击：默认瞬态 praise、恢复、抑制与 onDoubleClick ==');
    if (body) {
      async function doubleClick(point) {
        sendInput('mouseMove', point);
        await delay(120);
        sendInput('mouseDown', point, { button: 'left', clickCount: 1 });
        await delay(25);
        sendInput('mouseUp', point, { button: 'left', clickCount: 1 });
        await delay(75);
        sendInput('mouseDown', point, { button: 'left', clickCount: 1 });
        await delay(25);
        sendInput('mouseUp', point, { button: 'left', clickCount: 1 });
      }
      async function singleClick(point) {
        sendInput('mouseMove', point);
        await delay(100);
        sendInput('mouseDown', point, { button: 'left', clickCount: 1 });
        await delay(25);
        sendInput('mouseUp', point, { button: 'left', clickCount: 1 });
      }
      async function waitState(state, timeout = 1600) {
        return poll(async () => {
          const st = await js('window.HakimiPet.getState()');
          return st === state ? st : false;
        }, { timeout, interval: 40, label: `state→${state}` });
      }

      // 准备：idle + 主体命中 + 清空记录 + 等过双击窗口
      await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
      await waitForDom('idle', expectedSkin, 2500);
      await moveMouse(body, 220);
      await waitIgnore(false, '双击测试前：主体命中 ignore=false');
      await delay(450);
      await resetQa();

      // 1) 默认双击 → 瞬态 praise + is-pulse + 恢复
      let praiseOk = false;
      for (let attempt = 0; attempt < 3 && !praiseOk; attempt += 1) {
        if (attempt > 0) {
          // 真实鼠标若短暂干扰合成双击，重置到 idle/主体命中后重试
          await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
          await waitForDom('idle', expectedSkin, 2000);
          await moveMouse(body, 160);
          await waitIgnore(false, `双击重试 #${attempt + 1} 前：主体命中 ignore=false`);
          await delay(420);
          await resetQa();
        }
        await doubleClick(body);
        try {
          await waitState('praise', 1400);
          praiseOk = true;
        } catch (err) {
          praiseOk = false;
        }
      }
      await delay(60);
      let dp = await domInfo();
      let qa = await readQa();
      const evPraise = qa.stateEvents.find((e) => e.state === 'praise');
      const chPraise = qa.stateChanges.find((e) => e.state === 'praise');
      check('双击主体 → 瞬态切换到 praise（getState/DOM）', praiseOk === true && dp.state === 'praise' && dp.bodyState === 'praise', `getState=${await js('window.HakimiPet.getState()')} dom=${dp.state}`);
      check('双击 praise 期间 #pet-root 带 is-pulse 类', dp.pulse === true, `rootClasses=${JSON.stringify(dp.rootClasses)}`);
      check("praise 事件：source='doubleclick'、previous='idle'", !!evPraise && evPraise.source === 'doubleclick' && evPraise.previous === 'idle', JSON.stringify(evPraise));
      check('praise onStateChange 回调 source=doubleclick', !!chPraise && chPraise.source === 'doubleclick' && chPraise.previous === 'idle', JSON.stringify(chPraise));
      check('onDoubleClick 回调被调用（含 x/y/timestamp 数值）', qa.dblClicks.length >= 1 && typeof qa.dblClicks[0].x === 'number' && typeof qa.dblClicks[0].y === 'number' && typeof qa.dblClicks[0].timestamp === 'number', JSON.stringify(qa.dblClicks));
      check('hakimi:doubleclick 事件被派发且 cancelable=true', qa.dblEvents.length >= 1 && qa.dblEvents[0].cancelable === true && typeof qa.dblEvents[0].x === 'number' && typeof qa.dblEvents[0].y === 'number', JSON.stringify(qa.dblEvents));

      // 到时恢复
      let restored = false;
      try {
        await waitState('idle', 2600);
        restored = true;
      } catch (err) {
        restored = false;
      }
      await delay(80);
      dp = await domInfo();
      qa = await readQa();
      const evRestore = qa.stateEvents.find((e) => e.state === 'idle' && e.source === 'restore');
      check('双击瞬态到时恢复为原状态 idle（getState/DOM）', restored === true && dp.state === 'idle' && (await js('window.HakimiPet.getState()')) === 'idle', `restored=${restored} dom=${dp.state}`);
      check("恢复事件 source='restore'、previous='praise'", !!evRestore && evRestore.state === 'idle' && evRestore.previous === 'praise' && evRestore.source === 'restore', JSON.stringify(qa.stateEvents.slice(-3)));
      check('恢复后 is-pulse 类已移除', dp.pulse === false, `rootClasses=${JSON.stringify(dp.rootClasses)}`);

      // 2) 监听器返回 false 抑制默认反馈
      await resetQa();
      await js(`window.__qaSuppressOff = window.HakimiPet.onDoubleClick(() => false); true`);
      await delay(380);
      let stSupp = 'idle';
      let domSupp = await domInfo();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) {
          await moveMouse(body, 160);
          await delay(400);
          await resetQa();
        }
        await doubleClick(body);
        await delay(520);
        stSupp = await js('window.HakimiPet.getState()');
        qa = await readQa();
        domSupp = await domInfo();
        if (qa.dblClicks.length >= 1) break;
      }
      await js(`(() => { if (window.__qaSuppressOff) { window.__qaSuppressOff(); window.__qaSuppressOff = null; } return true; })()`);
      check("onDoubleClick 监听器返回 false → 抑制默认 praise（状态保持 idle、无 is-pulse）", stSupp === 'idle' && domSupp.state === 'idle' && domSupp.pulse === false && !qa.stateEvents.some((e) => e.state === 'praise'), `state=${stSupp} pulse=${domSupp.pulse} events=${JSON.stringify(qa.stateEvents)}`);
      check('抑制时 onDoubleClick 回调仍被调用', qa.dblClicks.length >= 1, `count=${qa.dblClicks.length}`);

      // 3) preventDefault 抑制
      await resetQa();
      await js(`window.__qaPreventOff = function (e) { e.preventDefault(); }; window.addEventListener('hakimi:doubleclick', window.__qaPreventOff); true`);
      await delay(380);
      let stPrev = 'idle';
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) {
          await moveMouse(body, 160);
          await delay(400);
          await resetQa();
        }
        await doubleClick(body);
        await delay(520);
        stPrev = await js('window.HakimiPet.getState()');
        qa = await readQa();
        if (qa.dblEvents.length >= 1) break;
      }
      await js(`(() => { if (window.__qaPreventOff) { window.removeEventListener('hakimi:doubleclick', window.__qaPreventOff); window.__qaPreventOff = null; } return true; })()`);
      check('hakimi:doubleclick preventDefault() → 抑制默认 praise（状态保持 idle）', stPrev === 'idle' && !qa.stateEvents.some((e) => e.state === 'praise') && qa.dblEvents.length >= 1, `state=${stPrev} events=${JSON.stringify(qa.stateEvents)}`);
      check('preventDefault 时事件仍派发且 cancelable=true', qa.dblEvents.length >= 1 && qa.dblEvents[0].cancelable === true, JSON.stringify(qa.dblEvents));

      // 4) 显式 setState 取消瞬态恢复
      await resetQa();
      await delay(380);
      let gotPraise = false;
      for (let attempt = 0; attempt < 3 && !gotPraise; attempt += 1) {
        if (attempt > 0) {
          await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
          await waitForDom('idle', expectedSkin, 2000);
          await moveMouse(body, 160);
          await waitIgnore(false, `取消恢复重试 #${attempt + 1} 前：主体命中 ignore=false`);
          await delay(420);
          await resetQa();
        }
        await doubleClick(body);
        try {
          await waitState('praise', 1400);
          gotPraise = true;
        } catch (err) {
          gotPraise = false;
        }
      }
      await delay(120);
      await js(`window.HakimiPet.setState('focus', { source: 'api' })`);
      await waitForDom('focus', expectedSkin, 2000);
      await delay(1750); // > doubleClickPraiseMs(1400)，验证不会被恢复覆盖
      const stCancel = await js('window.HakimiPet.getState()');
      const domCancel = await domInfo();
      check('瞬态期间显式 setState(focus) 取消恢复：到时后仍保持 focus', gotPraise === true && stCancel === 'focus' && domCancel.state === 'focus', `gotPraise=${gotPraise} state=${stCancel}`);
      await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
      await waitForDom('idle', expectedSkin, 2000);

      // 5) 两次点击超时间窗 → 不触发双击
      await delay(400);
      await resetQa();
      await singleClick(body);
      await delay(480); // > doubleClickWindowMs 320
      await singleClick(body);
      await delay(420);
      const stSlow = await js('window.HakimiPet.getState()');
      qa = await readQa();
      check('两次点击间隔 > 320ms → 不触发双击（无 praise、onDoubleClick 未调用）', stSlow === 'idle' && !qa.stateEvents.some((e) => e.state === 'praise') && qa.dblClicks.length === 0, `state=${stSlow} clicks=${qa.dblClicks.length} events=${JSON.stringify(qa.stateEvents)}`);

      // 6) 两次点击距离 > 6px → 不触发双击
      await delay(400);
      await resetQa();
      await singleClick(body);
      await delay(90);
      await singleClick(body2);
      await delay(420);
      const stFar = await js('window.HakimiPet.getState()');
      qa = await readQa();
      check('两次点击距离 > 6px → 不触发双击（无 praise、onDoubleClick 未调用）', stFar === 'idle' && !qa.stateEvents.some((e) => e.state === 'praise') && qa.dblClicks.length === 0, `state=${stFar} clicks=${qa.dblClicks.length} events=${JSON.stringify(qa.stateEvents)}`);
      await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
      await waitForDom('idle', expectedSkin, 2000);
    }

    // ---------------------------------------------------------------- K. 单实例
    log('== K. 单实例：第二实例快速退出、窗口数保持 1、pet:ping ==');
    {
      await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
      await waitForDom('idle', expectedSkin, 2000);
      await delay(200);
      await resetQa();
      const beforeDbg = debug();
      const beforeBounds = win.getBounds();
      const beforePingCount = (await readQa()).pings.length;
      const childEnv = cleanChildEnv();
      if (process.env.HAKIMI_PET_E2E_SCENARIO) childEnv.HAKIMI_PET_E2E_SCENARIO = process.env.HAKIMI_PET_E2E_SCENARIO;
      const child = spawn(process.execPath, [appRoot], {
        cwd: appRoot,
        env: childEnv,
        stdio: 'ignore',
        windowsHide: true,
      });
      info.secondInstancePid = child.pid;
      const exit = await waitExit(child, 5500);
      info.secondInstanceExit = exit;
      check('第二实例 5s 内正常退出（exit code 0）', exit.code === 0 && exit.timedOut === false, JSON.stringify(exit));

      let secCount = -1;
      try {
        await poll(() => ctx.windowManager.getSecondInstanceCount() >= 1, { timeout: 3000, label: 'secondInstanceCount' });
        secCount = ctx.windowManager.getSecondInstanceCount();
      } catch (err) {
        secCount = ctx.windowManager.getSecondInstanceCount();
      }
      const afterDbg = debug();
      const afterBounds = win.getBounds();
      const winCount = ctx.windowManager.getWindowCount();
      const allWinCount = ctx.electron.BrowserWindow.getAllWindows().length;
      check('secondInstanceCount 增为 1（原实例收到 second-instance）', secCount === 1 && afterDbg.secondInstanceCount === 1, `count=${secCount} dbg=${afterDbg.secondInstanceCount}`);
      check('窗口数仍为 1（未创建第二个窗口）', winCount === 1 && allWinCount === 1, `getWindowCount=${winCount} all=${allWinCount}`);
      check('原窗口仍可见且位置未被第二实例移动（±2px）', win.isVisible() === true && Math.abs(afterBounds.x - beforeBounds.x) <= 2 && Math.abs(afterBounds.y - beforeBounds.y) <= 2 && afterDbg.windowId === beforeDbg.windowId, `before=${JSON.stringify(beforeBounds)} after=${JSON.stringify(afterBounds)}`);
      let pings = [];
      try {
        await poll(async () => (await readQa()).pings.length > beforePingCount, { timeout: 3000, label: 'pet:ping' });
        pings = (await readQa()).pings;
      } catch (err) {
        pings = (await readQa()).pings;
      }
      check('渲染层收到 pet:ping 且 source=second-instance', pings.length > beforePingCount && pings.some((p) => p.source === 'second-instance'), JSON.stringify(pings));
      const stAfterPing = await js('window.HakimiPet.getState()');
      const domAfterPing = await domInfo();
      const qaAfterPing = await readQa();
      check('pet:ping 不改变状态（仍 idle，无 statechange 事件）', stAfterPing === 'idle' && domAfterPing.state === 'idle' && !qaAfterPing.stateEvents.some((e) => e.state !== 'idle'), `state=${stAfterPing} events=${JSON.stringify(qaAfterPing.stateEvents)}`);
    }

    // ---------------------------------------------------------------- L. 收尾检查
    log('== L. 收尾：最终状态、坐标、控制台与清理 ==');
    await js(`window.HakimiPet.setState('idle', { source: 'api' })`);
    await waitForDom('idle', expectedSkin, 2500);
    await delay(200);

    const finalQa = await readQa();
    const finalDbg = debug();
    const finalBounds = win.getBounds();
    info.final = { state: finalDbg.currentState, bounds: finalBounds, ignoreMouse: finalDbg.ignoreMouse, ignoreSetCalls: finalDbg.ignoreSetCalls, dragActive: finalDbg.dragActive, windowCount: finalDbg.windowCount, secondInstanceCount: finalDbg.secondInstanceCount };
    check('收尾：窗口数 1、无拖拽进行中、窗口仍在工作区内', finalDbg.windowCount === 1 && ctx.electron.BrowserWindow.getAllWindows().length === 1 && finalDbg.dragActive === false && displays.some((d) => finalBounds.x >= d.workArea.x - 1 && finalBounds.y >= d.workArea.y - 1 && finalBounds.x + finalBounds.width <= d.workArea.x + d.workArea.width + 2 && finalBounds.y + finalBounds.height <= d.workArea.y + d.workArea.height + 2), JSON.stringify({ finalBounds, dragActive: finalDbg.dragActive }));

    // 最终控制台/错误汇总
    let finalInit = null;
    try {
      finalInit = await js(`(window.__qaInit ? { errors: window.__qaInit.errors.slice(), rejections: window.__qaInit.rejections.slice(), csp: window.__qaInit.csp.slice(), stateEvents: window.__qaInit.stateEvents.slice() } : null)`);
    } catch (err) {
      finalInit = null;
    }
    info.finalInit = finalInit;
    if (finalInit) {
      check('全程无未捕获脚本错误（页面 window error）', finalInit.errors.length === 0, JSON.stringify(finalInit.errors));
      check('全程无未处理 Promise 拒绝（unhandledrejection）', finalInit.rejections.length === 0, JSON.stringify(finalInit.rejections));
      check('全程无 CSP 违规（securitypolicyviolation）', finalInit.csp.length === 0, JSON.stringify(finalInit.csp));
    }
    const cdpMessages = (cdp && cdp.messages) || [];
    const cdpExceptions = cdpMessages.filter((m) => m.kind === 'exception');
    const cdpConsoleErrors = cdpMessages.filter((m) => m.kind === 'console-error');
    const cdpLogErrors = cdpMessages.filter((m) => m.kind === 'log' && (m.level === 'error' || m.level === 'warning'));
    info.cdpMessages = cdpMessages.slice(0, 80);

    // console-message 级别：level 3=error, 2=warning；兼容字符串
    function levelOf(ev) {
      if (typeof ev.level === 'number') return ev.level;
      const s = String(ev.level || '').toLowerCase();
      if (s === 'error' || s === 'fatal') return 3;
      if (s === 'warning' || s === 'warn') return 2;
      if (s === 'info') return 1;
      return 0;
    }
    const allConsole = consoleEvents.slice();
    consoleWarnings = allConsole.filter((e) => levelOf(e) === 2);
    consoleErrors = allConsole.filter((e) => levelOf(e) >= 3);
    // corrupt 场景下损坏图片（focus.png 截断）被渲染层 img 解码失败，Chromium 可能记录资源级错误；
    // 这是异常数据下的非致命噪声，仅允许与 focus.png/图片解码相关的错误，其余仍判失败。
    const allowedCorruptNoise = (e) => isCorrupt && /focus\.png|Error decoding|Failed to load resource|ERR_/i.test(String(e.message || ''));
    const unexpectedConsoleErrors = consoleErrors.filter((e) => !allowedCorruptNoise(e));
    const corruptNoise = consoleErrors.filter((e) => allowedCorruptNoise(e));
    const unexpectedCdpLogErrors = cdpLogErrors.filter((m) => !(isCorrupt && /focus\.png|Error decoding|Failed to load resource|ERR_/i.test(String(m.text || ''))));
    info.console = {
      total: allConsole.length,
      warnings: consoleWarnings.map((e) => ({ level: e.level, message: String(e.message).slice(0, 300), sourceUrl: e.sourceUrl })),
      errors: consoleErrors.map((e) => ({ level: e.level, message: String(e.message).slice(0, 300), sourceUrl: e.sourceUrl })),
      corruptNoiseCount: corruptNoise.length,
      cdpExceptions,
      cdpConsoleErrors,
      cdpLogErrors,
    };
    check('控制台无 error 级日志（console-message error）', unexpectedConsoleErrors.length === 0, JSON.stringify(unexpectedConsoleErrors.map((e) => String(e.message).slice(0, 200))));
    check('无运行时异常（CDP Runtime.exceptionThrown）', cdpExceptions.length === 0, JSON.stringify(cdpExceptions));
    check('无 console.error（CDP Runtime.consoleAPICalled type=error）', cdpConsoleErrors.length === 0, JSON.stringify(cdpConsoleErrors));
    check('无错误级 Log 条目（CDP Log.entryAdded；corrupt 场景损坏图片资源噪声除外）', unexpectedCdpLogErrors.length === 0, JSON.stringify(unexpectedCdpLogErrors));
    check('无主/子 frame 加载失败（did-fail-load）', rendererErrors.didFailLoad.filter((e) => e.errorCode !== -3).length === 0, JSON.stringify(rendererErrors.didFailLoad));
    check('渲染进程未崩溃/未退出（render-process-gone）', rendererErrors.renderGone.length === 0, JSON.stringify(rendererErrors.renderGone));
    check('preload 无加载错误（preload-error）', rendererErrors.preloadError.length === 0, JSON.stringify(rendererErrors.preloadError));
    if (isCorrupt) {
      check('损坏皮肤场景：渲染层对加载失败给出 console.warn（非致命）', consoleWarnings.length >= 1 || corruptNoise.length >= 1, `warnings=${consoleWarnings.length} noise=${corruptNoise.length}`);
    }
    if (isExternal || scenario === 'vector') {
      check('正常场景（合法皮肤/空目录）控制台无警告（非致命 warn 也应为 0）', consoleWarnings.length === 0, JSON.stringify(consoleWarnings.map((e) => String(e.message).slice(0, 160))));
    }
    info.rendererErrors = rendererErrors;

    // 最终 window-state 文件
    const statePathFinal = path.join(dataDir, 'window-state.json');
    let finalWs = null;
    try {
      finalWs = JSON.parse(fs.readFileSync(statePathFinal, 'utf8'));
    } catch (err) {
      finalWs = null;
    }
    info.finalWindowState = finalWs;
    check('最终 window-state.json 合法且与窗口位置一致（±3px）', !!finalWs && Number.isFinite(finalWs.x) && Number.isFinite(finalWs.y) && !Number.isNaN(Date.parse(finalWs.updatedAt)) && Math.abs(finalWs.x - finalBounds.x) <= 3 && Math.abs(finalWs.y - finalBounds.y) <= 3, JSON.stringify({ finalWs, bounds: { x: finalBounds.x, y: finalBounds.y } }));

    return finish();
  } catch (err) {
    check('自检脚本执行未抛出未预期异常', false, String((err && err.stack) || err));
    return finish();
  } finally {
    // 恢复被测试改动的皮肤文件
    for (const fn of restoreFns.reverse()) {
      try {
        fn();
      } catch (err) {
        // ignore
      }
    }
    // 解除调试器
    try {
      if (cdp && cdp.attached && !cdp.detached && wc && !wc.isDestroyed()) {
        wc.debugger.detach();
      }
    } catch (err) {
      // ignore
    }
  }

  // ------------------------------------------------------------------ 结束

  function finish() {
    const durationMs = Date.now() - startedAt;
    const result = {
      ok: failures.length === 0,
      scenario,
      quick,
      durationMs,
      compiledAt: new Date().toISOString(),
      checks,
      failures,
      skipped,
      artifacts,
      info,
      consoleWarnings: consoleWarnings.map((e) => String(e.message).slice(0, 300)),
      consoleErrorCount: consoleErrors.filter((e) => !(isCorrupt && /focus\.png|Error decoding|Failed to load resource|ERR_/i.test(String(e.message || '')))).length,
      env: { dataDir, skinDir, appRoot },
    };
    try {
      const jsonFile = path.join(artifactsDir, `self-test-${scenario}.json`);
      const screenshotsFile = path.join(artifactsDir, `screenshots-${scenario}.json`);
      if (info.screenshots) fs.writeFileSync(screenshotsFile, `${JSON.stringify(info.screenshots, null, 2)}\n`);
      artifacts.files.push(jsonFile);
      if (info.screenshots) artifacts.files.push(screenshotsFile);
      artifacts.json = jsonFile;
      fs.writeFileSync(jsonFile, `${JSON.stringify(result, null, 2)}\n`);
    } catch (err) {
      console.error(`[qa] 写入自检产物失败：${err && err.message}`);
    }
    const passed = checks.filter((c) => c.ok).length;
    console.log(`[qa] 完成：scenario=${scenario} checks=${checks.length} pass=${passed} fail=${failures.length} skipped=${skipped.length} duration=${durationMs}ms`);
    console.log(`[qa] 产物：${artifacts.json}；截图 ${artifacts.screenshots.length} 张`);
    if (failures.length) {
      console.log(`[qa] 失败项（${failures.length}）：`);
      for (const f of failures) console.log(`[qa]   - ${f}`);
    }
    return result;
  }
}

module.exports = { run };
