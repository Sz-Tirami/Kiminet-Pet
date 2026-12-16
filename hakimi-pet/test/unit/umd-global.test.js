'use strict';

/* 单元测试：shared 模块的 UMD 浏览器分支（window.HakimiShared）契约 §9 加载顺序依赖 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../..');
const sharedDir = path.join(root, 'src/shared');

function loadInBrowserLikeGlobal(file) {
  const code = fs.readFileSync(path.join(sharedDir, file), 'utf8');
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: file });
  return sandbox;
}

test('states.js 浏览器分支挂载 window.HakimiShared.states', () => {
  const g = loadInBrowserLikeGlobal('states.js');
  assert.ok(g.HakimiShared && g.HakimiShared.states, '缺少 window.HakimiShared.states');
  assert.equal(g.HakimiShared.states.normalizeState('bogus'), 'idle');
  assert.equal(g.HakimiShared.states.PET_STATES.length, 6);
});

test('interaction-logic.js 浏览器分支挂载 window.HakimiShared.interaction', () => {
  const g = loadInBrowserLikeGlobal('interaction-logic.js');
  assert.ok(g.HakimiShared && g.HakimiShared.interaction, '缺少 window.HakimiShared.interaction');
  assert.equal(g.HakimiShared.interaction.exceedsDragThreshold(0, 0, 0, 5, 4), true);
  assert.equal(g.HakimiShared.interaction.computeDesiredIgnore({ interactive: false, dragging: false }), true);
});

test('geometry.js / skin-resolver.js 浏览器分支均可加载不抛错', () => {
  const g = loadInBrowserLikeGlobal('geometry.js');
  const g2 = loadInBrowserLikeGlobal('skin-resolver.js');
  assert.ok(g.HakimiShared && g.HakimiShared.geometry);
  assert.ok(g2.HakimiShared && g2.HakimiShared.skinResolver);
});

test('同一页面按顺序加载多个 shared 脚本时互不覆盖', () => {
  const code = ['states.js', 'interaction-logic.js', 'geometry.js', 'skin-resolver.js']
    .map((f) => fs.readFileSync(path.join(sharedDir, f), 'utf8'))
    .join('\n;\n');
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const s = sandbox.HakimiShared;
  assert.ok(s.states && s.interaction && s.geometry && s.skinResolver);
  assert.equal(s.states.PET_STATES.length, 6);
  assert.equal(typeof s.geometry.ensureWindowVisible, 'function');
  assert.equal(typeof s.skinResolver.resolveSkinEntries, 'function');
});
