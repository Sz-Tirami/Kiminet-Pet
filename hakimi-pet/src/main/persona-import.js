'use strict';

/**
 * Hakimi 桌宠 · 人设文件导入解析器（Task 5.1 独立入口，内部复用 persona-store.js）。
 * 支持 .txt / .md / .json（SillyTavern v1/v2 角色卡与通用 persona/userPersona/text/content/prompt 字段）。
 */
const { parsePersonaFile, parsePersonaImport } = require('./persona-store.js');

module.exports = {
  parsePersonaFile,
  parsePersonaImport: parsePersonaImport || parsePersonaFile,
  parsePersonaText: parsePersonaFile,
};
