'use strict';

/**
 * Hakimi 桌宠 · 一键导入导出模块（v1.1 新增）
 *
 * 两种导出模式：
 * 1. presets（仅导出设置预设）：仅含外观/行为、防摸鱼词表、闹钟与学习计划等非隐私配置，
 *    绝不包含 API Key、双人设、记忆本、本机文件夹路径或自定义素材。
 * 2. full（全盘导出，方便版本迁移）：包含全部 data/*.json（含 ai-config / persona / memory /
 *    study-archive / study-folder / custom-assets 配置）以及 data/custom-assets/ 下的自定义图片/音频副本。
 *
 * 导入时自动识别 mode，校验格式合法性，使用原子写入（.tmp -> rename），
 * 遇到损坏或非法文件优雅报错，绝不破坏已有数据。
 */
const fs = require('fs');
const path = require('path');

const BACKUP_FORMAT = 'hakimi-pet-backup';
const BACKUP_VERSION = 1;

// 仅导出设置预设的白名单（仅纯规则与外观开关；绝不含密钥、人设、记忆本、个人待办、私人闹钟、免打扰积压提醒、本机路径、成就档案、自定义素材）
const PRESET_FILES = Object.freeze([
  'settings.json',
  'study-guard.json',
  'study-plan.json',
]);

// 全盘导出的白名单（覆盖全部用户状态，便于换机/版本迁移）
const FULL_FILES = Object.freeze([
  'settings.json',
  'ai-config.json',
  'persona.json',
  'memory.json',
  'alarms.json',
  'study-guard.json',
  'study-plan.json',
  'study-archive.json',
  'study-folder.json',
  'dnd.json',
  'custom-assets.json',
]);

const MAX_IMPORT_BYTES = 80 * 1024 * 1024; // 80 MB 上限（兼容全盘含多张图片与音频）
const SAFE_ASSET_NAME_RE = /^[a-zA-Z0-9._-]{1,120}$/;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: null };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return { exists: true, data: JSON.parse(raw) };
  } catch (_) {
    return { exists: false, data: null };
  }
}

function writeAtomicJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (_) {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch (__) {
      // ignore
    }
    fs.writeFileSync(filePath, text, 'utf8');
  }
}

function formatDateTag(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function sanitizePresetFileContent(name, data) {
  if (!isPlainObject(data)) return null;
  if (name === 'study-plan.json') {
    // 预设模式绝不导出个人今日待办 tasks 与未来预约 scheduledFuture，仅保留超时阈值纯配置
    const mins = Number(data.overdueMinutes);
    return {
      version: 1,
      overdueMinutes: Number.isFinite(mins) ? Math.max(1, Math.min(180, Math.round(mins))) : 15,
    };
  }
  if (name === 'study-guard.json') {
    // 仅保留防摸鱼规则与词表，剔除可能存在的个人抓包统计计数
    const out = {};
    for (const key of ['version', 'mode', 'triggerSeconds', 'recheckSeconds', 'hissSound', 'blacklist', 'exemptKeywords', 'whitelist']) {
      if (data[key] !== undefined) out[key] = data[key];
    }
    return out;
  }
  return data;
}

function buildExportPayload(dataDir, mode, options = {}) {
  const normalizedMode = mode === 'full' ? 'full' : 'presets';
  const fileList = normalizedMode === 'full' ? FULL_FILES : PRESET_FILES;
  const files = {};
  let includedCount = 0;

  for (const name of fileList) {
    const p = path.join(dataDir, name);
    const res = readJsonIfExists(p);
    if (res.exists && res.data !== null) {
      const cleaned = normalizedMode === 'presets' ? sanitizePresetFileContent(name, res.data) : res.data;
      if (cleaned !== null) {
        files[name] = cleaned;
        includedCount += 1;
      }
    }
  }

  const customAssetBlobs = {};
  let assetCount = 0;
  if (normalizedMode === 'full') {
    const assetsDir = path.join(dataDir, 'custom-assets');
    if (fs.existsSync(assetsDir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(assetsDir, { withFileTypes: true });
      } catch (_) {
        entries = [];
      }
      for (const ent of entries) {
        if (!ent.isFile() || !SAFE_ASSET_NAME_RE.test(ent.name)) continue;
        try {
          const buf = fs.readFileSync(path.join(assetsDir, ent.name));
          if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
            customAssetBlobs[ent.name] = buf.toString('base64');
            assetCount += 1;
          }
        } catch (_) {
          // ignore unreadable asset
        }
      }
    }
  }

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: options.appVersion || '1.1.0',
    mode: normalizedMode,
    exportedAt: new Date(options.now || Date.now()).toISOString(),
    summary: {
      fileCount: includedCount,
      assetCount,
    },
    files,
    ...(normalizedMode === 'full' ? { customAssets: customAssetBlobs } : {}),
  };
}

function exportBackupToFile(dataDir, targetFilePath, mode, options = {}) {
  if (typeof targetFilePath !== 'string' || !targetFilePath.trim()) {
    return { ok: false, error: 'invalid-path', message: '导出文件路径无效。' };
  }
  const normalizedMode = mode === 'full' ? 'full' : 'presets';
  try {
    const payload = buildExportPayload(dataDir, normalizedMode, options);
    writeAtomicJson(path.resolve(targetFilePath), payload);
    return {
      ok: true,
      mode: normalizedMode,
      filePath: path.resolve(targetFilePath),
      fileCount: payload.summary.fileCount,
      assetCount: payload.summary.assetCount,
    };
  } catch (err) {
    return {
      ok: false,
      error: 'write-failed',
      message: `导出失败：${err && err.message ? err.message : String(err)}`,
    };
  }
}

function validateBackupPayload(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'invalid-format', message: '备份文件格式不正确（不是有效的 JSON 对象）。' };
  }
  if (raw.format !== BACKUP_FORMAT) {
    return { ok: false, error: 'unknown-format', message: '这不是基米奈桌宠导出的备份文件，无法导入。' };
  }
  if (raw.mode !== 'presets' && raw.mode !== 'full') {
    return { ok: false, error: 'invalid-mode', message: '备份文件缺少有效的导出类型标识。' };
  }
  if (!isPlainObject(raw.files)) {
    return { ok: false, error: 'missing-files', message: '备份文件里没有可恢复的数据内容。' };
  }
  return { ok: true, mode: raw.mode };
}

function importBackupFromFile(dataDir, sourceFilePath) {
  if (typeof sourceFilePath !== 'string' || !sourceFilePath.trim()) {
    return { ok: false, error: 'invalid-path', message: '请选择要导入的备份文件。' };
  }
  const absPath = path.resolve(sourceFilePath);
  let st;
  try {
    st = fs.statSync(absPath);
  } catch (_) {
    return { ok: false, error: 'not-found', message: '找不到选中的备份文件。' };
  }
  if (!st.isFile()) {
    return { ok: false, error: 'not-a-file', message: '选中的不是文件。' };
  }
  if (st.size <= 0 || st.size > MAX_IMPORT_BYTES) {
    return { ok: false, error: 'size-invalid', message: '备份文件为空或体积超出上限（80MB）。' };
  }

  let parsed;
  try {
    const rawText = fs.readFileSync(absPath, 'utf8').replace(/^\ufeff/, '');
    parsed = JSON.parse(rawText);
  } catch (_) {
    return { ok: false, error: 'parse-failed', message: '备份文件损坏或不是合法的 JSON 格式。' };
  }

  const check = validateBackupPayload(parsed);
  if (!check.ok) return check;

  const allowedSet = new Set(check.mode === 'full' ? FULL_FILES : PRESET_FILES);
  const restoredFiles = [];
  fs.mkdirSync(dataDir, { recursive: true });

  for (const [name, content] of Object.entries(parsed.files)) {
    if (!allowedSet.has(name)) continue;
    if (!isPlainObject(content) && !Array.isArray(content)) continue;
    let toWrite = content;
    if (check.mode === 'presets') {
      const sanitized = sanitizePresetFileContent(name, content);
      if (!sanitized) continue;
      if (name === 'study-plan.json') {
        // 导入朋友预设时保留本机已有今日待办与未来预约，仅更新 overdueMinutes 配置
        const existing = readJsonIfExists(path.join(dataDir, name));
        toWrite = isPlainObject(existing.data)
          ? Object.assign({}, existing.data, { overdueMinutes: sanitized.overdueMinutes })
          : sanitized;
      } else {
        toWrite = sanitized;
      }
    }
    try {
      writeAtomicJson(path.join(dataDir, name), toWrite);
      restoredFiles.push(name);
    } catch (err) {
      return {
        ok: false,
        error: 'restore-failed',
        message: `恢复 ${name} 时写入失败：${err && err.message ? err.message : String(err)}`,
      };
    }
  }

  let restoredAssets = 0;
  if (check.mode === 'full' && isPlainObject(parsed.customAssets)) {
    const assetsDir = path.join(dataDir, 'custom-assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const incomingNames = new Set();
    for (const [assetName, b64] of Object.entries(parsed.customAssets)) {
      if (!SAFE_ASSET_NAME_RE.test(assetName) || typeof b64 !== 'string' || !b64) continue;
      try {
        const buf = Buffer.from(b64, 'base64');
        if (buf.length > 0 && buf.length <= 12 * 1024 * 1024) {
          fs.writeFileSync(path.join(assetsDir, assetName), buf);
          incomingNames.add(assetName);
          restoredAssets += 1;
        }
      } catch (_) {
        // ignore single asset error
      }
    }
    // 清理目标目录里不在本次全盘备份中的残留旧自定义素材文件，防止旧素材幽灵残留
    try {
      for (const ent of fs.readdirSync(assetsDir, { withFileTypes: true })) {
        if (ent.isFile() && SAFE_ASSET_NAME_RE.test(ent.name) && !incomingNames.has(ent.name)) {
          fs.rmSync(path.join(assetsDir, ent.name), { force: true });
        }
      }
    } catch (_) {
      // ignore cleanup error
    }
    if (!Object.prototype.hasOwnProperty.call(parsed.files, 'custom-assets.json') && incomingNames.size === 0) {
      try {
        const staleCfg = path.join(dataDir, 'custom-assets.json');
        if (fs.existsSync(staleCfg)) fs.rmSync(staleCfg, { force: true });
      } catch (_) {
        // ignore
      }
    }
  }

  return {
    ok: true,
    mode: check.mode,
    restoredFiles,
    restoredCount: restoredFiles.length,
    restoredAssets,
  };
}

function defaultBackupFilename(mode, now) {
  const tag = formatDateTag(now);
  return mode === 'full'
    ? `基米奈桌宠-全盘迁移备份-${tag}.json`
    : `基米奈桌宠-设置预设-${tag}.json`;
}

module.exports = {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  PRESET_FILES,
  FULL_FILES,
  buildExportPayload,
  exportBackupToFile,
  validateBackupPayload,
  importBackupFromFile,
  defaultBackupFilename,
};
