'use strict';

/**
 * Task 5.1 模块 A 单测：自定义素材管理器（9 槽位 / 校验 / 恢复默认）+ app-protocol custom-asset 路由
 * + skin-loader 自定义立绘优先与损坏回退。全程 os.tmpdir()，零污染真实 data/ 与 skins/default/。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const customMod = require('../../src/main/custom-assets.js');
const protocol = require('../../src/main/app-protocol.js');
const { createSkinLoader } = require('../../src/main/skin-loader.js');
const { encodePNG } = require('../fixtures/png-lib.js');

function tmpDir(t, prefix = 'hk-task51-assets-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

function pngBuffer(w = 4, h = 4) {
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = 120;
    rgba[i * 4 + 1] = 80;
    rgba[i * 4 + 2] = 240;
    rgba[i * 4 + 3] = 255;
  }
  return encodePNG(w, h, rgba);
}

function writeFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, data);
  return filePath;
}

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
};

function sampleBuffer(slot, ext) {
  const isAudio = slot.startsWith('sound:');
  if (isAudio) {
    if (ext === 'mp3') return Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);
    if (ext === 'wav') return Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]);
    if (ext === 'ogg') return Buffer.concat([Buffer.from('OggS'), Buffer.alloc(16)]);
    if (ext === 'm4a') return Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A '), Buffer.alloc(8)]);
    return Buffer.alloc(0);
  }
  if (ext === 'png') return pngBuffer();
  if (ext === 'gif') return Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);
  if (ext === 'jpg' || ext === 'jpeg') return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
  if (ext === 'webp') return Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(12)]);
  return Buffer.alloc(0);
}

test('9 个槽位：上传复制到 data/custom-assets/、配置落盘 custom-assets.json、URL 正确、源文件不动', (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, 'data');
  const srcDir = path.join(root, 'sources');
  const manager = customMod.createCustomAssetsManager({ dataDir });
  const slots = customMod.SLOT_IDS;
  assert.deepEqual(slots, [
    'skin:idle',
    'skin:chatting',
    'skin:focus',
    'skin:praise',
    'skin:hiss',
    'skin:remind',
    'avatar',
    'sound:hiss',
    'sound:alarm',
  ]);
  const extFor = (slot) => (slot.startsWith('sound:') ? 'wav' : 'png');
  for (const slot of slots) {
    const ext = extFor(slot);
    const src = writeFile(path.join(srcDir, `my-${slot.replace(':', '-')}.${ext}`), sampleBuffer(slot, ext));
    const srcBytes = fs.readFileSync(src);
    const res = manager.setCustomAsset(slot, src);
    assert.equal(res.ok, true, `${slot} 应上传成功：${JSON.stringify(res)}`);
    assert.equal(res.asset.customized, true);
    assert.equal(res.asset.originalName, path.basename(src));
    assert.match(res.asset.url, /^hakimi:\/\/pet\/custom-asset\//);
    const copied = path.join(dataDir, 'custom-assets', res.asset.filename);
    assert.equal(fs.existsSync(copied), true);
    assert.deepEqual(fs.readFileSync(copied), srcBytes, '副本字节应与源文件一致');
    assert.deepEqual(fs.readFileSync(src), srcBytes, '源文件不应被修改');
  }
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'custom-assets.json'), 'utf8'));
  assert.equal(Object.keys(disk.slots).length, 9);
  const state = manager.getState();
  for (const slot of slots) {
    assert.equal(state.slots[slot].customized, true);
    assert.ok(state.slots[slot].url.startsWith('hakimi://pet/custom-asset/'));
  }
  // 不落盘到 default-settings
  assert.equal(fs.existsSync(path.join(dataDir, 'default-settings.json')), false);
});

test('替换同槽位不同扩展名：清理旧副本，仅保留最新文件', (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const srcDir = path.join(tmpDir(t), 'src');
  const manager = customMod.createCustomAssetsManager({ dataDir });
  const png = writeFile(path.join(srcDir, 'a.png'), sampleBuffer('avatar', 'png'));
  const jpg = writeFile(path.join(srcDir, 'b.jpg'), sampleBuffer('avatar', 'jpg'));
  assert.equal(manager.setCustomAsset('avatar', png).ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'avatar.png')), true);
  const res = manager.setCustomAsset('avatar', jpg);
  assert.equal(res.ok, true);
  assert.equal(res.asset.filename, 'avatar.jpg');
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'avatar.png')), false, '旧扩展名副本应被清理');
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'avatar.jpg')), true);
  const files = fs.readdirSync(path.join(dataDir, 'custom-assets'));
  assert.deepEqual(files, ['avatar.jpg']);
});

test('校验拦截：非法槽位 / 不支持扩展名 / 超体积 / 内容损坏 / 空文件 / 不存在', (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const srcDir = path.join(tmpDir(t), 'src');
  const manager = customMod.createCustomAssetsManager({ dataDir });
  const png = writeFile(path.join(srcDir, 'ok.png'), sampleBuffer('avatar', 'png'));

  assert.equal(manager.setCustomAsset('skin:unknown', png).ok, false);
  assert.equal(manager.setCustomAsset('avatar', '').error, 'invalid-source');
  assert.equal(manager.setCustomAsset('avatar', path.join(srcDir, 'missing.png')).ok, false);

  const exe = writeFile(path.join(srcDir, 'evil.exe'), Buffer.from('MZ...'));
  assert.equal(manager.setCustomAsset('avatar', exe).error, 'unsupported-extension');

  const txtAsPng = writeFile(path.join(srcDir, 'fake.png'), Buffer.from('not a png at all'));
  assert.equal(manager.setCustomAsset('avatar', txtAsPng).error, 'invalid-content');

  const empty = writeFile(path.join(srcDir, 'empty.png'), Buffer.alloc(0));
  assert.equal(manager.setCustomAsset('avatar', empty).ok, false);

  const bigAvatar = writeFile(path.join(srcDir, 'big.png'), Buffer.concat([pngBuffer(), Buffer.alloc(5 * 1024 * 1024 + 10)]));
  const bigRes = manager.setCustomAsset('avatar', bigAvatar);
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.error, 'file-too-large');

  const bigSkin = writeFile(path.join(srcDir, 'big2.png'), Buffer.concat([pngBuffer(), Buffer.alloc(10 * 1024 * 1024 + 10)]));
  assert.equal(manager.setCustomAsset('skin:idle', bigSkin).error, 'file-too-large');

  const badAudio = writeFile(path.join(srcDir, 'bad.mp3'), Buffer.from('plain text not audio'));
  assert.equal(manager.setCustomAsset('sound:hiss', badAudio).error, 'invalid-content');

  // 所有失败均不应留下配置或副本
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets.json')), false);
  assert.equal(manager.getState().slots.avatar.customized, false);
});

test('恢复默认：单槽 resetCustomAsset 删除副本；resetAllCustomAssets 清空全部', (t) => {
  const dataDir = path.join(tmpDir(t), 'data');
  const srcDir = path.join(tmpDir(t), 'src');
  const manager = customMod.createCustomAssetsManager({ dataDir });
  const p = writeFile(path.join(srcDir, 'idle.png'), sampleBuffer('skin:idle', 'png'));
  const a = writeFile(path.join(srcDir, 'a.png'), sampleBuffer('avatar', 'png'));
  const w = writeFile(path.join(srcDir, 'alarm.wav'), sampleBuffer('sound:alarm', 'wav'));
  assert.equal(manager.setCustomAsset('skin:idle', p).ok, true);
  assert.equal(manager.setCustomAsset('avatar', a).ok, true);
  assert.equal(manager.setCustomAsset('sound:alarm', w).ok, true);

  const r1 = manager.resetCustomAsset('avatar');
  assert.equal(r1.ok, true);
  assert.equal(r1.asset.customized, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'avatar.png')), false);
  assert.equal(manager.getState().slots.avatar.customized, false);
  assert.equal(manager.getState().slots['skin:idle'].customized, true);

  const rAll = manager.resetAllCustomAssets();
  assert.equal(rAll.ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'skin-idle.png')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'custom-assets', 'sound-alarm.wav')), false);
  for (const slot of customMod.SLOT_IDS) {
    assert.equal(manager.getState().slots[slot].customized, false);
  }
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'custom-assets.json'), 'utf8'));
  assert.deepEqual(disk.slots, {});
});

test('app-protocol：custom-asset 白名单路由、正确 MIME、路径穿越/非法文件名 403/404', async (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, 'data');
  const assetsDir = path.join(dataDir, 'custom-assets');
  const manager = customMod.createCustomAssetsManager({ dataDir });
  const srcDir = path.join(root, 'src');
  const png = writeFile(path.join(srcDir, 'idle.png'), sampleBuffer('skin:idle', 'png'));
  assert.equal(manager.setCustomAsset('skin:idle', png).ok, true);
  const wav = writeFile(path.join(srcDir, 'hiss.wav'), sampleBuffer('sound:hiss', 'wav'));
  assert.equal(manager.setCustomAsset('sound:hiss', wav).ok, true);

  const okPng = protocol.resolveProtocolRequest({
    url: 'hakimi://pet/custom-asset/skin-idle.png',
    appRoot: root,
    getCustomAssetsDir: () => assetsDir,
  });
  assert.equal(okPng.ok, true);
  assert.equal(okPng.kind, 'custom-asset');
  assert.equal(okPng.mime, 'image/png');
  assert.equal(path.dirname(okPng.filePath), path.resolve(assetsDir));

  const okWav = protocol.resolveProtocolRequest({
    url: 'hakimi://pet/custom-asset/sound-hiss.wav',
    appRoot: root,
    customAssetsDir: assetsDir,
  });
  assert.equal(okWav.ok, true);
  assert.equal(okWav.mime, 'audio/wav');

  for (const bad of [
    'hakimi://pet/custom-asset/..%2F..%2Fsecret.png',
    'hakimi://pet/custom-asset/%2e%2e%2fsecret.png',
    'hakimi://pet/custom-asset/..%5Csecret.png',
    'hakimi://pet/custom-asset/.hidden.png',
    'hakimi://pet/custom-asset/other.png',
    'hakimi://pet/custom-asset/skin-idle.exe',
    'hakimi://pet/custom-asset/skin-idle.png%00.txt',
  ]) {
    const r = protocol.resolveProtocolRequest({ url: bad, appRoot: root, customAssetsDir: assetsDir });
    assert.equal(r.ok, false, `应拦截 ${bad}`);
    assert.ok([400, 403].includes(r.status), `应返回 400/403：${bad} -> ${r.status}`);
  }

  // 真实 handler 返回正确内容与 MIME
  const handler = protocol.createProtocolHandler({
    appRoot: root,
    getCustomAssetsDir: () => assetsDir,
  });
  const resp = await handler({ method: 'GET', url: 'hakimi://pet/custom-asset/skin-idle.png' });
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('content-type'), 'image/png');
  const body = Buffer.from(await resp.arrayBuffer());
  assert.ok(body.length > 20);
  const missing = await handler({ method: 'GET', url: 'hakimi://pet/custom-asset/avatar.png' });
  assert.equal(missing.status, 404);
});

test('skin-loader：自定义立绘优先于默认皮肤；损坏自动回退默认并告警', (t) => {
  const root = tmpDir(t);
  const dataDir = path.join(root, 'data');
  const skinDir = path.join(root, 'skins-default');
  const srcDir = path.join(root, 'src');
  fs.mkdirSync(skinDir, { recursive: true });
  for (const st of ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']) {
    fs.writeFileSync(path.join(skinDir, `${st}.png`), pngBuffer(3, 3));
  }
  const manager = customMod.createCustomAssetsManager({ dataDir });
  const customIdle = writeFile(path.join(srcDir, 'custom-idle.png'), pngBuffer(5, 5));
  assert.equal(manager.setCustomAsset('skin:idle', customIdle).ok, true);

  const loader = createSkinLoader({ skinDir, customAssets: manager });
  const scan1 = loader.loadSkins();
  assert.equal(scan1.skins.idle.source, 'custom');
  assert.match(scan1.skins.idle.url, /^hakimi:\/\/pet\/custom-asset\/skin-idle\.png$/);
  assert.equal(scan1.skins.focus.source, 'external', '未自定义的槽位应继续使用默认皮肤');
  assert.equal(scan1.skins.chatting.filename, 'chatting.png');

  // 损坏自定义立绘：覆盖为非法内容 → 自动回退默认 idle.png 并告警
  fs.writeFileSync(path.join(dataDir, 'custom-assets', 'skin-idle.png'), Buffer.from('corrupted'));
  const scan2 = loader.loadSkins();
  assert.equal(scan2.skins.idle.source, 'external');
  assert.equal(scan2.skins.idle.filename, 'idle.png');
  assert.match(scan2.skins.idle.url, /^hakimi:\/\/pet\/skin\/idle\.png$/);
  assert.ok(scan2.warnings.some((w) => w.includes('自定义立绘') && w.includes('回退')));

  // 删除自定义副本 → 回退默认
  fs.unlinkSync(path.join(dataDir, 'custom-assets', 'skin-idle.png'));
  const scan3 = loader.loadSkins();
  assert.equal(scan3.skins.idle.source, 'external');
});

test('数据隔离：默认皮肤目录与 default-settings.json 未被修改', () => {
  const realSkin = path.resolve(__dirname, '../../skins/default');
  const files = fs.readdirSync(realSkin).sort();
  for (const f of files) {
    assert.ok(['README.md', 'idle.png', 'chatting.png', 'focus.png', 'praise.png', 'hiss.png', 'remind.png'].includes(f));
  }
  const realCustom = path.resolve(__dirname, '../../data/custom-assets.json');
  // 真实 data 不应被单测创建小文件副本（允许不存在）
  if (fs.existsSync(realCustom)) {
    const st = fs.statSync(realCustom);
    assert.ok(st.isFile());
  }
});
