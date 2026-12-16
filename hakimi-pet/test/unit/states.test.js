'use strict';

/* 单元测试：src/shared/states.js（契约 §5 states.js） */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const states = require(path.resolve(__dirname, '../../src/shared/states.js'));

test('PET_STATES 恰好为 6 态且顺序/冻结符合契约', () => {
  assert.deepEqual([...states.PET_STATES], ['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']);
  assert.equal(states.PET_STATES.length, 6);
  assert.ok(Object.isFrozen(states.PET_STATES));
  assert.equal(states.DEFAULT_STATE, 'idle');
});

test('STATE_LABELS / STATE_DESCRIPTIONS 覆盖全部 6 态且中文标签正确', () => {
  const expected = {
    idle: '待机',
    chatting: '思考回话',
    focus: '监督专注',
    praise: '开心夸夸',
    hiss: '炸毛哈气',
    remind: '闹钟提醒',
  };
  assert.deepEqual({ ...states.STATE_LABELS }, expected);
  for (const s of states.PET_STATES) {
    assert.equal(typeof states.STATE_DESCRIPTIONS[s], 'string');
    assert.ok(states.STATE_DESCRIPTIONS[s].length > 0, `缺少 ${s} 的描述`);
  }
  assert.ok(Object.isFrozen(states.STATE_LABELS));
});

test('isValidState：6 态为真，其它/非字符串为假', () => {
  for (const s of states.PET_STATES) assert.equal(states.isValidState(s), true, s);
  for (const bad of ['', 'IDLE', 'Idle', 'idle ', ' idle', 'happy', 'unknown', null, undefined, 0, 1, true, false, {}, [], ['idle'], NaN]) {
    assert.equal(states.isValidState(bad), false, `应判非法: ${String(bad)}`);
  }
});

test('normalizeState：合法值原样返回（不做大小写宽容，契约只认小写 6 态）', () => {
  for (const s of states.PET_STATES) assert.equal(states.normalizeState(s), s);
});

test('normalizeState：非法值回落到 fallback，fallback 也非法时回落 idle', () => {
  assert.equal(states.normalizeState('bogus'), 'idle');
  assert.equal(states.normalizeState(null), 'idle');
  assert.equal(states.normalizeState(undefined), 'idle');
  assert.equal(states.normalizeState(123), 'idle');
  assert.equal(states.normalizeState({}), 'idle');
  assert.equal(states.normalizeState(''), 'idle');
  assert.equal(states.normalizeState('IDLE'), 'idle');
  // 合法 fallback
  assert.equal(states.normalizeState('bogus', 'focus'), 'focus');
  assert.equal(states.normalizeState(undefined, 'remind'), 'remind');
  // 非法 fallback
  assert.equal(states.normalizeState('bogus', 'nope'), 'idle');
  assert.equal(states.normalizeState(null, null), 'idle');
  // 合法 value 优先于 fallback
  assert.equal(states.normalizeState('hiss', 'focus'), 'hiss');
});

test('stateLabel：合法态返回中文标签，非法态回落 idle 标签', () => {
  assert.equal(states.stateLabel('praise'), '开心夸夸');
  assert.equal(states.stateLabel('bogus'), '待机');
  assert.equal(states.stateLabel(undefined), '待机');
});
