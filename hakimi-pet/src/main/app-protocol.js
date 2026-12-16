'use strict';

/**
 * Hakimi 桌宠 · 本地协议 hakimi://pet
 *
 * 映射（契约 §2.7 / §10）：
 *   hakimi://pet/renderer/*  → src/renderer/
 *   hakimi://pet/shared/*    → src/shared/
 *   hakimi://pet/skin/<name> → 当前皮肤目录（仅允许 skin-resolver 解析且校验通过的文件名）
 *
 * 安全：路径逐段校验（拒绝 `..`、反斜杠、盘符/ADS 冒号、空段），并做前缀校验；
 *       皮肤只允许当前白名单文件名（由 skin-loader.resolveSkinFilename 提供）；
 *       非白名单/穿越 → 403，不存在/非本协议 → 404。
 *
 * 本模块仅 `require('electron')` 取 protocol（纯 Node 下可为空），
 * 便于 QA 在 Node 单测中直接 require 纯函数 `resolveProtocolRequest`。
 */

const fs = require('fs');
const path = require('path');
const { isValidSkinMagic } = require('./skin-loader.js');
const { MAX_SKIN_BYTES, extOf: skinExtOf } = require('../shared/skin-resolver.js');

const SCHEME = 'hakimi';
const HOST = 'pet';

let protocolApi = null;
try {
  const electron = require('electron');
  if (electron && typeof electron === 'object' && electron.protocol) {
    protocolApi = electron.protocol;
  }
} catch (err) {
  // 纯 Node 单测环境：无 Electron 协议模块
  protocolApi = null;
}

let schemesRegistered = false;

/** 在 app ready 之前调用：注册 hakimi 为特权标准协议（同源、可 fetch、可 CORS）。 */
function registerSchemes() {
  if (schemesRegistered) return true;
  if (!protocolApi || typeof protocolApi.registerSchemesAsPrivileged !== 'function') return false;
  protocolApi.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
  schemesRegistered = true;
  return true;
}

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
});

// 自定义素材只读白名单：槽位安全文件名 + 允许扩展名（严格防路径穿越）
const CUSTOM_ASSET_NAME_RE = /^(?:skin-(?:idle|chatting|focus|praise|hiss|remind)|avatar|sound-(?:hiss|alarm))\.(?:png|jpe?g|webp|gif|mp3|wav|ogg|m4a)$/i;
const MAX_CUSTOM_ASSET_BYTES = 10 * 1024 * 1024;

function getMimeType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/** 校验 URL 解码后的相对路径：仅允许非空、非 `.`/`..`、无 `\\`/`:`/NUL 的段。 */
function isSafeRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return false;
  if (relativePath.indexOf('\0') !== -1) return false;
  if (relativePath.indexOf('\\') !== -1) return false;
  if (relativePath.indexOf(':') !== -1) return false;
  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
  }
  return true;
}

/** 将安全的相对路径解析到 rootDir 之下；越界/非法返回 null。 */
function resolveUnderRoot(rootDir, relativePath) {
  if (!isSafeRelativePath(relativePath)) return null;
  const base = path.resolve(rootDir);
  const abs = path.resolve(base, ...relativePath.split('/'));
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (!abs.startsWith(prefix)) return null;
  return abs;
}

/**
 * 纯解析：把 `hakimi://pet/...` URL 解析为「要读取的文件路径 + 类型」，不做文件 IO。
 * @param {{url: string, appRoot?: string, getSkinDir?: (() => string)|string, resolveSkinFilename?: (name:string)=>string|null|boolean}} options
 * @returns {{ok: true, status: 200, kind: 'renderer'|'shared'|'skin', filePath: string, mime: string, maxBytes?: number, skinExt?: string, filename?: string} | {ok: false, status: number, error: string}}
 */
function resolveProtocolRequest(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const appRoot = path.resolve(opts.appRoot || path.join(__dirname, '..', '..'));

  if (typeof opts.url !== 'string' || !opts.url) {
    return { ok: false, status: 400, error: 'bad-request' };
  }
  let url;
  try {
    url = new URL(opts.url);
  } catch (err) {
    return { ok: false, status: 400, error: 'bad-request' };
  }
  if (url.protocol !== `${SCHEME}:`) return { ok: false, status: 404, error: 'not-found' };
  if (url.hostname.toLowerCase() !== HOST) return { ok: false, status: 404, error: 'not-found' };

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    return { ok: false, status: 400, error: 'bad-request' };
  }
  if (typeof pathname !== 'string' || pathname.length === 0 || pathname.charAt(0) !== '/') {
    return { ok: false, status: 404, error: 'not-found' };
  }
  if (pathname.indexOf('\0') !== -1) return { ok: false, status: 400, error: 'bad-request' };

  // renderer：hakimi://pet/renderer/...
  if (pathname.indexOf('/renderer/') === 0) {
    const rel = pathname.slice('/renderer/'.length);
    const filePath = resolveUnderRoot(path.join(appRoot, 'src', 'renderer'), rel);
    if (!filePath) return { ok: false, status: 403, error: 'forbidden' };
    return { ok: true, status: 200, kind: 'renderer', filePath, mime: getMimeType(filePath) };
  }

  // shared：hakimi://pet/shared/...
  if (pathname.indexOf('/shared/') === 0) {
    const rel = pathname.slice('/shared/'.length);
    const filePath = resolveUnderRoot(path.join(appRoot, 'src', 'shared'), rel);
    if (!filePath) return { ok: false, status: 403, error: 'forbidden' };
    return { ok: true, status: 200, kind: 'shared', filePath, mime: getMimeType(filePath) };
  }

  // 自定义素材（Task 5.1）：hakimi://pet/custom-asset/<filename>（只读白名单）
  if (pathname.indexOf('/custom-asset/') === 0) {
    const rawName = pathname.slice('/custom-asset/'.length);
    if (
      !rawName ||
      rawName.indexOf('/') !== -1 ||
      rawName.indexOf('\\') !== -1 ||
      rawName.indexOf('\0') !== -1 ||
      rawName.indexOf(':') !== -1 ||
      rawName.indexOf('..') !== -1 ||
      rawName.charAt(0) === '.'
    ) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    if (!CUSTOM_ASSET_NAME_RE.test(rawName)) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    let customDirRaw = null;
    try {
      customDirRaw =
        typeof opts.getCustomAssetsDir === 'function'
          ? opts.getCustomAssetsDir()
          : opts.customAssetsDir;
    } catch (err) {
      customDirRaw = null;
    }
    const customDir = path.resolve(
      typeof customDirRaw === 'string' && customDirRaw
        ? customDirRaw
        : path.join(appRoot, 'data', 'custom-assets')
    );
    const filePath = path.resolve(customDir, rawName);
    if (path.dirname(filePath) !== customDir) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    return {
      ok: true,
      status: 200,
      kind: 'custom-asset',
      filePath,
      mime: getMimeType(filePath),
      maxBytes: MAX_CUSTOM_ASSET_BYTES,
      filename: rawName,
    };
  }

  // skin：hakimi://pet/skin/<filename>
  if (pathname.indexOf('/skin/') === 0) {
    const rawName = pathname.slice('/skin/'.length);
    // 先做文件名安全校验（不允许任何路径成分）
    if (
      !rawName ||
      rawName.indexOf('/') !== -1 ||
      rawName.indexOf('\\') !== -1 ||
      rawName.indexOf('\0') !== -1 ||
      rawName.indexOf(':') !== -1 ||
      rawName.indexOf('..') !== -1 ||
      rawName.charAt(0) === '.'
    ) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    const rawExt = skinExtOf(rawName);
    if (rawExt !== 'png' && rawExt !== 'gif') return { ok: false, status: 403, error: 'forbidden' };

    // 白名单：仅允许 skin-loader 当前解析并校验通过的文件名
    let allowedName = null;
    if (opts.resolveSkinFilename !== undefined && opts.resolveSkinFilename !== null) {
      if (typeof opts.resolveSkinFilename !== 'function') return { ok: false, status: 403, error: 'forbidden' };
      let resolvedName = null;
      try {
        resolvedName = opts.resolveSkinFilename(rawName);
      } catch (err) {
        resolvedName = null;
      }
      if (resolvedName === true) allowedName = rawName;
      else if (typeof resolvedName === 'string' && resolvedName) allowedName = resolvedName;
      else return { ok: false, status: 403, error: 'forbidden' };
    } else {
      allowedName = rawName;
    }

    // 对白名单结果再次做文件名安全校验
    if (
      typeof allowedName !== 'string' ||
      !allowedName ||
      allowedName !== path.basename(allowedName) ||
      allowedName.indexOf('/') !== -1 ||
      allowedName.indexOf('\\') !== -1 ||
      allowedName.indexOf('\0') !== -1 ||
      allowedName.indexOf(':') !== -1 ||
      allowedName.indexOf('..') !== -1 ||
      allowedName.charAt(0) === '.'
    ) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    const allowedExt = skinExtOf(allowedName);
    if (allowedExt !== 'png' && allowedExt !== 'gif') return { ok: false, status: 403, error: 'forbidden' };

    let skinDirRaw = null;
    try {
      skinDirRaw = typeof opts.getSkinDir === 'function' ? opts.getSkinDir() : opts.getSkinDir;
    } catch (err) {
      skinDirRaw = null;
    }
    if (!skinDirRaw || typeof skinDirRaw !== 'string') return { ok: false, status: 404, error: 'not-found' };
    const skinDir = path.resolve(skinDirRaw);
    const filePath = path.resolve(skinDir, allowedName);
    const prefix = skinDir.endsWith(path.sep) ? skinDir : skinDir + path.sep;
    if (path.dirname(filePath) !== skinDir || !filePath.startsWith(prefix)) {
      return { ok: false, status: 403, error: 'forbidden' };
    }
    return {
      ok: true,
      status: 200,
      kind: 'skin',
      filePath,
      mime: getMimeType(filePath),
      maxBytes: MAX_SKIN_BYTES,
      skinExt: allowedExt,
      filename: allowedName,
    };
  }

  return { ok: false, status: 404, error: 'not-found' };
}

function textResponse(status, text) {
  const body = `${String(text || '')}\n`;
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/**
 * 创建 protocol.handle 的请求处理函数（返回标准 Response）。
 * @param {{appRoot?: string, getSkinDir?: (()=>string)|string, resolveSkinFilename?: Function}} options
 */
function createProtocolHandler(options) {
  const opts = options && typeof options === 'object' ? options : {};
  return async function handleProtocolRequest(request) {
    try {
      const method = String((request && request.method) || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') return textResponse(405, 'Method Not Allowed');

      const resolved = resolveProtocolRequest({
        url: request && request.url,
        appRoot: opts.appRoot,
        getSkinDir: opts.getSkinDir,
        resolveSkinFilename: opts.resolveSkinFilename,
        getCustomAssetsDir: opts.getCustomAssetsDir,
        customAssetsDir: opts.customAssetsDir,
      });
      if (!resolved.ok) return textResponse(resolved.status, resolved.error || 'error');

      let stat;
      try {
        stat = await fs.promises.stat(resolved.filePath);
      } catch (err) {
        return textResponse(404, 'Not Found');
      }
      if (!stat.isFile()) return textResponse(404, 'Not Found');
      if (resolved.maxBytes && stat.size > resolved.maxBytes) {
        return textResponse(404, 'Not Found');
      }

      let buffer;
      try {
        buffer = await fs.promises.readFile(resolved.filePath);
      } catch (err) {
        if (err && (err.code === 'EACCES' || err.code === 'EPERM')) return textResponse(403, 'Forbidden');
        return textResponse(404, 'Not Found');
      }

      if (resolved.kind === 'skin') {
        if (buffer.length > MAX_SKIN_BYTES || !isValidSkinMagic(buffer, resolved.skinExt)) {
          return textResponse(404, 'Not Found');
        }
      }

      const headers = {
        'content-type': resolved.mime,
        'cache-control': 'no-store',
        'content-length': String(buffer.length),
      };
      if (method === 'HEAD') return new Response(null, { status: 200, headers });
      return new Response(buffer, { status: 200, headers });
    } catch (err) {
      console.warn(`[Hakimi] 本地协议处理异常：${err && err.message ? err.message : err}`);
      return textResponse(500, 'Internal Server Error');
    }
  };
}

/**
 * 在 app ready 之后调用：注册 hakimi 协议处理器。
 * @param {{appRoot?: string, getSkinDir?: Function|string, resolveSkinFilename?: Function}} options
 * @returns {{scheme: string, handler: Function, unhandle: Function}}
 */
function registerProtocolHandler(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const handler = createProtocolHandler(opts);
  if (protocolApi && typeof protocolApi.handle === 'function') {
    protocolApi.handle(SCHEME, handler);
  } else {
    console.warn('[Hakimi] 当前环境不支持 protocol.handle，hakimi:// 本地协议未注册');
  }
  return {
    scheme: SCHEME,
    handler,
    unhandle() {
      try {
        if (protocolApi && typeof protocolApi.unhandle === 'function') {
          protocolApi.unhandle(SCHEME);
        }
      } catch (err) {
        // ignore
      }
    },
  };
}

module.exports = {
  registerSchemes,
  registerProtocolHandler,
  createProtocolHandler,
  resolveProtocolRequest,
  getMimeType,
  isSafeRelativePath,
  resolveUnderRoot,
  MIME_TYPES,
  CUSTOM_ASSET_NAME_RE,
  MAX_CUSTOM_ASSET_BYTES,
  SCHEME,
  HOST,
};
