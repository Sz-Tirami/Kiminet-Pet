'use strict';

/**
 * 纯 Node 便携绿色版打包脚本（Task 4.1 · 模块 A）
 *
 * 零外网下载、零重型依赖：直接基于本地已有的 node_modules/electron/dist/ 组装免安装绿色版，
 * 再调用系统 PowerShell 的 Compress-Archive 打成 zip。
 *
 * 导出：buildPortablePackage(options) —— 可单测（可注入假 appRoot / electronDistDir / outRoot / skipZip）
 * 直接运行：node scripts/build-portable.js  —— 真实打包到 G:\资料\其他\ai\桌宠\打包分享版\
 *
 * 安全底线：只读拷贝源码与运行时，只清理/重建「打包分享版/」下的输出目录，
 *           绝不修改或删除 hakimi-pet/data/ 下的任何已有用户文件。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { verifyPortablePackage, formatReport } = require('./verify-clean-package.js');
const { embedExeIcon, isWindowsPeExe } = require('./embed-exe-icon.js');

const EXE_SOURCE_NAME = 'electron.exe';
const EXE_TARGET_NAME = '基米奈桌宠.exe';
const PORTABLE_DIR_NAME = 'Kiminet Pet-windows_v1.1';
const ZIP_FILE_NAME = 'Kiminet Pet-windows_v1.1.zip';
const README_FILE_NAME = '使用说明.txt';

// 拷贝源码时永远排除的目录/文件（双保险：白名单本身已不会碰到它们）
const EXCLUDE_DIR_NAMES = new Set(['node_modules', '.git', 'test', 'artifacts']);
const EXCLUDE_FILE_RE = /(\.log|\.tmp|\.bak|\.pyc|^Thumbs\.db$|^\.DS_Store$)$/i;

function usageGuideText() {
  const lines = [
    '基米奈桌宠（Kiminet Pet）v1.1.0 · Windows 便携绿色版 使用说明',
    '========================================',
    '',
    '一、这是什么',
    '本压缩包解压后即可使用，不用安装，也不用另外装 Node.js 或 Electron。',
    '',
    '二、怎么用（三步搞定）',
    '1. 把整个压缩包解压到任意文件夹（英文或中文路径都可以，建议不要解压到 C:\\Program Files 这类系统目录）。',
    '2. 双击文件夹里的「基米奈桌宠.exe」启动桌宠。',
    '   想彻底退出时：按键盘 Ctrl+Shift+Q（退出快捷键）可一秒强制退出（也可以右键托盘图标退出）。',
    '3. 第一次使用：双击桌宠本体（或右键托盘图标 →「基础设置」），打开设置窗口，',
    '   填入你自己的接口地址、密钥和模型名，保存后即可聊天、看屏幕。',
    '',
    '三、隐私与安全（所有隐私开关默认关闭，放心使用）',
    '· 屏幕查看、学习专属文件夹、记忆本等隐私相关开关默认全部关闭，需要时再由你自己打开。',
    '· 你的密钥、聊天记忆、双人设、学习计划、成就档案与自定义换装只保存在本机 resources\\app\\data 文件夹里，',
    '  不会上传到任何地方，也不包含在本分享包中。',
    '· 本分享包是全新出厂状态：里面没有任何人的接口密钥、历史聊天数据或个人换装。',
    '',
    '四、常用操作',
    '· 左键按住拖动：移动桌宠位置。',
    '· 左键单击桌宠：弹出或收起微信风聊天小窗（鼠标路过不再误触）。',
    '· 左键双击桌宠：打开基础设置窗口（支持 6 大分类标签、自定义立绘/音效、双人设导入、一键导入导出）。',
    '· 右键托盘图标：可一键开启免打扰模式（隐藏桌宠并暂存期间提醒，恢复后逐条提醒）。',
    '· 退出快捷键 Ctrl+Shift+Q：强制退出桌宠。',
    '',
    '五、常见问题',
    '· 双击没反应：请先完整解压再运行，不要在压缩包预览窗口里直接双击。',
    '· 想把设置迁移到新版本：在「设置 → 导入与导出」里一键导出备份，再在新版本里导入即可。',
    '· 想恢复出厂状态：关闭桌宠后，删除 resources\\app\\data 里的个人数据文件即可（保留 README.md 不影响使用）。',
    '· 杀毒软件提示：本程序由 Electron 打包而来、未做数字签名，选择信任/允许运行即可。',
    '',
  ];
  return `\ufeff${lines.join('\r\n')}`;
}

/**
 * 纯 JS 递归复制目录（不使用 fs.cpSync：Windows 个别环境下原生 cpSync 会报 EIO/Access denied）
 * @returns {number} 复制的文件数
 */
function copyDirManual(srcDir, destDir, filter) {
  fs.mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, ent.name);
    const dest = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      if (filter && !filter(src, ent, true)) continue;
      count += copyDirManual(src, dest, filter);
    } else if (ent.isFile()) {
      if (filter && !filter(src, ent, false)) continue;
      fs.copyFileSync(src, dest);
      count += 1;
    }
    // 符号链接/设备等非常规条目一律跳过，避免把开发机上的链接带进分享包
  }
  return count;
}

/** 白名单源码复制：排除 node_modules/.git/test/日志/临时文件等 */
function copyFiltered(srcRoot, destRoot, options = {}) {
  const skipDirs = options.skipDirs || EXCLUDE_DIR_NAMES;
  return copyDirManual(srcRoot, destRoot, (src, ent, isDir) => {
    const base = ent.name;
    if (isDir) return !skipDirs.has(base);
    if (base === '.gitkeep') return false;
    return !EXCLUDE_FILE_RE.test(base);
  });
}

function assertDir(p, label) {
  let st;
  try {
    st = fs.statSync(p);
  } catch (_) {
    throw new Error(`${label}不存在：${p}`);
  }
  if (!st.isDirectory()) throw new Error(`${label}不是目录：${p}`);
}

function cleanRebuildDir(targetDir, outRoot) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedRoot = path.resolve(outRoot);
  if (path.dirname(resolvedTarget) !== resolvedRoot) {
    throw new Error(`安全拦截：输出目录必须是「${resolvedRoot}」的直接子目录（收到 ${resolvedTarget}）`);
  }
  if (resolvedTarget === resolvedRoot || path.parse(resolvedTarget).root === resolvedTarget) {
    throw new Error(`安全拦截：拒绝清理危险目录 ${resolvedTarget}`);
  }
  fs.rmSync(resolvedTarget, { recursive: true, force: true });
  fs.mkdirSync(resolvedTarget, { recursive: true });
  return resolvedTarget;
}

function runCompressArchive(portableDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
  const quote = (s) => String(s).replace(/'/g, "''");
  const script = `$ErrorActionPreference='Stop'; Compress-Archive -LiteralPath '${quote(portableDir)}' -DestinationPath '${quote(zipPath)}' -Force; if (-not (Test-Path -LiteralPath '${quote(zipPath)}')) { throw 'zip not created' }`;
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60 * 1000 }
  );
  if (res.error) {
    throw new Error(`调用 PowerShell 压缩失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = `${(res.stderr || '').trim()} ${(res.stdout || '').trim()}`.trim().slice(0, 500);
    throw new Error(`PowerShell Compress-Archive 压缩失败（退出码 ${res.status}）：${detail}`);
  }
  const st = fs.statSync(zipPath);
  return { zipPath, zipBytes: st.size };
}

/**
 * @param {object} [options]
 * @param {string} [options.appRoot]            hakimi-pet 工程根目录
 * @param {string} [options.electronDistDir]    Electron 运行时目录（默认 appRoot/node_modules/electron/dist）
 * @param {string} [options.outRoot]            输出根目录（默认 workspace/打包分享版）
 * @param {string} [options.portableDirName]    便携版文件夹名
 * @param {string} [options.zipPath]            压缩包输出路径
 * @param {boolean} [options.skipZip]           单测跳过耗时压缩
 * @param {boolean} [options.verify]            false 时跳过自动体检（默认 true）
 * @param {(msg:string)=>void} [options.logger]
 */
function buildPortablePackage(options = {}) {
  const appRoot = path.resolve(options.appRoot || path.resolve(__dirname, '..'));
  const electronDistDir = path.resolve(options.electronDistDir || path.join(appRoot, 'node_modules', 'electron', 'dist'));
  const defaultOutRoot = path.resolve(appRoot, '..', '打包分享版');
  const outRoot = path.resolve(options.outRoot || defaultOutRoot);
  const portableDirName = options.portableDirName || PORTABLE_DIR_NAME;
  const portableDir = path.join(outRoot, portableDirName);
  const zipPath = path.resolve(options.zipPath || path.join(outRoot, ZIP_FILE_NAME));
  const skipZip = !!options.skipZip;
  const doVerify = options.verify !== false;
  const log = typeof options.logger === 'function' ? options.logger : () => {};

  // ---------- 0. 前置校验（只读检查，不动任何东西） ----------
  const appPkgPath = path.join(appRoot, 'package.json');
  if (!fs.existsSync(appPkgPath)) throw new Error(`未找到应用 package.json：${appPkgPath}`);
  assertDir(path.join(appRoot, 'src'), '应用源码目录 src');
  assertDir(path.join(appRoot, 'config'), '出厂配置目录 config');
  assertDir(path.join(appRoot, 'skins', 'default'), '默认皮肤目录 skins/default');
  assertDir(electronDistDir, 'Electron 运行时目录');
  const srcExe = path.join(electronDistDir, EXE_SOURCE_NAME);
  if (!fs.existsSync(srcExe)) {
    throw new Error(`未找到 Electron 可执行文件：${srcExe}（请先在 hakimi-pet 目录执行 npm install）`);
  }

  // ---------- 1. 清理并重建输出目录（同时自动清理旧版本遗留的非压缩便携目录） ----------
  log(`[1/6] 清理并重建输出目录：${portableDir}`);
  cleanRebuildDir(portableDir, outRoot);
  for (const legacyDirName of ['基米奈桌宠-便携版', '基米奈桌宠-v1.1-便携版']) {
    if (legacyDirName === portableDirName) continue;
    const legacyDir = path.join(outRoot, legacyDirName);
    if (fs.existsSync(legacyDir)) {
      log(`  自动清理旧版残留目录：${legacyDir}`);
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  }

  // ---------- 2. 复制 Electron 运行时 ----------
  log(`[2/6] 复制 Electron 运行时（约 300MB，请稍候）...`);
  copyDirManual(electronDistDir, portableDir);

  // ---------- 3. 重命名主程序、移除默认欢迎页 ----------
  log(`[3/6] 重命名 ${EXE_SOURCE_NAME} -> ${EXE_TARGET_NAME}，移除 resources/default_app.asar`);
  const portableExe = path.join(portableDir, EXE_TARGET_NAME);
  if (fs.existsSync(portableExe)) fs.rmSync(portableExe, { force: true });
  fs.renameSync(path.join(portableDir, EXE_SOURCE_NAME), portableExe);
  const defaultAsar = path.join(portableDir, 'resources', 'default_app.asar');
  if (fs.existsSync(defaultAsar)) fs.rmSync(defaultAsar, { force: true });

  // ---------- 3.5 嵌入新版基米奈 Windows 程序图标 ----------
  const icoPath = path.join(appRoot, 'src', 'main', 'assets', 'app-icon.ico');
  let iconEmbedded = false;
  if (!options.skipIconEmbed && fs.existsSync(icoPath) && isWindowsPeExe(portableExe)) {
    log('[3.5/6] 嵌入新版基米奈图标到 基米奈桌宠.exe ...');
    embedExeIcon(portableExe, icoPath);
    iconEmbedded = true;
  }

  // ---------- 4. 按严格白名单复制应用源码 ----------
  log(`[4/6] 白名单复制应用源码到 resources/app/`);
  const appDir = path.join(portableDir, 'resources', 'app');
  fs.mkdirSync(appDir, { recursive: true });

  fs.copyFileSync(appPkgPath, path.join(appDir, 'package.json'));
  copyFiltered(path.join(appRoot, 'src'), path.join(appDir, 'src'));
  copyFiltered(path.join(appRoot, 'config'), path.join(appDir, 'config'));
  fs.mkdirSync(path.join(appDir, 'skins'), { recursive: true });
  copyFiltered(path.join(appRoot, 'skins', 'default'), path.join(appDir, 'skins', 'default'));

  // 若本地已安装轻量 Win32 前台窗口读取模块 koffi，仅按严格白名单拷贝最小运行时文件（约 1.3MB，不含文档/C++源码）
  const koffiMinFiles = [
    ['koffi', 'package.json'],
    ['koffi', 'index.cjs'],
    ['koffi', 'index.js'],
    ['koffi', 'src', 'koffi', 'index.cjs'],
    ['koffi', 'src', 'koffi', 'src', 'static.cjs'],
    ['@koromix', 'koffi-win32-x64', 'package.json'],
    ['@koromix', 'koffi-win32-x64', 'index.js'],
    ['@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node'],
  ];
  const srcNodeModules = path.join(appRoot, 'node_modules');
  if (fs.existsSync(path.join(srcNodeModules, 'koffi', 'package.json'))) {
    for (const segs of koffiMinFiles) {
      const srcFile = path.join(srcNodeModules, ...segs);
      if (fs.existsSync(srcFile)) {
        const destFile = path.join(appDir, 'node_modules', ...segs);
        fs.mkdirSync(path.dirname(destFile), { recursive: true });
        fs.copyFileSync(srcFile, destFile);
      }
    }
  }

  // data/ 只建空壳：README.md + 空 .gitkeep，绝不复制任何 json/tmp/bak 或 electron/ 缓存
  const destData = path.join(appDir, 'data');
  fs.mkdirSync(destData, { recursive: true });
  const srcDataReadme = path.join(appRoot, 'data', 'README.md');
  if (fs.existsSync(srcDataReadme)) {
    fs.copyFileSync(srcDataReadme, path.join(destData, 'README.md'));
  }
  fs.writeFileSync(path.join(destData, '.gitkeep'), '', 'utf8');

  // ---------- 5. 生成使用说明.txt ----------
  log(`[5/6] 生成 ${README_FILE_NAME}`);
  fs.writeFileSync(path.join(portableDir, README_FILE_NAME), usageGuideText(), 'utf8');

  // ---------- 6. 自动体检 + 压缩 ----------
  let report = null;
  if (doVerify) {
    log('[6/6] 自动出厂净身体检...');
    report = verifyPortablePackage(portableDir);
    log(formatReport(report));
    if (!report.ok) {
      const summary = report.failures.map((f) => `${f.label}：${f.detail}`).join('；');
      const err = new Error(`出厂净身体检未通过，已中止打包：${summary}`);
      err.report = report;
      throw err;
    }
  } else {
    log('[6/6] 已跳过自动体检（verify:false）');
  }

  let zipCreated = false;
  let zipBytes = 0;
  if (!skipZip) {
    log('正在压缩为 zip（PowerShell Compress-Archive，约 30~90 秒）...');
    const zr = runCompressArchive(portableDir, zipPath);
    zipCreated = true;
    zipBytes = zr.zipBytes;
    log(`压缩完成：${zipPath}（${(zipBytes / 1024 / 1024).toFixed(1)} MB）`);
  } else {
    log('已跳过 zip 压缩（skipZip:true）');
  }

  return {
    portableDir,
    appDir,
    exePath: portableExe,
    iconEmbedded,
    zipPath: zipCreated ? zipPath : null,
    zipCreated,
    zipBytes,
    report,
    ok: true,
  };
}

module.exports = {
  buildPortablePackage,
  usageGuideText,
  EXE_SOURCE_NAME,
  EXE_TARGET_NAME,
  PORTABLE_DIR_NAME,
  ZIP_FILE_NAME,
  README_FILE_NAME,
};

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const skipZip = args.has('--no-zip');
  try {
    console.log('🧰 开始打包「基米奈桌宠」Windows 便携绿色分享版...');
    const result = buildPortablePackage({ skipZip, logger: (m) => console.log(m) });
    console.log('');
    console.log('✅ 打包成功！');
    console.log(`📁 便携版目录：${result.portableDir}`);
    if (result.zipPath) console.log(`📦 分享压缩包：${result.zipPath}`);
    console.log('使用方法：把压缩包发给朋友，解压后双击 基米奈桌宠.exe 即可。');
  } catch (err) {
    console.error('');
    console.error(`❌ 打包失败：${err && err.message ? err.message : err}`);
    if (err && err.report && !err.report.ok) {
      // 体检报告原文已在流程中打印；此处补打失败项，便于排查
      console.error(formatReport(err.report));
    }
    process.exitCode = 1;
  }
}
