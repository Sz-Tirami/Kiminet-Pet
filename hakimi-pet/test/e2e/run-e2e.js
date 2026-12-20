'use strict';

/**
 * Hakimi 桌宠 · e2e 自检编排器（`npm run test:e2e`）
 *
 * 对多个场景依次以临时目录启动真实 Electron 应用（`electron . --self-test`）：
 *   vector     空皮肤目录（矢量兜底 + 完整交互 + 截图 + 单实例 + 动态换装）
 *   external   外部皮肤 fixture 副本（6 态外部图、png>gif、gif、动态回退/恢复）
 *   corrupt    损坏皮肤 fixture 副本（魔数错误 + 截断图 → 回退矢量 + warn）
 *   offscreen  quick：window-state 预置屏外坐标 (-5000,-5000) → 启动自动回正
 *   saved      quick：window-state 预置合法坐标 (300,200) → 启动恢复
 *
 * 每个场景：
 *  - 清空 ELECTRON_RUN_AS_NODE / HTTP(S)_PROXY / NODE_USE_ENV_PROXY（避免渲染进程被代理环境干扰）
 *  - HAKIMI_PET_DATA_DIR / HAKIMI_PET_SKIN_DIR 指向 test/artifacts/e2e 下临时目录，不污染真实 data/ 与 skins/default
 *  - 捕获 stdout/stderr 到 test/artifacts/e2e/logs/，校验退出码、SELF-TEST PASS、stderr 无错误、window-state.json
 *  - 校验产物：self-test-<scenario>.json、screenshots-<scenario>.json、截图 PNG（纯 Node 解码校验尺寸/存在）
 *  - 结束后清理临时数据/皮肤目录（--keep 保留）；保留日志/截图/JSON 作为证据
 *
 * 用法：
 *   node test/e2e/run-e2e.js                # 全部场景
 *   node test/e2e/run-e2e.js --only=vector  # 只跑指定场景（逗号分隔）
 *   node test/e2e/run-e2e.js --keep         # 保留临时 data/skin 目录
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const png = require('../fixtures/png-lib.js');
const geometry = require('../../src/shared/geometry.js');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const ARTIFACTS = path.join(APP_ROOT, 'test', 'artifacts', 'e2e');
const LOGS_DIR = path.join(ARTIFACTS, 'logs');
const FIXTURES_SKINS = path.join(APP_ROOT, 'test', 'fixtures', 'skins');
const REAL_DATA = path.join(APP_ROOT, 'data');
const REAL_SKINS = path.join(APP_ROOT, 'skins', 'default');

const PROXY_ENV_KEYS = [
  'ELECTRON_RUN_AS_NODE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'http_proxy',
  'https_proxy',
  'NODE_USE_ENV_PROXY',
];

const SCENARIOS = [
  { name: 'vector', quick: false, skin: 'empty', seed: null, expectedScreenshots: 8 },
  { name: 'external', quick: false, skin: 'external', seed: null, expectedScreenshots: 6 },
  { name: 'corrupt', quick: false, skin: 'corrupt', seed: null, expectedScreenshots: 7 },
  { name: 'offscreen', quick: true, skin: 'empty', seed: { x: -5000, y: -5000 }, expectedScreenshots: 0 },
  { name: 'saved', quick: true, skin: 'empty', seed: { x: 300, y: 200 }, expectedScreenshots: 0 },
];

function resolveElectronExe() {
  try {
    const p = require('electron');
    if (typeof p === 'string' && p && fs.existsSync(p)) return p;
  } catch (err) {
    // ignore
  }
  const fallback = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fallback;
}

function parseArgs(argv) {
  const args = { only: null, keep: false };
  for (const a of argv) {
    if (a === '--keep') args.keep = true;
    else if (a.startsWith('--only=')) args.only = a.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
  }
  return args;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of PROXY_ENV_KEYS) delete env[key];
  delete env.HAKIMI_PET_SELF_TEST;
  delete env.HAKIMI_PET_DEV;
  delete env.HAKIMI_PET_DATA_DIR;
  delete env.HAKIMI_PET_SKIN_DIR;
  delete env.HAKIMI_PET_E2E_SCENARIO;
  delete env.HAKIMI_PET_E2E_QUICK;
  delete env.HAKIMI_PET_E2E_SEED_POS;
  delete env.HAKIMI_PET_E2E_ISOLATE_MOUSE;
  // 合成输入自检时隔离真实 OS 光标（保持 OS 穿透、不转发真实鼠标事件、拖拽用冻结光标），
  // 避免用户真实鼠标移动导致自检抖动；真实 OS 级行为由 test/e2e/os-level.js 验证。
  return { ...env, HAKIMI_PET_E2E_ISOLATE_MOUSE: '1', ...extra };
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch (err) {
    // ignore
  }
}

function listFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const ent of entries) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(path.join(d, ent.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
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
    child.on('error', (err) => finish({ code: null, signal: null, error: String((err && err.message) || err), timedOut: false }));
    child.on('exit', (code, signal) => finish({ code, signal, timedOut: false }));
  });
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

function copyDir(src, dst) {
  fs.cpSync(src, dst, { recursive: true });
}

/**
 * 检查 stderr 是否出现非预期错误。
 * 允许：
 *  - corrupt 场景下损坏图片（focus.png 截断）引发的资源解码/加载错误（异常数据下的非致命噪声）
 *  - [Hakimi][skin] 皮肤告警（console.warn 走 stderr，属预期非致命信息；正常场景不应出现）
 *  - [UNDICI-EHPA] 代理环境告警（按 Lead 提示已清除代理环境变量，不应出现；出现则不算应用错误）
 */
function scanStderr(scenario, lines) {
  const bad = [];
  const allowed = [];
  const patterns = [
    { name: 'uncaught-exception', re: /\b(Uncaught|uncaughtException|UnhandledPromiseRejection|Unhandled rejection)\b/ },
    { name: 'js-error', re: /\b(TypeError|ReferenceError|SyntaxError|RangeError|ERR_ASSERTION)\b/ },
    { name: 'module-missing', re: /Cannot find module|MODULE_NOT_FOUND/ },
    { name: 'csp', re: /Content Security Policy|Content-Security-Policy|CSP violation/i },
    { name: 'security-warning', re: /Electron Security Warning/i },
    { name: 'fail-marker', re: /SELF-TEST FAIL|自检执行抛出异常|启动失败|加载自检脚本失败/ },
    { name: 'generic-error', re: /\bERROR\b|\[error\]|\bError:/i },
  ];
  for (const raw of lines) {
    const line = String(raw).trim();
    if (!line) continue;
    let matched = null;
    for (const p of patterns) {
      if (p.re.test(line)) {
        matched = p.name;
        break;
      }
    }
    if (!matched) continue;
    // 允许项
    if (/\[Hakimi\]\[skin\]/.test(line)) {
      allowed.push({ kind: 'skin-warning', line });
      continue;
    }
    if (/\[UNDICI-EHPA\]/.test(line)) {
      allowed.push({ kind: 'env-proxy-noise', line });
      continue;
    }
    if (scenario === 'corrupt' && /(focus\.png|Error decoding image|Failed to load resource|ERR_INVALID|ERR_FAILED)/i.test(line)) {
      allowed.push({ kind: 'corrupt-image-noise', line });
      continue;
    }
    bad.push({ kind: matched, line });
  }
  return { bad, allowed };
}

function writeLog(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

async function runScenario(scenario, opts) {
  const name = scenario.name;
  const dataDir = path.join(ARTIFACTS, `e2e-data-${name}`);
  const skinDir = path.join(ARTIFACTS, `e2e-skins-${name}`);
  const stdoutFile = path.join(LOGS_DIR, `${name}.stdout.log`);
  const stderrFile = path.join(LOGS_DIR, `${name}.stderr.log`);
  const stdoutLines = [];
  const stderrLines = [];
  const checks = [];
  const failures = [];
  const add = (ok, label, detail) => {
    checks.push({ ok: !!ok, label, detail: detail === undefined ? '' : String(detail) });
    if (!ok) failures.push(detail ? `${label}: ${detail}` : label);
    console.log(`    [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` — ${detail}` : ''}`);
  };

  console.log(`\n=== 场景 ${name}（${scenario.quick ? 'quick' : 'full'}）===`);

  // 清理并准备临时目录
  rmrf(dataDir);
  rmrf(skinDir);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(skinDir, { recursive: true });
  if (scenario.skin === 'external') copyDir(path.join(FIXTURES_SKINS, 'external'), skinDir);
  else if (scenario.skin === 'corrupt') copyDir(path.join(FIXTURES_SKINS, 'corrupt'), skinDir);
  if (scenario.seed) {
    fs.writeFileSync(
      path.join(dataDir, 'window-state.json'),
      `${JSON.stringify({ x: scenario.seed.x, y: scenario.seed.y, updatedAt: new Date().toISOString() }, null, 2)}\n`
    );
  }
  // 清理旧产物（避免陈旧文件掩盖问题）
  for (const f of fs.readdirSync(ARTIFACTS)) {
    if (f.startsWith(`${name}-`) && f.endsWith('.png')) rmrf(path.join(ARTIFACTS, f));
    if (f === `self-test-${name}.json` || f === `screenshots-${name}.json`) rmrf(path.join(ARTIFACTS, f));
  }

  const env = cleanEnv({
    HAKIMI_PET_DATA_DIR: dataDir,
    HAKIMI_PET_SKIN_DIR: skinDir,
    HAKIMI_PET_E2E_SCENARIO: name,
  });
  if (scenario.quick) env.HAKIMI_PET_E2E_QUICK = '1';
  if (scenario.seed) env.HAKIMI_PET_E2E_SEED_POS = `${scenario.seed.x},${scenario.seed.y}`;

  const electronExe = resolveElectronExe();
  add(fs.existsSync(electronExe), 'Electron 可执行文件存在', electronExe);
  if (!fs.existsSync(electronExe)) {
    return { name, ok: false, checks, failures, pid: null, stdoutLines, stderrLines };
  }

  const timeoutMs = scenario.quick ? 75000 : 180000;
  const started = Date.now();
  console.log(`    启动：${electronExe} ${APP_ROOT} --self-test（dataDir=${path.relative(APP_ROOT, dataDir)}）`);
  const child = spawn(electronExe, [APP_ROOT, '--self-test'], {
    cwd: APP_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pid = child.pid;
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        stdoutLines.push(line);
        console.log(`    | ${line}`);
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        stderrLines.push(line);
        console.log(`    ! ${line}`);
      }
    }
  });
  const exit = await waitExit(child, timeoutMs);
  const durationMs = Date.now() - started;
  writeLog(stdoutFile, `${stdoutLines.join('\n')}\n`);
  writeLog(stderrFile, `${stderrLines.join('\n')}\n`);
  console.log(`    退出：code=${exit.code} signal=${exit.signal} timedOut=${exit.timedOut} 用时=${(durationMs / 1000).toFixed(1)}s`);

  add(exit.timedOut !== true, '进程在超时前退出', `${(durationMs / 1000).toFixed(1)}s / 上限 ${(timeoutMs / 1000).toFixed(0)}s`);
  add(exit.code === 0, '退出码为 0（SELF-TEST PASS）', `code=${exit.code} signal=${exit.signal} error=${exit.error || ''}`);
  add(stdoutLines.some((l) => l.includes('SELF-TEST PASS')), 'stdout 含 SELF-TEST PASS', '');
  add(!stderrLines.some((l) => l.includes('SELF-TEST FAIL')), 'stderr 无 SELF-TEST FAIL', '');
  const readyLine = stdoutLines.find((l) => l.startsWith('[hakimi] ready windowId='));
  add(!!readyLine, 'stdout 含就绪标记 [hakimi] ready windowId=... bounds=...', readyLine || 'missing');
  let readyBounds = null;
  if (readyLine) {
    const m = /bounds=(-?\d+),(-?\d+),(\d+),(\d+)/.exec(readyLine);
    if (m) readyBounds = { x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) };
    add(!!readyBounds, '就绪标记 bounds 可解析', readyBounds ? JSON.stringify(readyBounds) : readyLine);
  }

  // stderr 扫描
  const scan = scanStderr(name, stderrLines);
  add(scan.bad.length === 0, 'stderr 无错误/异常/CSP/安全警告（排除预期 warn）', scan.bad.map((b) => `${b.kind}: ${b.line}`).join(' | '));
  if (scan.allowed.length) {
    console.log(`    允许的 stderr 非致命输出：${scan.allowed.length} 行（skin-warning=${scan.allowed.filter((a) => a.kind === 'skin-warning').length}, other=${scan.allowed.filter((a) => a.kind !== 'skin-warning').length}）`);
  }
  if (name === 'vector' || name === 'external') {
    add(scan.allowed.filter((a) => a.kind === 'corrupt-image-noise').length === 0, '正常场景无损坏图片噪声', '');
    add(scan.allowed.filter((a) => a.kind === 'env-proxy-noise').length === 0, '无代理环境噪声（已清除代理变量）', '');
  }

  // 自检结果 JSON
  const resultFile = path.join(ARTIFACTS, `self-test-${name}.json`);
  let result = null;
  add(fs.existsSync(resultFile), '自检结果 JSON 已生成', path.relative(APP_ROOT, resultFile));
  if (fs.existsSync(resultFile)) {
    try {
      result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    } catch (err) {
      result = null;
    }
    add(!!result, '自检结果 JSON 可解析', '');
    if (result) {
      add(result.ok === true, '自检结果 ok=true', `failures=${(result.failures || []).join(' || ')}`);
      add(Array.isArray(result.failures) && result.failures.length === 0, '自检 failures 为空', (result.failures || []).join(' || '));
      const passed = (result.checks || []).filter((c) => c.ok).length;
      const total = (result.checks || []).length;
      const minChecks = scenario.quick ? 8 : 60;
      add(total >= minChecks && passed === total, `自检检查项全部通过（${passed}/${total}，至少 ${minChecks} 项）`, '');
      if (result.skipped && result.skipped.length) {
        console.log(`    自检跳过项：${result.skipped.map((s) => s.name).join('; ')}`);
      }
    }
  }

  // 截图产物校验
  if (scenario.expectedScreenshots > 0) {
    const pngs = fs.readdirSync(ARTIFACTS).filter((f) => f.startsWith(`${name}-`) && f.endsWith('.png')).sort();
    add(pngs.length >= scenario.expectedScreenshots, `截图数量 ≥ ${scenario.expectedScreenshots}（实际 ${pngs.length}）`, pngs.join(', '));
    let decodeOk = 0;
    const badPng = [];
    for (const p of pngs) {
      try {
        const img = png.decodePNG(fs.readFileSync(path.join(ARTIFACTS, p)));
        if (img.width >= 220 && img.height >= 260 && Math.abs(img.width / img.height - 320 / 380) < 0.02) decodeOk++;
        else badPng.push(`${p}:${img.width}x${img.height}`);
      } catch (err) {
        badPng.push(`${p}:${err.message}`);
      }
    }
    add(decodeOk === pngs.length, `全部截图可解码且为 320:380 比例（${decodeOk}/${pngs.length}）`, badPng.join(', '));
    const shotsJson = path.join(ARTIFACTS, `screenshots-${name}.json`);
    add(fs.existsSync(shotsJson), '截图分析 JSON 已生成', path.relative(APP_ROOT, shotsJson));
  }

  // window-state.json 校验（退出后）
  const stateFile = path.join(dataDir, 'window-state.json');
  add(fs.existsSync(stateFile), '退出后 data/window-state.json 存在', path.relative(APP_ROOT, stateFile));
  if (fs.existsSync(stateFile)) {
    let ws = null;
    try {
      ws = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch (err) {
      ws = null;
    }
    add(!!ws && Number.isFinite(ws.x) && Number.isFinite(ws.y) && !Number.isNaN(Date.parse(ws.updatedAt)), 'window-state.json 结构合法（x/y 数值 + updatedAt ISO）', JSON.stringify(ws));
    if (ws) {
      const displays = result && result.info && result.info.displays;
      if (scenario.seed && displays && displays.length) {
        const expectedSize =
          (result && result.info && result.info.debugInitial && result.info.debugInitial.windowSize) || {
            width: 240,
            height: 285,
          };
        const expected = geometry.ensureWindowVisible({ x: scenario.seed.x, y: scenario.seed.y }, expectedSize, displays);
        add(Math.abs(ws.x - expected.x) <= 3 && Math.abs(ws.y - expected.y) <= 3, `window-state 保存坐标符合预期（seed ${scenario.seed.x},${scenario.seed.y} → ${expected.x},${expected.y}）`, `actual=${ws.x},${ws.y}`);
      }
      if (name === 'offscreen') {
        const displays2 = (result && result.info && result.info.displays) || [];
        const inside = displays2.some((d) => ws.x >= d.workArea.x - 1 && ws.y >= d.workArea.y - 1);
        add(ws.x > -4000 && ws.y > -4000 && inside, '屏外种子坐标已回正并保存（不再是 -5000,-5000）', JSON.stringify({ x: ws.x, y: ws.y }));
      }
      if (name === 'saved') {
        add(Math.abs(ws.x - 300) <= 3 && Math.abs(ws.y - 200) <= 3, '合法种子坐标 (300,200) 被恢复并保存', JSON.stringify({ x: ws.x, y: ws.y }));
      }
    }
    // 证据留存
    try {
      writeLog(path.join(LOGS_DIR, `${name}.window-state.json`), fs.readFileSync(stateFile, 'utf8'));
    } catch (err) {
      // ignore
    }
  }

  // 子进程残留检查
  const alive = pidAlive(pid);
  add(!alive, '本次启动的 Electron 进程已退出（无残留）', `pid=${pid}`);

  // 清理临时目录（默认）
  if (!opts.keep) {
    rmrf(dataDir);
    rmrf(skinDir);
  } else {
    console.log(`    --keep：保留 ${path.relative(APP_ROOT, dataDir)} 与 ${path.relative(APP_ROOT, skinDir)}`);
  }

  return {
    name,
    ok: failures.length === 0,
    checks,
    failures,
    pid,
    exit,
    durationMs,
    readyLine,
    readyBounds,
    stdoutFile: path.relative(APP_ROOT, stdoutFile),
    stderrFile: path.relative(APP_ROOT, stderrFile),
    resultFile: fs.existsSync(resultFile) ? path.relative(APP_ROOT, resultFile) : null,
    selfTest: result
      ? {
          ok: result.ok,
          checks: (result.checks || []).length,
          failed: (result.failures || []).length,
          skipped: (result.skipped || []).length,
          durationMs: result.durationMs,
          info: result.info,
        }
      : null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  // 清理旧日志
  for (const f of fs.readdirSync(LOGS_DIR)) rmrf(path.join(LOGS_DIR, f));

  const beforeRealData = listFiles(REAL_DATA);
  const beforeRealSkins = listFiles(REAL_SKINS);

  const selected = SCENARIOS.filter((s) => !args.only || args.only.includes(s.name));
  if (!selected.length) {
    console.error(`没有匹配的场景：${(args.only || []).join(',')}；可选：${SCENARIOS.map((s) => s.name).join(', ')}`);
    process.exit(2);
  }

  console.log('Hakimi 桌宠 · e2e 自检（真实 Electron 启动）');
  console.log(`应用目录：${APP_ROOT}`);
  console.log(`Electron：${resolveElectronExe()}`);
  console.log(`场景：${selected.map((s) => s.name).join(', ')}`);

  const results = [];
  for (const scenario of selected) {
    let r;
    try {
      r = await runScenario(scenario, args);
    } catch (err) {
      console.error(`场景 ${scenario.name} 编排异常：${err && err.stack ? err.stack : err}`);
      r = { name: scenario.name, ok: false, failures: [`编排异常：${err && err.message ? err.message : err}`], checks: [], exit: null };
    }
    results.push(r);
  }

  // 真实 data/ 与 skins/default 污染检查
  const afterRealData = listFiles(REAL_DATA);
  const afterRealSkins = listFiles(REAL_SKINS);
  const dataAdded = afterRealData.filter((f) => !beforeRealData.includes(f));
  const dataRemoved = beforeRealData.filter((f) => !afterRealData.includes(f));
  const skinsAdded = afterRealSkins.filter((f) => !beforeRealSkins.includes(f));
  const skinsRemoved = beforeRealSkins.filter((f) => !afterRealSkins.includes(f));
  const allowedDataRuntime = (f) => f === 'window-state.json' || f === 'window-state.json.tmp' || f.startsWith('electron/');
  const unexpectedData = [...dataAdded, ...dataRemoved].filter((f) => !allowedDataRuntime(f));
  const unexpectedSkins = [...skinsAdded, ...skinsRemoved];
  const allowedDefaultSkinFiles = new Set([
    'README.md',
    'idle.png',
    'chatting.png',
    'focus.png',
    'praise.png',
    'hiss.png',
    'remind.png',
  ]);
  const unexpectedDefaultSkinFiles = afterRealSkins.filter((f) => !allowedDefaultSkinFiles.has(f));
  const isolation = {
    realData: { before: beforeRealData, after: afterRealData, added: dataAdded, removed: dataRemoved, unexpected: unexpectedData },
    realSkins: { before: beforeRealSkins, after: afterRealSkins, added: skinsAdded, removed: skinsRemoved, unexpected: unexpectedSkins },
  };

  console.log('\n=== 真实目录隔离检查 ===');
  console.log(`data/ 文件：${JSON.stringify(afterRealData)}`);
  if (dataAdded.length || dataRemoved.length) {
    console.log(`data/ 变化：新增 ${JSON.stringify(dataAdded)} 删除 ${JSON.stringify(dataRemoved)}（运行期允许文件：window-state.json、electron/**）`);
  }
  const dataOk = unexpectedData.length === 0;
  console.log(`  [${dataOk ? 'PASS' : 'FAIL'}] 真实 data/ 无测试残留（除允许的运行期文件）${dataOk ? '' : ` unexpected=${JSON.stringify(unexpectedData)}`}`);
  const skinsOk = unexpectedSkins.length === 0 && unexpectedDefaultSkinFiles.length === 0;
  console.log(`  [${skinsOk ? 'PASS' : 'FAIL'}] 真实 skins/default/ 无污染且仅含官方默认立绘与 README${skinsOk ? '' : ` files=${JSON.stringify(afterRealSkins)} unexpected=${JSON.stringify([...unexpectedSkins, ...unexpectedDefaultSkinFiles])}`}`);

  // 汇总
  const summary = {
    generatedAt: new Date().toISOString(),
    appRoot: APP_ROOT,
    electron: resolveElectronExe(),
    scenarios: results.map((r) => ({
      name: r.name,
      ok: r.ok,
      failures: r.failures || [],
      checks: (r.checks || []).length,
      exit: r.exit || null,
      durationMs: r.durationMs || null,
      readyLine: r.readyLine || null,
      logs: { stdout: r.stdoutFile, stderr: r.stderrFile },
      selfTest: r.selfTest ? { ok: r.selfTest.ok, checks: r.selfTest.checks, failed: r.selfTest.failed, skipped: r.selfTest.skipped, durationMs: r.selfTest.durationMs } : null,
    })),
    isolation: { dataOk, skinsOk, ...isolation },
  };
  const summaryFile = path.join(ARTIFACTS, 'e2e-summary.json');
  fs.writeFileSync(summaryFile, `${JSON.stringify(summary, null, 2)}\n`);

  console.log('\n=== 汇总 ===');
  for (const r of results) {
    const st = r.selfTest ? `selfChecks=${r.selfTest.checks} failed=${r.selfTest.failed} skipped=${r.selfTest.skipped}` : 'selfTest=n/a';
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(10)} exit=${r.exit ? r.exit.code : 'n/a'} ${(r.durationMs / 1000).toFixed(1)}s ${st}`);
    for (const f of r.failures || []) console.log(`        - ${f}`);
  }
  console.log(`  隔离：data/=${dataOk ? 'PASS' : 'FAIL'} skins/default/=${skinsOk ? 'PASS' : 'FAIL'}`);
  console.log(`  日志：${path.relative(APP_ROOT, LOGS_DIR)}/；截图与 JSON：${path.relative(APP_ROOT, ARTIFACTS)}/`);
  console.log(`  汇总 JSON：${path.relative(APP_ROOT, summaryFile)}`);

  const allOk = results.every((r) => r.ok) && dataOk && skinsOk;
  console.log(`\nE2E RESULT: ${allOk ? 'PASS' : 'FAIL'}（${results.filter((r) => r.ok).length}/${results.length} 场景通过）`);
  process.exit(allOk ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`e2e 编排器异常：${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}

module.exports = { main, SCENARIOS, scanStderr };
