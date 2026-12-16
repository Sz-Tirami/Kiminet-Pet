'use strict';

/**
 * 纯 Node 的最小 PNG 编解码工具（无第三方依赖）。
 * 用途：
 *  - 生成 e2e 皮肤 fixture（RGBA、透明背景）
 *  - 解码 Electron capturePage() 截图，统计 alpha/透明像素/状态差异
 *
 * 支持解码：8-bit、非隔行、colorType 0/2/3/4/6（输出统一展开为 RGBA）。
 * 编码：8-bit RGBA（colorType 6），filter 0。
 */
const zlib = require('node:zlib');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function isPNG(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const crc = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** 编码 RGBA 像素（Uint8Array/Buffer，长度 width*height*4）为 PNG Buffer。 */
function encodePNG(width, height, rgba) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('encodePNG: invalid size');
  }
  if (!rgba || rgba.length !== width * height * 4) throw new Error('encodePNG: rgba length mismatch');
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 解码 PNG Buffer → { width, height, colorType, data: Buffer(RGBA) }。
 * 校验签名、分块 CRC、IHDR/IDAT；非法/损坏抛 Error。
 */
function decodePNG(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('decodePNG: input must be Buffer');
  if (!isPNG(buf)) throw new Error('decodePNG: bad PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIHDR = false;
  let sawIEND = false;
  let palette = null;
  let trns = null;
  const idat = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error(`decodePNG: truncated chunk ${type}`);
    const data = buf.subarray(dataStart, dataEnd);
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf, offset + 4, dataEnd);
    if (expectedCrc !== actualCrc) throw new Error(`decodePNG: crc mismatch in ${type}`);
    if (type === 'IHDR') {
      if (len !== 13) throw new Error('decodePNG: bad IHDR length');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
      sawIHDR = true;
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      sawIEND = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIHDR) throw new Error('decodePNG: missing IHDR');
  if (!sawIEND) throw new Error('decodePNG: missing IEND');
  if (!idat.length) throw new Error('decodePNG: missing IDAT');
  if (bitDepth !== 8) throw new Error(`decodePNG: unsupported bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('decodePNG: interlaced PNG unsupported');
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new Error(`decodePNG: unsupported color type ${colorType}`);
  if (colorType === 3 && !palette) throw new Error('decodePNG: palette PNG missing PLTE');

  const inflated = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (inflated.length < (stride + 1) * height) throw new Error('decodePNG: pixel data too short');
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart];
    const cur = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const raw = inflated[rowStart + 1 + i];
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let val;
      switch (filter) {
        case 0:
          val = raw;
          break;
        case 1:
          val = raw + a;
          break;
        case 2:
          val = raw + b;
          break;
        case 3:
          val = raw + ((a + b) >> 1);
          break;
        case 4:
          val = raw + paethPredictor(a, b, c);
          break;
        default:
          throw new Error(`decodePNG: unknown filter ${filter}`);
      }
      cur[i] = val & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const di = (y * width + x) * 4;
      if (colorType === 6) {
        out[di] = cur[x * 4];
        out[di + 1] = cur[x * 4 + 1];
        out[di + 2] = cur[x * 4 + 2];
        out[di + 3] = cur[x * 4 + 3];
      } else if (colorType === 2) {
        out[di] = cur[x * 3];
        out[di + 1] = cur[x * 3 + 1];
        out[di + 2] = cur[x * 3 + 2];
        out[di + 3] = 255;
      } else if (colorType === 0) {
        out[di] = cur[x];
        out[di + 1] = cur[x];
        out[di + 2] = cur[x];
        out[di + 3] = 255;
      } else if (colorType === 4) {
        out[di] = cur[x * 2];
        out[di + 1] = cur[x * 2];
        out[di + 2] = cur[x * 2];
        out[di + 3] = cur[x * 2 + 1];
      } else if (colorType === 3) {
        const idx = cur[x];
        out[di] = palette[idx * 3] || 0;
        out[di + 1] = palette[idx * 3 + 1] || 0;
        out[di + 2] = palette[idx * 3 + 2] || 0;
        out[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = cur;
  }
  return { width, height, colorType, data: out };
}

/** 统计 alpha 分布。 */
function alphaStats(image) {
  const { data } = image;
  let transparent = 0;
  let opaque = 0;
  let translucent = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  const total = image.width * image.height;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const a = data[(y * image.width + x) * 4 + 3];
      if (a === 0) transparent++;
      else {
        if (a === 255) opaque++;
        else translucent++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  return {
    total,
    transparent,
    opaque,
    translucent,
    nonTransparent: opaque + translucent,
    transparentRatio: total ? transparent / total : 0,
    nonTransparentRatio: total ? (opaque + translucent) / total : 0,
    bbox: maxX >= 0 ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
  };
}

/** 采样某像素 RGBA。 */
function pixelAt(image, x, y) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return null;
  const i = (y * image.width + x) * 4;
  return { r: image.data[i], g: image.data[i + 1], b: image.data[i + 2], a: image.data[i + 3] };
}

/**
 * 比较两张同尺寸图片的可见差异像素数。
 * 差异定义：RGBA 任一通道差 > channelTolerance；且至少有一侧 alpha > alphaTolerance。
 */
function countDiffPixels(a, b, { channelTolerance = 16, alphaTolerance = 8 } = {}) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`countDiffPixels: size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
  let diff = 0;
  const n = a.width * a.height;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const aa = a.data[o + 3];
    const ba = b.data[o + 3];
    if (aa <= alphaTolerance && ba <= alphaTolerance) continue;
    if (
      Math.abs(a.data[o] - b.data[o]) > channelTolerance ||
      Math.abs(a.data[o + 1] - b.data[o + 1]) > channelTolerance ||
      Math.abs(a.data[o + 2] - b.data[o + 2]) > channelTolerance ||
      Math.abs(aa - ba) > alphaTolerance
    ) {
      diff++;
    }
  }
  return diff;
}

/** 统计整图平均颜色（只统计非透明像素），用于 fixture 命中核验。 */
function averageOpaqueColor(image, minAlpha = 128) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const { data } = image;
  for (let i = 0; i < image.width * image.height; i++) {
    const o = i * 4;
    if (data[o + 3] >= minAlpha) {
      r += data[o];
      g += data[o + 1];
      b += data[o + 2];
      n++;
    }
  }
  if (!n) return { r: 0, g: 0, b: 0, count: 0 };
  return { r: r / n, g: g / n, b: b / n, count: n };
}

module.exports = {
  PNG_SIGNATURE,
  crc32,
  isPNG,
  encodePNG,
  decodePNG,
  alphaStats,
  pixelAt,
  countDiffPixels,
  averageOpaqueColor,
};
