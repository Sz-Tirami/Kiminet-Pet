'use strict';

/**
 * Hakimi 桌宠 · 自定义素材管理器（Task 5.1 模块 A）
 *
 * 纯 Node CommonJS，可脱离 Electron 单测：
 * - 配置原子落盘 `data/custom-assets.json`，素材副本存于 `data/custom-assets/`；
 * - 9 个槽位：6 态立绘（skin:state）、聊天/设置头像（avatar）、哈气音效（sound:hiss）、闹钟音效（sound:alarm）；
 * - setCustomAsset 校验槽位 / 扩展名 / 体积后复制副本，并清理同槽位旧扩展名副本；
 * - resetCustomAsset / resetAllCustomAssets 删除个人副本并恢复默认；
 * - getState 返回每槽位是否已自定义、原文件名与受控协议 URL `hakimi://pet/custom-asset/<filename>`；
 * - 永不修改 config/default-settings.json 与 skins/default/ 原版立绘，永不抛异常。
 */

const fs = require('fs');
const path = require('path');

const CUSTOM_ASSETS_FILE_NAME = 'custom-assets.json';
const CUSTOM_ASSETS_DIR_NAME = 'custom-assets';
const MAX_SKIN_BYTES = 10 * 1024 * 1024;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_SOUND_BYTES = 10 * 1024 * 1024;

const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const AUDIO_EXTENSIONS = Object.freeze(['mp3', 'wav', 'ogg', 'm4a']);

const SLOT_DEFS = Object.freeze([
  Object.freeze({ slot: 'skin:idle', kind: 'image', safeName: 'skin-idle', maxBytes: MAX_SKIN_BYTES, label: '待机立绘' }),
  Object.freeze({ slot: 'skin:chatting', kind: 'image', safeName: 'skin-chatting', maxBytes: MAX_SKIN_BYTES, label: '回话立绘' }),
  Object.freeze({ slot: 'skin:focus', kind: 'image', safeName: 'skin-focus', maxBytes: MAX_SKIN_BYTES, label: '专注立绘' }),
  Object.freeze({ slot: 'skin:praise', kind: 'image', safeName: 'skin-praise', maxBytes: MAX_SKIN_BYTES, label: '夸夸立绘' }),
  Object.freeze({ slot: 'skin:hiss', kind: 'image', safeName: 'skin-hiss', maxBytes: MAX_SKIN_BYTES, label: '炸毛立绘' }),
  Object.freeze({ slot: 'skin:remind', kind: 'image', safeName: 'skin-remind', maxBytes: MAX_SKIN_BYTES, label: '提醒立绘' }),
  Object.freeze({ slot: 'avatar', kind: 'image', safeName: 'avatar', maxBytes: MAX_AVATAR_BYTES, label: '头像' }),
  Object.freeze({ slot: 'sound:hiss', kind: 'audio', safeName: 'sound-hiss', maxBytes: MAX_SOUND_BYTES, label: '哈气音效' }),
  Object.freeze({ slot: 'sound:alarm', kind: 'audio', safeName: 'sound-alarm', maxBytes: MAX_SOUND_BYTES, label: '闹钟音效' }),
]);

const SLOT_BY_ID = new Map(SLOT_DEFS.map((d) => [d.slot, d]));
const SLOT_IDS = Object.freeze(SLOT_DEFS.map((d) => d.slot));
const MAX_CUSTOM_ASSET_BYTES = MAX_SKIN_BYTES;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function extOfName(name) {
  if (typeof name !== 'string') return '';
  const base = path.basename(name.trim());
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1).toLowerCase();
}

function allowedExtsFor(kind) {
  return kind === 'audio' ? AUDIO_EXTENSIONS : IMAGE_EXTENSIONS;
}

/** 按扩展名校验图片魔数（自定义立绘 / 头像防损坏文件）。 */
function isValidImageBuffer(buffer, ext) {
  if (!Buffer.isBuffer(buffer)) return false;
  const e = String(ext || '').toLowerCase();
  if (e === 'png') {
    return (
      buffer.length >= 33 &&
      buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
      buffer.readUInt32BE(8) === 13 &&
      buffer.subarray(12, 16).toString('ascii') === 'IHDR'
    );
  }
  if (e === 'gif') {
    if (buffer.length < 13) return false;
    const head = buffer.subarray(0, 6).toString('ascii');
    return head === 'GIF87a' || head === 'GIF89a';
  }
  if (e === 'jpg' || e === 'jpeg') {
    return buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (e === 'webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

/** 按扩展名校验音频魔数（宽松：常见容器头；用于拦截明显伪造文件）。 */
function isValidAudioBuffer(buffer, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const e = String(ext || '').toLowerCase();
  if (e === 'mp3') {
    const head = buffer.subarray(0, 4).toString('ascii');
    return head.startsWith('ID3') || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
  }
  if (e === 'wav') {
    return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.length >= 12;
  }
  if (e === 'ogg') {
    return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  }
  if (e === 'm4a') {
    return buffer.subarray(4, 8).toString('ascii') === 'ftyp' || buffer.subarray(0, 4).toString('ascii') === 'ftyp';
  }
  return false;
}

function emptySlotsState() {
  const slots = {};
  for (const def of SLOT_DEFS) {
    slots[def.slot] = {
      slot: def.slot,
      kind: def.kind,
      label: def.label,
      customized: false,
      originalName: '',
      filename: '',
      ext: '',
      size: 0,
      updatedAt: '',
      url: '',
    };
  }
  return slots;
}

/**
 * 创建自定义素材管理器。
 * @param {{dataDir?: string, assetsDir?: string, warn?: Function, now?: Function}} [options]
 */
function createCustomAssetsManager(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir = path.resolve(
    typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? opts.dataDir.trim()
      : path.join(__dirname, '..', '..', 'data')
  );
  const assetsDir = path.resolve(
    typeof opts.assetsDir === 'string' && opts.assetsDir.trim()
      ? opts.assetsDir.trim()
      : path.join(dataDir, CUSTOM_ASSETS_DIR_NAME)
  );
  const configPath = path.join(dataDir, CUSTOM_ASSETS_FILE_NAME);
  const warnFn = typeof opts.warn === 'function' ? opts.warn : (msg) => console.warn(msg);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();

  function warn(msg) {
    try {
      warnFn(msg);
    } catch (err) {
      // ignore
    }
  }

  function isoNow() {
    try {
      const v = nowFn();
      if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
      if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
      if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
    } catch (err) {
      // ignore
    }
    return new Date().toISOString();
  }

  let loaded = false;
  let slots = {};

  function normalizeRecord(raw) {
    const out = {};
    if (!isPlainObject(raw) || !isPlainObject(raw.slots)) return out;
    for (const def of SLOT_DEFS) {
      const rec = raw.slots[def.slot];
      if (!isPlainObject(rec)) continue;
      const ext = typeof rec.ext === 'string' ? rec.ext.toLowerCase() : extOfName(rec.filename || '');
      if (!allowedExtsFor(def.kind).includes(ext)) continue;
      const expectedName = `${def.safeName}.${ext}`;
      const filename = typeof rec.filename === 'string' && rec.filename ? rec.filename : expectedName;
      if (filename !== expectedName) continue;
      out[def.slot] = {
        filename,
        ext,
        originalName: typeof rec.originalName === 'string' ? rec.originalName : '',
        size: Number(rec.size) > 0 ? Number(rec.size) : 0,
        updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : '',
      };
    }
    return out;
  }

  function load() {
    loaded = true;
    let text;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        warn(`[Hakimi][custom-assets] 读取配置失败（${configPath}）：${err && err.message}`);
      }
      slots = {};
      return;
    }
    try {
      slots = normalizeRecord(JSON.parse(text));
    } catch (err) {
      warn(`[Hakimi][custom-assets] 配置格式损坏（${configPath}）：${err && err.message}，已忽略`);
      slots = {};
    }
  }

  function ensureLoaded() {
    if (!loaded) load();
  }

  function writeConfig() {
    const record = { version: 1, updatedAt: isoNow(), slots };
    const json = `${JSON.stringify(record, null, 2)}\n`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      // 后续写入可能仍成功
    }
    const tmpPath = `${configPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, configPath);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (e) {
        // ignore
      }
      try {
        fs.writeFileSync(configPath, json, 'utf8');
        return true;
      } catch (err2) {
        warn(`[Hakimi][custom-assets] 写入配置失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function sanitizeSlotRecord(slot) {
    const def = SLOT_BY_ID.get(slot);
    if (!def) return null;
    const rec = slots[slot];
    if (!rec) return null;
    if (rec.filename !== `${def.safeName}.${rec.ext}`) return null;
    return rec;
  }

  function slotUrl(filename) {
    return `hakimi://pet/custom-asset/${encodeURIComponent(filename)}`;
  }

  function getState() {
    ensureLoaded();
    const stateSlots = emptySlotsState();
    for (const def of SLOT_DEFS) {
      const rec = sanitizeSlotRecord(def.slot);
      const base = stateSlots[def.slot];
      if (!rec) continue;
      const filePath = path.join(assetsDir, rec.filename);
      let stat = null;
      try {
        stat = fs.statSync(filePath);
      } catch (err) {
        stat = null;
      }
      if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > def.maxBytes) continue;
      base.customized = true;
      base.originalName = rec.originalName || rec.filename;
      base.filename = rec.filename;
      base.ext = rec.ext;
      base.size = stat.size;
      base.updatedAt = rec.updatedAt || '';
      base.url = slotUrl(rec.filename);
    }
    return { version: 1, slots: stateSlots };
  }

  /** 供 skin-loader 读取自定义立绘文件信息（未自定义或文件缺失返回 null）。 */
  function getSlotFile(slot) {
    ensureLoaded();
    const def = SLOT_BY_ID.get(slot);
    if (!def) return null;
    const rec = sanitizeSlotRecord(slot);
    if (!rec) return null;
    const filePath = path.join(assetsDir, rec.filename);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > def.maxBytes) return null;
      return {
        slot,
        filename: rec.filename,
        filePath,
        ext: rec.ext,
        size: stat.size,
        originalName: rec.originalName || rec.filename,
        url: slotUrl(rec.filename),
      };
    } catch (err) {
      return null;
    }
  }

  function removeSlotCopies(def) {
    let names = [];
    try {
      names = fs.readdirSync(assetsDir);
    } catch (err) {
      return;
    }
    const prefix = `${def.safeName}.`;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const ext = name.slice(prefix.length).toLowerCase();
      if (!allowedExtsFor(def.kind).includes(ext)) continue;
      try {
        fs.unlinkSync(path.join(assetsDir, name));
      } catch (err) {
        warn(`[Hakimi][custom-assets] 清理旧副本失败（${name}）：${err && err.message}`);
      }
    }
  }

  function fail(error, message) {
    return { ok: false, error, message: message || error, state: getState() };
  }

  /**
   * 设置某槽位自定义素材（复制副本到 data/custom-assets/ 并更新配置）。
   * @param {string} slot
   * @param {string} sourceFilePath
   */
  function setCustomAsset(slot, sourceFilePath) {
    ensureLoaded();
    const def = SLOT_BY_ID.get(slot);
    if (!def) return fail('invalid-slot', '未知的素材槽位');
    if (typeof sourceFilePath !== 'string' || !sourceFilePath.trim()) {
      return fail('invalid-source', '未提供素材文件路径');
    }
    const sourcePath = path.resolve(sourceFilePath.trim());
    let stat;
    try {
      stat = fs.statSync(sourcePath);
    } catch (err) {
      return fail('source-not-found', '找不到要导入的素材文件');
    }
    if (!stat.isFile()) return fail('invalid-source', '请选择单个素材文件');
    if (stat.size <= 0) return fail('empty-file', '素材文件为空');
    const ext = extOfName(sourcePath);
    if (!allowedExtsFor(def.kind).includes(ext)) {
      return fail(
        'unsupported-extension',
        def.kind === 'audio'
          ? `不支持的音频格式（仅支持 ${AUDIO_EXTENSIONS.join(' / ')}）`
          : `不支持的图片格式（仅支持 ${IMAGE_EXTENSIONS.join(' / ')}）`
      );
    }
    if (stat.size > def.maxBytes) {
      return fail(
        'file-too-large',
        `文件超出大小上限（${Math.round(stat.size / 1024 / 1024 * 10) / 10}MB > ${Math.round(def.maxBytes / 1024 / 1024)}MB）`
      );
    }
    let buffer = null;
    try {
      buffer = fs.readFileSync(sourcePath);
    } catch (err) {
      return fail('read-failed', '读取素材文件失败');
    }
    if (buffer.length <= 0) return fail('empty-file', '素材文件为空');
    if (buffer.length > def.maxBytes) return fail('file-too-large', '文件超出大小上限');
    if (def.kind === 'image' && !isValidImageBuffer(buffer, ext)) {
      return fail('invalid-content', '图片内容与扩展名不符或已损坏');
    }
    if (def.kind === 'audio' && !isValidAudioBuffer(buffer, ext)) {
      return fail('invalid-content', '音频内容与扩展名不符或已损坏');
    }

    const filename = `${def.safeName}.${ext}`;
    const targetPath = path.join(assetsDir, filename);
    try {
      fs.mkdirSync(assetsDir, { recursive: true });
    } catch (err) {
      return fail('mkdir-failed', '创建自定义素材目录失败');
    }
    try {
      if (path.resolve(sourcePath) !== path.resolve(targetPath)) {
        const tmpPath = `${targetPath}.tmp`;
        try {
          fs.writeFileSync(tmpPath, buffer);
          fs.renameSync(tmpPath, targetPath);
        } catch (err) {
          try {
            fs.unlinkSync(tmpPath);
          } catch (e) {
            // ignore
          }
          fs.writeFileSync(targetPath, buffer);
        }
      }
    } catch (err) {
      warn(`[Hakimi][custom-assets] 保存素材副本失败：${err && err.message}`);
      return fail('copy-failed', '保存素材副本失败，请检查磁盘权限');
    }

    // 清理同槽位其他扩展名旧副本（含同名不同扩展名）
    let names = [];
    try {
      names = fs.readdirSync(assetsDir);
    } catch (err) {
      names = [];
    }
    const prefix = `${def.safeName}.`;
    for (const name of names) {
      if (name === filename || name === `${filename}.tmp` || !name.startsWith(prefix)) continue;
      const nextExt = name.slice(prefix.length).toLowerCase();
      if (!allowedExtsFor(def.kind).includes(nextExt)) continue;
      try {
        fs.unlinkSync(path.join(assetsDir, name));
      } catch (err) {
        // ignore
      }
    }

    slots[slot] = {
      filename,
      ext,
      originalName: path.basename(sourcePath),
      size: buffer.length,
      updatedAt: isoNow(),
    };
    const persisted = writeConfig();
    const state = getState();
    return {
      ok: true,
      slot,
      persisted,
      asset: state.slots[slot],
      state,
    };
  }

  function resetCustomAsset(slot) {
    ensureLoaded();
    const def = SLOT_BY_ID.get(slot);
    if (!def) return fail('invalid-slot', '未知的素材槽位');
    removeSlotCopies(def);
    const had = Object.prototype.hasOwnProperty.call(slots, slot);
    if (had) delete slots[slot];
    const persisted = had ? writeConfig() : true;
    const state = getState();
    return { ok: true, slot, removed: had, persisted, asset: state.slots[slot], state };
  }

  function resetAllCustomAssets() {
    ensureLoaded();
    for (const def of SLOT_DEFS) removeSlotCopies(def);
    const had = Object.keys(slots).length > 0;
    slots = {};
    const persisted = had ? writeConfig() : true;
    return { ok: true, persisted, state: getState() };
  }

  return {
    paths: Object.freeze({ dataDir, assetsDir, configPath }),
    load,
    getState,
    getSlotFile,
    setCustomAsset,
    resetCustomAsset,
    resetAllCustomAssets,
    // 别名方便调用
    setAsset: setCustomAsset,
    resetAsset: resetCustomAsset,
  };
}

module.exports = {
  CUSTOM_ASSETS_FILE_NAME,
  CUSTOM_ASSETS_DIR_NAME,
  MAX_SKIN_BYTES,
  MAX_AVATAR_BYTES,
  MAX_SOUND_BYTES,
  MAX_CUSTOM_ASSET_BYTES,
  IMAGE_EXTENSIONS,
  AUDIO_EXTENSIONS,
  SLOT_DEFS,
  SLOT_IDS,
  SLOTS: SLOT_DEFS,
  CUSTOM_SLOTS: SLOT_DEFS,
  CUSTOM_ASSET_SLOTS: SLOT_DEFS,
  SLOT_DEFINITIONS: SLOT_DEFS,
  isValidImageMagic: isValidImageBuffer,
  SLOT_BY_ID,
  createCustomAssetsManager,
  createCustomAssetManager: createCustomAssetsManager,
  createCustomAssetsStore: createCustomAssetsManager,
  isValidImageBuffer,
  isValidAudioBuffer,
  extOfName,
};
