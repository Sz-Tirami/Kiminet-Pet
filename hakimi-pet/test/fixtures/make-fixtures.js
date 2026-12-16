'use strict';

/**
 * 生成 e2e 皮肤 fixture（纯 Node，无第三方依赖）。
 *
 * 运行：node test/fixtures/make-fixtures.js
 * 输出：
 *   test/fixtures/skins/external/   6 态外部皮肤（idle.png 与 idle.gif 并存 → png 胜；chatting 为 gif；其余 png）
 *   test/fixtures/skins/corrupt/    idle.png 魔数错误；focus.png 签名正确但内容截断（渲染层解码失败）
 *
 * 设计要点（供 self-test 使用）：
 *   external/idle.png：320x380，透明背景；中心 (160,190) 半径 78 的不透明品红圆；
 *                      (16..48, 16..48) 处 alpha=10 的白色方块（低于 hitAlphaThreshold=24 → 不应命中）；
 *                      (250,300) 附近 alpha=128 的小圆（≥ 阈值 → 应命中）。
 *   external/focus.png 绿色矩形；praise.png 黄色菱形；hiss.png 紫色方块；remind.png 青色圆环；
 *   external/chatting.gif：1x1 纯红 GIF（contain 放大为居中红色方块）；
 *   external/idle.gif：1x1 纯蓝 GIF（应被 idle.png 覆盖，若出现蓝色说明 png>gif 失效）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { encodePNG, PNG_SIGNATURE } = require('./png-lib.js');

const ROOT = __dirname;
const SKINS = path.join(ROOT, 'skins');

const W = 320;
const H = 380;

function canvas(w = W, h = H) {
  return Buffer.alloc(w * h * 4);
}

function put(buf, w, h, x, y, color) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const i = (y * w + x) * 4;
  buf[i] = color[0];
  buf[i + 1] = color[1];
  buf[i + 2] = color[2];
  buf[i + 3] = color[3];
}

function fillCircle(buf, w, h, cx, cy, radius, color) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= radius * radius) put(buf, w, h, x, y, color);
    }
  }
}

function fillRect(buf, w, h, x0, y0, x1, y1, color) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) put(buf, w, h, x, y, color);
}

function fillDiamond(buf, w, h, cx, cy, rx, ry, color) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.abs(x - cx) / rx + Math.abs(y - cy) / ry;
      if (d <= 1) put(buf, w, h, x, y, color);
    }
  }
}

function fillRing(buf, w, h, cx, cy, rInner, rOuter, color) {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 >= rInner * rInner && d2 <= rOuter * rOuter) put(buf, w, h, x, y, color);
    }
  }
}

function pngFrom(buf, w = W, h = H) {
  return encodePNG(w, h, buf);
}

// ---------- external 场景 ----------

function makeIdlePng() {
  const buf = canvas();
  // 主体：品红不透明圆（中心 160,190 r=78）
  fillCircle(buf, W, H, 160, 190, 78, [235, 110, 215, 255]);
  // 低于 alpha 阈值（24）的方块：alpha=10 → 不应命中
  fillRect(buf, W, H, 16, 16, 48, 48, [255, 255, 255, 10]);
  // 高于 alpha 阈值的半透明小圆：alpha=128 → 应命中
  fillCircle(buf, W, H, 250, 300, 14, [60, 220, 180, 128]);
  return pngFrom(buf);
}

function makeFocusPng() {
  const buf = canvas();
  fillRect(buf, W, H, 105, 125, 215, 265, [70, 210, 120, 255]);
  fillCircle(buf, W, H, 160, 195, 30, [245, 245, 255, 255]);
  return pngFrom(buf);
}

function makePraisePng() {
  const buf = canvas();
  fillDiamond(buf, W, H, 160, 190, 95, 120, [255, 210, 60, 255]);
  fillCircle(buf, W, H, 160, 190, 30, [255, 120, 160, 255]);
  return pngFrom(buf);
}

function makeHissPng() {
  const buf = canvas();
  fillRect(buf, W, H, 100, 120, 220, 260, [150, 90, 230, 255]);
  fillRect(buf, W, H, 120, 80, 200, 100, [210, 70, 90, 255]);
  return pngFrom(buf);
}

function makeRemindPng() {
  const buf = canvas();
  fillRing(buf, W, H, 160, 190, 62, 86, [70, 220, 235, 255]);
  fillCircle(buf, W, H, 160, 190, 16, [255, 245, 150, 255]);
  return pngFrom(buf);
}

// 1x1 红 GIF（标准最小 GIF89a；GCE 无透明；调色板 index0=红）
const GIF_1X1_RED = Buffer.from('R0lGODlhAQABAPAAAP8AAAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');

function gif1x1(r, g, b) {
  const buf = Buffer.from(GIF_1X1_RED);
  // GCT 第一个颜色位于字节 13..15
  buf[13] = r;
  buf[14] = g;
  buf[15] = b;
  return buf;
}

// ---------- corrupt 场景 ----------

function makeCorruptIdle() {
  // 扩展名 .png 但魔数错误 → skin-loader 应拒绝并 warn
  return Buffer.from('this is definitely not a png file', 'utf8');
}

function makeTruncatedFocus() {
  // 保留 PNG 签名（loader 魔数检查可能通过），但 IHDR 截断 → 浏览器解码失败 → 渲染层回退矢量并 warn
  const valid = encodePNG(32, 38, canvas(32, 38));
  return valid.subarray(0, 40);
}

function writeIfChanged(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    const old = fs.readFileSync(file);
    if (old.equals(buf)) return false;
  }
  fs.writeFileSync(file, buf);
  return true;
}

function main() {
  const external = path.join(SKINS, 'external');
  const corrupt = path.join(SKINS, 'corrupt');
  fs.mkdirSync(external, { recursive: true });
  fs.mkdirSync(corrupt, { recursive: true });

  const files = {
    [path.join(external, 'idle.png')]: makeIdlePng(),
    [path.join(external, 'idle.gif')]: gif1x1(45, 150, 255), // 蓝；应被 idle.png 覆盖
    [path.join(external, 'chatting.gif')]: gif1x1(255, 45, 45), // 红
    [path.join(external, 'focus.png')]: makeFocusPng(),
    [path.join(external, 'praise.png')]: makePraisePng(),
    [path.join(external, 'hiss.png')]: makeHissPng(),
    [path.join(external, 'remind.png')]: makeRemindPng(),
    [path.join(corrupt, 'idle.png')]: makeCorruptIdle(),
    [path.join(corrupt, 'focus.png')]: makeTruncatedFocus(),
  };

  let changed = 0;
  for (const [file, buf] of Object.entries(files)) {
    if (writeIfChanged(file, buf)) {
      changed++;
      console.log('wrote', path.relative(ROOT, file), buf.length, 'bytes');
    }
  }
  console.log(`fixtures ready (${changed} updated, ${Object.keys(files).length} total)`);
}

if (require.main === module) main();

module.exports = { main, GIF_1X1_RED, makeIdlePng, PNG_SIGNATURE };
