'use strict';

/* 单元测试：src/main/skin-loader.js（契约 §10 skin-loader） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, writeFile } = require('../fixtures/tmp-utils.js');
const loaderMod = require('../../src/main/skin-loader.js');
const resolver = require('../../src/shared/skin-resolver.js');
const {
  createSkinLoader,
  hasPngMagic,
  hasGifMagic,
  hasPngStructure,
  hasGifStructure,
  isValidSkinMagic,
} = loaderMod;
const { encodePNG, PNG_SIGNATURE } = require('../fixtures/png-lib.js');

const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'skins');
const EXTERNAL_FIXTURES = path.join(FIXTURES, 'external');
const ALL_STATES = ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind'];
const MAX = resolver.MAX_SKIN_BYTES;

function captureWarns(fn) {
  const orig = console.warn;
  const warns = [];
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  try {
    const result = fn();
    return { result, warns };
  } finally {
    console.warn = orig;
  }
}

function makeSkinDir(t, prefix = 'skins-') {
  const dir = tmpDir(t, prefix);
  fs.cpSync(EXTERNAL_FIXTURES, dir, { recursive: true });
  return dir;
}

const TINY_PNG = encodePNG(4, 4, Buffer.alloc(4 * 4 * 4, 255));
const GIF_RED = Buffer.from('R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');

test('魔数/结构校验函数：PNG 8 字节签名 + IHDR；GIF87a/GIF89a + 13 字节最小长度', () => {
  assert.equal(hasPngMagic(TINY_PNG), true);
  assert.equal(hasPngMagic(PNG_SIGNATURE), true, '仅签名也算 png magic');
  assert.equal(hasPngMagic(Buffer.from('not a png')), false);
  assert.equal(hasPngMagic(GIF_RED), false);
  assert.equal(hasPngMagic(null), false);

  assert.equal(hasGifMagic(GIF_RED), true);
  assert.equal(hasGifMagic(Buffer.from('GIF87a')), true, '6 字节签名即 magic');
  assert.equal(hasGifMagic(Buffer.from('GIF90a1234567')), false);
  assert.equal(hasGifMagic(TINY_PNG), false);
  assert.equal(hasGifMagic(Buffer.from('GIF89')), false);
  assert.equal(hasGifMagic(undefined), false);

  // 结构校验（比 magic 更严）：PNG 需要 ≥33 字节且首块 IHDR；GIF 需要 ≥13 字节
  assert.equal(hasPngStructure(TINY_PNG), true);
  assert.equal(hasPngStructure(PNG_SIGNATURE), false);
  assert.equal(hasPngStructure(TINY_PNG.subarray(0, 32)), false);
  assert.equal(hasPngStructure(GIF_RED), false);
  assert.equal(hasGifStructure(GIF_RED), true);
  assert.equal(hasGifStructure(Buffer.from('GIF89a')), false);

  assert.equal(isValidSkinMagic(TINY_PNG, 'png'), true);
  assert.equal(isValidSkinMagic(TINY_PNG, 'PNG'), true);
  assert.equal(isValidSkinMagic(TINY_PNG, 'gif'), false);
  assert.equal(isValidSkinMagic(GIF_RED, 'gif'), true);
  assert.equal(isValidSkinMagic(GIF_RED, 'png'), false);
  assert.equal(isValidSkinMagic(TINY_PNG, 'jpg'), false);
  assert.equal(isValidSkinMagic(null, 'png'), false);
});

test('loadSkins：外部 fixture 目录全 6 态识别，png>gif、URL、MIME、source 正确', (t) => {
  const dir = makeSkinDir(t);
  const loader = createSkinLoader({ skinDir: dir });
  assert.equal(loader.getSkinDir(), path.resolve(dir));

  const { result, warns } = captureWarns(() => loader.loadSkins());
  assert.deepEqual(warns, [], '合法皮肤不应有 console.warn');
  assert.equal(result.skinDir, path.resolve(dir));
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.ignored, []);
  assert.deepEqual(result.overridden, ['idle.gif']);
  assert.deepEqual(Object.keys(result.skins).sort(), [...ALL_STATES].sort());

  assert.deepEqual(result.skins.idle, {
    url: 'hakimi://pet/skin/idle.png',
    filename: 'idle.png',
    ext: 'png',
    mime: 'image/png',
    source: 'external',
  });
  assert.deepEqual(result.skins.chatting, {
    url: 'hakimi://pet/skin/chatting.gif',
    filename: 'chatting.gif',
    ext: 'gif',
    mime: 'image/gif',
    source: 'external',
  });
  for (const s of ['focus', 'praise', 'hiss', 'remind']) {
    assert.equal(result.skins[s].filename, `${s}.png`, s);
    assert.equal(result.skins[s].url, `hakimi://pet/skin/${s}.png`, s);
    assert.equal(result.skins[s].ext, 'png', s);
    assert.equal(result.skins[s].mime, 'image/png', s);
    assert.equal(result.skins[s].source, 'external', s);
  }
});

test('loadSkins：空目录 / 不存在目录 → 6 态全 null，静默无 warning', (t) => {
  const empty = tmpDir(t, 'empty-');
  const loader = createSkinLoader({ skinDir: empty });
  const { result, warns } = captureWarns(() => loader.loadSkins());
  assert.deepEqual(warns, []);
  assert.deepEqual(result.warnings, []);
  for (const s of ALL_STATES) assert.equal(result.skins[s], null, s);

  const missing = path.join(tmpDir(t, 'missing-'), 'no-such-dir');
  const loader2 = createSkinLoader({ skinDir: missing });
  const { result: r2, warns: w2 } = captureWarns(() => loader2.loadSkins());
  assert.deepEqual(w2, [], '目录不存在应静默');
  assert.deepEqual(r2.warnings, []);
  for (const s of ALL_STATES) assert.equal(r2.skins[s], null, s);
});

test('loadSkins：魔数错误 → 该态 null + warning + console.warn，其余状态不受影响', (t) => {
  const dir = tmpDir(t, 'badmagic-');
  fs.writeFileSync(path.join(dir, 'idle.png'), 'not a png');
  fs.writeFileSync(path.join(dir, 'focus.png'), GIF_RED); // png 扩展名但 GIF 内容
  fs.writeFileSync(path.join(dir, 'hiss.gif'), TINY_PNG); // gif 扩展名但 PNG 内容
  fs.writeFileSync(path.join(dir, 'praise.png'), TINY_PNG); // 合法
  const loader = createSkinLoader({ skinDir: dir });
  const { result, warns } = captureWarns(() => loader.loadSkins());
  assert.equal(result.skins.idle, null);
  assert.equal(result.skins.focus, null);
  assert.equal(result.skins.hiss, null);
  assert.equal(result.skins.praise.filename, 'praise.png');
  assert.equal(result.skins.chatting, null);
  assert.equal(result.skins.remind, null);
  assert.equal(result.warnings.length, 3);
  assert.ok(result.warnings.some((w) => w.includes('idle.png') && w.includes('魔数')));
  assert.ok(result.warnings.some((w) => w.includes('focus.png') && w.includes('魔数')));
  assert.ok(result.warnings.some((w) => w.includes('hiss.gif') && w.includes('魔数')));
  assert.equal(warns.length, 3, '每个 warning 都应 console.warn');
  assert.ok(warns.every((w) => w.startsWith('[Hakimi][skin]')));
});

test('loadSkins：签名正确但结构不足（截断）→ 回退 null + warning', (t) => {
  const dir = tmpDir(t, 'trunc-');
  // 仅 8 字节签名 → hasPngStructure=false
  fs.writeFileSync(path.join(dir, 'idle.png'), TINY_PNG.subarray(0, 8));
  fs.writeFileSync(path.join(dir, 'chatting.png'), TINY_PNG.subarray(0, 32)); // 差 1 字节
  // 签名 + 完整 IHDR 但数据截断（40 字节）→ 结构检查通过，留待渲染层解码失败回退
  fs.writeFileSync(path.join(dir, 'focus.png'), TINY_PNG.subarray(0, 40));
  const loader = createSkinLoader({ skinDir: dir });
  const { result, warns } = captureWarns(() => loader.loadSkins());
  assert.equal(result.skins.idle, null);
  assert.equal(result.skins.chatting, null);
  assert.equal(result.skins.focus.filename, 'focus.png', '仅魔数/结构校验通过（渲染层负责解码失败回退）');
  assert.equal(result.warnings.length, 2);
  assert.ok(warns.some((w) => w.includes('idle.png')));
  assert.ok(warns.some((w) => w.includes('chatting.png')));
});

test('loadSkins：超过 25MB 上限 → null + warning（不因读入大文件崩溃）', (t) => {
  const dir = tmpDir(t, 'oversize-');
  const big = path.join(dir, 'idle.png');
  const buf = Buffer.alloc(MAX + 1, 0);
  TINY_PNG.copy(buf, 0, 0, 16);
  fs.writeFileSync(big, buf);
  try {
    const loader = createSkinLoader({ skinDir: dir });
    const { result, warns } = captureWarns(() => loader.loadSkins());
    assert.equal(result.skins.idle, null);
    assert.ok(result.warnings.some((w) => w.includes('idle.png') && w.includes('超出大小上限')), result.warnings.join('|'));
    assert.equal(warns.length, 1);
  } finally {
    fs.rmSync(big, { force: true });
  }
});

test('loadSkins：同尺寸上限边界（恰好 25MB 合法大小）不被误判超限', (t) => {
  const dir = tmpDir(t, 'boundary-');
  const buf = Buffer.alloc(MAX, 0);
  // 合法的最小 PNG 头，其余填充
  TINY_PNG.copy(buf, 0, 0, Math.min(TINY_PNG.length, 64));
  fs.writeFileSync(path.join(dir, 'idle.png'), buf);
  const loader = createSkinLoader({ skinDir: dir });
  const { result } = captureWarns(() => loader.loadSkins());
  assert.equal(result.skins.idle.filename, 'idle.png', '恰好等于 MAX 不应判超限');
});

test('loadSkins：目录/非普通文件、隐藏/无关文件、大小写文件名', (t) => {
  const dir = tmpDir(t, 'edge-');
  fs.mkdirSync(path.join(dir, 'idle.png')); // 目录冒充皮肤
  fs.writeFileSync(path.join(dir, 'IDLE.GIF'), GIF_RED);
  fs.writeFileSync(path.join(dir, 'Chatting.PNG'), TINY_PNG);
  fs.writeFileSync(path.join(dir, 'happy.png'), TINY_PNG);
  fs.writeFileSync(path.join(dir, 'README.md'), '# readme');
  fs.writeFileSync(path.join(dir, '.hidden.png'), TINY_PNG);
  const loader = createSkinLoader({ skinDir: dir });
  const { result, warns } = captureWarns(() => loader.loadSkins());
  assert.equal(result.skins.idle, null, '目录项不是普通文件应拒绝');
  assert.ok(result.warnings.some((w) => w.includes('idle.png') && w.includes('不是普通文件')));
  // 目录项 idle.png 使 resolver 选中 idle.png（png 优先），IDLE.GIF 因大小写同名被 overridden
  assert.equal(result.skins.chatting.filename, 'Chatting.PNG');
  assert.equal(result.skins.chatting.ext, 'png');
  assert.ok(result.ignored.includes('happy.png'));
  assert.ok(!result.ignored.includes('README.md'));
  assert.ok(!result.ignored.includes('.hidden.png'));
  assert.deepEqual(result.overridden, ['IDLE.GIF']);
  assert.ok(warns.some((w) => w.includes('idle.png')));
});

test('loadSkins：大小写混合文件名保留真实磁盘名并生成正确 URL/白名单', (t) => {
  const dir = tmpDir(t, 'case-');
  fs.writeFileSync(path.join(dir, 'IDLE.PNG'), TINY_PNG);
  fs.writeFileSync(path.join(dir, 'Chatting.GIF'), GIF_RED);
  const loader = createSkinLoader({ skinDir: dir });
  const { result, warns } = captureWarns(() => loader.loadSkins());
  assert.deepEqual(warns, []);
  assert.equal(result.skins.idle.filename, 'IDLE.PNG');
  assert.equal(result.skins.idle.url, 'hakimi://pet/skin/IDLE.PNG');
  assert.equal(result.skins.chatting.filename, 'Chatting.GIF');
  assert.equal(result.skins.chatting.url, 'hakimi://pet/skin/Chatting.GIF');
  assert.equal(loader.resolveSkinFilename('IDLE.PNG'), 'IDLE.PNG');
  assert.equal(loader.resolveSkinFilename('idle.png'), 'IDLE.PNG', 'Windows 大小写不敏感映射到真实文件名');
  assert.equal(loader.resolveSkinFilename('chatting.gif'), 'Chatting.GIF');
  assert.equal(loader.resolveSkinFilename('IDLE.gif'), null, '未被选中的 gif 不在白名单');
});

test('loadSkins 每次重读磁盘：新增/删除/替换文件后重新扫描生效（reloadSkins 语义）', (t) => {
  const dir = tmpDir(t, 'reload-');
  const loader = createSkinLoader({ skinDir: dir });
  const first = captureWarns(() => loader.loadSkins()).result;
  assert.equal(first.skins.idle, null);

  // 新增
  fs.copyFileSync(path.join(EXTERNAL_FIXTURES, 'idle.png'), path.join(dir, 'idle.png'));
  const second = captureWarns(() => loader.loadSkins()).result;
  assert.equal(second.skins.idle.filename, 'idle.png');
  assert.equal(loader.resolveSkinFilename('idle.png'), 'idle.png');

  // 替换为损坏文件 → 回退 null 且白名单移除
  fs.writeFileSync(path.join(dir, 'idle.png'), 'broken');
  const third = captureWarns(() => loader.loadSkins());
  assert.equal(third.result.skins.idle, null);
  assert.ok(third.warns.length >= 1);
  assert.equal(loader.resolveSkinFilename('idle.png'), null);

  // 删除
  fs.rmSync(path.join(dir, 'idle.png'));
  const fourth = captureWarns(() => loader.loadSkins()).result;
  assert.equal(fourth.skins.idle, null);
  assert.deepEqual(fourth.warnings, []);
});

test('resolveSkinFilename：只允许当前通过校验的文件名；拒绝路径穿越/非白名单/非法扩展', (t) => {
  const dir = makeSkinDir(t);
  const loader = createSkinLoader({ skinDir: dir });
  // 尚未 loadSkins 时自动扫描
  assert.equal(loader.resolveSkinFilename('idle.png'), 'idle.png');
  assert.equal(loader.resolveSkinFilename('IDLE.PNG'), 'idle.png');
  assert.equal(loader.resolveSkinFilename('chatting.gif'), 'chatting.gif');
  assert.equal(loader.resolveSkinFilename('idle.gif'), null, '被 png 覆盖的 gif 不在白名单');

  const bad = [
    '../idle.png',
    '..\\idle.png',
    'sub/idle.png',
    'sub\\idle.png',
    'idle.png/../../config/default-settings.json',
    '%2e%2e%2fidle.png',
    '..%2fidle.png',
    'idle.png\0',
    'idle.png:stream',
    'C:idle.png',
    'C:\\idle.png',
    '.idle.png',
    'idle.jpg',
    'idle.txt',
    'foo.png',
    '',
    null,
    undefined,
    123,
    {},
  ];
  for (const name of bad) {
    assert.equal(loader.resolveSkinFilename(name), null, `应拒绝: ${String(name)}`);
  }
});

test('getLastResult / getWarnings 返回扫描结果；loadSkins 返回值是副本', (t) => {
  const dir = makeSkinDir(t);
  const loader = createSkinLoader({ skinDir: dir });
  assert.equal(loader.getLastResult(), null);
  assert.deepEqual(loader.getWarnings(), []);

  const res = captureWarns(() => loader.loadSkins()).result;
  const last = loader.getLastResult();
  assert.equal(last.skins.idle.filename, 'idle.png');
  assert.deepEqual(last.skinDir, path.resolve(dir));
  assert.deepEqual(last.warnings, []);
  assert.deepEqual(loader.getWarnings(), []);

  // 修改返回值不应污染 loader 内部结果
  res.skins.idle = null;
  res.overridden.push('x.gif');
  assert.equal(loader.getLastResult().skins.idle.filename, 'idle.png');
  assert.deepEqual(loader.getLastResult().overridden, ['idle.gif']);
});
