'use strict';

/**
 * 单元测试：Task 4.1 · 便携绿色分享版打包 + 出厂净身体检
 *
 * 全程在 os.tmpdir() 构造假 electron/dist 与含假密钥/假记忆的假 data/，
 * 不触碰真实 hakimi-pet/data/，不启动 Electron，不执行真实 zip 压缩。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildPortablePackage, usageGuideText } = require('../../scripts/build-portable.js');
const { verifyPortablePackage, formatReport } = require('../../scripts/verify-clean-package.js');

const APP_ROOT = path.resolve(__dirname, '../..');
const WORKSPACE_ROOT = path.resolve(APP_ROOT, '..');
const SKIN_NAMES = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];
const FAKE_KEY = 'sk-FAKEKEYFORTEST1234567890abcdef';

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** 造一套假的 hakimi-pet 工程 + 假 electron/dist + 带「用户隐私」的 data/ */
function createFakeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-task41-'));
  const appRoot = path.join(root, 'hakimi-pet');
  const outRoot = path.join(root, '打包分享版');

  // 应用源码（白名单内）
  writeFile(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'hakimi-pet', version: '0.1.0', main: 'src/main/main.js' }, null, 2));
  writeFile(path.join(appRoot, 'src/main/main.js'), "'use strict';\n// fake main\n");
  writeFile(path.join(appRoot, 'src/shared/ipc.js'), "module.exports = { CHANNELS: {} };\n");
  writeFile(path.join(appRoot, 'src/renderer/index.html'), '<!doctype html><html><body>pet</body></html>\n');
  writeFile(path.join(appRoot, 'src/main/assets/tray-icon.png'), Buffer.from('FAKE-TRAY-ICON-BYTES'));
  writeFile(path.join(appRoot, 'src/main/assets/app-icon.png'), Buffer.from('FAKE-MAIN-APP-ICON-BYTES'));
  writeFile(path.join(appRoot, 'src/renderer/assets/app-icon.png'), Buffer.from('FAKE-RENDERER-APP-ICON-BYTES'));
  writeFile(path.join(appRoot, 'config/default-settings.json'), fs.readFileSync(path.join(APP_ROOT, 'config/default-settings.json')));
  writeFile(path.join(appRoot, 'skins/default/README.md'), '# 默认皮肤\n');
  for (const name of SKIN_NAMES) {
    writeFile(path.join(appRoot, 'skins/default', `${name}.png`), Buffer.from(`FAKE-PNG-${name}-BYTES`));
  }

  // 含「老板隐私」的 data/（绝不允许被拷进分享版）
  writeFile(path.join(appRoot, 'data/README.md'), '# data 说明\n本目录只放运行时用户数据。\n');
  const privateData = {
    'ai-config.json': JSON.stringify({ version: 1, profiles: [{ id: 'p1', apiKey: FAKE_KEY, baseUrl: 'https://api.example.com' }], apiKey: FAKE_KEY }),
    'memory.json': JSON.stringify({ version: 1, importantNotes: [{ id: 'n1', text: '老板的私人记忆' }] }),
    'persona.json': JSON.stringify({ version: 1, text: '老板的私人人设' }),
    'study-folder.json': JSON.stringify({ enabled: true, folderPath: 'G:\\资料\\其他\\ai\\笔记' }),
    'study-plan.json': JSON.stringify({ active: true, tasks: [] }),
    'alarms.json': JSON.stringify({ alarms: [{ id: 'a1', at: '08:00' }] }),
    'settings.json': JSON.stringify({ pet: { studyMode: true } }),
    'window-state.json': JSON.stringify({ x: 10, y: 20 }),
    'ai-config.json.tmp': 'partial-write',
    'memory.json.bak': 'old-backup',
    'electron/Cache/blob.bin': Buffer.from([1, 2, 3]),
    'electron/Local Storage/leveldb/000001.ldb': Buffer.from([4, 5, 6]),
  };
  for (const [rel, content] of Object.entries(privateData)) {
    writeFile(path.join(appRoot, 'data', rel), content);
  }

  // 白名单外的杂物（同样不允许进分享版）
  writeFile(path.join(appRoot, 'node_modules/electron/dist/electron.exe'), Buffer.from('FAKE-ELECTRON-EXE-BYTES'));
  writeFile(path.join(appRoot, 'node_modules/electron/dist/resources/default_app.asar'), Buffer.from('FAKE-DEFAULT-APP-ASAR'));
  writeFile(path.join(appRoot, 'node_modules/electron/dist/locales/zh-CN.pak'), Buffer.from('FAKE-LOCALE'));
  writeFile(path.join(appRoot, 'node_modules/electron/dist/version'), '38.8.6');
  writeFile(path.join(appRoot, 'node_modules/electron/dist/ffmpeg.dll'), Buffer.from('FAKE-DLL'));
  writeFile(path.join(appRoot, 'node_modules/electron/index.js'), "module.exports = require('./path.txt');\n");
  writeFile(path.join(appRoot, 'test/unit/fake.test.js'), '// 测试代码不应进分享版\n');
  writeFile(path.join(appRoot, '.git/HEAD'), 'ref: refs/heads/main\n');
  writeFile(path.join(appRoot, 'debug.log'), '某次运行日志\n');
  writeFile(path.join(appRoot, 'temp.tmp'), 'temporary');
  writeFile(path.join(appRoot, 'package-lock.json'), '{}');

  return { root, appRoot, outRoot };
}

let shared = null;
function getBuilt() {
  if (!shared) {
    const env = createFakeWorkspace();
    const logs = [];
    const result = buildPortablePackage({
      appRoot: env.appRoot,
      outRoot: env.outRoot,
      skipZip: true,
      logger: (m) => logs.push(m),
    });
    shared = { ...env, result, logs };
  }
  return shared;
}

/** 纯 JS 递归复制（避免 fs.cpSync 在本机环境报 EIO） */
function copyDirManual(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(destDir, ent.name);
    if (ent.isDirectory()) copyDirManual(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

/** 复制一份已产出的便携版到独立目录，用于破坏性测试 */
function clonePortable(label) {
  const built = getBuilt();
  const dest = path.join(built.root, `clone-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  copyDirManual(built.result.portableDir, dest);
  return dest;
}

function failureIds(report) {
  return report.failures.map((f) => f.id);
}

// ---------------------------------------------------------------- 1. 构建与白名单

test('buildPortablePackage：白名单拷贝完整（6 态立绘、图标、主程序改名、移除 default_app.asar、使用说明）', () => {
  const built = getBuilt();
  const { result, appRoot } = built;
  assert.equal(result.ok, true);
  assert.equal(path.basename(result.portableDir), 'Kiminet Pet-windows_v1.1');
  assert.equal(path.dirname(result.portableDir), path.resolve(built.outRoot));
  assert.equal(result.zipCreated, false, 'skipZip:true 时不应生成 zip');
  assert.equal(result.zipPath, null);

  // 运行时文件完整复制 + electron.exe 改名 + 移除欢迎页
  assert.ok(fs.existsSync(path.join(result.portableDir, '基米奈桌宠.exe')));
  assert.equal(fs.readFileSync(path.join(result.portableDir, '基米奈桌宠.exe'), 'utf8'), 'FAKE-ELECTRON-EXE-BYTES');
  assert.ok(!fs.existsSync(path.join(result.portableDir, 'electron.exe')));
  assert.ok(!fs.existsSync(path.join(result.portableDir, 'resources', 'default_app.asar')));
  for (const rel of ['locales/zh-CN.pak', 'version', 'ffmpeg.dll']) {
    assert.ok(fs.existsSync(path.join(result.portableDir, rel)), `运行时缺少 ${rel}`);
  }

  // 应用白名单
  const appDir = path.join(result.portableDir, 'resources', 'app');
  for (const rel of [
    'package.json',
    'src/main/main.js',
    'src/shared/ipc.js',
    'src/renderer/index.html',
    'src/main/assets/tray-icon.png',
    'src/main/assets/app-icon.png',
    'src/renderer/assets/app-icon.png',
    'config/default-settings.json',
    'skins/default/README.md',
  ]) {
    assert.ok(fs.existsSync(path.join(appDir, rel)), `缺少白名单文件 ${rel}`);
  }
  for (const name of SKIN_NAMES) {
    const p = path.join(appDir, 'skins', 'default', `${name}.png`);
    assert.ok(fs.existsSync(p), `缺少立绘 ${name}.png`);
    assert.equal(fs.readFileSync(p, 'utf8'), `FAKE-PNG-${name}-BYTES`);
  }
  // 图标非空
  for (const rel of ['src/main/assets/tray-icon.png', 'src/main/assets/app-icon.png', 'src/renderer/assets/app-icon.png']) {
    assert.ok(fs.statSync(path.join(appDir, rel)).size > 0, `${rel} 不应为空`);
  }

  // 使用说明.txt：UTF-8 BOM + 关键内容
  const guideRaw = fs.readFileSync(path.join(result.portableDir, '使用说明.txt'));
  assert.deepEqual([...guideRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], '使用说明应带 UTF-8 BOM');
  const guide = guideRaw.toString('utf8');
  for (const kw of ['基米奈桌宠.exe', '解压', '双击', '密钥', 'Ctrl+Shift+Q', '隐私', '关闭']) {
    assert.ok(guide.includes(kw), `使用说明缺少关键词「${kw}」`);
  }
  assert.ok(usageGuideText().includes('\r\n'), '说明文本应使用 CRLF 换行');

  // 白名单外的禁止项一个都不能出现
  for (const rel of ['node_modules', 'test', '.git', 'debug.log', 'temp.tmp', 'package-lock.json', 'scripts']) {
    assert.ok(!fs.existsSync(path.join(appDir, rel)), `resources/app 不应包含 ${rel}`);
  }

  // 假 data/ 空壳
  const dataEntries = fs.readdirSync(path.join(appDir, 'data')).sort();
  assert.deepEqual(dataEntries, ['.gitkeep', 'README.md'], 'data/ 只能有 README.md 与空 .gitkeep');
  assert.equal(fs.readFileSync(path.join(appDir, 'data', '.gitkeep')).length, 0, '.gitkeep 必须是空文件');
  assert.ok(fs.existsSync(path.join(appDir, 'data', 'README.md')));

  // 构建日志有中文步骤
  assert.ok(built.logs.some((l) => l.includes('自动出厂净身体检')));
});

test('buildPortablePackage：假 data 隐私文件与 electron 缓存被彻底剥离，且源目录 data/ 原封不动', () => {
  const built = getBuilt();
  const appDir = path.join(built.result.portableDir, 'resources', 'app');
  const dataDir = path.join(appDir, 'data');

  // 1) 便携版 data/ 零残留
  const entries = fs.readdirSync(dataDir);
  assert.ok(!entries.some((n) => /\.(json|tmp|bak)$/i.test(n)), `data/ 不可残留 json/tmp/bak：${entries.join(',')}`);
  assert.ok(!fs.existsSync(path.join(dataDir, 'electron')), 'data/electron 缓存目录不可存在');
  for (const n of ['ai-config.json', 'memory.json', 'persona.json', 'study-folder.json', 'study-plan.json', 'alarms.json', 'settings.json', 'window-state.json']) {
    assert.ok(!fs.existsSync(path.join(dataDir, n)), `data/${n} 不应进分享版`);
  }

  // 2) 整包任意文本文件里都搜不到假密钥
  const hits = [];
  (function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(js|json|html|css|md|txt)$/i.test(ent.name)) {
        if (fs.readFileSync(p, 'utf8').includes(FAKE_KEY)) hits.push(path.relative(built.result.portableDir, p));
      }
    }
  })(built.result.portableDir);
  assert.deepEqual(hits, [], `分享包内不应出现假密钥：${hits.join(',')}`);

  // 3) 源工程 data/ 原封不动（只读原则）
  const srcData = path.join(built.appRoot, 'data');
  for (const n of ['ai-config.json', 'memory.json', 'persona.json', 'study-folder.json', 'study-plan.json', 'alarms.json', 'settings.json', 'window-state.json', 'README.md']) {
    assert.ok(fs.existsSync(path.join(srcData, n)), `源 data/${n} 被误删`);
  }
  assert.ok(fs.readFileSync(path.join(srcData, 'ai-config.json'), 'utf8').includes(FAKE_KEY));
  assert.ok(fs.existsSync(path.join(srcData, 'electron', 'Cache', 'blob.bin')), '源 data/electron 不应被动');
  assert.ok(fs.existsSync(path.join(srcData, 'ai-config.json.tmp')), '源 data/*.tmp 不应被动');
});

// ---------------------------------------------------------------- 2. 体检器

test('verifyPortablePackage：真实构建产物 100% 通过，报告格式清晰', () => {
  const built = getBuilt();
  const report = verifyPortablePackage(built.result.portableDir);
  assert.equal(report.ok, true, `体检应通过，失败项：${JSON.stringify(report.failures)}`);
  assert.ok(report.checks.length >= 18, '体检项应覆盖结构/美术/隐私');
  assert.equal(report.failures.length, 0);
  const text = formatReport(report);
  assert.ok(text.includes('体检通过'));
  assert.ok(text.includes('使用说明.txt'));
  assert.ok(text.includes('privacy-scan-secrets') === false, '格式化报告不应输出内部 id');
  for (const label of ['结构', '美术资源', '隐私净身']) assert.ok(text.includes(`【${label}】`));
});

test('verifyPortablePackage：拦截残留真实密钥特征（sk-）', () => {
  const dir = clonePortable('secret');
  const appDir = path.join(dir, 'resources', 'app');
  writeFile(path.join(appDir, 'src', 'main', 'leak.js'), `module.exports = { apiKey: '${'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'}' };\n`);
  const report = verifyPortablePackage(dir);
  assert.equal(report.ok, false);
  assert.ok(failureIds(report).includes('privacy-scan-secrets'));
  const f = report.failures.find((x) => x.id === 'privacy-scan-secrets');
  assert.ok(f.detail.includes('src/main/leak.js'));
  assert.ok(!f.detail.includes('A1b2C3d4E5f6G7h8I9j0K1l2M3n4'), '报告只应输出脱敏片段，不能回显完整密钥');
  assert.ok(formatReport(report).includes('体检未通过'));

  // Google AIza 特征同样拦截（写在 .txt 里也要扫到）
  writeFile(path.join(appDir, 'src', 'main', 'leak.js'), 'module.exports = {};\n');
  writeFile(path.join(appDir, 'config', 'notes.txt'), `key=AIza${'SyA1234567890abcdefghijklmnopqrstuv'}\n`);
  const report2 = verifyPortablePackage(dir);
  assert.equal(report2.ok, false);
  assert.ok(failureIds(report2).includes('privacy-scan-secrets'));
});

test('verifyPortablePackage：拦截 data/ 下残留 json / tmp / bak / electron 缓存', () => {
  // json
  let dir = clonePortable('data-json');
  writeFile(path.join(dir, 'resources/app/data/ai-config.json'), '{"apiKey":""}');
  let r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('privacy-data-clean'));
  assert.ok(r.failures.find((x) => x.id === 'privacy-data-clean').detail.includes('ai-config.json'));

  // tmp / bak
  dir = clonePortable('data-tmp');
  writeFile(path.join(dir, 'resources/app/data/memory.json.tmp'), 'x');
  writeFile(path.join(dir, 'resources/app/data/persona.json.bak'), 'y');
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  const d = r.failures.find((x) => x.id === 'privacy-data-clean').detail;
  assert.ok(d.includes('memory.json.tmp') && d.includes('persona.json.bak'));

  // electron 缓存目录
  dir = clonePortable('data-electron');
  writeFile(path.join(dir, 'resources/app/data/electron/Cache/f_000001'), 'cache');
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(r.failures.find((x) => x.id === 'privacy-data-clean').detail.includes('electron'));
});

test('verifyPortablePackage：拦截开发机个人绝对路径（C:\\Users\\王涵信 与 G:\\资料）', () => {
  const dir = clonePortable('personal');
  const appDir = path.join(dir, 'resources', 'app');
  // 反斜杠写法：C:\Users\王涵信
  writeFile(path.join(appDir, 'config', 'note.md'), '来源：C:\\Users\\王涵信\\Desktop\\demo\n');
  let r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('privacy-scan-personal'));
  assert.ok(r.failures.find((x) => x.id === 'privacy-scan-personal').detail.includes('config/note.md'));

  // G:\资料 写法（放在 .json 里也要扫到）
  fs.rmSync(path.join(appDir, 'config', 'note.md'));
  writeFile(path.join(appDir, 'config', 'extra.json'), JSON.stringify({ demo: 'G:\\资料\\其他\\ai\\桌宠' }));
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('privacy-scan-personal'));

  // 正斜杠写法同样拦
  fs.rmSync(path.join(appDir, 'config', 'extra.json'));
  writeFile(path.join(appDir, 'src', 'path-probe.js'), "const p = 'C:/Users/王涵信/work';\n");
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('privacy-scan-personal'));
});

test('verifyPortablePackage：拦截缺失立绘/图标/主程序/说明/default_app.asar 残留', () => {
  // 缺 6 态立绘之一
  let dir = clonePortable('no-skin');
  fs.rmSync(path.join(dir, 'resources/app/skins/default/hiss.png'));
  let r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('art-skin-hiss'));

  // 缺渲染层图标
  dir = clonePortable('no-icon');
  fs.rmSync(path.join(dir, 'resources/app/src/renderer/assets/app-icon.png'));
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('art-renderer-app-icon'));

  // 图标为空文件也算缺失
  dir = clonePortable('empty-icon');
  fs.writeFileSync(path.join(dir, 'resources/app/src/main/assets/tray-icon.png'), '');
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('art-tray-icon'));

  // default_app.asar 残留
  dir = clonePortable('asar');
  writeFile(path.join(dir, 'resources/default_app.asar'), 'asar');
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('structure-no-default-app'));

  // 主程序未改名 / 缺失
  dir = clonePortable('no-exe');
  fs.rmSync(path.join(dir, '基米奈桌宠.exe'));
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('structure-exe'));

  // 使用说明缺失
  dir = clonePortable('no-readme');
  fs.rmSync(path.join(dir, '使用说明.txt'));
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('structure-readme'));

  // 目录根本不存在
  r = verifyPortablePackage(path.join(os.tmpdir(), 'hakimi-task41-definitely-not-exists'));
  assert.equal(r.ok, false);
  assert.deepEqual(failureIds(r), ['dir-exists']);
});

test('verifyPortablePackage：拦截被污染或缺失的 default-settings.json（密钥 / 开启的隐私开关）', () => {
  const dir = clonePortable('dirty-settings');
  const p = path.join(dir, 'resources/app/config/default-settings.json');

  // 非空 apiKey
  writeFile(p, JSON.stringify({ window: { width: 320 }, aiKey: 'sk-1234567890abcdefghijklmnop' }));
  let r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('privacy-default-settings'));
  assert.ok(r.failures.find((x) => x.id === 'privacy-default-settings').detail.includes('密钥'));

  // 顶层隐私开关开启
  writeFile(p, JSON.stringify({ window: { width: 320 }, privacyConsent: true }));
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  let f = r.failures.find((x) => x.id === 'privacy-default-settings');
  assert.ok(f && f.detail.includes('privacyConsent'));

  // 嵌套隐私开关开启
  writeFile(p, JSON.stringify({ window: { width: 320 }, studyFolder: { enabled: true, path: '' }, screenWatch: { allow: true } }));
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  f = r.failures.find((x) => x.id === 'privacy-default-settings');
  assert.ok(f && f.detail.includes('studyFolder.enabled') && f.detail.includes('screenWatch.allow'));

  // 配置文件缺失
  fs.rmSync(p);
  r = verifyPortablePackage(dir);
  assert.equal(r.ok, false);
  assert.ok(failureIds(r).includes('privacy-default-settings'));
});

// ---------------------------------------------------------------- 3. 脚本 / 批处理 / 打包失败兜底

test('buildPortablePackage：缺少 Electron 运行时或源码目录时给出中文报错，不产生半成品', () => {
  const env = createFakeWorkspace();
  assert.throws(
    () => buildPortablePackage({ appRoot: env.appRoot, outRoot: env.outRoot, electronDistDir: path.join(env.root, 'missing-dist'), skipZip: true }),
    /未找到 Electron 运行时目录|Electron/
  );
  assert.ok(!fs.existsSync(path.join(env.outRoot, 'Kiminet Pet-windows_v1.1')), '前置校验失败时不应创建输出目录');

  // 体检不通过时中止并抛出（verify 阶段）
  const env2 = createFakeWorkspace();
  fs.rmSync(path.join(env2.appRoot, 'skins/default/idle.png'));
  assert.throws(
    () => buildPortablePackage({ appRoot: env2.appRoot, outRoot: env2.outRoot, skipZip: true }),
    /出厂净身体检未通过/
  );
});

test('一键打包分享版.bat：位于项目根目录、UTF-8 代码页、进入 hakimi-pet 执行打包脚本、成功打印 zip 路径并暂停、出错中文报错并暂停', () => {
  const batPath = path.join(WORKSPACE_ROOT, '一键打包分享版.bat');
  assert.ok(fs.existsSync(batPath), '缺少 一键打包分享版.bat');
  const raw = fs.readFileSync(batPath);
  const text = raw.toString('utf8');
  if (process.platform === 'win32') {
    assert.ok(text.includes('\r\n'), 'bat 应使用 CRLF 换行');
  }
  assert.ok(text.includes('chcp 65001'), '应设置 UTF-8 代码页');
  assert.match(text, /set\s+"APP_DIR=%WORKSPACE%hakimi-pet"/);
  assert.ok(text.includes('%WORKSPACE%\\打包分享版\\Kiminet Pet-windows_v1.1.zip'), '应指向正确压缩包路径');
  assert.ok(text.includes('pushd "%APP_DIR%"') && text.includes('popd'), '应进入 hakimi-pet 并在结束后返回');
  assert.ok(text.includes('node scripts/build-portable.js'), '应执行 node scripts/build-portable.js');
  assert.ok(/where node/.test(text), '应检测 Node.js 是否可用');
  assert.ok(text.includes('打包失败'), '出错时应有中文报错');
  assert.ok(/pause\s*(\r?\n|$)/i.test(text), '应暂停供老板查看结果');
  assert.ok(text.includes('exit /b 0') && text.includes('exit /b 1'), '应区分成功/失败退出码');
  assert.ok(!/electron\.exe/.test(text), '打包脚本不应涉及启动 electron.exe');
});

test('package.json：新增 pack:portable / verify:portable 脚本且不引入 electron-builder 等重型打包依赖', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['pack:portable'], 'node scripts/build-portable.js');
  assert.equal(pkg.scripts['verify:portable'], 'node scripts/verify-clean-package.js');
  assert.deepEqual(Object.keys(pkg.devDependencies), ['electron'], '不应引入 electron-builder / electron-packager');
  assert.equal(pkg.dependencies, undefined);
});

test('真实工程关键路径存在（供包工头验收核对）', () => {
  assert.ok(fs.existsSync(path.join(APP_ROOT, 'scripts/build-portable.js')));
  assert.ok(fs.existsSync(path.join(APP_ROOT, 'scripts/verify-clean-package.js')));
  const realDist = path.join(APP_ROOT, 'node_modules/electron/dist/electron.exe');
  if (fs.existsSync(realDist)) {
    assert.ok(fs.existsSync(path.join(APP_ROOT, 'node_modules/electron/dist/resources/default_app.asar')));
  }
  // 真实 data/ 目录本轮单测没有理由去改动它（只验证 README 仍在）
  assert.ok(fs.existsSync(path.join(APP_ROOT, 'data/README.md')));
});
