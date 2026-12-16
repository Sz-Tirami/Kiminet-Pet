/* Hakimi 桌宠 · 六态常量（UMD：Node require 与渲染层 <script> 共用） */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HakimiShared = root.HakimiShared || {};
    root.HakimiShared.states = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var PET_STATES = Object.freeze(['idle', 'chatting', 'focus', 'praise', 'hiss', 'remind']);
  var DEFAULT_STATE = 'idle';

  var STATE_LABELS = Object.freeze({
    idle: '待机',
    chatting: '思考回话',
    focus: '监督专注',
    praise: '开心夸夸',
    hiss: '炸毛哈气',
    remind: '闹钟提醒',
  });

  var STATE_DESCRIPTIONS = Object.freeze({
    idle: '安静待机，轻轻呼吸，偶尔眨眨眼。',
    chatting: '托腮思考、准备回话的状态。',
    focus: '认真监督你专注做事的状态。',
    praise: '被夸奖后开心到冒星星的状态。',
    hiss: '被惹毛、炸毛哈气的警戒状态。',
    remind: '闹钟响起、提醒你该做事的 ringing 状态。',
  });

  function isValidState(value) {
    return typeof value === 'string' && PET_STATES.indexOf(value) !== -1;
  }

  function normalizeState(value, fallback) {
    if (isValidState(value)) return value;
    if (isValidState(fallback)) return fallback;
    return DEFAULT_STATE;
  }

  function stateLabel(value) {
    var state = normalizeState(value);
    return STATE_LABELS[state];
  }

  return {
    PET_STATES: PET_STATES,
    DEFAULT_STATE: DEFAULT_STATE,
    STATE_LABELS: STATE_LABELS,
    STATE_DESCRIPTIONS: STATE_DESCRIPTIONS,
    isValidState: isValidState,
    normalizeState: normalizeState,
    stateLabel: stateLabel,
  };
});
