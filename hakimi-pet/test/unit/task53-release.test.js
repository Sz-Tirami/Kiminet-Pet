'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const WORKSPACE_ROOT = path.resolve(APP_ROOT, '..');

const dataTransfer = require('../../src/main/data-transfer.js');
const embedIcon = require('../../scripts/embed-exe-icon.js');
const { verifyPortablePackage } = require('../../scripts/verify-clean-package.js');
const { buildPortablePackage } = require('../../scripts/build-portable.js');

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('v1.1 版本号与多分辨率 app-icon.ico 校验', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.1.0');

  const icoPath = path.join(APP_ROOT, 'src', 'main', 'assets', 'app-icon.ico');
  assert.ok(fs.existsSync(icoPath), 'app-icon.ico 必须存在');
  const buf = fs.readFileSync(icoPath);
  const parsed = embedIcon.parseIcoFile(buf);
  assert.ok(parsed.count >= 5, `ICO 应包含多分辨率帧，实际 ${parsed.count}`);
  assert.ok(
    parsed.entries.some((e) => e.width === 0 && e.height === 0),
    'ICO 应包含 256x256 高清帧'
  );
  const grp = embedIcon.buildGroupIconResource(parsed.entries, 1);
  assert.equal(grp.length, 6 + parsed.count * 14);
});

test('data-transfer：仅导出设置预设绝不含密钥/记忆/人设，全盘导出完整迁移含自定义素材', () => {
  const srcData = mkTmpDir('hakimi-transfer-src-');
  const destPresetData = mkTmpDir('hakimi-transfer-preset-');
  const destFullData = mkTmpDir('hakimi-transfer-full-');
  const outDir = mkTmpDir('hakimi-transfer-out-');

  try {
    fs.writeFileSync(path.join(srcData, 'settings.json'), JSON.stringify({ petScale: 0.9, alwaysOnTop: true }));
    fs.writeFileSync(path.join(srcData, 'study-guard.json'), JSON.stringify({ mode: 'blacklist', triggerSeconds: 12 }));
    fs.writeFileSync(path.join(srcData, 'ai-config.json'), JSON.stringify({ apiKey: 'sk-test-secret-12345678901234567890' }));
    fs.writeFileSync(path.join(srcData, 'memory.json'), JSON.stringify({ importantNotes: [{ text: '私密记忆' }] }));
    fs.writeFileSync(path.join(srcData, 'persona.json'), JSON.stringify({ text: '自定义猫娘', userPersona: '主人设定' }));
    fs.writeFileSync(path.join(srcData, 'study-archive.json'), JSON.stringify({ version: 1, entries: [{ id: 'a1', title: '高数' }] }));
    fs.mkdirSync(path.join(srcData, 'custom-assets'), { recursive: true });
    fs.writeFileSync(path.join(srcData, 'custom-assets', 'avatar.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

    // 1. 仅导出设置预设
    const presetFile = path.join(outDir, 'presets.json');
    const expPreset = dataTransfer.exportBackupToFile(srcData, presetFile, 'presets');
    assert.equal(expPreset.ok, true);
    assert.equal(expPreset.mode, 'presets');
    const presetJson = JSON.parse(fs.readFileSync(presetFile, 'utf8'));
    assert.ok(presetJson.files['settings.json']);
    assert.ok(presetJson.files['study-guard.json']);
    assert.equal(presetJson.files['ai-config.json'], undefined, '预设导出严禁包含密钥');
    assert.equal(presetJson.files['memory.json'], undefined, '预设导出严禁包含记忆');
    assert.equal(presetJson.files['persona.json'], undefined, '预设导出严禁包含人设');
    assert.equal(presetJson.customAssets, undefined, '预设导出严禁包含自定义素材');

    const impPreset = dataTransfer.importBackupFromFile(destPresetData, presetFile);
    assert.equal(impPreset.ok, true);
    assert.equal(impPreset.mode, 'presets');
    assert.ok(fs.existsSync(path.join(destPresetData, 'settings.json')));
    assert.equal(fs.existsSync(path.join(destPresetData, 'ai-config.json')), false);

    // 2. 全盘导出 + 导入迁移
    const fullFile = path.join(outDir, 'full.json');
    const expFull = dataTransfer.exportBackupToFile(srcData, fullFile, 'full');
    assert.equal(expFull.ok, true);
    assert.equal(expFull.mode, 'full');
    assert.equal(expFull.assetCount, 1);

    const impFull = dataTransfer.importBackupFromFile(destFullData, fullFile);
    assert.equal(impFull.ok, true);
    assert.equal(impFull.mode, 'full');
    assert.equal(impFull.restoredAssets, 1);
    assert.ok(fs.existsSync(path.join(destFullData, 'ai-config.json')));
    assert.ok(fs.existsSync(path.join(destFullData, 'memory.json')));
    assert.ok(fs.existsSync(path.join(destFullData, 'persona.json')));
    assert.ok(fs.existsSync(path.join(destFullData, 'study-archive.json')));
    assert.ok(fs.existsSync(path.join(destFullData, 'custom-assets', 'avatar.png')));

    // 3. 拦截非法文件
    const badFile = path.join(outDir, 'bad.json');
    fs.writeFileSync(badFile, JSON.stringify({ format: 'other-app', files: {} }));
    const impBad = dataTransfer.importBackupFromFile(destFullData, badFile);
    assert.equal(impBad.ok, false);
  } finally {
    fs.rmSync(srcData, { recursive: true, force: true });
    fs.rmSync(destPresetData, { recursive: true, force: true });
    fs.rmSync(destFullData, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('设置页导入导出标签页与醒目红字安全警告接线完整', () => {
  const html = fs.readFileSync(path.join(APP_ROOT, 'src', 'renderer', 'settings', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(APP_ROOT, 'src', 'renderer', 'settings', 'settings.css'), 'utf8');
  const preload = fs.readFileSync(path.join(APP_ROOT, 'src', 'preload', 'settings-preload.js'), 'utf8');

  assert.ok(html.includes('id="settings-tab-transfer"'), '应有导入与导出标签页按钮');
  assert.ok(html.includes('id="tab-transfer"'), '应有导入与导出面板');
  assert.ok(html.includes('id="transfer-export-presets-btn"'), '应有仅导出设置预设按钮');
  assert.ok(html.includes('id="transfer-export-full-btn"'), '应有全盘导出按钮');
  assert.ok(html.includes('id="transfer-import-btn"'), '应有一键导入按钮');
  assert.ok(html.includes('id="transfer-full-warning"') && html.includes('密钥泄露'), '全盘导出前必须有密钥泄露红字警告');
  assert.ok(css.includes('.transfer-danger-box') && css.includes('#b91c1c'), '红字警告框应有醒目红色样式');
  assert.ok(preload.includes('settings:data-export') && preload.includes('settings:data-import'));
});

test('verify-clean-package 拦截 v1.1 新增隐私残留（custom-assets / study-archive / dnd）', () => {
  const fakeRoot = mkTmpDir('hakimi-v11-verify-');
  const fakeDist = path.join(fakeRoot, 'dist');
  const outRoot = path.join(fakeRoot, 'out');
  try {
    fs.mkdirSync(path.join(fakeDist, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(fakeDist, 'electron.exe'), 'fake-exe');
    fs.writeFileSync(path.join(fakeDist, 'resources', 'default_app.asar'), 'asar');

    const res = buildPortablePackage({
      appRoot: APP_ROOT,
      electronDistDir: fakeDist,
      outRoot,
      skipZip: true,
      skipIconEmbed: true,
    });
    assert.equal(res.ok, true);

    const dataDir = path.join(res.appDir, 'data');
    fs.mkdirSync(path.join(dataDir, 'custom-assets'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'custom-assets', 'idle.png'), 'x');
    fs.writeFileSync(path.join(dataDir, 'study-archive.json'), '{}');
    fs.writeFileSync(path.join(dataDir, 'dnd.json'), '{}');

    const report = verifyPortablePackage(res.portableDir);
    assert.equal(report.ok, false);
    const dataCheck = report.failures.find((f) => f.id === 'privacy-data-clean');
    assert.ok(dataCheck, '应拦截 custom-assets / study-archive / dnd 残留');
    assert.ok(dataCheck.detail.includes('custom-assets'));
    assert.ok(dataCheck.detail.includes('study-archive.json'));
    assert.ok(dataCheck.detail.includes('dnd.json'));
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('开源文档与隐私过滤清单（更新日志.md / README.md / .gitignore）完整且零私密泄露', () => {
  const changelog = fs.readFileSync(path.join(WORKSPACE_ROOT, '更新日志.md'), 'utf8');
  const readme = fs.readFileSync(path.join(WORKSPACE_ROOT, 'README.md'), 'utf8');
  const gitignore = fs.readFileSync(path.join(WORKSPACE_ROOT, '.gitignore'), 'utf8');

  assert.ok(changelog.includes('v1.1.0') && changelog.includes('v1.0.0'));
  assert.ok(changelog.includes('导入与导出') && changelog.includes('免打扰') && changelog.includes('学习成就档案'));
  assert.ok(readme.includes('基米奈桌宠') && readme.includes('Ctrl + Shift + Q'));

  for (const text of [changelog, readme]) {
    assert.ok(!/sk-[A-Za-z0-9_-]{20,}/.test(text), '文档严禁含真实密钥');
    assert.ok(!/[Cc]:[\\/]+Users[\\/]+王涵信/.test(text), '文档严禁含个人用户目录');
    assert.ok(!/[Gg]:[\\/]+资料/.test(text), '文档严禁含开发机资料盘路径');
  }

  for (const rule of ['hakimi-pet/data/*.json', 'hakimi-pet/data/custom-assets/', '打包分享版/', '备份-v1.0/', '工作流与交接本/', '参考图/', '*.zip']) {
    assert.ok(gitignore.includes(rule), `.gitignore 应包含 ${rule}`);
  }
});
