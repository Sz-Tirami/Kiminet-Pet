'use strict';

/**
 * OS 级点击穿透测试的「背景目标窗口」（仅测试用，不进入产品运行路径）。
 * 在桌宠窗口下方放一个置顶的普通窗口，监听其内部的 mousedown；由 os-level.js 读取 stdout：
 *   TARGET_READY
 *   TARGET_CLICK x,y
 * 用法：electron test/e2e/os-target.cjs
 */

const { app, BrowserWindow } = require('electron');

const WIDTH = 700;
const HEIGHT = 650;
const POS_X = 1000;
const POS_Y = 350;

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>HakimiE2E-Target</title>
<style>
  html,body{margin:0;width:100%;height:100%;background:#0b3b5a;color:#dff;font-family:Segoe UI,Arial,sans-serif;overflow:hidden}
  #hint{padding:14px 18px;font-size:16px;opacity:.9}
  #count{font-size:44px;font-weight:700;padding:0 18px;color:#7ef}
</style></head>
<body>
  <div id="hint">Hakimi OS-level click-through target window. Clicks here are logged to stdout.</div>
  <div id="count">0</div>
  <script>
    window.__clicks = [];
    window.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      window.__clicks.push(Math.round(e.clientX) + ',' + Math.round(e.clientY));
      document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1);
    }, true);
  </script>
</body></html>`;

app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    x: POS_X,
    y: POS_Y,
    width: WIDTH,
    height: HEIGHT,
    title: 'HakimiE2E-Target',
    // 目标窗口必须保持在其他应用（如 DSH 窗口）之上，否则用户点击其他窗口后穿透点击会落到它们身上；
    // 先显示目标窗口并置顶，随后启动的桌宠（后创建 + alwaysOnTop 'screen-saver'）会压在它之上。
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  win.show();
  win.focus();
  win.setAlwaysOnTop(true, 'floating');
  // 定期取回渲染层 click 缓冲；使用 poll 读取而非依赖控制台消息
  let busy = false;
  setInterval(async () => {
    if (busy || win.isDestroyed()) return;
    busy = true;
    try {
      const list = await win.webContents.executeJavaScript('(window.__clicks || []).splice(0, 50)');
      for (const item of list || []) console.log(`TARGET_CLICK ${item}`);
    } catch (err) {
      // ignore
    } finally {
      busy = false;
    }
  }, 80);
  console.log('TARGET_READY');
});

process.on('SIGTERM', () => {
  try {
    app.exit(0);
  } catch (err) {
    process.exit(0);
  }
});
