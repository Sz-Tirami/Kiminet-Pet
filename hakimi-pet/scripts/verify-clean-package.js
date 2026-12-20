'use strict';

/**
 * 出厂净身自动体检扫描器（Task 4.1 · 模块 B）
 *
 * 用途：校验便携版目录是否「干净、完整、不含任何老板的私人数据」。
 * 导出：verifyPortablePackage(portableDir, options) -> { ok, portableDir, checks, failures }
 * 直接运行：node scripts/verify-clean-package.js [可选：便携版目录]
 *           打印中文体检清单；任一项不合格时以非零退出码结束。
 *
 * 本脚本只读，不修改、不删除被检查目录里的任何文件。
 */
const fs = require('node:fs');
const path = require('node:path');
const { getIcoSignatureSlice, isWindowsPeExe } = require('./embed-exe-icon.js');

const DEFAULT_PORTABLE_DIR = path.resolve(__dirname, '..', '..', '打包分享版', 'Kiminet Pet-windows_v1.1');

const EXE_NAME = '基米奈桌宠.exe';
const REQUIRED_SKINS = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];
const REQUIRED_ASSETS = [
  ['src/main/assets/tray-icon.png', '托盘图标 tray-icon.png', 'art-tray-icon'],
  ['src/main/assets/app-icon.png', '主进程图标 app-icon.png', 'art-main-app-icon'],
  ['src/renderer/assets/app-icon.png', '渲染层图标 app-icon.png', 'art-renderer-app-icon'],
];
const TEXT_EXTS = new Set(['.js', '.json', '.html', '.css', '.md', '.txt']);

// 真实 API Key 特征（宁可只匹配长串，避免误伤普通代码）
const SECRET_PATTERNS = [
  { name: '疑似 sk- 接口密钥', re: /sk-[A-Za-z0-9_-]{20,}/g },
  { name: '疑似 Google AIza 密钥', re: /AIza[0-9A-Za-z_-]{30,}/g },
];

// 开发机个人绝对路径（反斜杠与正斜杠两种写法都查）
const PERSONAL_PATTERNS = [
  { name: '开发机个人用户目录', re: /[Cc]:[\\/]+Users[\\/]+王涵信/g },
  { name: '开发机资料盘路径', re: /[Gg]:[\\/]+资料/g },
];

// default-settings.json 里不允许出现「非空密钥」的键名
const SECRET_KEY_RE = /(api_?key|ai_?key|access_?key|secret_?key|private_?key|^key$|secret|token|password|^auth)/i;
// 隐私 / 敏感能力相关的键名（其布尔值不得为开启状态）
const PRIVACY_KEY_RE = /(privacy|consent|capture|screen|monitor|watch|record|telemetry|study_?folder|study_?mode|study_?guard|memory|sandbox|auto_?start|openAtLogin|loginItem)/i;
const ENABLE_FLAG_RE = /^(enabled|enable|allowed|allow|consent|consented|on|active|granted|auto)$/i;

function maskSnippet(text) {
  const s = String(text || '');
  if (s.length <= 10) return '***';
  return `${s.slice(0, 6)}***${s.slice(-2)}`;
}

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch (_) {
    return null;
  }
}

function isNonEmptyFile(p) {
  const st = statSafe(p);
  return !!st && st.isFile() && st.size > 0;
}

function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function walkDirs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return out;
  }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      const full = path.join(dir, ent.name);
      out.push(full);
      walkDirs(full, out);
    }
  }
  return out;
}

function isTruthyFlag(v) {
  return v === true || v === 1 || (typeof v === 'string' && ['true', 'on', '1', 'yes'].includes(v.trim().toLowerCase()));
}

function collectSettingViolations(value, keyPath, privacyCtx, out) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => collectSettingViolations(item, `${keyPath}[${i}]`, privacyCtx, out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const p = keyPath ? `${keyPath}.${k}` : k;
      const inPrivacy = privacyCtx || PRIVACY_KEY_RE.test(k);
      collectSettingViolations(v, p, inPrivacy, out);
    }
    return;
  }
  const leafKey = String(keyPath).split('.').pop() || '';
  if (typeof value === 'string' && SECRET_KEY_RE.test(leafKey) && value.trim() !== '') {
    out.push(`${keyPath} 含非空密钥值`);
  }
  if (privacyCtx && ENABLE_FLAG_RE.test(leafKey) && isTruthyFlag(value)) {
    out.push(`${keyPath} 隐私开关处于开启状态`);
  }
  if (PRIVACY_KEY_RE.test(leafKey) && isTruthyFlag(value)) {
    out.push(`${keyPath} 隐私开关处于开启状态`);
  }
}

function verifyPortablePackage(portableDir = DEFAULT_PORTABLE_DIR) {
  const dir = path.resolve(portableDir || DEFAULT_PORTABLE_DIR);
  const checks = [];
  const add = (group, id, label, ok, detail = '') => {
    checks.push({ group, id, label, ok: !!ok, detail: detail || '' });
  };

  // ---------------------------------------------------------------- 1. 结构完整
  const dirExists = !!statSafe(dir) && statSafe(dir).isDirectory();
  add('结构', 'dir-exists', '便携版目录存在', dirExists, dirExists ? dir : `未找到目录：${dir}`);
  if (!dirExists) {
    const report = buildReport(dir, checks);
    return report;
  }

  const appDir = path.join(dir, 'resources', 'app');
  const exePath = path.join(dir, EXE_NAME);
  const exeStat = statSafe(exePath);
  add('结构', 'structure-exe', `主程序 ${EXE_NAME} 存在且非空`, !!exeStat && exeStat.isFile() && exeStat.size > 0, exeStat ? `${Math.round(exeStat.size / 1024 / 1024)} MB` : '缺失');

  // 若为真实 Windows PE 可执行文件且存在 app-icon.ico，校验新版图标帧已真实嵌入 exe
  const icoAssetPath = path.join(appDir, 'src', 'main', 'assets', 'app-icon.ico');
  if (exeStat && exeStat.isFile() && isWindowsPeExe(exePath) && isNonEmptyFile(icoAssetPath)) {
    let iconFound = false;
    let iconDetail = '未在 exe 中检测到新版图标数据';
    try {
      const sig = getIcoSignatureSlice(icoAssetPath);
      const exeBuf = fs.readFileSync(exePath);
      iconFound = exeBuf.includes(sig);
      iconDetail = iconFound ? '已嵌入新版多分辨率基米奈图标' : 'exe 中未匹配到 app-icon.ico 图像帧';
    } catch (err) {
      iconDetail = `图标校验异常：${err && err.message ? err.message : err}`;
    }
    add('结构', 'structure-exe-icon', `${EXE_NAME} 已嵌入新版基米奈程序图标`, iconFound, iconDetail);
  }

  const defaultAsar = path.join(dir, 'resources', 'default_app.asar');
  add('结构', 'structure-no-default-app', 'resources/default_app.asar 已移除（不会进 Electron 欢迎页）', !fs.existsSync(defaultAsar), fs.existsSync(defaultAsar) ? '仍然存在' : '已移除');

  const appPkgPath = path.join(appDir, 'package.json');
  let pkgOk = false;
  let pkgDetail = '缺失';
  if (isNonEmptyFile(appPkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(appPkgPath, 'utf8'));
      pkgOk = pkg.main === 'src/main/main.js';
      pkgDetail = pkgOk ? `name=${pkg.name} version=${pkg.version}` : `main 字段异常：${pkg.main}`;
    } catch (err) {
      pkgDetail = `JSON 解析失败：${err.message}`;
    }
  }
  add('结构', 'structure-app-package', 'resources/app/package.json 存在且 main 指向 src/main/main.js', pkgOk, pkgDetail);

  const mainJs = path.join(appDir, 'src', 'main', 'main.js');
  add('结构', 'structure-main-js', 'resources/app/src/main/main.js 存在', isNonEmptyFile(mainJs), isNonEmptyFile(mainJs) ? '' : '缺失');

  const readmePath = path.join(dir, '使用说明.txt');
  let readmeOk = false;
  let readmeDetail = '缺失';
  if (isNonEmptyFile(readmePath)) {
    const text = fs.readFileSync(readmePath, 'utf8');
    const missing = ['Ctrl+Shift+Q', EXE_NAME, '解压', '密钥', '隐私'].filter((k) => !text.includes(k));
    readmeOk = missing.length === 0;
    readmeDetail = readmeOk ? `${text.length} 字` : `说明内容缺少：${missing.join('、')}`;
  }
  add('结构', 'structure-readme', '根目录 使用说明.txt 存在且内容齐全', readmeOk, readmeDetail);

  // ---------------------------------------------------------------- 2. 美术资源完整
  for (const name of REQUIRED_SKINS) {
    const p = path.join(appDir, 'skins', 'default', `${name}.png`);
    const st = statSafe(p);
    add('美术资源', `art-skin-${name}`, `立绘 skins/default/${name}.png 存在且非空`, isNonEmptyFile(p), st ? `${Math.round(st.size / 1024)} KB` : '缺失');
  }
  for (const [rel, label, id] of REQUIRED_ASSETS) {
    const p = path.join(appDir, rel);
    const st = statSafe(p);
    add('美术资源', id, `${label}（${rel}）存在且非空`, isNonEmptyFile(p), st ? `${Math.round(st.size / 1024)} KB` : '缺失');
  }
  const skinReadme = path.join(appDir, 'skins', 'default', 'README.md');
  add('美术资源', 'art-skin-readme', '立绘说明 skins/default/README.md 存在', isNonEmptyFile(skinReadme), isNonEmptyFile(skinReadme) ? '' : '缺失');

  // ---------------------------------------------------------------- 3. 隐私零残留
  const dataDir = path.join(appDir, 'data');
  add('隐私净身', 'privacy-data-dir', 'resources/app/data 空壳目录存在', !!statSafe(dataDir) && statSafe(dataDir).isDirectory(), fs.existsSync(dataDir) ? '' : '缺失');

  if (fs.existsSync(dataDir)) {
    const badFiles = [];
    const badDirs = [];
    const allFiles = walkFiles(dataDir);
    for (const f of allFiles) {
      const rel = path.relative(dataDir, f).replace(/\\/g, '/');
      const base = path.basename(f).toLowerCase();
      if (base.endsWith('.json') || base.endsWith('.tmp') || base.endsWith('.bak')) badFiles.push(rel);
    }
    for (const d of walkDirs(dataDir)) {
      const segs = path.relative(dataDir, d).split(path.sep);
      if (segs.some((s) => s.toLowerCase() === 'electron' || s.toLowerCase() === 'custom-assets')) {
        badDirs.push(path.relative(dataDir, d).replace(/\\/g, '/'));
      }
    }
    const ok = badFiles.length === 0 && badDirs.length === 0;
    const parts = [];
    if (badFiles.length) parts.push(`残留数据文件：${badFiles.join('、')}`);
    if (badDirs.length) parts.push(`残留缓存目录：${badDirs.join('、')}`);
    add('隐私净身', 'privacy-data-clean', 'data/ 下无任何 .json/.tmp/.bak 或 electron/ 缓存', ok, ok ? `仅含 ${allFiles.length} 个空壳占位文件` : parts.join('；'));
  } else {
    add('隐私净身', 'privacy-data-clean', 'data/ 下无任何 .json/.tmp/.bak 或 electron/ 缓存', false, 'data/ 目录不存在');
  }

  // 递归扫描 resources/app 下所有文本文件
  const textFiles = walkFiles(appDir).filter((f) => TEXT_EXTS.has(path.extname(f).toLowerCase()));
  const secretHits = [];
  const personalHits = [];
  let scannedCount = 0;
  for (const f of textFiles) {
    // data/ 下的文本（README）也一并扫描，确保无残留
    let text;
    try {
      const st = fs.statSync(f);
      if (st.size > 4 * 1024 * 1024) continue;
      text = fs.readFileSync(f, 'utf8');
    } catch (_) {
      continue;
    }
    scannedCount += 1;
    const rel = path.relative(appDir, f).replace(/\\/g, '/');
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        secretHits.push(`${rel}（${name}：${maskSnippet(m[0])}）`);
        break;
      }
    }
    for (const { name, re } of PERSONAL_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(text)) {
        personalHits.push(`${rel}（${name}）`);
      }
    }
  }
  add('隐私净身', 'privacy-scan-secrets', '全部文本文件无真实 API Key 特征（sk-/AIza）', secretHits.length === 0, secretHits.length ? `命中：${secretHits.join('；')}` : `已扫描 ${scannedCount} 个文本文件`);
  add('隐私净身', 'privacy-scan-personal', '全部文本文件无开发机个人绝对路径', personalHits.length === 0, personalHits.length ? `命中：${personalHits.join('；')}` : `已扫描 ${scannedCount} 个文本文件`);

  // 出厂配置纯净
  const defaultSettingsPath = path.join(appDir, 'config', 'default-settings.json');
  let settingsOk = false;
  let settingsDetail = '缺失';
  if (isNonEmptyFile(defaultSettingsPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(defaultSettingsPath, 'utf8'));
      const violations = [];
      collectSettingViolations(cfg, '', false, violations);
      settingsOk = violations.length === 0;
      settingsDetail = settingsOk ? '纯净出厂配置，无密钥、无开启的隐私开关' : `不合规：${violations.join('；')}`;
    } catch (err) {
      settingsDetail = `JSON 解析失败：${err.message}`;
    }
  }
  add('隐私净身', 'privacy-default-settings', 'config/default-settings.json 为纯净出厂配置', settingsOk, settingsDetail);

  return buildReport(dir, checks);
}

function buildReport(portableDir, checks) {
  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, portableDir, checks, failures };
}

function formatReport(report) {
  const lines = [];
  lines.push('🩺 便携版出厂净身体检报告');
  lines.push(`📁 体检目录：${report.portableDir}`);
  lines.push('------------------------------------------------------------');
  let group = '';
  for (const c of report.checks) {
    if (c.group !== group) {
      group = c.group;
      lines.push(`【${group}】`);
    }
    lines.push(`  ${c.ok ? '✅' : '❌'} ${c.label}${c.detail ? ` —— ${c.detail}` : ''}`);
  }
  lines.push('------------------------------------------------------------');
  if (report.ok) {
    lines.push(`🎉 体检通过：${report.checks.length} / ${report.checks.length} 项全部合格，净身出厂，可以放心分享！`);
  } else {
    lines.push(`⛔ 体检未通过：${report.failures.length} 项不合格（共 ${report.checks.length} 项）：`);
    for (const f of report.failures) lines.push(`   - ${f.label}：${f.detail}`);
  }
  return lines.join('\n');
}

module.exports = {
  verifyPortablePackage,
  formatReport,
  DEFAULT_PORTABLE_DIR,
  EXE_NAME,
  REQUIRED_SKINS,
};

if (require.main === module) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_PORTABLE_DIR;
  const report = verifyPortablePackage(target);
  console.log(formatReport(report));
  process.exitCode = report.ok ? 0 : 1;
}
