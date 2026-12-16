'use strict';

/* 单元测试：src/shared/ipc.js 通道常量与契约 §4 一致 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { CHANNELS } = require(path.resolve(__dirname, '../../src/shared/ipc.js'));

test('CHANNELS 通道名与契约 §4 完全一致且冻结', () => {
  assert.deepEqual(
    { ...CHANNELS },
    {
      bootstrap: 'pet:bootstrap',
      setIgnoreMouse: 'pet:set-ignore-mouse',
      dragBegin: 'pet:drag-begin',
      dragEnd: 'pet:drag-end',
      reportState: 'pet:report-state',
      reloadSkins: 'pet:reload-skins',
      quit: 'pet:quit',
      setState: 'pet:set-state',
      ping: 'pet:ping',
      getUserSettings: 'pet:get-user-settings',
      updateUserSettings: 'pet:update-user-settings',
      sendChat: 'pet:send-chat',
      focusWindow: 'pet:focus-window',
      petHover: 'pet:pet-hover',
      toggleChatWindow: 'pet:toggle-chat-window',
      openSettings: 'pet:open-settings',
    }
  );
  assert.ok(Object.isFrozen(CHANNELS));
});

test('preload 内联通道名与 CHANNELS 一致（源码静态对齐检查）', () => {
  const fs = require('node:fs');
  const preloadPath = path.resolve(__dirname, '../../src/preload/preload.js');
  if (!fs.existsSync(preloadPath)) {
    // 预加载脚本尚未产出时跳过（shell 并行开发中）
    return;
  }
  const src = fs.readFileSync(preloadPath, 'utf8');
  for (const [key, ch] of Object.entries(CHANNELS)) {
    assert.ok(src.includes(`'${ch}'`) || src.includes(`"${ch}"`), `preload 缺少通道 ${key}=${ch}`);
  }
});
