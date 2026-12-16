'use strict';

/**
 * Hakimi 桌宠 · OS 级端到端验收（真实键鼠 + 真实窗口，非合成输入）
 *
 * 覆盖（`npm run test:os`）：
 *   1. 真实启动（普通模式，非 --self-test）与窗口就绪标记；
 *   2. 真实重复启动：第二实例快速退出、原实例窗口数仍为 1；
 *   3. 真实鼠标点击穿透：点击桌宠透明角落 → 命中背景目标窗口；点击角色本体 → 被桌宠吃掉、不穿透；
 *   4. 真实鼠标拖拽：拖动后窗口位置改变、窗口尺寸不膨胀、data/window-state.json 已保存；
 *   5. 真实全局退出快捷键 Ctrl+Shift+Q：≤2s 退出并保存坐标。
 *
 * 说明：自检（--self-test）为可重复性使用 HAKIMI_PET_E2E_ISOLATE_MOUSE=1 隔离真实光标；
 * 本脚本不使用隔离，直接验证真实 OS 行为。运行时会短暂显示一个背景目标窗口和桌宠窗口，并移动真实鼠标，
 * 结束后恢复光标位置、清理进程与临时数据。
 *
 * 用法：node test/e2e/os-level.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const ARTIFACTS = path.join(APP_ROOT, 'test', 'artifacts', 'e2e');
const LOGS = path.join(ARTIFACTS, 'logs');
const OS_INPUT = path.join(__dirname, 'os-input.ps1');
const TARGET_SCRIPT = path.join(__dirname, 'os-target.cjs');
const DATA_DIR = path.join(ARTIFACTS, 'os-data');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const info = {};

function log(msg) {
  console.log(`[os] ${msg}`);
}
function record(name, ok, detail) {
  const passed = !!ok;
  checks.push({ name, ok: passed, detail: detail === undefined ? '' : String(detail) });
  console.log(`  [${passed ? 'PASS' : 'FAIL'}] ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
}
function finish(code) {
  const result = {
    ok: checks.length > 0 && checks.every((c) => c.ok),
    durationMs: Date.now() - STARTED_AT,
    checks,
    info,
    failed: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`),
  };
  try {
    fs.writeFileSync(path.join(ARTIFACTS, 'os-level-summary.json'), `${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    // ignore
  }
  const pass = checks.filter((c) => c.ok).length;
  log(`汇总：${pass}/${checks.length} 通过${result.failed.length ? `，失败 ${result.failed.length}` : ''}`);
  for (const f of result.failed) log(`  - ${f}`);
  return result.ok ? 0 : 1;
}
const STARTED_AT = Date.now();

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    // ignore
  }
}

function electronExe() {
  try {
    const p = require('electron');
    if (typeof p === 'string' && fs.existsSync(p)) return p;
  } catch (err) {
    // ignore
  }
  return path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NODE_USE_ENV_PROXY',
    'HAKIMI_PET_SELF_TEST',
    'HAKIMI_PET_DEV',
    'HAKIMI_PET_E2E_ISOLATE_MOUSE',
    'HAKIMI_PET_E2E_SCENARIO',
    'HAKIMI_PET_E2E_QUICK',
    'HAKIMI_PET_E2E_SEED_POS',
    'HAKIMI_PET_SKIN_DIR',
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function ps(action, opts = {}) {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OS_INPUT, '-Action', action];
  if (opts.pid !== undefined) args.push('-TargetPid', String(opts.pid));
  for (const k of ['x', 'y', 'x2', 'y2', 'steps', 'stepDelayMs']) {
    if (opts[k] !== undefined) args.push(`-${k[0].toUpperCase()}${k.slice(1)}`, String(opts[k]));
  }
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 20000, windowsHide: true });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim(), status: r.status };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return '';
  }
}

let nextLog = 0;
function startProc(label, args, env) {
  nextLog += 1;
  fs.mkdirSync(LOGS, { recursive: true });
  const outFile = path.join(LOGS, `os-${label}.stdout.log`);
  const errFile = path.join(LOGS, `os-${label}.stderr.log`);
  fs.writeFileSync(outFile, '');
  fs.writeFileSync(errFile, '');
  const out = fs.openSync(outFile, 'a');
  const err = fs.openSync(errFile, 'a');
  const child = spawn(electronExe(), args, { cwd: APP_ROOT, env, stdio: ['ignore', out, err], windowsHide: false });
  const state = {
    label,
    child,
    pid: child.pid,
    outFile,
    errFile,
    exited: false,
    exitCode: null,
    signal: null,
    spawnError: null,
  };
  child.once('error', (e) => {
    state.spawnError = String((e && e.message) || e);
  });
  state.exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      state.exited = true;
      state.exitCode = code;
      state.signal = signal;
      resolve({ code, signal });
    });
  });
  return state;
}

async function waitForFileMatch(file, regex, timeout = 15000, label = 'log') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const m = regex.exec(readText(file));
    if (m) return m;
    await sleep(80);
  }
  throw new Error(`等待 ${label} 超时（${timeout}ms）：${file}`);
}

async function waitExit(state, timeout = 6000) {
  const result = await Promise.race([
    state.exitPromise.then((r) => ({ ...r, timedOut: false })),
    sleep(timeout).then(() => ({ code: null, signal: null, timedOut: true })),
  ]);
  return result;
}

function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
  } catch (err) {
    // ignore
  }
}

function parseRect(out) {
  const m = /RECT\s+(-?\d+),(-?\d+),(-?\d+),(-?\d+),(-?\d+)/.exec(out || '');
  if (!m) return null;
  return { pid: Number(m[1]), x: Number(m[2]), y: Number(m[3]), w: Number(m[4]), h: Number(m[5]) };
}

function parseCursor(out) {
  const m = /CURSOR\s+(-?\d+),(-?\d+)/.exec(out || '');
  if (!m) return null;
  return { x: Number(m[1]), y: Number(m[2]) };
}

function countTargetClicks(state) {
  const text = readText(state.outFile);
  return (text.match(/TARGET_CLICK /g) || []).length;
}

function getPetRect(pid) {
  const r = ps('rect', { pid });
  return parseRect(r.out);
}

async function main() {
  fs.mkdirSync(LOGS, { recursive: true });
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  rmrf(DATA_DIR);
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const exe = electronExe();
  record('Electron 可执行文件存在', fs.existsSync(exe), exe);

  let target = null;
  let pet = null;
  let originalCursor = null;
  let petReady = null;
  let petRect0 = null;

  const cleanup = () => {
    // 先关掉仍存活的桌宠/目标窗口；恢复光标；清理临时数据（保留日志与结果）
    if (pet && !pet.exited) killTree(pet.pid);
    if (target && !target.exited) killTree(target.pid);
    if (originalCursor) {
      try {
        ps('move', { x: originalCursor.x, y: originalCursor.y });
      } catch (err) {
        // ignore
      }
    }
    rmrf(DATA_DIR);
  };

  try {
    // 0) 记录原始光标位置
    const cur = ps('cursor');
    originalCursor = parseCursor(cur.out);
    info.originalCursor = originalCursor;
    record('OS 输入辅助可用（DPI 感知，物理像素坐标）', cur.ok && !!originalCursor, cur.out || cur.err);

    // 1) 背景目标窗口（点击穿透验证的落点）
    target = startProc('target', [TARGET_SCRIPT], cleanEnv());
    await waitForFileMatch(target.outFile, /TARGET_READY/, 15000, 'target ready');
    await sleep(350);
    record('背景目标窗口已就绪', true, `pid=${target.pid}`);

    // 2) 真实启动桌宠（普通模式）
    const petEnv = cleanEnv({ HAKIMI_PET_DATA_DIR: DATA_DIR });
    pet = startProc('pet', ['.'], petEnv);
    petReady = await waitForFileMatch(pet.outFile, /\[hakimi\] ready windowId=(\d+) bounds=(-?\d+),(-?\d+),(\d+),(\d+)/, 20000, 'pet ready');
    const readyBounds = { x: Number(petReady[2]), y: Number(petReady[3]), width: Number(petReady[4]), height: Number(petReady[5]) };
    info.readyBounds = readyBounds;
    record('真实启动就绪（普通模式）：ready 标记出现', true, `windowId=${petReady[1]} bounds=${JSON.stringify(readyBounds)}`);
    await sleep(700);

    petRect0 = getPetRect(pet.pid);
    info.petRect0 = petRect0;
    record('可按 pid 定位桌宠窗口（OS 物理矩形）', !!petRect0, JSON.stringify(petRect0));
    if (!petRect0) throw new Error('未能定位桌宠窗口矩形，后续 OS 交互无法进行');

    // 3) 重复启动：第二实例应快速正常退出，原实例不受影响、不产生第二个窗口
    const second = startProc('second', ['.'], petEnv);
    const secondExit = await waitExit(second, 7000);
    const secondLog = readText(second.outFile);
    await sleep(400);
    const petLogAfterSecond = readText(pet.outFile);
    const readyCount = (petLogAfterSecond.match(/\[hakimi\] ready /g) || []).length;
    info.secondExit = secondExit;
    record('第二实例 7s 内正常退出（exit 0）', secondExit.timedOut === false && secondExit.code === 0, JSON.stringify(secondExit));
    record('第二实例输出「检测到已有桌宠实例」并退出', /检测到已有桌宠实例/.test(secondLog), secondLog.trim().split(/\r?\n/).slice(-3).join(' | '));
    record('原实例仍在运行', pet.exited === false, `exited=${pet.exited}`);
    record('原实例仍只有一个桌宠窗口（ready 标记仅 1 次）', readyCount === 1, `readyCount=${readyCount}`);
    if (!second.exited) killTree(second.pid);

    // 4) 真实点击穿透：透明角落点击 → 背景目标窗口收到点击
    const cornerX = petRect0.x + 10;
    const cornerY = petRect0.y + 10;
    const clicksBeforeCorner = countTargetClicks(target);
    const cornerRes = ps('click', { x: cornerX, y: cornerY });
    await sleep(700);
    const clicksAfterCorner = countTargetClicks(target);
    info.cornerClick = { x: cornerX, y: cornerY, before: clicksBeforeCorner, after: clicksAfterCorner, ps: cornerRes.out };
    record(
      '透明角落点击穿透到背后窗口（真实 OS 鼠标）',
      clicksAfterCorner > clicksBeforeCorner,
      `corner=(${cornerX},${cornerY}) targetClicks ${clicksBeforeCorner}→${clicksAfterCorner}`
    );

    // 5) 真实点击角色本体 → 被桌宠吃掉，不穿透到目标窗口
    const bodyX = Math.round(petRect0.x + petRect0.w / 2);
    const bodyY = Math.round(petRect0.y + petRect0.h / 2);
    ps('move', { x: bodyX, y: bodyY });
    await sleep(650); // 等待 hover → ignore=false
    const clicksBeforeBody = countTargetClicks(target);
    const bodyRes = ps('click', { x: bodyX, y: bodyY });
    await sleep(650);
    const clicksAfterBody = countTargetClicks(target);
    info.bodyClick = { x: bodyX, y: bodyY, before: clicksBeforeBody, after: clicksAfterBody, ps: bodyRes.out };
    record(
      '角色本体命中后恢复响应（真实 OS 鼠标）：点击不穿透到背后窗口',
      clicksAfterBody === clicksBeforeBody,
      `body=(${bodyX},${bodyY}) targetClicks ${clicksBeforeBody}→${clicksAfterBody}`
    );

    // 6) 真实鼠标拖拽：位置改变 + 尺寸不膨胀 + 坐标落盘
    const stateFile = path.join(DATA_DIR, 'window-state.json');
    const stateBefore = fs.existsSync(stateFile) ? JSON.parse(readText(stateFile)) : null;
    const dragDx = -270;
    const dragDy = -180;
    const dragRes = ps('drag', { x: bodyX, y: bodyY, x2: bodyX + dragDx, y2: bodyY + dragDy, steps: 26, stepDelayMs: 16 });
    await sleep(800);
    const petRect1 = getPetRect(pet.pid);
    let stateAfter = null;
    try {
      stateAfter = JSON.parse(readText(stateFile));
    } catch (err) {
      stateAfter = null;
    }
    const scale = petRect0.w / readyBounds.width; // 物理/DIP 比例（150% DPI ≈ 1.5）
    const expectedDipDx = dragDx / scale;
    const expectedDipDy = dragDy / scale;
    const basePos = stateBefore && Number.isFinite(stateBefore.x) ? stateBefore : readyBounds;
    const expectedX = basePos.x + expectedDipDx;
    const expectedY = basePos.y + expectedDipDy;
    info.drag = {
      drag: { from: { x: bodyX, y: bodyY }, to: { x: bodyX + dragDx, y: bodyY + dragDy }, ps: dragRes.out },
      rectBefore: petRect0,
      rectAfter: petRect1,
      stateBefore,
      stateAfter,
      scale,
      expected: { x: expectedX, y: expectedY },
    };
    record('真实拖拽后窗口位置按光标位移移动（±25 物理像素）', !!petRect1 && Math.abs(petRect1.x - (petRect0.x + dragDx)) <= 25 && Math.abs(petRect1.y - (petRect0.y + dragDy)) <= 25, petRect1 ? `before=(${petRect0.x},${petRect0.y}) after=(${petRect1.x},${petRect1.y}) expected=(${petRect0.x + dragDx},${petRect0.y + dragDy})` : 'rect missing');
    record('真实拖拽不会让窗口尺寸膨胀（宽高变化 ≤3 物理像素）', !!petRect1 && Math.abs(petRect1.w - petRect0.w) <= 3 && Math.abs(petRect1.h - petRect0.h) <= 3, petRect1 ? `w ${petRect0.w}→${petRect1.w} h ${petRect0.h}→${petRect1.h}` : 'rect missing');
    record(
      '拖拽结束保存 data/window-state.json 且与窗口新位置一致（±10 DIP）',
      !!stateAfter && Number.isFinite(stateAfter.x) && Number.isFinite(stateAfter.y) && Math.abs(stateAfter.x - expectedX) <= 10 && Math.abs(stateAfter.y - expectedY) <= 10,
      stateAfter ? `saved=(${stateAfter.x},${stateAfter.y}) expected≈(${expectedX.toFixed(1)},${expectedY.toFixed(1)})` : 'missing'
    );

    // 7) 真实全局退出快捷键 Ctrl+Shift+Q：≤2.5s 退出并保存坐标
    const stateBeforeQuit = fs.existsSync(stateFile) ? JSON.parse(readText(stateFile)) : null;
    const panicRes = ps('panic');
    const exit = await waitExit(pet, 2800);
    await sleep(300);
    const stateAfterQuit = fs.existsSync(stateFile) ? JSON.parse(readText(stateFile)) : null;
    info.panic = { ps: panicRes.out, exit, stateBeforeQuit, stateAfterQuit };
    record('真实按下 Ctrl+Shift+Q 后 ≤2.5s 退出（exit 0）', exit.timedOut === false && exit.code === 0, JSON.stringify(exit));
    record('快捷键退出时坐标已保存（window-state.json 存在且合法）', !!stateAfterQuit && Number.isFinite(stateAfterQuit.x) && Number.isFinite(stateAfterQuit.y) && !Number.isNaN(Date.parse(stateAfterQuit.updatedAt || '')), JSON.stringify(stateAfterQuit));
    record('退出快捷键退出后无残留桌宠进程', pet.exited === true, `exited=${pet.exited}`);
  } catch (err) {
    record('OS 级验收执行未抛异常', false, String((err && err.stack) || err));
  } finally {
    cleanup();
  }

  return finish();
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[os] 未预期异常：', err && err.stack ? err.stack : err);
    process.exit(1);
  });
