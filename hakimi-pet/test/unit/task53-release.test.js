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

test('v1.1 补丁回归：预设导出严格剔除私人日程/闹钟/免打扰，且导入预设保留本机已有今日待办', () => {
  const srcData = mkTmpDir('hakimi-preset-safe-src-');
  const destData = mkTmpDir('hakimi-preset-safe-dst-');
  const outDir = mkTmpDir('hakimi-preset-safe-out-');
  try {
    fs.writeFileSync(path.join(srcData, 'settings.json'), JSON.stringify({ petScale: 1.1, alwaysOnTop: true }));
    fs.writeFileSync(path.join(srcData, 'study-guard.json'), JSON.stringify({ mode: 'blacklist', triggerSeconds: 15, todayFishCount: 99 }));
    fs.writeFileSync(
      path.join(srcData, 'study-plan.json'),
      JSON.stringify({
        active: true,
        overdueMinutes: 25,
        tasks: [{ id: 't1', title: '我的私密考研计划', status: 'pending' }],
        scheduledFuture: [{ id: 'f1', title: '下周二私密面试', dateKey: '2026-12-29' }],
      })
    );
    fs.writeFileSync(path.join(srcData, 'alarms.json'), JSON.stringify([{ id: 'a1', title: '吃药私密闹钟', triggerAt: 12345 }]));
    fs.writeFileSync(
      path.join(srcData, 'dnd.json'),
      JSON.stringify({ active: true, untilAt: 9999999999999, queuedReminders: [{ message: '私密提醒原文' }] })
    );

    const presetFile = path.join(outDir, 'safe-presets.json');
    const exp = dataTransfer.exportBackupToFile(srcData, presetFile, 'presets');
    assert.equal(exp.ok, true);
    const payload = JSON.parse(fs.readFileSync(presetFile, 'utf8'));
    assert.equal(payload.files['alarms.json'], undefined, '预设导出严禁包含私人闹钟');
    assert.equal(payload.files['dnd.json'], undefined, '预设导出严禁包含免打扰与积压提醒');
    assert.equal(payload.files['study-guard.json'].todayFishCount, undefined, '预设导出应剔除个人摸鱼计数');
    assert.deepEqual(payload.files['study-plan.json'], { version: 1, overdueMinutes: 25 }, '预设导出学习计划仅保留 overdueMinutes');

    // 目标机器已有自己的今日任务，导入朋友预设只更新 overdueMinutes，绝不抹掉目标机器的待办
    fs.writeFileSync(
      path.join(destData, 'study-plan.json'),
      JSON.stringify({ active: true, overdueMinutes: 10, tasks: [{ id: 'my-1', title: '朋友自己的高数', status: 'pending' }] })
    );
    const imp = dataTransfer.importBackupFromFile(destData, presetFile);
    assert.equal(imp.ok, true);
    const mergedPlan = JSON.parse(fs.readFileSync(path.join(destData, 'study-plan.json'), 'utf8'));
    assert.equal(mergedPlan.overdueMinutes, 25);
    assert.equal(mergedPlan.tasks.length, 1);
    assert.equal(mergedPlan.tasks[0].title, '朋友自己的高数');
  } finally {
    fs.rmSync(srcData, { recursive: true, force: true });
    fs.rmSync(destData, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('v1.1 补丁回归：settings-window dataExport / dataImport 弹窗链路零 ReferenceError 且触发 onDataImported 热重载', async () => {
  const { createSettingsWindowController, SETTINGS_IPC_CHANNELS } = require('../../src/main/settings-window.js');
  const tmpData = mkTmpDir('hakimi-sw-transfer-');
  const tmpOut = mkTmpDir('hakimi-sw-out-');
  try {
    fs.writeFileSync(path.join(tmpData, 'settings.json'), JSON.stringify({ alwaysOnTop: false }));
    const exportTarget = path.join(tmpOut, 'dialog-export.json');
    const handlers = new Map();
    const fakeMainFrame = { id: 1 };
    const fakeWc = {
      mainFrame: fakeMainFrame,
      isDestroyed: () => false,
      on: () => {},
      setWindowOpenHandler: () => {},
    };
    const fakeWin = {
      webContents: fakeWc,
      isDestroyed: () => false,
      on: () => {},
      loadURL: () => Promise.resolve(),
      show: () => {},
      focus: () => {},
      close: () => {},
    };
    let saveDialogParentArg = 'uncalled';
    let openDialogParentArg = 'uncalled';
    let reloadCount = 0;

    const ctrl = createSettingsWindowController({
      app: { getVersion: () => '1.1.0', getPath: () => tmpData },
      settingsStore: { paths: { dataDir: tmpData }, getSettings: () => ({ window: {}, pet: {}, shortcuts: {} }), getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }) },
      electron: {
        ipcMain: {
          handle: (ch, fn) => handlers.set(ch, fn),
          removeHandler: (ch) => handlers.delete(ch),
        },
        BrowserWindow: function () {
          return fakeWin;
        },
        dialog: {
          showSaveDialog: async (parentWin) => {
            saveDialogParentArg = parentWin;
            return { canceled: false, filePath: exportTarget };
          },
          showOpenDialog: async (parentWin) => {
            openDialogParentArg = parentWin;
            return { canceled: false, filePaths: [exportTarget] };
          },
        },
      },
      onDataImported: async () => {
        reloadCount += 1;
      },
    });

    ctrl.open();
    const authEv = { sender: fakeWc, senderFrame: fakeMainFrame };
    const expRes = await handlers.get(SETTINGS_IPC_CHANNELS.dataExport)(authEv, { mode: 'full' });
    assert.equal(expRes.ok, true, `dataExport 应成功，实际：${JSON.stringify(expRes)}`);
    assert.equal(saveDialogParentArg, fakeWin, 'showSaveDialog 应拿到当前设置窗口实例而非抛 win is not defined');

    const impRes = await handlers.get(SETTINGS_IPC_CHANNELS.dataImport)(authEv, {});
    assert.equal(impRes.ok, true, `dataImport 应成功，实际：${JSON.stringify(impRes)}`);
    assert.equal(openDialogParentArg, fakeWin, 'showOpenDialog 应拿到当前设置窗口实例');
    assert.equal(reloadCount, 1, '导入成功后必须触发 onDataImported 热重载各内存 Store');
    ctrl.dispose();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('v1.1 补丁回归：学习计划桌面气泡文案、打卡 praise 自动回退 focus、跨天拖延小结与口语闹钟路由不重单', async () => {
  const { createStudyPlan } = require('../../src/main/study-plan.js');
  const { dispatchChatMessage } = require('../../src/main/chat-dispatch.js');
  const { createAlarmManager } = require('../../src/main/alarm-manager.js');
  const tmpData = mkTmpDir('hakimi-sp-fixes-');
  try {
    let nowMs = new Date(2026, 11, 19, 14, 0, 0, 0).getTime();
    const petStates = [];
    const events = [];
    const studyLogs = [];
    let studyModeCount = 0;

    const sp = createStudyPlan({
      dataDir: tmpData,
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      praiseDurationMs: 40,
      setPetState: (s) => petStates.push(s),
      setStudyMode: (on) => {
        if (on) studyModeCount += 1;
      },
      memoryStore: {
        addRecentStudyLog: (text) => {
          studyLogs.push(text);
          return { ok: true };
        },
      },
      onEvent: (ev) => events.push(ev),
    });

    // 1. 无截止时间的 AI 导入不应强开学习监督
    await sp.extractPlanFromText('背单词', {
      now: nowMs,
      aiClient: { sendChatMessage: async () => ({ ok: true, content: '[{"title":"纯待办不限时"}]' }) },
    });
    assert.equal(studyModeCount, 0, '无截止时间的导入任务不应强开防摸鱼监督');

    // 2. 有截止时间的任务：到点发 remind 气泡文案，打卡后切 praise 并在 40ms 后自动回退 focus
    sp.addTask({ title: '高数第三章', deadlineAt: '15:00' }, nowMs);
    sp.addTask({ title: '线代习题', deadlineAt: '16:00' }, nowMs);
    nowMs = new Date(2026, 11, 19, 15, 1, 0, 0).getTime();
    sp.tick(nowMs);
    const remindEv = events.find((e) => e.type === 'remind');
    assert.ok(remindEv && remindEv.bubbleText.includes('高数第三章'), '到点事件必须携带主桌宠傲娇催促气泡文案');

    sp.handleMessage('高数第三章学完了', nowMs);
    assert.equal(petStates[petStates.length - 1], 'praise');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(petStates[petStates.length - 1], 'focus', '尚有未完成任务时，praise 欢呼后必须自动回退 focus 而非永久卡死');

    // 3. 跨天自动翻篇：未完成的「线代习题」与「纯待办不限时」在次日零点后自动记入短期记忆拖延小结并清空旧日清单
    nowMs = new Date(2026, 11, 20, 8, 30, 0, 0).getTime();
    sp.tick(nowMs);
    assert.equal(sp.getState(nowMs).tasks.length, 0, '跨天后昨日残留任务应翻篇清空');
    assert.ok(
      studyLogs.some((l) => l.includes('拖延未完成') && l.includes('线代习题')),
      `跨天未完成任务应自动记入短期记忆拖延小结，实际：${JSON.stringify(studyLogs)}`
    );

    // 4. 口语定闹钟「明天早上8点提醒我背单词」只建 1 个闹钟，不在 studyPlan.scheduledFuture 重复登记
    const alarms = createAlarmManager({
      dataDir: tmpData,
      now: () => new Date(nowMs),
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
    });
    const chatRes = await dispatchChatMessage(
      {
        studyPlan: sp,
        alarmManager: alarms,
        chatService: { sendMessage: async () => ({ ok: true, reply: 'AI普通回复' }) },
        now: () => new Date(nowMs),
      },
      '明天早上8点提醒我背单词'
    );
    assert.equal(chatRes.ok, true);
    assert.equal(alarms.listAlarms().length, 1, '应创建 1 个口语闹钟');
    assert.equal(sp.getState(nowMs).scheduledFuture.length, 0, '不应同时在学习计划 scheduledFuture 建重复预约');

    alarms.dispose();
    sp.dispose();
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
