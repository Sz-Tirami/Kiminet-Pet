'use strict';

/**
 * Hakimi 桌宠 · niri Wayland 合成器纯 Node Unix Socket IPC 客户端
 *
 * - 零第三方依赖、零 child_process / spawn，仅使用 Node 内置 net / fs / path / os；
 * - 通过 $NIRI_SOCKET 查询当前聚焦窗口（FocusedWindow）与触发原生无弹窗截屏（ScreenshotScreen）；
 * - 依赖（connect / env / platform / tempDir）均可注入，纯 Node 可脱离真实 niri 完整单测。
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_FILE_WAIT_MS = 1500;
const FILE_POLL_INTERVAL_MS = 25;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_TRAILER = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 获取 niri IPC Unix Socket 路径；未设置返回空字符串。 */
function getNiriSocketPath(env) {
  const source = isPlainObject(env) ? env : process.env;
  const raw = source && typeof source.NIRI_SOCKET === 'string' ? source.NIRI_SOCKET.trim() : '';
  return raw;
}

/** 判断当前是否处于 Linux + niri 会话。 */
function isNiriSession(options) {
  const opts = isPlainObject(options) ? options : {};
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  if (platform !== 'linux') return false;
  return Boolean(getNiriSocketPath(opts.env));
}

/**
 * 向 niri Unix Socket 发送单次 JSON-line 请求并等待单行响应。
 * @param {string|object} request
 * @param {{ socketPath?: string, env?: object, timeoutMs?: number, connect?: Function }} [options]
 * @returns {Promise<{ ok: true, value: any } | { ok: false, error: string }>}
 */
function sendNiriRequest(request, options) {
  const opts = isPlainObject(options) ? options : {};
  const socketPath =
    typeof opts.socketPath === 'string' && opts.socketPath.trim()
      ? opts.socketPath.trim()
      : getNiriSocketPath(opts.env);

  if (!socketPath) {
    return Promise.resolve({ ok: false, error: 'no-niri-socket' });
  }

  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.round(opts.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const connectFn = typeof opts.connect === 'function' ? opts.connect : (p) => net.createConnection(p);

  let payload;
  try {
    payload = `${JSON.stringify(request)}\n`;
  } catch (err) {
    return Promise.resolve({
      ok: false,
      error: err && err.message ? err.message : 'serialize-failed',
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let timer = null;
    const chunks = [];

    function finish(result) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (socket) {
        try {
          socket.destroy();
        } catch (_) {
          // ignore
        }
        socket = null;
      }
      resolve(result);
    }

    function parseAndResolve(rawText) {
      const line = String(rawText || '').split(/\r?\n/)[0].trim();
      if (!line) {
        finish({ ok: false, error: 'empty-niri-response' });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        finish({ ok: false, error: `invalid-niri-json: ${err && err.message ? err.message : err}` });
        return;
      }
      if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'Ok')) {
        finish({ ok: true, value: parsed.Ok });
        return;
      }
      if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'Err')) {
        const errMsg = typeof parsed.Err === 'string' ? parsed.Err : JSON.stringify(parsed.Err);
        finish({ ok: false, error: errMsg || 'niri-error' });
        return;
      }
      finish({ ok: false, error: 'unexpected-niri-response' });
    }

    timer = setTimeout(() => {
      finish({ ok: false, error: 'niri-timeout' });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      socket = connectFn(socketPath);
    } catch (err) {
      finish({ ok: false, error: err && err.message ? err.message : 'connect-failed' });
      return;
    }

    socket.on('connect', () => {
      try {
        socket.write(payload);
      } catch (err) {
        finish({ ok: false, error: err && err.message ? err.message : 'write-failed' });
      }
    });

    socket.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      chunks.push(buf);
      const combined = Buffer.concat(chunks);
      const nl = combined.indexOf(0x0a);
      if (nl !== -1) {
        parseAndResolve(combined.subarray(0, nl).toString('utf8'));
      }
    });

    socket.on('end', () => {
      if (settled) return;
      const combined = Buffer.concat(chunks);
      parseAndResolve(combined.toString('utf8'));
    });

    socket.on('error', (err) => {
      finish({ ok: false, error: err && err.message ? err.message : 'socket-error' });
    });
  });
}

/**
 * 查询 niri 当前聚焦窗口。
 * @param {object} [options]
 * @returns {Promise<{ ok: true, window: { processName: string, title: string, id?: number, pid?: number } | null } | { ok: false, error: string, window: null }>}
 */
async function queryFocusedWindow(options) {
  const res = await sendNiriRequest('FocusedWindow', options);
  if (!res.ok) {
    return { ok: false, error: res.error, window: null };
  }
  const fw = isPlainObject(res.value) ? res.value.FocusedWindow : null;
  if (!isPlainObject(fw)) {
    return { ok: true, window: null };
  }
  return {
    ok: true,
    window: {
      processName: typeof fw.app_id === 'string' ? fw.app_id.trim() : '',
      title: typeof fw.title === 'string' ? fw.title.trim() : '',
      id: typeof fw.id === 'number' ? fw.id : undefined,
      pid: typeof fw.pid === 'number' ? fw.pid : undefined,
    },
  };
}

function isCompletePngBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < PNG_SIGNATURE.length + PNG_IEND_TRAILER.length) {
    return false;
  }
  if (!buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return false;
  }
  return buf.lastIndexOf(PNG_IEND_TRAILER) !== -1;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {
    // ignore
  }
}

/**
 * 通过 niri ScreenshotScreen 抓取当前聚焦屏幕为 PNG Buffer（用完立即删除临时文件）。
 * @param {{ socketPath?: string, env?: object, timeoutMs?: number, fileWaitMs?: number, tempDir?: string, connect?: Function }} [options]
 * @returns {Promise<{ ok: true, buffer: Buffer } | { ok: false, error: string }>}
 */
async function captureScreenViaNiri(options) {
  const opts = isPlainObject(options) ? options : {};
  const tempDir =
    typeof opts.tempDir === 'string' && opts.tempDir.trim() ? opts.tempDir.trim() : os.tmpdir();
  const fileWaitMs =
    typeof opts.fileWaitMs === 'number' && Number.isFinite(opts.fileWaitMs) && opts.fileWaitMs > 0
      ? Math.round(opts.fileWaitMs)
      : DEFAULT_FILE_WAIT_MS;
  const filename = `kiminet-niri-shot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
  const outPath = path.join(tempDir, filename);

  try {
    const res = await sendNiriRequest(
      {
        Action: {
          ScreenshotScreen: {
            write_to_disk: true,
            show_pointer: false,
            path: outPath,
          },
        },
      },
      opts
    );
    if (!res.ok) {
      return { ok: false, error: res.error };
    }

    const deadline = Date.now() + fileWaitMs;
    while (Date.now() <= deadline) {
      try {
        if (fs.existsSync(outPath)) {
          const stat = fs.statSync(outPath);
          if (stat && stat.size > 24) {
            const buf = fs.readFileSync(outPath);
            if (isCompletePngBuffer(buf)) {
              return { ok: true, buffer: buf };
            }
          }
        }
      } catch (_) {
        // 文件仍在落盘中，稍后重试
      }
      await delay(FILE_POLL_INTERVAL_MS);
    }

    return { ok: false, error: 'niri-screenshot-file-timeout' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'niri-capture-failed' };
  } finally {
    safeUnlink(outPath);
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_FILE_WAIT_MS,
  PNG_SIGNATURE,
  getNiriSocketPath,
  isNiriSession,
  sendNiriRequest,
  queryFocusedWindow,
  captureScreenViaNiri,
  isCompletePngBuffer,
};
