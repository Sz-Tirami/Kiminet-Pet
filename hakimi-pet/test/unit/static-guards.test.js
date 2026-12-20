'use strict';

/**
 * 静态审查测试：契约 §2 关键设计决定 / §12.10 代码审查 / 项目结构与隔离
 * 覆盖：依赖纯 JS、无 maximize / -webkit-app-region、窗口选项、安全 webPreferences、
 *       单实例/退出快捷键/自检钩子顺序、CSP、脚本与样式顺序、美术禁用项、启动脚本、真实目录清洁。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { checkNoUndef } = require('../fixtures/no-undef-check.js');

const APP_ROOT = path.resolve(__dirname, '../..');
const WORKSPACE_ROOT = path.resolve(APP_ROOT, '..');
const SRC = path.join(APP_ROOT, 'src');

function read(rel) {
  return fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');
}
function exists(rel) {
  return fs.existsSync(path.join(APP_ROOT, rel));
}
function listSourceFiles(dir) {
  const out = [];
  (function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(p);
    }
  })(dir);
  return out;
}
const srcFiles = listSourceFiles(SRC);
const readAllSrc = () => srcFiles.map((f) => ({ file: path.relative(APP_ROOT, f), text: fs.readFileSync(f, 'utf8') }));

// ---------------------------------------------------------------- 依赖与工程

test('package.json：主入口正确；依赖精简（electron 38.8.6 + 可选 koffi 极速窗口读取）', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.main, 'src/main/main.js');
  assert.equal(pkg.devDependencies.electron, '38.8.6');
  assert.deepEqual(Object.keys(pkg.devDependencies), ['electron']);
  assert.equal(pkg.dependencies, undefined, '不应有强制运行时 dependencies');
  if (pkg.optionalDependencies) {
    assert.deepEqual(Object.keys(pkg.optionalDependencies), ['koffi']);
  }
  const allDeps = [...Object.keys(pkg.devDependencies || {}), ...Object.keys(pkg.optionalDependencies || {})];
  for (const native of ['better-sqlite3', 'robotjs', 'canvas', 'node-gyp', 'electron-rebuild', 'ffi-napi', 'sharp', 'sqlite3']) {
    assert.ok(!allDeps.includes(native), `不应引入重型编译依赖 ${native}`);
  }
  assert.equal(pkg.scripts.start, 'electron .');
  assert.equal(pkg.scripts.test, 'node --test test/unit/*.test.js');
  assert.equal(pkg.scripts['test:e2e'], 'node test/e2e/run-e2e.js');
  assert.ok(pkg.scripts['test:all'], '应有 test:all');
  assert.ok(!/cross-env/.test(JSON.stringify(pkg.scripts)), 'start:dev 不应依赖 cross-env');
  assert.ok(/--dev/.test(pkg.scripts['start:dev'] || ''), 'start:dev 应传 --dev');
});

test('全源码与构建脚本零未定义变量（no-undef 词法作用域门禁，拦截 win / app / setStatusEl 类崩溃）', () => {
  // 1. 自检：确认扫描器能精准抓出历史发生过的三类典型未定义变量（含同文件兄弟函数重名遮蔽场景）
  const simMain = checkNoUndef(
    `function createCtrl(opts) {
       const handlers = {
         exportData: async () => {
           await dialog.showSaveDialog(win || undefined);
           return app.getVersion();
         }
       };
       function open() { const win = 1; return win + handlers; }
       return open;
     }`,
    { env: 'node', extraGlobals: ['dialog'] }
  );
  assert.deepEqual(
    simMain.map((x) => x.name),
    ['win', 'app'],
    'no-undef 扫描器必须抓出未在当前作用域链声明的 win 与 app'
  );
  const simUi = checkNoUndef(
    `(function () {
       function setTransferStatus(el, text) { setStatusEl(el, text); }
       window.__t = setTransferStatus;
     })();`,
    { env: 'browser' }
  );
  assert.deepEqual(simUi.map((x) => x.name), ['setStatusEl'], 'no-undef 扫描器必须抓出未声明辅助函数 setStatusEl');

  // 2. 扫描 src/ 与 scripts/ 下全部 .js / .cjs 文件
  const scriptFiles = listSourceFiles(path.join(APP_ROOT, 'scripts')).filter(
    (f) => f.endsWith('.js') || f.endsWith('.cjs')
  );
  const jsSrcFiles = srcFiles.filter((f) => f.endsWith('.js') || f.endsWith('.cjs'));
  const allTargets = [...jsSrcFiles, ...scriptFiles];
  const offenders = [];

  for (const fullPath of allTargets) {
    const rel = path.relative(APP_ROOT, fullPath).split(path.sep).join('/');
    const text = fs.readFileSync(fullPath, 'utf8');
    const isRenderer = rel.startsWith('src/renderer/');
    const isShared = rel.startsWith('src/shared/');
    const isPreviewCjs = rel.endsWith('preview-art.cjs');
    const undefs = checkNoUndef(text, {
      env: isRenderer ? 'browser' : 'node',
      extraGlobals: isShared || isPreviewCjs ? ['window', 'document', 'self'] : [],
    });
    for (const u of undefs) {
      offenders.push(`${rel}:${u.line}:${u.col} 未定义标识符 "${u.name}"`);
    }
  }
  assert.deepEqual(offenders, [], `发现未定义变量（会导致运行时 ReferenceError）：\n${offenders.join('\n')}`);
});

test('源码 require 仅限 electron / node 内置 / koffi / 相对路径（无多余第三方模块）', () => {
  const allowed = new Set(['electron', 'fs', 'path', 'url', 'os', 'util', 'events', 'child_process', 'zlib', 'net', 'koffi']);
  const offenders = [];
  for (const { file, text } of readAllSrc()) {
    const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(text))) {
      const mod = m[1];
      if (mod.startsWith('.') || mod.startsWith('/')) continue;
      if (!allowed.has(mod)) offenders.push(`${file}: require('${mod}')`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('全源码无 -webkit-app-region: drag（含内联样式/JS 操作），无窗口 maximize 调用', () => {
  for (const { file, text } of readAllSrc()) {
    assert.ok(!/-webkit-app-region\s*:\s*(drag|no-drag)\b/i.test(text), `${file} 出现 -webkit-app-region 声明`);
    assert.ok(!/\bwebkitAppRegion\b/.test(text), `${file} 出现 webkitAppRegion 操作`);
    assert.ok(!/\.maximize\s*\(/.test(text), `${file} 调用 .maximize(`);
    assert.ok(!/\bmaximize\s*\(\s*\)/.test(text), `${file} 出现 maximize()`);
  }
});

test('工作流任务单要求的交付物齐全（src/main、src/preload、renderer 文件、bat、test）', () => {
  for (const rel of [
    'src/main/main.js',
    'src/main/app-protocol.js',
    'src/main/settings-store.js',
    'src/main/skin-loader.js',
    'src/main/window-manager.js',
    'src/main/drag-controller.js',
    'src/main/ipc.js',
    'src/preload/preload.js',
    'src/renderer/index.html',
    'src/renderer/styles/base.css',
    'src/renderer/styles/art.css',
    'src/renderer/js/pet-art.js',
    'src/renderer/js/skin-view.js',
    'src/renderer/js/hit-test.js',
    'src/renderer/js/state-controller.js',
    'src/renderer/js/interaction.js',
    'src/renderer/js/app.js',
    'config/default-settings.json',
    'test/e2e/self-test.js',
    'test/e2e/run-e2e.js',
  ]) {
    assert.ok(exists(rel), `缺少 ${rel}`);
  }
  assert.ok(fs.existsSync(path.join(WORKSPACE_ROOT, '一键启动桌宠.bat')), '根目录缺少 一键启动桌宠.bat');
});

// ---------------------------------------------------------------- 主进程

test('window-manager：BrowserWindow 关键选项（无边框/透明/置顶/不占任务栏/不可缩放/无阴影/隐藏启动）', () => {
  const src = read('src/main/window-manager.js');
  assert.match(src, /frame:\s*false/);
  assert.match(src, /transparent:\s*true/);
  assert.match(src, /backgroundColor:\s*['"]#00000000['"]/);
  assert.match(src, /alwaysOnTop:\s*settings\.window\.alwaysOnTop\s*!==\s*false/);
  assert.match(src, /skipTaskbar:\s*true/);
  assert.match(src, /resizable:\s*false/);
  assert.match(src, /maximizable:\s*false/);
  assert.match(src, /fullscreenable:\s*false/);
  assert.match(src, /hasShadow:\s*false/);
  assert.match(src, /show:\s*false/);
});

test('window-manager：webPreferences 安全（contextIsolation/sandbox 开、nodeIntegration 关、webSecurity 开）', () => {
  const src = read('src/main/window-manager.js');
  assert.match(src, /contextIsolation:\s*true/);
  assert.match(src, /nodeIntegration:\s*false/);
  assert.match(src, /sandbox:\s*true/);
  assert.match(src, /webSecurity:\s*true/);
  assert.match(src, /preload:\s*preloadPath/);
});

test('window-manager：置顶/不抢焦点/初始穿透/穿透去重/坐标保存/快捷键退出顺序', () => {
  const src = read('src/main/window-manager.js');
  assert.match(src, /showInactive\s*\(\s*\)/, '应使用 showInactive() 不抢焦点');
  assert.match(src, /setAlwaysOnTop\(\s*true\s*,\s*['"]screen-saver['"]\s*\)/);
  assert.match(src, /setIgnoreMouseEvents\(\s*true\s*,\s*\{\s*forward\s*:\s*true\s*\}\s*\)/, '初始穿透应 forward:true');
  assert.match(src, /setIgnoreMouseEvents\(\s*false\s*\)/);
  // 去重：desired === ignoreMouse 时不调用
  assert.match(src, /if\s*\(\s*desired\s*===\s*ignoreMouse\s*\)\s*\{?\s*return\s*\{\s*ignore:\s*ignoreMouse,\s*changed:\s*false\s*\}/);
  // 环境变量/路径由 main 传入；本地协议地址
  assert.match(src, /hakimi:\/\/pet\/renderer\/index\.html/);
  // 快捷键退出：先保存坐标，再 app.exit(0)
  const panicBlock = src.slice(src.indexOf('function handlePanicQuit'), src.indexOf('function cleanup'));
  assert.ok(panicBlock.includes('saveCurrentPosition()'), 'handlePanicQuit 应保存坐标');
  assert.ok(panicBlock.includes('appRef.exit(0)'), 'handlePanicQuit 应以 app.exit(0) 退出');
  assert.ok(panicBlock.indexOf('saveCurrentPosition()') < panicBlock.indexOf('appRef.exit(0)'), '保存应发生在退出之前');
  assert.ok(panicBlock.includes('unregisterAllShortcuts'), '快捷键退出应注销快捷键');
  // second-instance：置前 + ping，不建窗口
  const sec = src.slice(src.indexOf('function handleSecondInstance'), src.indexOf('function startDrag'));
  assert.ok(sec.includes('secondInstanceCount += 1'));
  assert.ok(sec.includes('showInactive'), '第二实例应置前（showInactive）');
  const pingBlock = src.slice(src.indexOf('function sendPingNow'), src.indexOf('function schedulePendingPing'));
  assert.ok(pingBlock.includes('CHANNELS.ping'), '发送 ping 的实现应使用 CHANNELS.ping（pet:ping）');
  assert.ok(sec.includes('sendPingNow'), '第二实例处理应调用 sendPingNow 发送 pet:ping');
  assert.ok(!sec.includes('createWindow'), '第二实例处理不得创建窗口');
  // 窗口状态保存：原子写由 settings-store 负责；窗口关闭/退出保存
  assert.ok(src.includes('saveWindowPosition'));
});

test('main.js：单实例锁在创建窗口前；拿不到锁立即退出；second-instance / 退出钩子 / 自检钩子', () => {
  const src = read('src/main/main.js');
  const lockIdx = src.indexOf('requestSingleInstanceLock');
  const createIdx = src.indexOf('windowManager.createWindow()');
  assert.ok(lockIdx > 0, '缺少 requestSingleInstanceLock');
  assert.ok(createIdx > lockIdx, '单实例锁应在创建窗口之前');
  assert.match(src, /if\s*\(\s*!gotSingleInstanceLock\s*\)\s*\{[\s\S]{0,220}app\.quit\s*\(\s*\)/);
  assert.ok(src.includes("app.on('second-instance'"), '缺少 second-instance 处理');
  assert.ok(src.includes("app.on('before-quit'"), '缺少 before-quit 保存');
  assert.ok(src.includes("app.on('will-quit'"), '缺少 will-quit 清理');
  assert.ok(src.includes("app.on('window-all-closed'"), '缺少 window-all-closed');
  assert.ok(src.includes('unregisterAllShortcuts'), 'will-quit 应注销快捷键');
  // 退出快捷键注册早于窗口创建
  const onReady = src.slice(src.indexOf('async function onReady'), src.indexOf('function delay('));
  assert.ok(onReady.indexOf('registerPanicShortcutFirst()') > 0, 'onReady 应注册退出快捷键');
  assert.ok(onReady.indexOf('registerPanicShortcutFirst()') < onReady.indexOf('windowManager.createWindow()'), '退出快捷键注册应先于窗口创建');
  // 自检钩子
  assert.match(src, /test['"],\s*['"]e2e['"],\s*['"]self-test\.js['"]/, '应 require test/e2e/self-test.js');
  assert.ok(src.includes('run(ctx)'), '应以 ctx 调用 run(ctx)');
  assert.ok(src.includes('SELF-TEST PASS') && src.includes('SELF-TEST FAIL'), '应输出 SELF-TEST 结果标记');
  assert.match(src, /exitAfterFlush\(\s*ok\s*\?\s*0\s*:\s*1\s*\)/, '应按 ok 以 0/1 退出');
  const exitFn = src.slice(src.indexOf('async function exitAfterFlush'), src.indexOf('function formatFailure'));
  assert.ok(/app\.exit\(\s*code\s*\)/.test(exitFn), 'exitAfterFlush 应以 code 调用 app.exit(code)');
  // 契约 §3.6.c：窗口 did-finish-load 且渲染层 ready 后再调用 run(ctx)
  const runCallIdx = src.indexOf('result = await run(ctx)');
  assert.ok(runCallIdx > 0, '缺少 run(ctx) 调用');
  const beforeRun = src.slice(0, runCallIdx);
  const lastWaitIdx = beforeRun.lastIndexOf('waitForRendererReady(');
  assert.ok(lastWaitIdx > 0, '契约 §3.6.c：自检调用 run(ctx) 前应等待 waitForRendererReady()');
  const waitLineStart = beforeRun.lastIndexOf('\n', lastWaitIdx);
  const waitLineEnd = beforeRun.indexOf('\n', lastWaitIdx);
  const waitLine = beforeRun.slice(waitLineStart + 1, waitLineEnd === -1 ? undefined : waitLineEnd);
  assert.match(waitLine, /\bawait\s+waitForRendererReady\s*\(/, 'waitForRendererReady 应被 await 后再调用 run(ctx)');
});

test('main.js：数据隔离（userData → dataDir/electron、HAKIMI_PET_DATA_DIR/SKIN_DIR 覆盖）', () => {
  const src = read('src/main/main.js');
  assert.match(src, /HAKIMI_PET_DATA_DIR/);
  assert.match(src, /HAKIMI_PET_SKIN_DIR/);
  assert.match(src, /app\.setPath\(\s*['"]userData['"]\s*,\s*paths\.electronUserDataDir\s*\)/);
  assert.match(src, /path\.join\(\s*dataDir\s*,\s*['"]electron['"]\s*\)/);
  assert.match(src, /test\.artifacts.*e2e|['"]artifacts['"]\s*,\s*['"]e2e['"]/);
});

test('shortcuts：退出快捷键注册/注销/状态查询，注册失败只告警不抛出', () => {
  const src = read('src/main/shortcuts.js');
  assert.match(src, /globalShortcut\.register\(/);
  assert.match(src, /globalShortcut\.unregister\(/);
  assert.match(src, /globalShortcut\.isRegistered\(/);
  assert.match(src, /globalShortcut\.unregisterAll\(/);
  assert.match(src, /注册失败/);
  assert.ok(src.includes("'Ctrl+Shift+Q'"), '默认退出快捷键应为 Ctrl+Shift+Q');
});

test('preload：只 require electron、仅 contextBridge + ipcRenderer、暴露 window.hakimi 全套方法', () => {
  const src = read('src/preload/preload.js');
  // 去掉注释后再收集 require（注释里可能出现 require('electron') 字样）
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reqs = [...codeOnly.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.deepEqual(reqs, ['electron'], 'preload 仅允许 require("electron")（sandbox 不 require 相对模块）');
  assert.match(src, /contextBridge\.exposeInMainWorld\(\s*['"]hakimi['"]\s*,/);
  assert.match(src, /ipcRenderer\.invoke\(/);
  assert.match(src, /ipcRenderer\.on\(/);
  for (const m of ['getBootstrap', 'setIgnoreMouseEvents', 'dragBegin', 'dragEnd', 'reportState', 'reloadSkins', 'quit', 'onSetState', 'onPing', 'platform']) {
    assert.ok(src.includes(m), `preload 缺少 ${m}`);
  }
  assert.ok(!/nodeIntegration|window\.require|process\.binding/.test(src));
});

// ---------------------------------------------------------------- 渲染层

test('index.html：CSP 严格、无内联脚本/内联事件、脚本与样式顺序符合契约 §9', () => {
  const html = read('src/renderer/index.html');
  const cspMeta = /<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i.exec(html);
  assert.ok(cspMeta, '缺少 CSP meta');
  // content 值本身含单引号，需按包裹它的引号成对提取
  const csp =
    (/content="([^"]+)"/i.exec(cspMeta[0]) || /content='([^']+)'/i.exec(cspMeta[0]) || [])[1] || '';
  for (const d of [
    "default-src 'self'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
  ]) {
    assert.ok(csp.includes(d), `CSP 缺少 ${d}`);
  }
  assert.ok(!csp.includes("'unsafe-eval'"), 'CSP 不得含 unsafe-eval');
  assert.ok(!csp.includes('unsafe-inline') || !/script-src[^;]*unsafe-inline/.test(csp), 'script-src 不得含 unsafe-inline');

  // 无内联 <script>
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((m) => !/\bsrc\s*=/.test(m[1]));
  assert.equal(inlineScripts.length, 0, '不允许内联 <script>');
  // 无内联事件处理器
  assert.ok(!/\son(?:click|load|error|mouse\w+|key\w+)\s*=\s*["']/i.test(html), '不允许内联事件处理器');
  // 脚本顺序
  const scriptSrcs = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1].replace(/^\.\//, '').replace(/^\.\.\//, ''));
  assert.deepEqual(scriptSrcs, [
    'shared/states.js',
    'shared/interaction-logic.js',
    'js/pet-art.js',
    'js/skin-view.js',
    'js/hit-test.js',
    'js/state-controller.js',
    'js/interaction.js',
    'js/chat-ui.js',
    'js/alarm-ui.js',
    'js/study-guard-ui.js',
    'js/app.js',
  ]);
  // 样式顺序
  const links = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1].replace(/^\.\//, ''));
  assert.deepEqual(links, ['styles/base.css', 'styles/art.css', 'styles/chat.css']);
  // DOM 骨架
  for (const needle of ['id="pet-root"', 'id="pet-stage"', 'id="pet-vector"', 'id="pet-image"', 'id="pet-a11y"', 'data-state="idle"', 'data-skin-source="vector"', 'draggable="false"', 'aria-live="polite"']) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  // 无外链资源
  assert.ok(!/(?:src|href)\s*=\s*["']https?:/i.test(html), 'index.html 不得引用远程资源');
});

test('base.css：透明背景/光标/脉冲/拖拽态/不吞选择；art.css：命中规则/呼吸动效/减少动效/6 态选择器', () => {
  const base = read('src/renderer/styles/base.css');
  const art = read('src/renderer/styles/art.css');
  // base
  assert.match(base, /background\s*:\s*transparent|background-color\s*:\s*transparent/);
  assert.match(base, /html\s*,\s*body[\s\S]{0,200}background\s*:\s*transparent/);
  assert.match(base, /body\.pet-hover[^{]*\{[^}]*cursor\s*:\s*grab/);
  assert.match(base, /body\.is-dragging[^{]*\{[^}]*cursor\s*:\s*grabbing|is-dragging[^{]*\{[^}]*cursor\s*:\s*grabbing/);
  assert.match(base, /is-pulse/);
  assert.match(base, /user-select\s*:\s*none/);
  assert.match(base, /overflow\s*:\s*hidden/);
  assert.match(base, /object-fit\s*:\s*contain/);
  // art
  assert.match(art, /#pet-vector\s+svg\s*\{[^}]*pointer-events\s*:\s*none/);
  assert.match(art, /#pet-vector\s+svg\s+\[data-hit\]\s*\{[^}]*pointer-events\s*:\s*auto/);
  assert.match(art, /@keyframes\s+hk-breathe/);
  assert.match(art, /#pet-root\[data-state=["']idle["']\]\s+\.pet-svg\s*\{[^}]*animation\s*:\s*hk-breathe/);
  assert.match(art, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
  for (const s of ['chatting', 'focus', 'praise', 'hiss', 'remind']) {
    assert.ok(art.includes(`#pet-root[data-state="${s}"]`), `art.css 缺少 ${s} 状态动效选择器`);
  }
  assert.ok(!/@import\s+url|@import\s+["']https?:/i.test(art + base), 'CSS 不得 @import 远程资源');
  assert.ok(!/url\(\s*["']?https?:/i.test(art + base), 'CSS 不得引用远程 url()');
  assert.ok(!/@font-face[^{]*url\(\s*["']?https?:/i.test(art + base), 'CSS 不得引用远程字体');
});

test('renderer JS：公共 API/事件/来源/命中与交互关键实现存在，无 Node 原语与 eval', () => {
  const app = read('src/renderer/js/app.js');
  const sc = read('src/renderer/js/state-controller.js');
  const inter = read('src/renderer/js/interaction.js');
  const hit = read('src/renderer/js/hit-test.js');
  const skinView = read('src/renderer/js/skin-view.js');
  const art = read('src/renderer/js/pet-art.js');

  // 公共 API
  for (const m of ['setState', 'getState', 'onStateChange', 'onDoubleClick', 'onSkinsChange', 'reloadSkins', 'getSkinsInfo', 'quit', 'ready', 'states', 'version']) {
    assert.ok(app.includes(m) || sc.includes(m), `HakimiPet API 缺少 ${m}`);
  }
  assert.match(app, /HakimiPet/);
  assert.ok(app.includes('hakimi:doubleclick'));
  assert.ok(app.includes('hakimi:skinschange'));
  assert.ok(app.includes('cancelable'));
  assert.ok(sc.includes('hakimi:statechange'));
  assert.ok(
    sc.includes("'init'") &&
      sc.includes("'api'") &&
      (sc.includes("'main'") || app.includes("'main'")) &&
      sc.includes("'doubleclick'") &&
      sc.includes("'restore'"),
    '状态来源集合应包含 init/api/main/doubleclick/restore'
  );
  assert.ok(sc.includes('is-pulse') || app.includes('is-pulse'), 'praise 反馈应加 is-pulse');
  assert.ok(sc.includes('setTimeout') || sc.includes('clearTimeout'), '瞬态 praise 应有定时恢复');
  assert.ok(sc.includes('restore') && sc.includes('cancel'), '显式 setState 应取消瞬态恢复');

  // 交互
  for (const k of ['exceedsDragThreshold', 'createDoubleClickTracker', 'createIgnoreGate', 'computeDesiredIgnore']) {
    assert.ok(inter.includes(k) || app.includes(k), `交互缺少 ${k}`);
  }
  for (const k of ['dragBegin', 'dragEnd', 'setIgnoreMouseEvents']) assert.ok(inter.includes(k), `interaction 缺少 ${k}`);
  assert.match(inter, /requestAnimationFrame/, '穿透更新应 rAF 节流');
  assert.ok(inter.includes('mouseleave'), '应处理 mouseleave');
  assert.ok(inter.includes('blur'), '应处理 blur 兜底');
  assert.ok(inter.includes('contextmenu') === false || !/contextmenu[\s\S]{0,120}preventDefault/.test(inter), '不应阻止右键 contextmenu');

  // 命中
  assert.ok(hit.includes('data-hit'), 'hit-test 应使用 data-hit');
  assert.ok(hit.includes('elementFromPoint'), '矢量命中应使用 elementFromPoint');
  assert.ok(hit.includes('hitAlphaThreshold') || app.includes('hitAlphaThreshold'), '位图命中应读取 hitAlphaThreshold');
  assert.match(hit, /getImageData|alpha/i, '位图命中应读取 alpha');

  // 皮肤
  assert.ok(skinView.includes('data-skin-source'), 'skin-view 应切换 data-skin-source');
  assert.ok(skinView.includes('console.warn'), '皮肤加载失败应 console.warn');
  assert.ok(skinView.includes('naturalWidth') || skinView.includes('onload') || skinView.includes('load'), 'skin-view 应等待图片加载');

  // 美术禁用项
  assert.ok(!/<script\b/i.test(art), 'pet-art 不得含 <script>');
  assert.ok(!/<foreignObject\b/i.test(art), 'pet-art 不得含 <foreignObject>');
  assert.ok(!/<image\b/i.test(art), 'pet-art 不得含 <image>');
  assert.ok(!/<iframe\b/i.test(art), 'pet-art 不得含 <iframe>');
  assert.ok(!/(?:href|xlink:href|src)\s*=\s*["']https?:/i.test(art), 'pet-art 不得引用远程资源');
  assert.ok(art.includes('data-hit="body"'), '主体应包在 <g data-hit="body">');
  assert.ok(art.includes('viewBox="0 0 320 380"'), 'viewBox 应为 0 0 320 380');
  for (const s of ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']) {
    assert.ok(art.includes(`'${s}'`) || art.includes(`"${s}"`), `pet-art 缺少状态 ${s}`);
  }

  // 渲染层无 Node 原语 / eval
  for (const { file, text } of readAllSrc().filter((x) => x.file.startsWith('src\\renderer') || x.file.startsWith('src/renderer'))) {
    assert.ok(!/\brequire\s*\(/.test(text), `${file} 不应出现 require(`);
    assert.ok(!/\bipcRenderer\b/.test(text), `${file} 不应直接使用 ipcRenderer`);
    assert.ok(!/\beval\s*\(/.test(text), `${file} 不应使用 eval`);
    assert.ok(!/new\s+Function\s*\(/.test(text), `${file} 不应使用 new Function`);
  }
});

test('一键启动桌宠.bat：清 ELECTRON_RUN_AS_NODE、自动安装兜底、后台启动不残留黑框、无成功路径 pause', () => {
  const batPath = path.join(WORKSPACE_ROOT, '一键启动桌宠.bat');
  const raw = fs.readFileSync(batPath);
  const text = raw.toString('utf8');
  assert.ok(text.includes('chcp 65001'), '应设置 UTF-8 代码页');
  assert.match(text, /set\s+"?ELECTRON_RUN_AS_NODE=""?/, '应清除 ELECTRON_RUN_AS_NODE');
  assert.ok(text.includes('electron.exe'), '应启动 electron.exe');
  assert.ok(text.includes('npm install'), '缺依赖时应有 npm install 兜底');
  assert.match(text, /start\s+""\s+"%ELECTRON_EXE%"/, '应以 start "" 后台启动（不残留黑框）');
  assert.ok(text.includes('exit /b 0'), '成功路径应 exit /b 0');
  // 成功路径（exit /b 0 之前）不应有 pause
  const lastExit = text.lastIndexOf('exit /b 0');
  const tail = text.slice(0, lastExit);
  const pauses = tail.match(/\bpause\b/gi) || [];
  assert.ok(pauses.length <= 6, 'pause 仅应出现在错误分支');
  assert.ok(!/^\s*pause\s*$/m.test(text.slice(text.lastIndexOf('start ""'))), '启动后不应 pause 留守黑框');
});

test('测试后真实目录清洁：skins/default 仅允许 README 与 6 态立绘；data/ 仅允许白名单文件', () => {
  const skinsDir = path.join(APP_ROOT, 'skins', 'default');
  const skinFiles = fs.existsSync(skinsDir) ? fs.readdirSync(skinsDir) : [];
  const allowedSkins = new Set(['README.md', 'idle.png', 'chatting.png', 'focus.png', 'praise.png', 'hiss.png', 'remind.png']);
  const unexpectedSkins = skinFiles.filter((f) => !allowedSkins.has(f));
  assert.deepEqual(unexpectedSkins, [], `skins/default 出现非允许文件：${JSON.stringify(unexpectedSkins)}`);

  const dataDir = path.join(APP_ROOT, 'data');
  const dataFiles = fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
  const allowedTop = new Set(['README.md', '.gitkeep', 'window-state.json', 'window-state.json.tmp', 'settings.json', 'settings.json.tmp', 'ai-config.json', 'ai-config.json.tmp', 'memory.json', 'memory.json.tmp', 'persona.json', 'persona.json.tmp', 'alarms.json', 'alarms.json.tmp', 'study-guard.json', 'study-guard.json.tmp', 'study-plan.json', 'study-plan.json.tmp', 'study-archive.json', 'study-archive.json.tmp', 'dnd.json', 'dnd.json.tmp', 'study-folder.json', 'study-folder.json.tmp', 'custom-assets.json', 'custom-assets.json.tmp', 'custom-assets', 'electron']);
  const unexpected = dataFiles.filter((f) => !allowedTop.has(f));
  assert.deepEqual(unexpected, [], `data/ 出现非允许文件：${JSON.stringify(unexpected)}（允许 README.md/.gitkeep/window-state.json/settings.json/ai-config.json/memory.json/persona.json/electron/）`);
});
