'use strict';

/** 单元测试临时目录工具：全部落在 test/artifacts/e2e/unit-tmp 下，测试结束自动清理。 */
const fs = require('node:fs');
const path = require('node:path');

const TMP_ROOT = path.resolve(__dirname, '..', 'artifacts', 'e2e', 'unit-tmp');

function ensureRoot() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
}

/** 创建临时目录；传入 node:test 的 t 时自动在测试结束后删除。 */
function tmpDir(t, prefix = 'case-') {
  ensureRoot();
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, prefix));
  if (t && typeof t.after === 'function') {
    t.after(() => rmrf(dir));
  }
  return dir;
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    // 清理失败不掩盖测试结果
  }
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function readJSON(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = { TMP_ROOT, tmpDir, rmrf, writeFile, readJSON };
