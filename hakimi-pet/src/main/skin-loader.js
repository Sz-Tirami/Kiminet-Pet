'use strict';

/**
 * Hakimi 桌宠 · 皮肤扫描与校验（纯 Node，可脱离 Electron 单测）
 *
 * 目录：skins/default（main 可通过 HAKIMI_PET_SKIN_DIR 覆盖后传入 skinDir）
 * 规则：同名 png 优先于 gif（由 shared/skin-resolver.js 解析）；
 *       仅接受大小 ≤ MAX_SKIN_BYTES 且魔数正确的 png/gif；
 *       缺失静默回退内置矢量图；损坏/超限告警并回退 null。
 */

const fs = require('fs');
const path = require('path');
const resolver = require('../shared/skin-resolver.js');
const { isValidImageBuffer, IMAGE_EXTENSIONS } = require('./custom-assets.js');

const { MAX_SKIN_BYTES, MIME_BY_EXT, PET_STATES } = resolver;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF87A_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89A_MAGIC = Buffer.from('GIF89a', 'ascii');
const MIN_PNG_BYTES = 8 + 25; // 8 字节签名 + 至少 25 字节 IHDR 块（13 数据 + 长度/类型/CRC）
const MIN_GIF_BYTES = 13; // 6 字节签名 + 7 字节逻辑屏幕描述符

function hasPngMagic(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC);
}

function hasGifMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 6) return false;
  const head = buffer.subarray(0, 6);
  return head.equals(GIF87A_MAGIC) || head.equals(GIF89A_MAGIC);
}

function hasPngStructure(buffer) {
  if (!hasPngMagic(buffer) || buffer.length < MIN_PNG_BYTES) return false;
  // 第一个块必须是 IHDR（长度 13，类型 "IHDR"）
  return buffer.readUInt32BE(8) === 13 && buffer.subarray(12, 16).toString('ascii') === 'IHDR';
}

function hasGifStructure(buffer) {
  return hasGifMagic(buffer) && buffer.length >= MIN_GIF_BYTES;
}

/** 校验文件内容是否与扩展名匹配（PNG/GIF 魔数 + 最小结构长度）。 */
function isValidSkinMagic(buffer, ext) {
  const cleanExt = typeof ext === 'string' ? ext.toLowerCase() : '';
  if (cleanExt === 'png') return hasPngStructure(buffer);
  if (cleanExt === 'gif') return hasGifStructure(buffer);
  return false;
}

function extMime(ext, fallbackMime) {
  return MIME_BY_EXT[ext] || fallbackMime || 'application/octet-stream';
}

function emptySkins() {
  const skins = {};
  for (const state of PET_STATES) skins[state] = null;
  return skins;
}

/**
 * @param {{skinDir: string}} options
 */
function createSkinLoader(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const skinDir = path.resolve(
    opts.skinDir || path.join(__dirname, '..', '..', 'skins', 'default')
  );
  const customAssets =
    opts.customAssets && typeof opts.customAssets.getSlotFile === 'function'
      ? opts.customAssets
      : null;
  const customAssetsDir = (() => {
    if (typeof opts.customAssetsDir === 'string' && opts.customAssetsDir.trim()) {
      return path.resolve(opts.customAssetsDir.trim());
    }
    if (opts.dataDir && typeof opts.dataDir === 'string' && opts.dataDir.trim()) {
      return path.join(path.resolve(opts.dataDir.trim()), 'custom-assets');
    }
    if (customAssets && customAssets.paths && typeof customAssets.paths.assetsDir === 'string') {
      return customAssets.paths.assetsDir;
    }
    return null;
  })();

  /** 查找某状态的自定义立绘（优先于默认皮肤）；缺失/损坏返回 null 并追加 warning。 */
  function findCustomSkin(state, warnings) {
    if (!customAssets && !customAssetsDir) return null;
    let info = null;
    if (customAssets) {
      try {
        info = customAssets.getSlotFile(`skin:${state}`);
      } catch (err) {
        info = null;
      }
    } else {
      try {
        const names = fs.readdirSync(customAssetsDir);
        for (const ext of IMAGE_EXTENSIONS) {
          const expected = `skin-${state}.${ext}`;
          const hit = names.find((n) => n.toLowerCase() === expected);
          if (hit) {
            const fp = path.join(customAssetsDir, hit);
            info = { filename: hit, filePath: fp, ext, url: `hakimi://pet/custom-asset/${encodeURIComponent(hit)}` };
            break;
          }
        }
      } catch (err) {
        info = null;
      }
    }
    if (!info || !info.filePath) return null;
    const ext = String(info.ext || resolver.extOf(info.filename || '')).toLowerCase();
    const mime = { png: 'image/png', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext] || extMime(ext, 'application/octet-stream');
    try {
      const stat = fs.statSync(info.filePath);
      if (!stat.isFile() || stat.size > MAX_SKIN_BYTES) {
        warnings.push(`自定义立绘 ${state}（${info.filename}）缺失或超出大小上限，已回退默认皮肤`);
        return null;
      }
      const buffer = fs.readFileSync(info.filePath);
      if (!isValidImageBuffer(buffer, ext)) {
        warnings.push(`自定义立绘 ${state}（${info.filename}）已损坏或格式不符，已回退默认皮肤`);
        return null;
      }
      return {
        url: info.url || `hakimi://pet/custom-asset/${encodeURIComponent(info.filename)}`,
        filename: info.filename,
        ext,
        mime,
        source: 'custom',
        custom: true,
      };
    } catch (err) {
      warnings.push(`读取自定义立绘 ${state}（${info.filename}）失败，已回退默认皮肤`);
      return null;
    }
  }

  /** 最近一次扫描结果（供 getLastResult / resolveSkinFilename 使用） */
  let lastResult = null;
  /** 最近一次扫描通过校验的文件名（精确大小写） */
  let allowedNames = new Set();

  /**
   * 扫描皮肤目录，返回当前 6 态映射。每次调用重新读取磁盘（reloadSkins 生效）。
   * 目录不存在 → 空映射（静默）；文件损坏/超限 → 该态 null + warning + console.warn。
   * @returns {{skins: object, skinDir: string, ignored: string[], overridden: string[], warnings: string[]}}
   */
  function loadSkins() {
    const warnings = [];
    let entryNames = [];
    let dirReadable = true;

    try {
      entryNames = fs.readdirSync(skinDir);
    } catch (err) {
      dirReadable = false;
      if (!err || err.code !== 'ENOENT') {
        warnings.push(`读取皮肤目录失败（${skinDir}）：${err && err.message}`);
      }
    }

    const resolved = dirReadable
      ? resolver.resolveSkinEntries(entryNames)
      : { skins: emptySkins(), ignored: [], overridden: [] };

    const skins = emptySkins();
    const nextAllowed = new Set();

    for (const state of PET_STATES) {
      const custom = findCustomSkin(state, warnings);
      if (custom) {
        skins[state] = custom;
        continue;
      }
      const entry = resolved.skins[state] || null;
      if (!entry) continue; // 缺失静默：保持 null，由渲染层回退内置矢量图
      const filename = entry.filename;
      const filePath = path.join(skinDir, filename);
      const ext = entry.ext;
      const mime = extMime(ext, entry.mime);
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
          warnings.push(`皮肤 ${filename} 不是普通文件，已回退内置矢量图`);
        } else if (stat.size > MAX_SKIN_BYTES) {
          warnings.push(
            `皮肤 ${filename} 超出大小上限（${stat.size} > ${MAX_SKIN_BYTES} 字节），已回退内置矢量图`
          );
        } else {
          const buffer = fs.readFileSync(filePath);
          if (buffer.length > MAX_SKIN_BYTES) {
            warnings.push(
              `皮肤 ${filename} 超出大小上限（${buffer.length} > ${MAX_SKIN_BYTES} 字节），已回退内置矢量图`
            );
          } else if (!isValidSkinMagic(buffer, ext)) {
            warnings.push(
              `皮肤 ${filename} 文件内容与 .${ext} 格式不符（魔数/结构校验失败），已回退内置矢量图`
            );
          } else {
            skins[state] = {
              url: `hakimi://pet/skin/${encodeURIComponent(filename)}`,
              filename,
              ext,
              mime,
              source: 'external',
            };
            nextAllowed.add(filename);
          }
        }
      } catch (err) {
        warnings.push(`读取皮肤 ${filename} 失败（${err && err.message}），已回退内置矢量图`);
      }
    }

    allowedNames = nextAllowed;

    for (const warning of warnings) {
      console.warn(`[Hakimi][skin] ${warning}`);
    }

    lastResult = {
      skins,
      skinDir,
      ignored: Array.isArray(resolved.ignored) ? resolved.ignored.slice() : [],
      overridden: Array.isArray(resolved.overridden) ? resolved.overridden.slice() : [],
      warnings: warnings.slice(),
    };

    return {
      skins: { ...lastResult.skins },
      skinDir: lastResult.skinDir,
      ignored: lastResult.ignored.slice(),
      overridden: lastResult.overridden.slice(),
      warnings: lastResult.warnings.slice(),
    };
  }

  function getSkinDir() {
    return skinDir;
  }

  function getLastResult() {
    return lastResult ? { ...lastResult, skins: { ...lastResult.skins } } : null;
  }

  function getWarnings() {
    return lastResult ? lastResult.warnings.slice() : [];
  }

  /**
   * 校验一个皮肤文件名是否属于当前已解析并校验通过的皮肤（防目录穿越 / 非白名单）。
   * @param {string} name 已 decode 的文件名（不含路径）
   * @returns {string|null} 规范化后的真实文件名；非法返回 null
   */
  function resolveSkinFilename(name) {
    if (typeof name !== 'string' || !name) return null;
    if (name.indexOf('/') !== -1 || name.indexOf('\\') !== -1) return null;
    if (name.indexOf('..') !== -1) return null;
    if (name.indexOf('\0') !== -1 || name.indexOf(':') !== -1) return null;
    if (name.charAt(0) === '.') return null;
    const ext = resolver.extOf(name).toLowerCase();
    if (ext !== 'png' && ext !== 'gif') return null;
    if (!lastResult) loadSkins();
    if (allowedNames.has(name)) return name;
    // Windows 文件名大小写不敏感：按小写匹配后返回真实文件名
    const lower = name.toLowerCase();
    for (const allowed of allowedNames) {
      if (allowed.toLowerCase() === lower) return allowed;
    }
    return null;
  }

  return {
    getSkinDir,
    loadSkins,
    getLastResult,
    getWarnings,
    resolveSkinFilename,
  };
}

module.exports = {
  createSkinLoader,
  hasPngMagic,
  hasGifMagic,
  hasPngStructure,
  hasGifStructure,
  isValidSkinMagic,
  emptySkins,
  PNG_MAGIC,
  MIN_PNG_BYTES,
  MIN_GIF_BYTES,
};
