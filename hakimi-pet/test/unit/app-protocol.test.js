'use strict';

/* 单元测试：src/main/app-protocol.js（契约 §2.7 / §10 app-protocol） */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir } = require('../fixtures/tmp-utils.js');
const proto = require('../../src/main/app-protocol.js');
const { createSkinLoader } = require('../../src/main/skin-loader.js');
const { MAX_SKIN_BYTES } = require('../../src/shared/skin-resolver.js');

const {
  resolveProtocolRequest,
  createProtocolHandler,
  resolveUnderRoot,
  isSafeRelativePath,
  getMimeType,
} = proto;

const APP_ROOT = path.resolve(__dirname, '../..');
const FIXTURES_EXTERNAL = path.resolve(__dirname, '..', 'fixtures', 'skins', 'external');
const RENDERER_DIR = path.join(APP_ROOT, 'src', 'renderer');
const SHARED_DIR = path.join(APP_ROOT, 'src', 'shared');

function resolve(url, extra = {}) {
  return resolveProtocolRequest({ url, appRoot: APP_ROOT, ...extra });
}

test('getMimeType：常见前端资源与未知扩展', () => {
  assert.equal(getMimeType('a.html'), 'text/html; charset=utf-8');
  assert.equal(getMimeType('a.HTM'), 'text/html; charset=utf-8');
  assert.equal(getMimeType('a.css'), 'text/css; charset=utf-8');
  assert.equal(getMimeType('a.js'), 'text/javascript; charset=utf-8');
  assert.equal(getMimeType('a.json'), 'application/json; charset=utf-8');
  assert.equal(getMimeType('a.svg'), 'image/svg+xml');
  assert.equal(getMimeType('a.png'), 'image/png');
  assert.equal(getMimeType('a.GIF'), 'image/gif');
  assert.equal(getMimeType('a.unknown'), 'application/octet-stream');
  assert.equal(getMimeType(''), 'application/octet-stream');
  assert.equal(getMimeType(null), 'application/octet-stream');
});

test('isSafeRelativePath / resolveUnderRoot：路径段白名单与越界防护', () => {
  assert.equal(isSafeRelativePath('index.html'), true);
  assert.equal(isSafeRelativePath('js/app.js'), true);
  assert.equal(isSafeRelativePath('styles/base.css'), true);
  for (const bad of ['', '.', '..', '../x', 'js/../x', 'js/..', 'a//b', '/abs', 'a\\b', 'C:/x', 'a\0b', 'a:b', null, 5]) {
    assert.equal(isSafeRelativePath(bad), false, `应拒绝 ${String(bad)}`);
  }
  assert.equal(resolveUnderRoot(RENDERER_DIR, 'index.html'), path.join(RENDERER_DIR, 'index.html'));
  assert.equal(resolveUnderRoot(RENDERER_DIR, 'js/app.js'), path.join(RENDERER_DIR, 'js', 'app.js'));
  assert.equal(resolveUnderRoot(RENDERER_DIR, '../shared/states.js'), null);
  assert.equal(resolveUnderRoot(RENDERER_DIR, '..'), null);
  assert.equal(resolveUnderRoot(RENDERER_DIR, ''), null);
});

test('resolveProtocolRequest：renderer / shared 映射与 MIME', () => {
  const r1 = resolve('hakimi://pet/renderer/index.html');
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 200);
  assert.equal(r1.kind, 'renderer');
  assert.equal(r1.filePath, path.join(RENDERER_DIR, 'index.html'));
  assert.equal(r1.mime, 'text/html; charset=utf-8');

  const r2 = resolve('hakimi://pet/renderer/js/app.js');
  assert.equal(r2.ok, true);
  assert.equal(r2.kind, 'renderer');
  assert.equal(r2.filePath, path.join(RENDERER_DIR, 'js', 'app.js'));
  assert.equal(r2.mime, 'text/javascript; charset=utf-8');

  const r3 = resolve('hakimi://pet/renderer/styles/base.css');
  assert.equal(r3.kind, 'renderer');
  assert.equal(r3.mime, 'text/css; charset=utf-8');

  const r4 = resolve('hakimi://pet/shared/states.js');
  assert.equal(r4.ok, true);
  assert.equal(r4.kind, 'shared');
  assert.equal(r4.filePath, path.join(SHARED_DIR, 'states.js'));
  assert.equal(r4.mime, 'text/javascript; charset=utf-8');

  // 查询串/片段不参与路径
  assert.equal(resolve('hakimi://pet/renderer/index.html?v=1#frag').filePath, path.join(RENDERER_DIR, 'index.html'));
  // host 大小写不敏感
  assert.equal(resolve('hakimi://PET/renderer/index.html').ok, true);
  // 百分号编码的正常文件
  assert.equal(resolve('hakimi://pet/renderer/%69ndex.html').filePath, path.join(RENDERER_DIR, 'index.html'));
});

test('resolveProtocolRequest：skin 映射、URL 解码、白名单与安全校验', () => {
  const skinDir = path.join(APP_ROOT, 'test', 'fixtures', 'skins', 'external');
  const allowed = new Set(['idle.png', 'chatting.gif', 'focus.png', 'praise.png', 'hiss.png', 'remind.png']);
  const resolveSkinFilename = (name) => {
    for (const a of allowed) if (a.toLowerCase() === name.toLowerCase()) return a;
    return null;
  };
  const base = { getSkinDir: () => skinDir, resolveSkinFilename };

  const r1 = resolve('hakimi://pet/skin/idle.png', base);
  assert.equal(r1.ok, true);
  assert.equal(r1.kind, 'skin');
  assert.equal(r1.status, 200);
  assert.equal(r1.filePath, path.join(skinDir, 'idle.png'));
  assert.equal(r1.mime, 'image/png');
  assert.equal(r1.filename, 'idle.png');
  assert.equal(r1.skinExt, 'png');
  assert.equal(r1.maxBytes, MAX_SKIN_BYTES);

  const r2 = resolve('hakimi://pet/skin/chatting.gif', base);
  assert.equal(r2.kind, 'skin');
  assert.equal(r2.mime, 'image/gif');
  assert.equal(r2.filePath, path.join(skinDir, 'chatting.gif'));
  assert.equal(r2.skinExt, 'gif');

  // 大小写 + 白名单映射到真实磁盘文件名
  const r3 = resolve('hakimi://pet/skin/IDLE.PNG', base);
  assert.equal(r3.ok, true);
  assert.equal(r3.filename, 'idle.png');
  assert.equal(r3.filePath, path.join(skinDir, 'idle.png'));

  // 百分号编码文件名解码后匹配
  const r4 = resolve('hakimi://pet/skin/%69dle.png', base);
  assert.equal(r4.ok, true);
  assert.equal(r4.filename, 'idle.png');

  // 白名单以外 → 403
  assert.equal(resolve('hakimi://pet/skin/ghost.png', base).status, 403);
  // 被 png 覆盖的 gif 不在白名单 → 403
  assert.equal(resolve('hakimi://pet/skin/idle.gif', base).status, 403);
  // 白名单回调返回路径穿越内容 → 二次校验 403
  assert.equal(resolve('hakimi://pet/skin/idle.png', { ...base, resolveSkinFilename: () => '../idle.png' }).status, 403);
  assert.equal(resolve('hakimi://pet/skin/idle.png', { ...base, resolveSkinFilename: () => 'sub/idle.png' }).status, 403);
  assert.equal(resolve('hakimi://pet/skin/idle.png', { ...base, resolveSkinFilename: () => 'C:\\idle.png' }).status, 403);
  // 回调返回 true（信任原始 name）
  assert.equal(resolve('hakimi://pet/skin/idle.png', { ...base, resolveSkinFilename: () => true }).ok, true);
  // 回调抛错 → 403
  assert.equal(
    resolve('hakimi://pet/skin/idle.png', { ...base, resolveSkinFilename: () => { throw new Error('boom'); } }).status,
    403
  );
  // 回调类型非法 → 403
  assert.equal(resolve('hakimi://pet/skin/idle.png', { ...base, resolveSkinFilename: 'idle.png' }).status, 403);
  // 未提供回调（单测/宽松模式）：仅文件名安全校验
  assert.equal(resolve('hakimi://pet/skin/idle.png', { getSkinDir: () => skinDir }).ok, true);
  // getSkinDir 缺失/抛错 → 404
  assert.equal(resolve('hakimi://pet/skin/idle.png', { resolveSkinFilename }).status, 404);
  assert.equal(
    resolve('hakimi://pet/skin/idle.png', { ...base, getSkinDir: () => { throw new Error('x'); } }).status,
    404
  );
});

test('resolveProtocolRequest：皮肤路径穿越/非法文件名一律 403/400', () => {
  const skinDir = path.join(APP_ROOT, 'test', 'fixtures', 'skins', 'external');
  const base = { getSkinDir: () => skinDir, resolveSkinFilename: () => true };
  const forbidden = [
    'hakimi://pet/skin/%2e%2e%2fconfig%2fdefault-settings.json',
    'hakimi://pet/skin/..%2fidle.png',
    'hakimi://pet/skin/..%5cidle.png',
    'hakimi://pet/skin/sub%2fidle.png',
    'hakimi://pet/skin/sub%5cidle.png',
    'hakimi://pet/skin/.hidden.png',
    'hakimi://pet/skin/idle.jpg',
    'hakimi://pet/skin/idle.txt',
    'hakimi://pet/skin/idle.png:stream',
    'hakimi://pet/skin/C%3Aidle.png',
    'hakimi://pet/skin/',
    'hakimi://pet/skin/idle.png/..',
  ];
  for (const url of forbidden) {
    const r = resolve(url, base);
    assert.equal(r.ok, false, url);
    assert.ok([403, 404].includes(r.status), `${url} → ${r.status}`);
    if (url.includes('%2e') || url.includes('..') || url.includes('sub') || url.includes('.hidden') || url.includes('idle.jpg') || url.includes('idle.txt') || url.includes('stream') || url.includes('C%3A')) {
      assert.equal(r.status, 403, `${url} 应为 403`);
    }
  }
  // NUL 字节 → 400
  assert.equal(resolve('hakimi://pet/skin/idle.png%00', base).status, 400);
});

test('resolveProtocolRequest：renderer/shared 穿越与非法输入', () => {
  // 编码穿越（URL 不规范化 %2f）→ 403
  assert.equal(resolve('hakimi://pet/renderer/%2e%2e%2fconfig%2fdefault-settings.json').status, 403);
  assert.equal(resolve('hakimi://pet/renderer/js%5c..%5c..%5c..%5cconfig%5cdefault-settings.json').status, 403);
  assert.equal(resolve('hakimi://pet/renderer//etc/passwd').status, 403);
  assert.equal(resolve('hakimi://pet/renderer/C:/Windows/win.ini').status, 403);
  assert.equal(resolve('hakimi://pet/renderer/').status, 403);
  assert.equal(resolve('hakimi://pet/shared/').status, 403);
  assert.equal(resolve('hakimi://pet/shared/..%2f..%2fconfig/default-settings.json').status, 403);
  // URL 规范化后落在未映射路径 → 404（无法越出 appRoot/src）
  assert.equal(resolve('hakimi://pet/renderer/../../config/default-settings.json').status, 404);
  assert.equal(resolve('hakimi://pet/renderer/../shared/states.js').kind, 'shared', '规范化后只剩白名单 shared 路径');
  // NUL / 非法百分号编码 → 400
  assert.equal(resolve('hakimi://pet/renderer/%00x').status, 400);
  assert.equal(resolve('hakimi://pet/renderer/%E0%A4%A').status, 400);
  // 未映射路径 / 其他 host / 非本协议
  assert.equal(resolve('hakimi://pet/config/default-settings.json').status, 404);
  assert.equal(resolve('hakimi://pet/').status, 404);
  assert.equal(resolve('hakimi://pet/renderer').status, 404);
  assert.equal(resolve('hakimi://evil/renderer/index.html').status, 404);
  assert.equal(resolve('https://example.com/renderer/index.html').status, 404);
  assert.equal(resolve('file:///C:/Windows/win.ini').status, 404);
  // 非法/缺失 URL
  for (const bad of ['', null, undefined, 'not a url', 123]) {
    const r = resolveProtocolRequest({ appRoot: APP_ROOT, url: bad });
    assert.equal(r.ok, false, String(bad));
    assert.equal(r.status, 400, String(bad));
  }
  // 'hakimi://' 可被 URL 解析但无 host → 404（非 400）
  assert.equal(resolveProtocolRequest({ appRoot: APP_ROOT, url: 'hakimi://' }).status, 404);
});

function makeHandler(t, opts = {}) {
  const skinDir = opts.skinDir;
  const loader = createSkinLoader({ skinDir });
  loader.loadSkins();
  const handler = createProtocolHandler({
    appRoot: APP_ROOT,
    getSkinDir: () => skinDir,
    resolveSkinFilename: (name) => loader.resolveSkinFilename(name),
    ...opts.extra,
  });
  return { handler, loader, skinDir };
}

async function call(handler, url, method = 'GET') {
  const res = await handler({ url, method });
  const buf = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8') };
}

test('protocol handler：renderer/shared 正常读取、MIME、no-store、HEAD、404、405', async (t) => {
  const skinDir = tmpDir(t, 'skin-');
  const { handler } = makeHandler(t, { skinDir });

  const index = await call(handler, 'hakimi://pet/renderer/index.html');
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(index.headers.get('cache-control'), 'no-store');
  assert.equal(index.headers.get('content-length'), String(index.buf.length));
  assert.deepEqual(index.buf, fs.readFileSync(path.join(RENDERER_DIR, 'index.html')));

  const shared = await call(handler, 'hakimi://pet/shared/states.js');
  assert.equal(shared.status, 200);
  assert.equal(shared.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.deepEqual(shared.buf, fs.readFileSync(path.join(SHARED_DIR, 'states.js')));

  // HEAD：无 body，有 content-length
  const head = await call(handler, 'hakimi://pet/renderer/index.html', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.buf.length, 0);
  assert.equal(head.headers.get('content-length'), String(fs.statSync(path.join(RENDERER_DIR, 'index.html')).size));

  // 文件不存在 → 404
  assert.equal((await call(handler, 'hakimi://pet/renderer/does-not-exist.js')).status, 404);
  // 未映射 → 404
  assert.equal((await call(handler, 'hakimi://pet/config/default-settings.json')).status, 404);
  // 穿越 → 403 文本 forbidden
  const trav = await call(handler, 'hakimi://pet/renderer/%2e%2e%2fconfig%2fdefault-settings.json');
  assert.equal(trav.status, 403);
  assert.ok(trav.text.includes('forbidden') || trav.text.includes('Forbidden'));
  // 其他 host → 404
  assert.equal((await call(handler, 'hakimi://evil/renderer/index.html')).status, 404);
  // 非 GET/HEAD → 405
  assert.equal((await call(handler, 'hakimi://pet/renderer/index.html', 'POST')).status, 405);
  assert.equal((await call(handler, 'hakimi://pet/renderer/index.html', 'DELETE')).status, 405);
});

test('protocol handler：skin 白名单、MIME、内容一致、404/403、损坏文件 404', async (t) => {
  const skinDir = tmpDir(t, 'skin-');
  fs.cpSync(FIXTURES_EXTERNAL, skinDir, { recursive: true });
  const { handler } = makeHandler(t, { skinDir });

  const png = await call(handler, 'hakimi://pet/skin/idle.png');
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.deepEqual(png.buf, fs.readFileSync(path.join(FIXTURES_EXTERNAL, 'idle.png')));

  const gif = await call(handler, 'hakimi://pet/skin/chatting.gif');
  assert.equal(gif.status, 200);
  assert.equal(gif.headers.get('content-type'), 'image/gif');
  assert.deepEqual(gif.buf, fs.readFileSync(path.join(FIXTURES_EXTERNAL, 'chatting.gif')));

  // 大小写混合请求 → 白名单映射到真实文件
  const upper = await call(handler, 'hakimi://pet/skin/IDLE.PNG');
  assert.equal(upper.status, 200);
  assert.deepEqual(upper.buf, fs.readFileSync(path.join(FIXTURES_EXTERNAL, 'idle.png')));

  // 非白名单 / 被覆盖 gif → 403
  assert.equal((await call(handler, 'hakimi://pet/skin/ghost.png')).status, 403);
  assert.equal((await call(handler, 'hakimi://pet/skin/idle.gif')).status, 403);
  // 路径穿越 → 403
  assert.equal((await call(handler, 'hakimi://pet/skin/%2e%2e%2fconfig%2fdefault-settings.json')).status, 403);
  assert.equal((await call(handler, 'hakimi://pet/skin/..%2fidle.png')).status, 403);

  // 白名单内但文件已被删除 → 404
  fs.rmSync(path.join(skinDir, 'hiss.png'));
  const gone = await call(handler, 'hakimi://pet/skin/hiss.png');
  assert.equal(gone.status, 404);
});

test('protocol handler：白名单文件内容损坏（魔数不符）→ 404；超限文件 → 404', async (t) => {
  const skinDir = tmpDir(t, 'badskin-');
  fs.writeFileSync(path.join(skinDir, 'idle.png'), 'this is not a png');
  const handler = createProtocolHandler({
    appRoot: APP_ROOT,
    getSkinDir: () => skinDir,
    resolveSkinFilename: (n) => (n.toLowerCase() === 'idle.png' ? 'idle.png' : null),
  });
  assert.equal((await call(handler, 'hakimi://pet/skin/idle.png')).status, 404, '魔数不符应 404');

  // 超过 MAX_SKIN_BYTES 的文件即使白名单放行也应 404
  fs.rmSync(path.join(skinDir, 'idle.png'));
  const big = Buffer.alloc(MAX_SKIN_BYTES + 1, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big, 0);
  fs.writeFileSync(path.join(skinDir, 'idle.png'), big);
  try {
    assert.equal((await call(handler, 'hakimi://pet/skin/idle.png')).status, 404, '超限应 404');
  } finally {
    fs.rmSync(path.join(skinDir, 'idle.png'), { force: true });
  }
});

test('底层 API 导出齐全（registerSchemes / registerProtocolHandler 在纯 Node 下不抛异常）', (t) => {
  assert.equal(typeof proto.registerSchemes, 'function');
  assert.equal(typeof proto.registerProtocolHandler, 'function');
  assert.equal(typeof proto.createProtocolHandler, 'function');
  assert.equal(typeof proto.resolveProtocolRequest, 'function');
  assert.equal(proto.SCHEME, 'hakimi');
  assert.equal(proto.HOST, 'pet');
  // 纯 Node 无 electron.protocol：registerSchemes 返回 false 不抛错
  assert.equal(proto.registerSchemes(), false);

  // registerProtocolHandler 在无 protocol.handle 时给出 warn 并返回 handler
  const orig = console.warn;
  const warns = [];
  console.warn = (...a) => warns.push(a.map(String).join(' '));
  try {
    const reg = proto.registerProtocolHandler({ appRoot: APP_ROOT, getSkinDir: () => tmpDir(t, 'x-') });
    assert.equal(typeof reg.handler, 'function');
    assert.equal(reg.scheme, 'hakimi');
    assert.equal(typeof reg.unhandle, 'function');
    assert.ok(warns.some((w) => w.includes('protocol.handle')), warns.join('|'));
    assert.doesNotThrow(() => reg.unhandle());
  } finally {
    console.warn = orig;
  }
});
