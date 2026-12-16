'use strict';

/**
 * Linux / NixOS / niri 适配单元测试
 * 覆盖：niri Unix Socket IPC、window-probe niri 后端、screen-capture Linux 不隐身与 niri 截屏、
 *       study-folder POSIX 系统目录拦截、Wayland 托盘穿透模式切换。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const niriIpc = require('../../src/main/niri-ipc.js');
const { createWindowProbe } = require('../../src/main/window-probe.js');
const { createScreenCapture } = require('../../src/main/screen-capture.js');
const { validateFolderPath } = require('../../src/main/study-folder.js');
const { createTrayManager, MENU_LABELS } = require('../../src/main/tray-manager.js');
const { createPetControls } = require('../../src/main/pet-controls.js');

function createFakePngBuffer() {
  // 最小完整 PNG（含标准签名 + IEND 尾块，供 niri-ipc 完整性校验与 mock 解码使用）
  return Buffer.concat([
    niriIpc.PNG_SIGNATURE,
    Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
    Buffer.alloc(17, 0),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
  ]);
}

function startMockNiriServer(handler) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiminet-niri-sock-'));
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\kiminet-niri-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
      : path.join(dir, 'niri.sock');
  const server = net.createServer((conn) => {
    let acc = '';
    conn.on('data', (chunk) => {
      acc += chunk.toString('utf8');
      const idx = acc.indexOf('\n');
      if (idx === -1) return;
      const line = acc.slice(0, idx).trim();
      let req = null;
      try {
        req = JSON.parse(line);
      } catch (_) {
        req = line;
      }
      Promise.resolve(handler(req, conn))
        .then((reply) => {
          if (reply !== undefined) {
            conn.end(`${JSON.stringify(reply)}\n`);
          }
        })
        .catch(() => {
          conn.end(`${JSON.stringify({ Err: 'mock-handler-failed' })}\n`);
        });
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(socketPath, () => {
      resolve({
        dir,
        socketPath,
        close: () =>
          new Promise((res) => {
            server.close(() => {
              fs.rmSync(dir, { recursive: true, force: true });
              res();
            });
          }),
      });
    });
  });
}

test('niri-ipc：isNiriSession 判断平台与 $NIRI_SOCKET', () => {
  assert.equal(niriIpc.isNiriSession({ platform: 'linux', env: { NIRI_SOCKET: '/run/user/1000/niri.sock' } }), true);
  assert.equal(niriIpc.isNiriSession({ platform: 'linux', env: {} }), false);
  assert.equal(niriIpc.isNiriSession({ platform: 'win32', env: { NIRI_SOCKET: '/tmp/niri.sock' } }), false);
});

test('niri-ipc：真实 Unix Socket 查询 FocusedWindow、处理 Err 与超时', async () => {
  let mode = 'ok';
  const srv = await startMockNiriServer(async (req) => {
    if (mode === 'hang') return undefined;
    if (mode === 'err') return { Err: 'permission denied' };
    assert.equal(req, 'FocusedWindow');
    return {
      Ok: {
        FocusedWindow: {
          id: 42,
          title: '哔哩哔哩 - Mozilla Firefox',
          app_id: 'firefox',
          pid: 1234,
        },
      },
    };
  });

  try {
    const res = await niriIpc.queryFocusedWindow({ socketPath: srv.socketPath });
    assert.equal(res.ok, true);
    assert.deepEqual(res.window, {
      processName: 'firefox',
      title: '哔哩哔哩 - Mozilla Firefox',
      id: 42,
      pid: 1234,
    });

    mode = 'err';
    const errRes = await niriIpc.queryFocusedWindow({ socketPath: srv.socketPath });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.error, 'permission denied');

    mode = 'hang';
    const timeoutRes = await niriIpc.sendNiriRequest('FocusedWindow', {
      socketPath: srv.socketPath,
      timeoutMs: 60,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.error, 'niri-timeout');
  } finally {
    await srv.close();
  }
});

test('niri-ipc：ScreenshotScreen 抓屏返回完整 PNG Buffer 并自动清理临时文件', async () => {
  const shotTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiminet-niri-shotdir-'));
  const fakePng = createFakePngBuffer();
  let capturedPath = '';

  const srv = await startMockNiriServer(async (req) => {
    const ss = req && req.Action && req.Action.ScreenshotScreen;
    assert.ok(ss && ss.write_to_disk === true && ss.show_pointer === false);
    capturedPath = ss.path;
    fs.writeFileSync(capturedPath, fakePng);
    return { Ok: 'Handled' };
  });

  try {
    const res = await niriIpc.captureScreenViaNiri({
      socketPath: srv.socketPath,
      tempDir: shotTempDir,
      fileWaitMs: 500,
    });
    assert.equal(res.ok, true);
    assert.equal(Buffer.compare(res.buffer, fakePng), 0);
    assert.ok(capturedPath && !fs.existsSync(capturedPath), '临时 PNG 文件应在读取后立即删除');
  } finally {
    await srv.close();
    fs.rmSync(shotTempDir, { recursive: true, force: true });
  }
});

test('window-probe：niri 后端读取前台窗口、过滤桌宠自身 kiminet-pet 且零 child_process', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'window-probe.js'), 'utf8');
  assert.ok(!/child_process|spawn\s*\(/.test(src));

  const samples = [];
  let turn = 0;
  const probe = createWindowProbe({
    platform: 'linux',
    env: { NIRI_SOCKET: '/tmp/mock.sock' },
    queryFocusedWindow: async () => {
      turn += 1;
      if (turn === 1) {
        return { ok: true, window: { processName: 'kiminet-pet', title: 'Kiminet Pet' } };
      }
      return { ok: true, window: { processName: 'chromium', title: '原神 - Web' } };
    },
    onSample: (s) => samples.push(s),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });

  probe.start();
  await new Promise((r) => setImmediate(r));
  await probe.pollOnce();
  probe.stop();

  assert.equal(samples.length, 2);
  assert.equal(samples[0].processName, '');
  assert.equal(samples[0].title, '');
  assert.equal(samples[1].processName, 'chromium');
  assert.equal(samples[1].title, '原神 - Web');
});

test('screen-capture：Linux hideBeforeCapture=false 不调用 setOpacity；niri 截屏成功与失败回退', async () => {
  const events = [];
  const fakeWin = {
    isDestroyed: () => false,
    setOpacity: (v) => events.push(`opacity:${v}`),
  };
  const fakeElectron = {
    nativeImage: {
      createFromBuffer: (buf) => ({
        isEmpty: () => !buf || buf.length === 0,
        getSize: () => ({ width: 1920, height: 1080 }),
        resize: ({ width, height }) => ({
          getSize: () => ({ width, height }),
          toJPEG: () => Buffer.from('jpeg-niri'),
        }),
        toJPEG: () => Buffer.from('jpeg-niri'),
      }),
    },
  };

  const cap = createScreenCapture({
    electron: fakeElectron,
    window: fakeWin,
    hideBeforeCapture: false,
    niriCapture: async () => {
      events.push('niriCapture');
      return { ok: true, buffer: createFakePngBuffer() };
    },
  });

  const res = await cap.capture();
  assert.equal(res.ok, true);
  assert.equal(res.width, 1280);
  assert.equal(res.height, 720);
  assert.deepEqual(events, ['niriCapture'], 'Linux 下不应调用 setOpacity(0)/setOpacity(1)');

  // niri 失败时回退到 desktopCapturer
  const fallbackCap = createScreenCapture({
    electron: fakeElectron,
    window: fakeWin,
    hideBeforeCapture: false,
    niriCapture: async () => ({ ok: false, error: 'niri-down' }),
    screen: {
      getPrimaryDisplay: () => ({ id: 1, size: { width: 800, height: 600 }, scaleFactor: 1 }),
    },
  });
  const failRes = await fallbackCap.capture();
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'capturer-unavailable');
});

test('study-folder：拦截 POSIX 系统目录（/etc /usr /nix /var /proc），放行临时测试目录', () => {
  for (const sysPath of ['/', '/etc', '/usr/bin', '/nix/store', '/var/log', '/proc']) {
    const r = validateFolderPath(sysPath);
    assert.equal(r.ok, false, `应拒绝系统路径 ${sysPath}`);
    assert.ok(r.error === 'drive-root' || r.error === 'system-directory');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiminet-study-ok-'));
  try {
    const okRes = validateFolderPath(tmpDir);
    assert.equal(okRes.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tray-manager & pet-controls：enableClickThroughToggle 开启时提供鼠标穿透开关并可切换', () => {
  let clickThroughState = false;
  const calls = [];
  const fakeWm = {
    isPetVisible: () => true,
    getCurrentState: () => 'idle',
    isClickThrough: () => clickThroughState,
    setClickThrough: (next) => {
      clickThroughState = !!next;
      calls.push(clickThroughState);
      return { ok: true, clickThrough: clickThroughState };
    },
  };
  const fakeStore = {
    getSettings: () => ({ window: { alwaysOnTop: true } }),
    getUserSettings: () => ({ alwaysOnTop: true, studyMode: false }),
  };

  const controls = createPetControls({ settingsStore: fakeStore, windowManager: fakeWm });
  const tm = createTrayManager({
    settingsStore: fakeStore,
    petControls: controls,
    enableClickThroughToggle: true,
  });

  const tpl = tm.getMenuTemplate();
  const item = tpl.find((x) => x && x.label === MENU_LABELS.clickThrough);
  assert.ok(item, 'Linux Wayland 托盘应包含鼠标穿透模式菜单项');
  assert.equal(item.type, 'checkbox');
  assert.equal(item.checked, false);

  item.click({ checked: true });
  assert.deepEqual(calls, [true]);
  assert.equal(controls.isClickThrough(), true);
});
