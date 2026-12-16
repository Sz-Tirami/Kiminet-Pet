/* eslint-disable no-console */
/*
 * Hakimi 桌宠 · art 自测 / 预览截图脚本（仅开发期使用，不参与运行）
 * ------------------------------------------------------------------
 * 运行（在 hakimi-pet/ 下）：
 *   Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
 *   .\node_modules\electron\dist\electron.exe scripts\preview-art.cjs
 * 产物（test/artifacts/art/）：
 *   state-<idle|chatting|focus|praise|hiss|remind>-<transparent|dark|light>.png
 *   states-grid.png（深色拼图） / states-grid-light.png（浅色拼图）
 *   hit-test.json（elementFromPoint 命中自测：主体命中 / 装饰与空白不命中）
 *   anim-info.json（动画检查：待机呼吸时长与幅度、只用 transform/opacity、减少动效）
 *   report.json（汇总 PASS/FAIL + 透明留白/四角透明/哈希）
 * 说明：本脚本用隐藏的透明 BrowserWindow + capturePage 截图；不改动应用运行代码。
 */
'use strict';

// 清理可能干扰 Electron 的环境变量（代理警告 / 被当成 Node 运行）
['ELECTRON_RUN_AS_NODE', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY', 'ALL_PROXY', 'all_proxy'].forEach(function (k) {
  delete process.env[k];
});

if (!process.versions || !process.versions.electron) {
  console.error('[art] 必须用 Electron 运行本脚本（当前是 Node 环境）。请先移除 ELECTRON_RUN_AS_NODE，再执行 electron.exe scripts/preview-art.cjs');
  process.exit(2);
}

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, nativeImage } = require('electron');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'test', 'artifacts', 'art');
const PREVIEW = path.join(__dirname, 'preview-art.html');
const STATES = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];
const STATE_TEXT = {
  idle: ['待机 IDLE', '柔和微笑 · 轻摆尾 · 微弱星光 · 轻柔呼吸'],
  chatting: ['思考回话 CHATTING', '托腮 + 抬指 · 眼睛望上 · 思考泡泡'],
  focus: ['监督专注 FOCUS', '压眉专注 · 星光教鞭 + 小本子 · 认真刻线'],
  praise: ['开心夸夸 PRAISE', '弯弯笑眼 · 双手高举 · 爱心与星屑 · 尾巴翘起'],
  hiss: ['炸毛哈气 HISS', '猫耳压平后倾 · 竖瞳小虎牙 · 炸毛尾 · 怒气/!!'],
  remind: ['闹钟提醒 REMIND', '睁大眼 · 抱小闹钟 + 举铃 · 音符/叮铃线/!']
};
const BG = ['transparent', 'dark', 'light'];
const SCALE = 2;
const WIN_W = 320 * SCALE;
const WIN_H = 380 * SCALE;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
const artUrl = (params) => {
  const url = new URL(pathToFileURL(PREVIEW).toString());
  Object.keys(params).forEach((k) => url.searchParams.set(k, params[k]));
  return url.toString();
};

function makeWindow(w, h, opts) {
  return new BrowserWindow(Object.assign({
    width: w,
    height: h,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    useContentSize: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: false,
      devTools: false
    }
  }, opts || {}));
}

async function evalJson(win, expression) {
  const raw = await win.webContents.executeJavaScript('JSON.stringify(' + expression + ')', true);
  return JSON.parse(raw);
}

async function screenshot(win, url, file, settleMs) {
  await win.loadURL(url);
  await sleep(settleMs == null ? 280 : settleMs);
  const img = await win.capturePage();
  const png = img.toPNG();
  fs.writeFileSync(file, png);
  return { img, png };
}

// 透明 PNG 的 alpha 分析：四角透明 + 四边留白（换算回 320x380 设计坐标）
function analyzeTransparent(file) {
  const img = nativeImage.createFromPath(file);
  const size = img.getSize();
  const w = size.width, h = size.height;
  const bmp = img.toBitmap();
  let minX = w, minY = h, maxX = -1, maxY = -1, opaque = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = bmp[(y * w + x) * 4 + 3];
      if (a > 24) {
        opaque++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const scale = w / 320;
  const corners = [
    bmp[0 * 4 + 3],
    bmp[(w - 1) * 4 + 3],
    bmp[((h - 1) * w) * 4 + 3],
    bmp[((h - 1) * w + (w - 1)) * 4 + 3]
  ];
  const margins = {
    left: +(minX / scale).toFixed(1),
    top: +(minY / scale).toFixed(1),
    right: +((w - 1 - maxX) / scale).toFixed(1),
    bottom: +((h - 1 - maxY) / scale).toFixed(1)
  };
  return {
    width: w,
    height: h,
    scale: +scale.toFixed(2),
    cornersAlpha: corners,
    opaqueRatio: +(opaque / (w * h)).toFixed(3),
    marginsDesignPx: margins,
    contentBoxDesign: {
      x: +(minX / scale).toFixed(1),
      y: +(minY / scale).toFixed(1),
      right: +((maxX + 1) / scale).toFixed(1),
      bottom: +((maxY + 1) / scale).toFixed(1)
    }
  };
}

function collageHtml(mode) {
  const dark = mode === 'dark';
  const cell = 300; // 设计 px（=600 物理 px @2x）
  const gap = 22;
  const pad = 34;
  const head = 96;
  const labelH = 52;
  const cols = 3;
  const rows = 2;
  const width = pad * 2 + cols * cell + (cols - 1) * gap;
  const height = head + rows * (cell + labelH) + (rows - 1) * gap + pad;
  const cards = STATES.map(function (st) {
    const imgPath = path.join(OUT, 'state-' + st + '-dark.png');
    const imgPathLight = path.join(OUT, 'state-' + st + '-light.png');
    const src = pathToFileURL(dark ? imgPath : imgPathLight).toString();
    const t = STATE_TEXT[st];
    return (
      '<figure class="card">' +
        '<img src="' + src + '" alt="' + st + '" width="' + cell + '" height="' + Math.round((cell * 380) / 320) + '">' +
        '<figcaption><b>' + t[0] + '</b><span>' + t[1] + '</span></figcaption>' +
      '</figure>'
    );
  }).join('');
  const bg = dark
    ? 'radial-gradient(120% 90% at 50% 10%, #2b2558 0%, #161329 58%, #0c0a18 100%)'
    : 'radial-gradient(120% 90% at 50% 10%, #ffffff 0%, #f2eefc 58%, #e4def6 100%)';
  const fg = dark ? '#f4f0ff' : '#2c2554';
  const sub = dark ? '#b9b0e6' : '#6c63a0';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;width:100%;height:100%;overflow:hidden;background:' + bg + ';color:' + fg + ';font-family:"Microsoft YaHei UI","Microsoft YaHei","Segoe UI",sans-serif;}' +
    '.wrap{padding:' + (pad - 12) + 'px ' + pad + 'px ' + pad + 'px;box-sizing:border-box;}' +
    'header{height:' + (head - 10) + 'px;display:flex;align-items:flex-end;justify-content:space-between;padding-bottom:14px;}' +
    'h1{margin:0;font-size:26px;letter-spacing:1px;font-weight:700;}' +
    'h1 small{font-size:13px;font-weight:400;color:' + sub + ';margin-left:10px;letter-spacing:0;}' +
    '.meta{font-size:12px;color:' + sub + ';text-align:right;line-height:1.5;}' +
    '.grid{display:grid;grid-template-columns:repeat(' + cols + ',' + cell + 'px);gap:' + gap + 'px;}' +
    '.card{margin:0;background:' + (dark ? 'rgba(255,255,255,.055)' : 'rgba(255,255,255,.7)') + ';border:1px solid ' + (dark ? 'rgba(255,255,255,.12)' : 'rgba(108,99,160,.18)') + ';border-radius:16px;overflow:hidden;}' +
    '.card img{display:block;width:' + cell + 'px;height:' + Math.round((cell * 380) / 320) + 'px;}' +
    'figcaption{height:' + labelH + 'px;box-sizing:border-box;padding:7px 14px;display:flex;flex-direction:column;gap:2px;justify-content:center;}' +
    'figcaption b{font-size:14px;letter-spacing:1px;}' +
    'figcaption span{font-size:11px;color:' + sub + ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}' +
    '</style></head><body><div class="wrap"><header>' +
    '<h1>Hakimi 桌宠 · 6 态矢量兜底图<small>原创 Q 版娘化 Gemini 星猫</small></h1>' +
    '<div class="meta">art preview · viewBox 320×380 · ' + (dark ? '深色背景' : '浅色背景') + ' · 2× 预览<br>单态透明 PNG：state-&lt;state&gt;-transparent.png</div>' +
    '</header><div class="grid">' + cards + '</div></div></body></html>';
}

async function run() {
  fs.mkdirSync(OUT, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    electron: process.versions.electron,
    viewBox: '0 0 320 380',
    states: STATES,
    failures: [],
    checks: {},
    hitTest: {},
    anim: {},
    reducedMotion: {},
    screenshots: {},
    alpha: {},
    hashes: {},
    svgs: {}
  };
  const fail = (msg) => { report.failures.push(msg); console.log('  [FAIL] ' + msg); };

  const win = makeWindow(WIN_W, WIN_H, { title: 'Hakimi Art Preview' });
  win.on('unresponsive', () => console.warn('[art] preview window unresponsive'));

  // ---------- 1) 6 态透明 / 深色 / 浅色截图 ----------
  console.log('[1/7] 截图 6 态 × 透明/深色/浅色 ...');
  for (const st of STATES) {
    for (const bg of BG) {
      const file = path.join(OUT, 'state-' + st + '-' + bg + '.png');
      const url = artUrl({ state: st, bg: bg, scale: SCALE, still: 1 });
      if (bg === 'transparent') {
        const shot = await screenshot(win, url, file, 300);
        report.hashes['state-' + st + '-' + bg] = sha(shot.png);
        report.alpha[st] = analyzeTransparent(file);
      } else {
        const shot = await screenshot(win, url, file, 260);
        report.hashes['state-' + st + '-' + bg] = sha(shot.png);
      }
      report.svgs[st] = true;
    }
    console.log('  - ' + st + ' ok');
  }

  // ---------- 2) SVG 结构 / 互异 / 非法归一化（node 侧检查 + 浏览器侧结构检查） ----------
  console.log('[2/7] 结构 / 6 态互异 / 非法 state 归一化 ...');
  const art = require(path.join(ROOT, 'src', 'renderer', 'js', 'pet-art.js'));
  const svgById = {};
  for (const st of STATES) svgById[st] = art.render(st);
  const uniq = new Set(STATES.map((st) => svgById[st]));
  report.checks.distinctSixStates = uniq.size === 6;
  if (!report.checks.distinctSixStates) fail('6 态 SVG 不是两两不同');
  const fallback = art.render('definitely-not-a-state');
  report.checks.invalidFallsBackToIdle = /data-state="idle"/.test(fallback) && fallback === art.render('idle').replace(/hk\d+-/g, 'hk1-').replace(/#hk\d+-/g, '#hk1-');
  // 上面比较不可靠（uid 递增），改为独立判定：
  report.checks.invalidFallsBackToIdle = /data-state="idle"/.test(fallback) && /data-hit="body"/.test(fallback) && /class="pet-svg"/.test(fallback);
  if (!report.checks.invalidFallsBackToIdle) fail('非法 state 未归一化为 idle');
  report.checks.invalidFallsBackMatchesIdleStateAttr = (fallback.match(/data-state="([a-z]+)"/) || [])[1] === 'idle';
  for (const st of STATES) {
    const svg = svgById[st];
    const okShape = /^<svg class="pet-svg"/.test(svg) && /viewBox="0 0 320 380"/.test(svg) && /<\/svg>$/.test(svg);
    const hitCount = (svg.match(/data-hit=/g) || []).length;
    const forbidden = /<script|<image|<foreignObject|<text[\s>]|xlink:href|href=|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(svg);
    report.checks['svg_' + st] = { okShape, hitCount, forbidden };
    if (!okShape) fail(st + ' SVG 外壳不符合契约');
    if (hitCount !== 1) fail(st + ' data-hit 分组数量 != 1（' + hitCount + '）');
    if (forbidden) fail(st + ' SVG 含禁止元素/外链');
  }

  // ---------- 3) 命中自测（elementFromPoint，真实 CSS pointer-events） ----------
  console.log('[3/7] 命中自测（主体命中 / 装饰与空白不命中） ...');
  for (const st of STATES) {
    const url = artUrl({ state: st, bg: 'transparent', scale: SCALE, still: 1 });
    await win.loadURL(url);
    await sleep(220);
    const res = await evalJson(win, 'window.__runArtHitTest()');
    report.hitTest[st] = {
      ok: res.ok,
      failures: res.failures,
      bodyHit: res.body.filter((b) => b.hit).length + '/' + res.body.length,
      decorMiss: res.decor.filter((d) => !d.hit).length + '/' + res.decor.length,
      emptyMiss: res.empty.filter((e) => !e.hit).length + '/' + res.empty.length,
      checks: res.checks
    };
    if (!res.ok) {
      res.failures.forEach((f) => fail('hit-test(' + st + '): ' + f));
    }
    console.log('  - ' + st + ' body ' + report.hitTest[st].bodyHit + ', decor ' + report.hitTest[st].decorMiss + ', empty ' + report.hitTest[st].emptyMiss + ' -> ' + (res.ok ? 'PASS' : 'FAIL'));
  }
  fs.writeFileSync(path.join(OUT, 'hit-test.json'), JSON.stringify(report.hitTest, null, 2));

  // ---------- 4) 动画检查（真实播放态：动画名/时长/关键帧属性/待机呼吸幅度） ----------
  console.log('[4/7] 动画检查（待机呼吸 4.2s / 仅 transform+opacity） ...');
  for (const st of STATES) {
    const url = artUrl({ state: st, bg: 'transparent', scale: SCALE, still: 0 });
    await win.loadURL(url);
    await sleep(420);
    const info = await evalJson(win, 'window.__runArtAnimInfo()');
    report.anim[st] = {
      rootAnimation: info.rootAnimation,
      rootDuration: info.rootDuration,
      rootKeyframes: info.rootKeyframes,
      animationCount: info.animationCount,
      badProps: info.badProps
    };
    if (info.badProps && info.badProps.length) fail('动画使用了 transform/opacity 之外的属性：' + info.badProps.join(','));
    if (info.animationCount < 1) fail(st + ' 没有任何动画在播放');
    if (st === 'idle') {
      if (info.rootAnimation !== 'hk-breathe') fail('idle 根动画不是 hk-breathe（实际 ' + info.rootAnimation + '）');
      const dur = parseFloat(info.rootDuration);
      if (!(dur >= 3.5 && dur <= 4.5)) fail('idle 呼吸周期不在 3.5–4.5s（实际 ' + info.rootDuration + '）');
      // 校验幅度：transform 中 scale <= 1.03、translateY <= 3px
      let maxScale = 1, maxTy = 0;
      (info.rootKeyframes || []).forEach((k) => {
        const t = k.transform || '';
        const sm = /scale\(([\d.]+)\)/.exec(t);
        if (sm) maxScale = Math.max(maxScale, parseFloat(sm[1]));
        const tm = /translateY\((-?[\d.]+)px\)/.exec(t);
        if (tm) maxTy = Math.max(maxTy, Math.abs(parseFloat(tm[1])));
      });
      report.anim.idleAmplitude = { maxScale: +maxScale.toFixed(3), maxTranslateYpx: maxTy };
      if (maxScale > 1.03) fail('idle 呼吸缩放幅度 > 3%：' + maxScale);
      if (maxTy > 3) fail('idle 呼吸位移 > 3px：' + maxTy);
    }
    console.log('  - ' + st + ': root=' + info.rootAnimation + ' (' + info.rootDuration + '), anims=' + info.animationCount + ', badProps=' + (info.badProps || []).length);
  }
  fs.writeFileSync(path.join(OUT, 'anim-info.json'), JSON.stringify(report.anim, null, 2));

  // ---------- 5) prefers-reduced-motion: reduce（CDP 模拟媒体特性） ----------
  console.log('[5/7] prefers-reduced-motion: reduce ...');
  try {
    const url = artUrl({ state: 'idle', bg: 'transparent', scale: SCALE, still: 0 });
    await win.loadURL(url);
    await sleep(260);
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(220);
    const info = await evalJson(win, '(function(){var svg=document.querySelector(".pet-svg");var items=document.querySelectorAll(".hk-decor-item");var decorAnim=items.length?getComputedStyle(items[0]).animationName:null;return {matches:matchMedia("(prefers-reduced-motion: reduce)").matches,animations:document.getAnimations().length,rootAnimation:getComputedStyle(svg).animationName,decorAnimation:decorAnim};})()');
    report.reducedMotion = info;
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    win.webContents.debugger.detach();
    if (!info.matches) fail('无法模拟 prefers-reduced-motion: reduce');
    if (info.animations !== 0) fail('减少动效下仍有 ' + info.animations + ' 个动画在跑');
    if (info.rootAnimation !== 'none') fail('减少动效下根动画未关闭（' + info.rootAnimation + '）');
    if (info.decorAnimation !== 'none') fail('减少动效下装饰动画未关闭（' + info.decorAnimation + '）');
    console.log('  - reduce: matches=' + info.matches + ', animations=' + info.animations + ', root=' + info.rootAnimation + ', decor=' + info.decorAnimation);
  } catch (err) {
    report.reducedMotion = { error: String(err && err.message ? err.message : err) };
    fail('减少动效检查失败：' + report.reducedMotion.error);
  }

  // ---------- 6) 透明留白 / 四角透明 / 6 态像素差异 ----------
  console.log('[6/7] 透明留白与像素检查 ...');
  for (const st of STATES) {
    const a = report.alpha[st];
    if (!a) { fail(st + ' 缺少透明截图分析'); continue; }
    const m = a.marginsDesignPx;
    if (a.cornersAlpha.some((v) => v !== 0)) fail(st + ' 透明图四角非全透明：' + a.cornersAlpha.join(','));
    const minMargin = Math.min(m.left, m.top, m.right, m.bottom);
    a.minMarginDesignPx = minMargin;
    if (minMargin < 8) fail(st + ' 透明留白不足 8px（min=' + minMargin + '，' + JSON.stringify(m) + '）');
    if (a.opaqueRatio < 0.15) fail(st + ' 角色像素过少（opaqueRatio=' + a.opaqueRatio + '）');
    console.log('  - ' + st + ': margins L/T/R/B = ' + m.left + '/' + m.top + '/' + m.right + '/' + m.bottom + ' px, corners=' + a.cornersAlpha.join(',') + ', opaque=' + a.opaqueRatio);
  }
  const transparentHashes = STATES.map((st) => report.hashes['state-' + st + '-transparent']);
  report.checks.distinctScreenshots = new Set(transparentHashes).size === 6;
  if (!report.checks.distinctScreenshots) fail('6 态透明截图存在完全相同者');

  // ---------- 7) 拼图 ----------
  console.log('[7/7] 生成六态拼图 ...');
  const gridWin = makeWindow(1600, 1340, { show: false, title: 'Hakimi Art Grid' });
  for (const mode of ['dark', 'light']) {
    const htmlFile = path.join(OUT, '_collage-' + mode + '.html');
    fs.writeFileSync(htmlFile, collageHtml(mode), 'utf8');
    const url = pathToFileURL(htmlFile).toString();
    await gridWin.loadURL(url);
    await sleep(650);
    const img = await gridWin.capturePage();
    const png = img.toPNG();
    const name = mode === 'dark' ? 'states-grid.png' : 'states-grid-light.png';
    fs.writeFileSync(path.join(OUT, name), png);
    report.hashes[name] = sha(png);
    console.log('  - ' + name + ' (' + img.getSize().width + 'x' + img.getSize().height + ')');
  }
  gridWin.destroy();

  // 也检查一下 index 实际加载无需：本脚本不触碰 ui 文件。

  // 清理临时 HTML / 旧临时文件
  ['_collage-dark.html', '_collage-light.html'].forEach((f) => {
    try { fs.unlinkSync(path.join(OUT, f)); } catch (e) { /* ignore */ }
  });

  report.ok = report.failures.length === 0;
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log('\n===== ART SELF-TEST ' + (report.ok ? 'PASS' : 'FAIL') + ' =====');
  if (!report.ok) report.failures.forEach((f) => console.log(' - ' + f));
  console.log('artifacts -> ' + OUT);
  win.destroy();
  await sleep(120);
  app.exit(report.ok ? 0 : 1);
}

app.commandLine.appendSwitch('disable-gpu');
app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    console.error('[art] 运行失败:', err && err.stack ? err.stack : err);
    app.exit(1);
  }
});

app.on('window-all-closed', () => {
  // 由 run() 的 app.exit 负责退出；此处避免误提前退出
});
