'use strict';

/**
 * Task 3.3 模块 B 单测：学习专属文件夹安全读写沙箱
 * 全部使用 os.tmpdir() 临时目录与假时钟，不污染真实 data/。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const folderMod = require('../../src/main/study-folder.js');
const {
  createStudyFolder,
  STUDY_FOLDER_FILENAME,
  validateFolderPath,
  isInsideRoot,
  extractDocxText,
  extractPdfText,
} = folderMod;

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'hk-task33-folder-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function makeFolderEnv(t, opts) {
  const o = opts || {};
  const dataDir = tmpDir(t, 'hk-task33-folder-data-');
  const root = tmpDir(t, 'hk-task33-folder-root-');
  let clock = new Date(2026, 11, 15, 18, 45, 30).getTime();
  const folder = createStudyFolder({ dataDir, now: () => clock, warn: () => {} });
  return {
    dataDir,
    root,
    folder,
    setNow(ms) {
      clock = ms;
    },
  };
}

// 极简 ZIP 生成器（仅用于造 .docx 测试夹具）
function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const raw = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(ent.data, 'utf8');
    const method = ent.store ? 0 : 8;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildDocx(text) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`;
  return buildZip([
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'word/document.xml', data: xml },
  ]);
}

function buildPdf(text) {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const comp = zlib.deflateSync(Buffer.from(content, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    comp,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
  ]);
}

// ---------------------------------------------------------------- 默认与安全校验

test('默认关闭、默认空路径且不创建配置文件；未开启时拒绝读写', (t) => {
  const env = makeFolderEnv(t);
  assert.deepEqual(env.folder.getConfig(), { enabled: false, folderPath: '' });
  assert.ok(!fs.existsSync(path.join(env.dataDir, STUDY_FOLDER_FILENAME)), '默认不应主动生成配置文件');
  const listed = env.folder.listFiles();
  assert.equal(listed.enabled, false);
  assert.equal(listed.count, 0);
  assert.deepEqual(listed.files, []);
  const read = env.folder.readTextFile('a.txt');
  assert.equal(read.ok, false);
  assert.equal(read.error, 'folder-disabled');
  const write = env.folder.writeStudyNote('a.md', 'hi');
  assert.equal(write.ok, false);
  assert.equal(write.error, 'folder-disabled');
});

test('路径安全校验：拒绝盘符根目录与 Windows/Program Files/ProgramData/AppData 系统目录', (t) => {
  assert.equal(validateFolderPath('C:\\').ok, false);
  assert.equal(validateFolderPath('C:\\').error, 'drive-root');
  assert.equal(validateFolderPath('D:/').error, 'drive-root');
  assert.equal(validateFolderPath('C:\\Windows\\System32').error, 'system-directory');
  assert.equal(validateFolderPath('C:\\Program Files\\Hakimi').error, 'system-directory');
  assert.equal(validateFolderPath('C:\\ProgramData').error, 'system-directory');
  assert.equal(validateFolderPath('C:\\Users\\boss\\AppData\\Local').error, 'system-directory');

  const env = makeFolderEnv(t);
  for (const bad of ['C:\\', 'C:\\Windows\\System32', 'C:\\Program Files', path.join(env.root, 'AppData')]) {
    const r = env.folder.setConfig({ enabled: true, folderPath: bad });
    assert.equal(r.ok, false, `应拒绝 ${bad}`);
    assert.deepEqual(env.folder.getConfig(), { enabled: false, folderPath: '' }, '拒绝后配置保持不变');
  }
  const missing = env.folder.setConfig({ enabled: true, folderPath: path.join(env.root, '不存在的目录') });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'folder-not-found');
  // 开启但空路径拒绝
  const empty = env.folder.setConfig({ enabled: true });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty-path');
});

test('配置持久化：data/study-folder.json 原子落盘，重启恢复', (t) => {
  const env = makeFolderEnv(t);
  const res = env.folder.setConfig({ enabled: true, folderPath: env.root });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, true);
  assert.equal(res.config.enabled, true);
  assert.equal(res.config.folderPath, fs.realpathSync(env.root));
  const file = path.join(env.dataDir, STUDY_FOLDER_FILENAME);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.enabled, true);
  assert.equal(disk.folderPath, fs.realpathSync(env.root));
  assert.ok(!fs.existsSync(file + '.tmp'), '原子写后不应残留 .tmp');
  assert.ok(!fs.existsSync(path.join(env.dataDir, 'default-settings.json')));

  const folder2 = createStudyFolder({ dataDir: env.dataDir, warn: () => {} });
  assert.deepEqual(folder2.getConfig(), { enabled: true, folderPath: fs.realpathSync(env.root) });
  // 可单独关闭开关并保留路径
  const off = env.folder.setConfig({ enabled: false });
  assert.equal(off.ok, true);
  assert.equal(off.config.enabled, false);
  assert.equal(off.config.folderPath, fs.realpathSync(env.root));
});

test('路径穿越拦截：../、..\\、绝对路径与符号链接边界校验', (t) => {
  const env = makeFolderEnv(t);
  env.folder.setConfig({ enabled: true, folderPath: env.root });
  const secret = path.join(env.dataDir, 'secret.txt');
  fs.writeFileSync(secret, 'top-secret', 'utf8');
  fs.writeFileSync(path.join(env.root, 'note.md'), '# note', 'utf8');

  for (const bad of ['../secret.txt', '..\\secret.txt', 'sub/../../secret.txt', secret, 'C:\\Windows\\win.ini', '']) {
    const r = env.folder.readTextFile(bad);
    assert.equal(r.ok, false, `应拦截 ${bad}`);
    assert.ok(['path-traversal', 'outside-folder', 'invalid-path'].includes(r.error), `unexpected ${r.error}`);
  }
  for (const bad of ['../evil.md', '..\\evil.md', 'sub/../../evil.md', 'C:\\temp\\evil.md']) {
    const w = env.folder.writeStudyNote(bad, 'x');
    assert.equal(w.ok, false, `应拦截写入 ${bad}`);
  }
  assert.ok(!fs.existsSync(path.join(env.root, '..', 'evil.md')));
  assert.equal(isInsideRoot(env.root, path.join(env.root, 'a.md')), true);
  assert.equal(isInsideRoot(env.root, path.join(env.root, '..', 'a.md')), false);
  assert.equal(isInsideRoot(env.root, env.root), false);
});

test('文件列表：最多 2 层、仅 .txt/.md/.docx/.pdf，忽略其它类型；.txt/.md 摘要读取与 12000 字截断', (t) => {
  const env = makeFolderEnv(t);
  env.folder.setConfig({ enabled: true, folderPath: env.root });
  fs.writeFileSync(path.join(env.root, 'note.md'), '# 复盘\n今天学了高数', 'utf8');
  fs.mkdirSync(path.join(env.root, '资料'));
  fs.writeFileSync(path.join(env.root, '资料', 'plan.txt'), '第一项 背单词', 'utf8');
  fs.writeFileSync(path.join(env.root, '资料', 'ignore.exe'), 'no', 'utf8');
  fs.mkdirSync(path.join(env.root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(env.root, 'a', 'deep.docx'), 'fake', 'utf8');
  fs.writeFileSync(path.join(env.root, 'a', 'b', 'too-deep.txt'), 'deep', 'utf8');

  const listed = env.folder.listFiles();
  assert.equal(listed.ok, true);
  assert.equal(listed.enabled, true);
  const names = listed.files.map((f) => f.name).sort();
  assert.deepEqual(names, ['a/deep.docx', 'note.md', '资料/plan.txt'].sort(), '不包含 exe 与超过 2 层的文件');
  const note = listed.files.find((f) => f.name === 'note.md');
  assert.ok(note.size > 0 && note.mtime > 0 && note.ext === '.md');

  const r = env.folder.readTextFile('note.md');
  assert.equal(r.ok, true);
  assert.ok(r.content.includes('今天学了高数'));
  assert.equal(r.truncated, false);
  const sub = env.folder.readTextFile(path.join('资料', 'plan.txt'));
  assert.equal(sub.ok, true);
  assert.ok(sub.content.includes('第一项'));

  // 超过 12000 字截断
  fs.writeFileSync(path.join(env.root, 'long.txt'), '啊'.repeat(15000), 'utf8');
  const long = env.folder.readTextFile('long.txt');
  assert.equal(long.ok, true);
  assert.equal(long.truncated, true);
  assert.equal(long.content.length, 12000);

  // 非白名单类型拒绝
  const badExt = env.folder.readTextFile('ignore.exe');
  assert.equal(badExt.ok, false);
  assert.equal(badExt.error, 'unsupported-type');
});

test('覆写自动备份：原文件名.YYYYMMDD-HHmmss.bak，不覆盖已有备份；只允许写 .md/.txt', (t) => {
  const env = makeFolderEnv(t);
  env.folder.setConfig({ enabled: true, folderPath: env.root });
  const first = env.folder.writeStudyNote('学习复盘.md', 'v1');
  assert.equal(first.ok, true);
  assert.equal(first.backedUp, false);
  assert.equal(fs.readFileSync(path.join(env.root, '学习复盘.md'), 'utf8'), 'v1');

  const second = env.folder.writeStudyNote('学习复盘.md', 'v2');
  assert.equal(second.ok, true);
  assert.equal(second.backedUp, true);
  assert.equal(second.backupName, '学习复盘.md.20261215-184530.bak');
  assert.equal(fs.readFileSync(path.join(env.root, '学习复盘.md'), 'utf8'), 'v2');
  assert.equal(fs.readFileSync(path.join(env.root, second.backupName), 'utf8'), 'v1');

  // 同一秒再次覆写：不得覆盖已有备份，自动追加序号
  const third = env.folder.writeStudyNote('学习复盘.md', 'v3');
  assert.equal(third.ok, true);
  assert.equal(third.backedUp, true);
  assert.equal(third.backupName, '学习复盘.md.20261215-184530-1.bak');
  assert.equal(fs.readFileSync(path.join(env.root, '学习复盘.md.20261215-184530.bak'), 'utf8'), 'v1');
  assert.equal(fs.readFileSync(path.join(env.root, third.backupName), 'utf8'), 'v2');
  assert.equal(fs.readFileSync(path.join(env.root, '学习复盘.md'), 'utf8'), 'v3');

  // 只允许 .md/.txt
  const bad = env.folder.writeStudyNote('复盘.docx', 'x');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'unsupported-write-type');
  const okTxt = env.folder.writeStudyNote('笔记.txt', 'txt content');
  assert.equal(okTxt.ok, true);
  assert.equal(fs.readFileSync(path.join(env.root, '笔记.txt'), 'utf8'), 'txt content');
});

test('.docx 纯 Node（zlib）提取 word/document.xml 文本；损坏格式优雅返回中文提示', (t) => {
  const env = makeFolderEnv(t);
  env.folder.setConfig({ enabled: true, folderPath: env.root });
  const docx = buildDocx('高数第三章 &amp; 单词 List');
  fs.writeFileSync(path.join(env.root, '笔记.docx'), docx);
  const r = env.folder.readTextFile('笔记.docx');
  assert.equal(r.ok, true, r.message || '');
  assert.equal(r.type, 'docx');
  assert.ok(r.content.includes('高数第三章 & 单词 List'), `actual=${r.content}`);

  // 直接解析异常内容
  assert.throws(() => extractDocxText(Buffer.from('not a zip')));

  // 损坏 docx 文件：不崩溃，返回友好提示
  fs.writeFileSync(path.join(env.root, 'broken.docx'), 'this is not a zip file');
  const bad = env.folder.readTextFile('broken.docx');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'docx-parse-failed');
  assert.ok(bad.message.includes('Word') && /特别|读不出/.test(bad.message));
});

test('.pdf 轻量纯 JS 文本流提取；扫描件/无法提取时优雅提示「查看屏幕」不崩溃', (t) => {
  const env = makeFolderEnv(t);
  env.folder.setConfig({ enabled: true, folderPath: env.root });
  fs.writeFileSync(path.join(env.root, 'paper.pdf'), buildPdf('Chapter One Study Notes 2026'));
  const r = env.folder.readTextFile('paper.pdf');
  assert.equal(r.ok, true, r.message || '');
  assert.equal(r.type, 'pdf');
  assert.ok(r.content.includes('Chapter One Study Notes 2026'), `actual=${r.content}`);

  // 扫描件/乱码 PDF
  fs.writeFileSync(path.join(env.root, 'scan.pdf'), '%PDF-1.4\n%%EOF\n');
  const scan = env.folder.readTextFile('scan.pdf');
  assert.equal(scan.ok, false);
  assert.equal(scan.error, 'pdf-unreadable');
  assert.ok(scan.message.includes('PDF') && scan.message.includes('查看屏幕'));

  // 完全损坏的 PDF 不抛异常
  fs.writeFileSync(path.join(env.root, 'broken.pdf'), Buffer.from([0, 1, 2, 3, 4, 5]));
  const broken = env.folder.readTextFile('broken.pdf');
  assert.equal(broken.ok, false);
  assert.equal(broken.error, 'pdf-unreadable');
  assert.equal(extractPdfText(Buffer.from('not pdf')), '');
});

test('安全底线：模块与实例物理层面不提供任何删除 API，源码不调用删除系统调用', (t) => {
  const env = makeFolderEnv(t);
  const source = fs.readFileSync(path.join(__dirname, '../../src/main/study-folder.js'), 'utf8');
  const forbiddenCalls = [/\bunlink(?:Sync)?\s*\(/, /\brmSync\s*\(/, /\brmdir(?:Sync)?\s*\(/, /\bfs\.rm\s*\(/, /\brm\s*\(/];
  for (const re of forbiddenCalls) {
    assert.ok(!re.test(source), `study-folder.js 不得出现删除调用 ${re}`);
  }
  const forbiddenNames = ['delete', 'deleteFile', 'remove', 'removeFile', 'unlink', 'unlinkSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync'];
  for (const name of forbiddenNames) {
    assert.equal(typeof env.folder[name], 'undefined', `实例不应提供删除方法 ${name}`);
    assert.equal(typeof folderMod[name], 'undefined', `模块不应导出删除方法 ${name}`);
  }
  // 确认目录里没有任何删除相关的导出键
  const keys = Object.keys(env.folder).join(',').toLowerCase();
  assert.ok(!/delete|remove|unlink|rmdir/.test(keys), `导出键不应含删除语义：${keys}`);
  // 只读接口齐全
  for (const fn of ['listFiles', 'readTextFile', 'writeStudyNote', 'getConfig', 'setConfig', 'getState']) {
    assert.equal(typeof env.folder[fn], 'function');
  }
});
