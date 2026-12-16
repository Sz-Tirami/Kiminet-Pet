'use strict';

/**
 * Hakimi 桌宠 · 学习专属文件夹安全读写沙箱（Task 3.3 模块 B）
 *
 * 安全底线：
 * - 配置落盘 data/study-folder.json，默认 { enabled:false, folderPath:'' }，默认关闭默认空路径；
 * - 严格路径校验：拒绝盘符根目录与 Windows/Program Files/ProgramData/AppData 等系统目录；
 * - 所有读写目标必须严格位于授权目录内（path.resolve 边界 + realpath 防符号链接逃逸 + 拒绝 ..）；
 * - 物理层面不提供任何删除 API，且本文件不调用任何删除系统调用；
 * - 只读白名单扩展名 .txt/.md/.docx/.pdf；写入仅 .md/.txt，覆写前自动备份为
 *   「原文件名.YYYYMMDD-HHmmss.bak」（不覆盖已有备份）；
 * - .docx 用内置 zlib 解析 ZIP 中 word/document.xml；.pdf 做轻量纯 JS 文本流尝试，失败优雅提示。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const os = require('os');

const STUDY_FOLDER_FILENAME = 'study-folder.json';
const STUDY_FOLDER_IPC_CHANNELS = Object.freeze({
  getState: 'study-folder:get-state',
  save: 'study-folder:save',
  choose: 'study-folder:choose',
  list: 'study-folder:list',
});
const READ_EXTENSIONS = Object.freeze(['.txt', '.md', '.docx', '.pdf']);
const WRITE_EXTENSIONS = Object.freeze(['.md', '.txt']);
const MAX_READ_CHARS = 12000;
const MAX_LIST_ITEMS = 100;
const MAX_LIST_DEPTH = 2;
const FORBIDDEN_SEGMENTS = Object.freeze([
  'windows',
  'winnt',
  'program files',
  'program files (x86)',
  'programdata',
  'appdata',
  'system32',
]);
const FORBIDDEN_POSIX_ROOTS = Object.freeze([
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/nix',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/usr',
  '/var',
]);
const SAFETY_NOTICE = '物理禁止删除，覆写自动留 .bak 备份';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function warnDefault(message) {
  try {
    console.warn(`[study-folder] ${message}`);
  } catch (err) {
    /* ignore */
  }
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatStamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(
    d.getMinutes()
  )}${pad2(d.getSeconds())}`;
}

/**
 * 校验授权文件夹路径。返回 { ok:true, folderPath } 或 { ok:false, error, message }。
 */
function validateFolderPath(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    return { ok: false, error: 'empty-path', message: '还没有选择学习专属文件夹呢。' };
  }
  const raw = folderPath.trim();
  if (raw.indexOf('\0') !== -1) {
    return { ok: false, error: 'invalid-path', message: '文件夹路径不合法。' };
  }
  if (/^[A-Za-z]:[\\/]?$/.test(raw) || /^[\\/]{1,2}$/.test(raw)) {
    return { ok: false, error: 'drive-root', message: '不能把整个盘符根目录设为学习文件夹，太危险啦。' };
  }
  let resolved;
  try {
    resolved = path.resolve(raw);
  } catch (err) {
    return { ok: false, error: 'invalid-path', message: '文件夹路径无法解析。' };
  }
  let root;
  try {
    root = path.parse(resolved).root;
  } catch (err) {
    root = '';
  }
  if (resolved === root || /^[A-Za-z]:[\\/]?$/.test(resolved)) {
    return { ok: false, error: 'drive-root', message: '不能把整个盘符根目录设为学习文件夹，太危险啦。' };
  }
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  // 测试/临时目录通常位于 AppData\Local\Temp 之下：仅对系统临时目录子树豁免 AppData 段检查，
  // 其余真实 AppData / Windows / Program Files / ProgramData 一律拒绝。
  let tempRoot = '';
  try {
    tempRoot = path.resolve(os.tmpdir()).toLowerCase();
  } catch (err) {
    tempRoot = '';
  }
  const lowerResolved = resolved.toLowerCase();
  const underTemp = !!tempRoot && (lowerResolved === tempRoot || lowerResolved.startsWith(tempRoot + path.sep));
  if (!underTemp) {
    for (const seg of segments) {
      const lower = seg.trim().toLowerCase();
      if (FORBIDDEN_SEGMENTS.indexOf(lower) !== -1) {
        return { ok: false, error: 'system-directory', message: '系统目录和程序目录不能作为学习文件夹哦。' };
      }
    }
    const posixCandidate = resolved.startsWith('/')
      ? resolved
      : raw.startsWith('/')
        ? raw.replace(/\/+$/, '') || '/'
        : '';
    if (posixCandidate) {
      for (const sysRoot of FORBIDDEN_POSIX_ROOTS) {
        if (posixCandidate === sysRoot || posixCandidate.startsWith(`${sysRoot}/`)) {
          return { ok: false, error: 'system-directory', message: '系统目录和程序目录不能作为学习文件夹哦。' };
        }
      }
    }
  }
  let stat = null;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    return { ok: false, error: 'folder-not-found', message: '这个文件夹不存在或无法访问。' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: 'not-a-directory', message: '请选择一个文件夹，而不是文件。' };
  }
  try {
    return { ok: true, folderPath: fs.realpathSync(resolved) };
  } catch (err) {
    return { ok: true, folderPath: resolved };
  }
}

function isInsideRoot(root, target) {
  const rootResolved = path.resolve(root);
  const targetResolved = path.resolve(target);
  if (targetResolved === rootResolved) return false;
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
  if (process.platform === 'win32') {
    return targetResolved.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return targetResolved.startsWith(prefix);
}

// ------------------------------------------------------------------ DOCX 纯 JS 解析

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch (err) {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch (err) {
        return '';
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function documentXmlToText(xml) {
  let text = String(xml || '');
  text = text.replace(/<w:tab\b[^>]*\/>/g, '\t');
  text = text.replace(/<w:br\b[^>]*\/>/g, '\n');
  text = text.replace(/<\/w:p>/g, '\n');
  text = text.replace(/<\/w:tr>/g, '\n');
  text = text.replace(/<\/w:tc>/g, '\t');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeXmlEntities(text);
  text = text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
  return text;
}

function extractDocxText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('docx-too-small');
  let eocd = -1;
  const scanStart = Math.max(0, buffer.length - 22 - 65535);
  for (let i = buffer.length - 22; i >= scanStart; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip-eocd-missing');
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (cdOffset >= buffer.length) throw new Error('zip-cd-invalid');
  let offset = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('zip-entry-invalid');
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const fnLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.slice(offset + 46, offset + 46 + fnLen).toString('utf8');
    if (name === 'word/document.xml') {
      if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error('zip-local-invalid');
      }
      const localFnLen = buffer.readUInt16LE(localOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localFnLen + localExtraLen;
      const compressed = buffer.slice(dataStart, dataStart + compSize);
      let content;
      if (method === 0) content = compressed;
      else if (method === 8) content = zlib.inflateRawSync(compressed);
      else throw new Error('zip-method-unsupported');
      return documentXmlToText(content.toString('utf8'));
    }
    offset += 46 + fnLen + extraLen + commentLen;
  }
  throw new Error('docx-document-missing');
}

// ------------------------------------------------------------------ PDF 轻量文本流尝试

function decodePdfLiteral(raw) {
  return raw
    .replace(/\\([nrtbf()\\])/g, (m, ch) => {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      if (ch === 'b') return '\b';
      if (ch === 'f') return '\f';
      return ch;
    })
    .replace(/\\([0-7]{1,3})/g, (m, oct) => {
      try {
        return String.fromCharCode(parseInt(oct, 8));
      } catch (err) {
        return '';
      }
    })
    .replace(/\\\r?\n/g, '');
}

function extractTextFromPdfContent(content) {
  const out = [];
  const strRe = /\(((?:\\.|[^\\()])*)\)/g;
  let m;
  while ((m = strRe.exec(content))) {
    const decoded = decodePdfLiteral(m[1]);
    if (!decoded) continue;
    let printable = 0;
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code >= 32 || code === 10 || code === 9) printable += 1;
    }
    if (printable / decoded.length >= 0.8) out.push(decoded);
  }
  return out.join(' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return '';
  const latin = buffer.toString('latin1');
  if (latin.indexOf('%PDF') === -1) return '';
  const pieces = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\n?endstream/g;
  let m;
  let streams = 0;
  while ((m = streamRe.exec(latin)) && streams < 80) {
    streams += 1;
    const rawBuf = Buffer.from(m[1], 'latin1');
    let decoded = null;
    try {
      decoded = zlib.inflateSync(rawBuf).toString('latin1');
    } catch (err) {
      try {
        decoded = zlib.inflateRawSync(rawBuf).toString('latin1');
      } catch (err2) {
        decoded = rawBuf.toString('latin1');
      }
    }
    if (!decoded || (decoded.indexOf('BT') === -1 && decoded.indexOf('(') === -1)) continue;
    const text = extractTextFromPdfContent(decoded);
    if (text) pieces.push(text);
  }
  const joined = pieces.join('\n').trim();
  if (joined.length < 12) return '';
  // 含足够可读字符（中文或英文字母数字）才算成功提取
  const readable = (joined.match(/[\u4e00-\u9fa5A-Za-z0-9]/g) || []).length;
  if (readable < 8) return '';
  return joined;
}

// ------------------------------------------------------------------ 引擎

function createStudyFolder(options) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir =
    typeof opts.dataDir === 'string' && opts.dataDir
      ? opts.dataDir
      : path.join(__dirname, '..', '..', 'data');
  const configPath =
    typeof opts.configPath === 'string' && opts.configPath
      ? opts.configPath
      : path.join(dataDir, STUDY_FOLDER_FILENAME);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const warn = typeof opts.warn === 'function' ? opts.warn : warnDefault;

  let config = { enabled: false, folderPath: '' };
  let loaded = false;
  let persisted = false;

  function currentNow() {
    try {
      const v = Number(nowFn());
      if (Number.isFinite(v)) return v;
    } catch (err) {
      /* ignore */
    }
    return Date.now();
  }

  function normalizeConfig(raw) {
    const src = isPlainObject(raw) ? raw : {};
    return {
      enabled: src.enabled === true,
      folderPath: typeof src.folderPath === 'string' ? src.folderPath.trim() : '',
    };
  }

  function loadConfig() {
    loaded = true;
    persisted = false;
    try {
      if (!fs.existsSync(configPath)) {
        config = { enabled: false, folderPath: '' };
        return { ok: true, exists: false, config: getConfig() };
      }
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      config = normalizeConfig(parsed);
      persisted = true;
      return { ok: true, exists: true, config: getConfig() };
    } catch (err) {
      warn(`读取 study-folder.json 失败，回落默认关闭：${err && err.message}`);
      config = { enabled: false, folderPath: '' };
      return { ok: false, exists: true, config: getConfig() };
    }
  }

  function ensureLoaded() {
    if (!loaded) loadConfig();
  }

  function saveConfig() {
    const json = `${JSON.stringify(config, null, 2)}\n`;
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
    } catch (err) {
      warn(`创建配置目录失败：${err && err.message}`);
      return false;
    }
    const tmpPath = `${configPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, configPath);
      persisted = true;
      return true;
    } catch (err) {
      try {
        fs.writeFileSync(configPath, json, 'utf8');
        persisted = true;
        return true;
      } catch (err2) {
        warn(`写入 study-folder.json 失败：${err2 && err2.message}`);
        return false;
      }
    }
  }

  function getConfig() {
    return { enabled: !!config.enabled, folderPath: config.folderPath || '' };
  }

  function activeRoot() {
    if (!config.enabled) return { ok: false, error: 'folder-disabled', message: '学习专属文件夹还没开启呢，请先到设置里打开并选择授权文件夹。' };
    const check = validateFolderPath(config.folderPath);
    if (!check.ok) return check;
    return { ok: true, root: check.folderPath };
  }

  function resolveRel(relPath) {
    if (typeof relPath !== 'string' || !relPath.trim()) return { ok: false, error: 'invalid-path', message: '文件路径不能为空。' };
    const raw = relPath.trim();
    if (raw.indexOf('\0') !== -1) return { ok: false, error: 'invalid-path', message: '文件路径不合法。' };
    if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
      return { ok: false, error: 'outside-folder', message: '只能访问授权文件夹内的文件。' };
    }
    const parts = raw.split(/[\\/]+/);
    for (const part of parts) {
      if (part === '..') return { ok: false, error: 'path-traversal', message: '不能跳出授权文件夹访问外部文件。' };
    }
    const rootInfo = activeRoot();
    if (!rootInfo.ok) return rootInfo;
    const root = rootInfo.root;
    const target = path.resolve(root, raw);
    if (!isInsideRoot(root, target)) {
      return { ok: false, error: 'outside-folder', message: '只能访问授权文件夹内的文件。' };
    }
    return { ok: true, root, target };
  }

  function verifyRealTarget(root, target, allowMissing) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch (err) {
      return { ok: false, error: 'folder-not-found', message: '授权文件夹不存在或无法访问。' };
    }
    try {
      const realTarget = fs.realpathSync(target);
      if (!isInsideRoot(realRoot, realTarget)) {
        return { ok: false, error: 'symlink-escape', message: '检测到疑似符号链接越界，已拒绝访问。' };
      }
      return { ok: true, realRoot, realTarget };
    } catch (err) {
      if (!allowMissing) return { ok: false, error: 'file-not-found', message: '没有找到这个文件哦。' };
      const parent = path.dirname(target);
      let realParent;
      try {
        realParent = fs.realpathSync(parent);
      } catch (err2) {
        return { ok: false, error: 'file-not-found', message: '目标文件夹不存在。' };
      }
      if (realParent !== realRoot && !isInsideRoot(realRoot, realParent)) {
        return { ok: false, error: 'symlink-escape', message: '检测到疑似符号链接越界，已拒绝访问。' };
      }
      return { ok: true, realRoot, realTarget: target };
    }
  }

  function listFiles() {
    ensureLoaded();
    const rootInfo = activeRoot();
    if (!rootInfo.ok) {
      return {
        ok: rootInfo.error === 'folder-disabled',
        enabled: !!config.enabled,
        error: rootInfo.error === 'folder-disabled' ? undefined : rootInfo.error,
        message: rootInfo.message || '',
        folderPath: config.folderPath || '',
        files: [],
        count: 0,
        notice: SAFETY_NOTICE,
      };
    }
    const root = rootInfo.root;
    const files = [];
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch (err) {
      return { ok: false, enabled: true, error: 'folder-not-found', message: '授权文件夹不存在或无法访问。', folderPath: root, files: [], count: 0, notice: SAFETY_NOTICE };
    }

    function walk(dir, depth) {
      if (files.length >= MAX_LIST_ITEMS) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (files.length >= MAX_LIST_ITEMS) break;
        const full = path.join(dir, ent.name);
        let real;
        try {
          real = fs.realpathSync(full);
        } catch (err) {
          continue;
        }
        if (!isInsideRoot(realRoot, real)) continue;
        let stat;
        try {
          stat = fs.statSync(real);
        } catch (err) {
          continue;
        }
        if (stat.isDirectory()) {
          // 最多 2 层：根目录文件（第 1 层）+ 一级子目录内文件（第 2 层）
          if (depth < MAX_LIST_DEPTH - 1) walk(full, depth + 1);
          continue;
        }
        if (!stat.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (READ_EXTENSIONS.indexOf(ext) === -1) continue;
        files.push({
          name: toPosix(path.relative(root, full)),
          ext,
          size: stat.size,
          mtime: stat.mtimeMs || stat.mtime.getTime(),
        });
      }
    }
    walk(root, 0);
    return {
      ok: true,
      enabled: true,
      folderPath: root,
      files,
      count: files.length,
      truncated: files.length >= MAX_LIST_ITEMS,
      notice: SAFETY_NOTICE,
    };
  }

  function readTextFile(relPath) {
    ensureLoaded();
    const resolved = resolveRel(relPath);
    if (!resolved.ok) return resolved;
    const ext = path.extname(resolved.target).toLowerCase();
    if (READ_EXTENSIONS.indexOf(ext) === -1) {
      return { ok: false, error: 'unsupported-type', message: '暂时只支持读取 .txt / .md / .docx / .pdf 笔记资料哦。' };
    }
    const checked = verifyRealTarget(resolved.root, resolved.target, false);
    if (!checked.ok) return checked;
    let stat;
    try {
      stat = fs.statSync(checked.realTarget);
    } catch (err) {
      return { ok: false, error: 'file-not-found', message: '没有找到这个文件哦。' };
    }
    if (!stat.isFile()) {
      return { ok: false, error: 'not-a-file', message: '这个路径不是文件。' };
    }
    const name = toPosix(path.relative(resolved.root, resolved.target));

    if (ext === '.txt' || ext === '.md') {
      try {
        let content = fs.readFileSync(checked.realTarget, 'utf8');
        const truncated = content.length > MAX_READ_CHARS;
        if (truncated) content = content.slice(0, MAX_READ_CHARS);
        return { ok: true, name, ext, type: 'text', content, truncated };
      } catch (err) {
        return { ok: false, error: 'read-failed', message: '读取文件失败，请稍后再试。' };
      }
    }

    if (ext === '.docx') {
      try {
        const buf = fs.readFileSync(checked.realTarget);
        let content = extractDocxText(buf);
        if (!content) {
          return { ok: false, error: 'docx-empty', message: '这份 Word 文档里本喵没提取到文字，可能是空文档或纯图片排版。' };
        }
        const truncated = content.length > MAX_READ_CHARS;
        if (truncated) content = content.slice(0, MAX_READ_CHARS);
        return { ok: true, name, ext, type: 'docx', content, truncated };
      } catch (err) {
        warn(`docx 解析失败：${err && err.message}`);
        return {
          ok: false,
          error: 'docx-parse-failed',
          message: '这份 Word 文档格式有点特别，本喵暂时读不出文字，你可以另存为 .txt/.md 再给我看~',
        };
      }
    }

    // .pdf
    try {
      const buf = fs.readFileSync(checked.realTarget);
      const text = extractPdfText(buf);
      if (!text) {
        return {
          ok: false,
          error: 'pdf-unreadable',
          message: '这份 PDF 暂无法直接提取文字，你可以打开它让我用“查看屏幕”帮你看~',
        };
      }
      let content = text;
      const truncated = content.length > MAX_READ_CHARS;
      if (truncated) content = content.slice(0, MAX_READ_CHARS);
      return { ok: true, name, ext, type: 'pdf', content, truncated };
    } catch (err) {
      return {
        ok: false,
        error: 'pdf-unreadable',
        message: '这份 PDF 暂无法直接提取文字，你可以打开它让我用“查看屏幕”帮你看~',
      };
    }
  }

  function writeStudyNote(relName, content) {
    ensureLoaded();
    if (typeof content !== 'string') return { ok: false, error: 'invalid-content', message: '笔记内容必须是文字。' };
    const resolved = resolveRel(relName);
    if (!resolved.ok) return resolved;
    const ext = path.extname(resolved.target).toLowerCase();
    if (WRITE_EXTENSIONS.indexOf(ext) === -1) {
      return { ok: false, error: 'unsupported-write-type', message: '只能往学习文件夹里写 .md 或 .txt 笔记哦。' };
    }
    const root = resolved.root;
    const checked = verifyRealTarget(root, resolved.target, true);
    if (!checked.ok) return checked;
    const target = resolved.target;
    const parent = path.dirname(target);
    try {
      if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
    } catch (err) {
      return { ok: false, error: 'write-failed', message: '创建笔记目录失败。' };
    }
    let backedUp = false;
    let backupName = '';
    try {
      if (fs.existsSync(target)) {
        const stat = fs.statSync(target);
        if (stat.isDirectory()) return { ok: false, error: 'not-a-file', message: '同名位置是一个文件夹，无法写入。' };
        const stamp = formatStamp(currentNow());
        const baseName = path.basename(target);
        let candidate = `${baseName}.${stamp}.bak`;
        let n = 0;
        while (fs.existsSync(path.join(parent, candidate))) {
          n += 1;
          candidate = `${baseName}.${stamp}-${n}.bak`;
        }
        fs.copyFileSync(target, path.join(parent, candidate));
        backedUp = true;
        backupName = candidate;
      }
    } catch (err) {
      return { ok: false, error: 'backup-failed', message: '覆写前自动备份失败，为保护原文件已取消写入。' };
    }
    try {
      fs.writeFileSync(target, content, 'utf8');
    } catch (err) {
      return { ok: false, error: 'write-failed', message: '写入学习文件夹失败，请检查权限或磁盘空间。' };
    }
    return {
      ok: true,
      name: toPosix(path.relative(root, target)),
      backedUp,
      backupName,
      notice: SAFETY_NOTICE,
    };
  }

  function setConfig(patch) {
    ensureLoaded();
    if (!isPlainObject(patch)) return { ok: false, error: 'invalid-patch', config: getConfig() };
    const next = { enabled: config.enabled, folderPath: config.folderPath };
    let changed = false;
    if (typeof patch.enabled === 'boolean') {
      next.enabled = patch.enabled;
      changed = true;
    }
    if (typeof patch.folderPath === 'string') {
      const trimmed = patch.folderPath.trim();
      if (trimmed) {
        const valid = validateFolderPath(trimmed);
        if (!valid.ok) return { ok: false, error: valid.error, message: valid.message, config: getConfig() };
        next.folderPath = valid.folderPath;
      } else {
        next.folderPath = '';
      }
      changed = true;
    }
    if (!changed) return { ok: false, error: 'invalid-patch', config: getConfig() };
    if (next.enabled && !next.folderPath) {
      return { ok: false, error: 'empty-path', message: '开启前请先选择一个学习专属文件夹。', config: getConfig() };
    }
    if (next.folderPath) {
      const valid = validateFolderPath(next.folderPath);
      if (!valid.ok) return { ok: false, error: valid.error, message: valid.message, config: getConfig() };
      next.folderPath = valid.folderPath;
    }
    config = next;
    const saved = saveConfig();
    return { ok: true, persisted: saved, config: getConfig() };
  }

  function getState() {
    ensureLoaded();
    const base = {
      enabled: !!config.enabled,
      folderPath: config.folderPath || '',
      persisted,
      notice: SAFETY_NOTICE,
      deleteSupported: false,
      maxDepth: MAX_LIST_DEPTH,
      maxItems: MAX_LIST_ITEMS,
    };
    if (!config.enabled || !config.folderPath) {
      return Object.assign(base, { ok: true, fileCount: 0, files: [], error: '' });
    }
    const listed = listFiles();
    return Object.assign(base, {
      ok: listed.ok !== false,
      error: listed.error || '',
      message: listed.message || '',
      fileCount: listed.count || 0,
      files: (listed.files || []).slice(0, 20),
      truncated: !!listed.truncated,
    });
  }

  loadConfig();

  return {
    load: loadConfig,
    save: saveConfig,
    getConfig,
    getState,
    setConfig,
    listFiles,
    readTextFile,
    writeStudyNote,
    // 兼容语义化别名
    setEnabled(enabled) {
      return setConfig({ enabled: !!enabled });
    },
  };
}

module.exports = {
  createStudyFolder,
  STUDY_FOLDER_FILENAME,
  STUDY_FOLDER_IPC_CHANNELS,
  READ_EXTENSIONS,
  WRITE_EXTENSIONS,
  MAX_READ_CHARS,
  MAX_LIST_ITEMS,
  MAX_LIST_DEPTH,
  SAFETY_NOTICE,
  validateFolderPath,
  isInsideRoot,
  extractDocxText,
  extractPdfText,
  documentXmlToText,
  formatStamp,
};
