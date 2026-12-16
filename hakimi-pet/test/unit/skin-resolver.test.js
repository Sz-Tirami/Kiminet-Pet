'use strict';

/* 单元测试：src/shared/skin-resolver.js（契约 §5 skin-resolver.js） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const sr = require(path.resolve(__dirname, '../../src/shared/skin-resolver.js'));

const ALL_STATES = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];

test('常量：扩展名优先级 png>gif、MIME、25MB 上限', () => {
  assert.deepEqual([...sr.SKIN_EXTENSIONS], ['png', 'gif']);
  assert.ok(Object.isFrozen(sr.SKIN_EXTENSIONS));
  assert.deepEqual({ ...sr.MIME_BY_EXT }, { png: 'image/png', gif: 'image/gif' });
  assert.equal(sr.MAX_SKIN_BYTES, 25 * 1024 * 1024);
});

test('extOf：大小写、多点、查询串、隐藏文件、无扩展名', () => {
  assert.equal(sr.extOf('idle.png'), 'png');
  assert.equal(sr.extOf('idle.PNG'), 'png');
  assert.equal(sr.extOf('IDLE.GiF'), 'gif');
  assert.equal(sr.extOf('idle.tar.png'), 'png');
  assert.equal(sr.extOf('idle.png?v=1'), 'png');
  assert.equal(sr.extOf('idle.png#x'), 'png');
  assert.equal(sr.extOf('.hidden'), '');
  assert.equal(sr.extOf('.hidden.png'), 'png');
  assert.equal(sr.extOf('idle.'), '');
  assert.equal(sr.extOf('idle'), '');
  assert.equal(sr.extOf(''), '');
  assert.equal(sr.extOf(null), '');
  assert.equal(sr.extOf(undefined), '');
  assert.equal(sr.extOf(123), '');
});

test('resolveSkinEntries：空目录/非数组输入安全，6 态全 null', () => {
  for (const input of [[], null, undefined, 'not-array', 42, {}]) {
    const r = sr.resolveSkinEntries(input);
    assert.deepEqual(Object.keys(r.skins).sort(), [...ALL_STATES].sort());
    for (const s of ALL_STATES) assert.equal(r.skins[s], null, `${s} 应为 null`);
    assert.deepEqual(r.ignored, []);
    assert.deepEqual(r.overridden, []);
  }
});

test('resolveSkinEntries：基本 6 态识别，条目结构完整', () => {
  const entries = ['idle.png', 'chatting.gif', 'focus.png', 'praise.png', 'hiss.png', 'remind.png'];
  const r = sr.resolveSkinEntries(entries);
  assert.deepEqual(r.ignored, []);
  assert.deepEqual(r.overridden, []);
  assert.deepEqual(r.skins.idle, { state: 'idle', filename: 'idle.png', ext: 'png', mime: 'image/png' });
  assert.deepEqual(r.skins.chatting, { state: 'chatting', filename: 'chatting.gif', ext: 'gif', mime: 'image/gif' });
  for (const s of ALL_STATES) {
    assert.equal(r.skins[s].state, s);
    assert.equal(r.skins[s].filename, `${s}.${r.skins[s].ext}`);
    assert.equal(r.skins[s].mime, r.skins[s].ext === 'png' ? 'image/png' : 'image/gif');
  }
});

test('resolveSkinEntries：大小写不敏感，保留磁盘真实文件名', () => {
  const r = sr.resolveSkinEntries(['IDLE.PNG', 'Chatting.Gif', 'Focus.PnG']);
  assert.equal(r.skins.idle.filename, 'IDLE.PNG');
  assert.equal(r.skins.idle.ext, 'png');
  assert.equal(r.skins.chatting.filename, 'Chatting.Gif');
  assert.equal(r.skins.chatting.ext, 'gif');
  assert.equal(r.skins.focus.filename, 'Focus.PnG');
  assert.equal(r.skins.praise, null);
  assert.deepEqual(r.ignored, []);
  assert.deepEqual(r.overridden, []);
});

test('resolveSkinEntries：同名 png 与 gif 并存时 png 胜出，gif 记入 overridden', () => {
  const r = sr.resolveSkinEntries(['idle.gif', 'idle.png']);
  assert.equal(r.skins.idle.filename, 'idle.png');
  assert.equal(r.skins.idle.ext, 'png');
  assert.deepEqual(r.overridden, ['idle.gif']);
  assert.deepEqual(r.ignored, []);

  // 大小写混合也算同名
  const r2 = sr.resolveSkinEntries(['IDLE.GIF', 'Idle.PNG']);
  assert.equal(r2.skins.idle.filename, 'Idle.PNG');
  assert.equal(r2.skins.idle.ext, 'png');
  assert.deepEqual(r2.overridden, ['IDLE.GIF']);

  // 仅 gif 时正常选中
  const r3 = sr.resolveSkinEntries(['hiss.gif']);
  assert.equal(r3.skins.hiss.filename, 'hiss.gif');
  assert.equal(r3.skins.hiss.ext, 'gif');
  assert.deepEqual(r3.overridden, []);
});

test('resolveSkinEntries：隐藏文件（. 开头 / ~ 开头）被忽略', () => {
  const r = sr.resolveSkinEntries(['.idle.png', 'idle.png', '.hidden.gif', '~idle.png', '.DS_Store', 'idle.gif']);
  assert.equal(r.skins.idle.filename, 'idle.png');
  assert.deepEqual(r.overridden, ['idle.gif']);
  assert.ok(!r.ignored.includes('.hidden.gif'));
  assert.ok(!r.ignored.includes('.idle.png'));
  assert.ok(!r.ignored.includes('~idle.png'));
});

test('resolveSkinEntries：无关图片记入 ignored，非图片文件不进入 ignored', () => {
  const r = sr.resolveSkinEntries(['idle.png', 'happy.png', 'angry.gif', 'README.md', 'notes.txt', 'idle.jpg', 'config.json']);
  assert.equal(r.skins.idle.filename, 'idle.png');
  assert.deepEqual([...r.ignored].sort(), ['angry.gif', 'happy.png'].sort());
  assert.ok(!r.ignored.includes('README.md'));
  assert.ok(!r.ignored.includes('notes.txt'));
  assert.ok(!r.ignored.includes('idle.jpg'), '非 png/gif 的图片名不在 ignored 中');
});

test('resolveSkinEntries：目录路径只取文件名部分', () => {
  const r = sr.resolveSkinEntries([
    'C:\\skins\\default\\idle.png',
    '/home/user/skins/focus.gif',
    'nested/dir/remind.png',
  ]);
  assert.equal(r.skins.idle.filename, 'idle.png');
  assert.equal(r.skins.focus.filename, 'focus.gif');
  assert.equal(r.skins.remind.filename, 'remind.png');
  assert.deepEqual(r.ignored, []);
  assert.deepEqual(r.overridden, []);
});

test('resolveSkinEntries：重复条目仅取首个（选择与 ignored 去重）', () => {
  const r = sr.resolveSkinEntries(['idle.png', 'idle.png', 'IDLE.PNG', 'happy.png', 'happy.png']);
  assert.equal(r.skins.idle.filename, 'idle.png');
  assert.deepEqual(r.ignored, ['happy.png']);
  assert.deepEqual(r.overridden, []);
  // 首个是 gif、随后同名 png：按条目顺序首个 png 才应胜出（扩展名优先，不按顺序）
  const r2 = sr.resolveSkinEntries(['idle.gif', 'idle.png', 'IDLE.PNG']);
  assert.equal(r2.skins.idle.filename, 'idle.png');
  assert.deepEqual(r2.overridden, ['idle.gif']);
  assert.ok(!r2.ignored.includes('IDLE.PNG'), '重复的胜出文件不应进 ignored');
});

test('resolveSkinEntries：无状态名但扩展名正确（如 happy.png）不占用状态位', () => {
  const r = sr.resolveSkinEntries(['happy.png', 'sleep.gif']);
  for (const s of ALL_STATES) assert.equal(r.skins[s], null);
  assert.deepEqual([...r.ignored].sort(), ['happy.png', 'sleep.gif'].sort());
  assert.deepEqual(r.overridden, []);
});
