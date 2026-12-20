'use strict';

/**
 * 零外部依赖的 JavaScript 词法作用域未定义标识符静态扫描器（no-undef 门禁）
 *
 * 采用两遍扫描（Two-Pass Lexical Scope Tree）：
 *  - Pass 1：完整词法切分（支持注释、字符串、嵌套模板字符串 `${...}`、正则表达式字面量），
 *    构建块级/函数级作用域树，将 `var`/`function` 提升至最近函数或全局作用域，
 *    将 `let`/`const`/`class`/函数参数/箭头函数参数/`catch(e)`/`for(let x...)`/解构绑定注册到对应词法作用域，
 *    并记录所有真实值引用（自动排除 `obj.prop`、`obj?.prop`、对象字面量属性键、类方法名、标签语句）。
 *  - Pass 2：对每个引用沿 `scope -> parent -> ... -> globals` 向上查找；未命中即判定为未定义变量（潜在 ReferenceError）。
 */

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null',
  'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'yield', 'await', 'of', 'else', 'do',
]);

const REGEX_PRECEDING_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '~', '^', '<', '>',
  '==', '===', '!=', '!==', '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '=>', '...',
]);

const ECMASCRIPT_GLOBALS = new Set([
  'Array', 'ArrayBuffer', 'Atomics', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'Boolean',
  'DataView', 'Date', 'Error', 'EvalError', 'FinalizationRegistry', 'Float32Array', 'Float64Array',
  'Function', 'Infinity', 'Int8Array', 'Int16Array', 'Int32Array', 'Intl', 'JSON', 'Map', 'Math',
  'NaN', 'Number', 'Object', 'Promise', 'Proxy', 'RangeError', 'ReferenceError', 'Reflect', 'RegExp',
  'Set', 'SharedArrayBuffer', 'String', 'Symbol', 'SyntaxError', 'TypeError', 'URIError',
  'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'WeakMap', 'WeakRef', 'WeakSet',
  ' AggregateError', 'AggregateError', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent',
  'escape', 'unescape', 'eval', 'globalThis', 'isFinite', 'isNaN', 'parseFloat', 'parseInt',
  'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'structuredClone', 'atob', 'btoa', 'AbortController', 'AbortSignal', 'TextEncoder', 'TextDecoder',
  'URL', 'URLSearchParams', 'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'fetch',
  'Event', 'EventTarget', 'CustomEvent', 'performance', 'crypto',
]);

const NODE_GLOBALS = new Set([
  ...ECMASCRIPT_GLOBALS,
  'Buffer', 'process', 'global', '__dirname', '__filename', 'module', 'exports', 'require',
  'setImmediate', 'clearImmediate',
]);

const BROWSER_GLOBALS = new Set([
  ...ECMASCRIPT_GLOBALS,
  'window', 'self', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'screen', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight',
  'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'matchMedia',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'DOMParser', 'XMLSerializer',
  'Image', 'Audio', 'AudioContext', 'webkitAudioContext', 'HTMLElement', 'Element', 'Node',
  'FileReader', 'ClipboardItem', 'alert', 'confirm', 'prompt',
  // UMD CommonJS 兼容分支中可能出现的 typeof module / module.exports / global
  'module', 'exports', 'define',
]);

function isIdentStart(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;
}

function isIdentPart(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function canStartRegex(prevTok) {
  if (!prevTok) return true;
  if (prevTok.type === 'punct') return REGEX_PRECEDING_PUNCTS.has(prevTok.value);
  if (prevTok.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prevTok.value);
  return false;
}

function tokenize(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const templateBraceStack = [];

  const push = (type, value, idx, ln, col) => {
    const tok = { type, value, index: idx, line: ln, col };
    tokens.push(tok);
    return tok;
  };

  function advanceChar() {
    if (source[i] === '\n') {
      i += 1;
      line += 1;
      lineStart = i;
    } else {
      i += 1;
    }
  }

  function readTemplateTail(startIdx, startLine, startCol) {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        advanceChar();
        if (i < len) advanceChar();
        continue;
      }
      if (ch === '`') {
        advanceChar();
        push('template', '`', startIdx, startLine, startCol);
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        push('template_expr_start', '${', startIdx, startLine, startCol);
        templateBraceStack.push(0);
        return;
      }
      advanceChar();
    }
  }

  while (i < len) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\ufeff') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      i += 1;
      line += 1;
      lineStart = i;
      continue;
    }
    // Shebang
    if (i === 0 && ch === '#' && source[1] === '!') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        advanceChar();
      }
      if (i < len) i += 2;
      continue;
    }

    const startIdx = i;
    const startLine = line;
    const startCol = i - lineStart + 1;

    // Template continuation `}` closing `${...}`
    if (ch === '}' && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0) {
      templateBraceStack.pop();
      i += 1;
      push('template_expr_end', '}', startIdx, startLine, startCol);
      readTemplateTail(i, line, i - lineStart + 1);
      continue;
    }

    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      i += 1;
      push('punct', '{', startIdx, startLine, startCol);
      continue;
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] -= 1;
      i += 1;
      push('punct', '}', startIdx, startLine, startCol);
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      advanceChar();
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          advanceChar();
          if (i < len) advanceChar();
        } else {
          advanceChar();
        }
      }
      if (i < len) advanceChar();
      push('string', quote, startIdx, startLine, startCol);
      continue;
    }

    // Template literal start
    if (ch === '`') {
      advanceChar();
      readTemplateTail(startIdx, startLine, startCol);
      continue;
    }

    // Regex literal
    const prevTok = tokens.length ? tokens[tokens.length - 1] : null;
    if (ch === '/' && canStartRegex(prevTok)) {
      advanceChar();
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          advanceChar();
          if (i < len) advanceChar();
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          advanceChar();
          while (i < len && isIdentPart(source[i])) i += 1;
          break;
        } else if (c === '\n') {
          break;
        }
        advanceChar();
      }
      push('regex', '/re/', startIdx, startLine, startCol);
      continue;
    }

    // Numbers
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      while (i < len && /[0-9a-fA-FxXoObBeE._]/.test(source[i])) i += 1;
      push('number', source.slice(startIdx, i), startIdx, startLine, startCol);
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      push('ident', source.slice(startIdx, i), startIdx, startLine, startCol);
      continue;
    }

    // Multi-char punctuators
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    if (three === '===' || three === '!==' || three === '...' || three === '>>>' || three === '**=' || three === '&&=' || three === '||=' || three === '??=') {
      i += 3;
      push('punct', three, startIdx, startLine, startCol);
      continue;
    }
    if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '=>' ||
      two === '&&' || two === '||' || two === '??' || two === '?.' || two === '++' ||
      two === '--' || two === '+=' || two === '-=' || two === '*=' || two === '/=' ||
      two === '%=' || two === '**' || two === '<<' || two === '>>'
    ) {
      i += 2;
      push('punct', two, startIdx, startLine, startCol);
      continue;
    }

    i += 1;
    push('punct', ch, startIdx, startLine, startCol);
  }

  return tokens;
}

function findMatchingIndex(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openVal) depth += 1;
    else if (t.type === 'punct' && t.value === closeVal) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 从解构或参数模式 tokens[start..end]（不含外层括号）中提取绑定的变量名列表，
 * 并把默认值表达式 `= expr` 中的范围跳过绑定提取（留给正常表达式扫描识别引用）。
 */
function collectPatternBindings(tokens, start, end, outBindings, bindingTokenIndices) {
  let i = start;
  while (i <= end) {
    const t = tokens[i];
    if (!t) break;

    // 跳过默认值表达式 `= <defaultExpr>` 直到当前层的 `,`
    if (t.type === 'punct' && t.value === '=') {
      let depthParen = 0;
      let depthBracket = 0;
      let depthBrace = 0;
      i += 1;
      while (i <= end) {
        const cur = tokens[i];
        if (cur.type === 'punct') {
          if (cur.value === '(') depthParen += 1;
          else if (cur.value === ')') depthParen -= 1;
          else if (cur.value === '[') depthBracket += 1;
          else if (cur.value === ']') depthBracket -= 1;
          else if (cur.value === '{') depthBrace += 1;
          else if (cur.value === '}') depthBrace -= 1;
          else if (cur.value === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
            break;
          }
        }
        i += 1;
      }
      i += 1;
      continue;
    }

    // 对象解构 `{ key: target }`：若 ident 后紧跟 `:`，则 `key` 是属性名而非绑定名，跳过 `key:`
    if (t.type === 'ident' && !KEYWORDS.has(t.value)) {
      const next = tokens[i + 1];
      if (next && next.type === 'punct' && next.value === ':') {
        bindingTokenIndices.add(i); // 标记为属性键，不作未定义引用
        i += 2;
        continue;
      }
      outBindings.push(t.value);
      bindingTokenIndices.add(i);
      i += 1;
      continue;
    }

    // 计算属性名 `{ [expr]: target }`：跳过 `[expr]:`
    if (t.type === 'punct' && t.value === '[') {
      const closeBracket = findMatchingIndex(tokens, i, '[', ']');
      if (closeBracket !== -1 && tokens[closeBracket + 1] && tokens[closeBracket + 1].value === ':') {
        i = closeBracket + 2;
        continue;
      }
    }

    i += 1;
  }
}

/**
 * 扫描单个 JS 源码文件的未定义标识符。
 * @param {string} source
 * @param {{ env?: 'node'|'browser', extraGlobals?: string[] }} [options]
 * @returns {Array<{ name: string, line: number, col: number }>}
 */
function checkNoUndef(source, options = {}) {
  const baseGlobals = options.env === 'browser' ? BROWSER_GLOBALS : NODE_GLOBALS;
  const globals = new Set([...baseGlobals, ...(options.extraGlobals || [])]);
  const tokens = tokenize(source);

  const rootScope = { type: 'program', parent: null, vars: new Set(['arguments']), hoistTarget: true };
  let currentScope = rootScope;

  function pushScope(type, hoistTarget, initialVars) {
    const s = {
      type,
      parent: currentScope,
      vars: new Set(initialVars || []),
      hoistTarget: !!hoistTarget,
    };
    currentScope = s;
    return s;
  }

  function popScope() {
    if (currentScope.parent) currentScope = currentScope.parent;
  }

  function addHoistedVar(name) {
    let s = currentScope;
    while (s && !s.hoistTarget) s = s.parent;
    (s || rootScope).vars.add(name);
  }

  function addLexicalVar(name) {
    currentScope.vars.add(name);
  }

  const bindingTokenIndices = new Set();
  const skipRefIndices = new Set();
  const scopeByBraceIndex = new Map(); // exact `{` token index -> { type, hoistTarget, vars }
  const braceCloseActions = []; // stack matching `{` -> `'pop'` | `'noop'`
  const ternaryStack = [];
  const refs = [];

  let ternaryDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;

    // 进入括号/方括号时保存并清零 ternaryDepth，确保 `cond ? { a: 1 } : { b: 2 }` 内部的对象字面量冒号不被误当三元冒号
    if (t.type === 'punct' && (t.value === '(' || t.value === '[')) {
      ternaryStack.push(ternaryDepth);
      ternaryDepth = 0;
    } else if (t.type === 'punct' && (t.value === ')' || t.value === ']')) {
      ternaryDepth = ternaryStack.length ? ternaryStack.pop() : 0;
    }

    // 追踪三元运算符 `? ... :`
    if (t.type === 'punct' && t.value === '?') {
      ternaryDepth += 1;
      continue;
    }
    if (t.type === 'punct' && t.value === ':' && ternaryDepth > 0) {
      ternaryDepth -= 1;
      continue;
    }

    // 处理 `{` / `}`
    if (t.type === 'punct' && t.value === '{') {
      ternaryStack.push(ternaryDepth);
      ternaryDepth = 0;
      const spec = scopeByBraceIndex.get(i);
      if (spec) {
        scopeByBraceIndex.delete(i);
        const initVars = spec.hoistTarget ? ['arguments', ...spec.vars] : spec.vars;
        pushScope(spec.type || 'block', spec.hoistTarget, initVars);
        braceCloseActions.push('pop');
      } else {
        pushScope('block', false, []);
        braceCloseActions.push('pop');
      }
      continue;
    }
    if (t.type === 'punct' && t.value === '}') {
      ternaryDepth = ternaryStack.length ? ternaryStack.pop() : 0;
      const act = braceCloseActions.pop();
      if (act === 'pop') popScope();
      continue;
    }

    // 1. function 声明或函数表达式：`function [*] [name] ( params ) {`
    if (t.type === 'ident' && t.value === 'function' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      let cursor = i + 1;
      if (tokens[cursor] && tokens[cursor].type === 'punct' && tokens[cursor].value === '*') cursor += 1;
      let fnName = null;
      if (tokens[cursor] && tokens[cursor].type === 'ident' && !KEYWORDS.has(tokens[cursor].value)) {
        fnName = tokens[cursor].value;
        bindingTokenIndices.add(cursor);
        const effectivePrev = prev && prev.type === 'ident' && prev.value === 'async' && i >= 2 ? tokens[i - 2] : prev;
        const isExpr =
          effectivePrev &&
          ((effectivePrev.type === 'punct' && ![';', '{', '}'].includes(effectivePrev.value)) ||
            (effectivePrev.type === 'ident' && ['return', 'throw', 'yield', 'await', 'case', 'typeof', 'void', 'new'].includes(effectivePrev.value)));
        if (!isExpr) addHoistedVar(fnName);
        cursor += 1;
      }
      if (tokens[cursor] && tokens[cursor].type === 'punct' && tokens[cursor].value === '(') {
        const closeParen = findMatchingIndex(tokens, cursor, '(', ')');
        if (closeParen !== -1 && tokens[closeParen + 1] && tokens[closeParen + 1].type === 'punct' && tokens[closeParen + 1].value === '{') {
          const params = fnName ? [fnName] : [];
          collectPatternBindings(tokens, cursor + 1, closeParen - 1, params, bindingTokenIndices);
          scopeByBraceIndex.set(closeParen + 1, { type: 'function', hoistTarget: true, vars: params });
        }
      }
      continue;
    }

    // 2. class 声明或表达式：`class [Name] [extends ...] {`
    if (t.type === 'ident' && t.value === 'class' && !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))) {
      if (next && next.type === 'ident' && !KEYWORDS.has(next.value)) {
        addLexicalVar(next.value);
        bindingTokenIndices.add(i + 1);
      }
      continue;
    }

    // 3. catch (err) {
    if (t.type === 'ident' && t.value === 'catch' && next && next.type === 'punct' && next.value === '(') {
      const closeParen = findMatchingIndex(tokens, i + 1, '(', ')');
      if (closeParen !== -1 && tokens[closeParen + 1] && tokens[closeParen + 1].type === 'punct' && tokens[closeParen + 1].value === '{') {
        const params = [];
        collectPatternBindings(tokens, i + 2, closeParen - 1, params, bindingTokenIndices);
        scopeByBraceIndex.set(closeParen + 1, { type: 'catch', hoistTarget: false, vars: params });
      }
      continue;
    }

    // 4. for (let/const/var ... of/in/; ...)：标记上下文关键字 `of` 并让循环头中的 let/const 对循环体可见
    if (t.type === 'ident' && t.value === 'for' && next && next.type === 'punct' && next.value === '(') {
      let openParenIdx = i + 1;
      if (tokens[i + 1] && tokens[i + 1].value === 'await' && tokens[i + 2] && tokens[i + 2].value === '(') {
        openParenIdx = i + 2;
      }
      const closeParen = findMatchingIndex(tokens, openParenIdx, '(', ')');
      if (closeParen !== -1) {
        const kw = tokens[openParenIdx + 1];
        let boundEnd = closeParen - 1;
        let dP = 0, dB = 0, dC = 0;
        for (let k = openParenIdx + 1; k < closeParen; k += 1) {
          const tk = tokens[k];
          if (tk.type === 'punct') {
            if (tk.value === '(') dP += 1;
            else if (tk.value === ')') dP -= 1;
            else if (tk.value === '[') dB += 1;
            else if (tk.value === ']') dB -= 1;
            else if (tk.value === '{') dC += 1;
            else if (tk.value === '}') dC -= 1;
            else if (tk.value === ';' && dP === 0 && dB === 0 && dC === 0) {
              if (boundEnd === closeParen - 1) boundEnd = k - 1;
              break;
            }
          } else if (tk.type === 'ident' && (tk.value === 'of' || tk.value === 'in') && dP === 0 && dB === 0 && dC === 0) {
            if (tk.value === 'of') skipRefIndices.add(k);
            boundEnd = k - 1;
            break;
          }
        }
        if (kw && kw.type === 'ident' && (kw.value === 'let' || kw.value === 'const')) {
          const loopVars = [];
          collectPatternBindings(tokens, openParenIdx + 2, boundEnd, loopVars, bindingTokenIndices);
          if (tokens[closeParen + 1] && tokens[closeParen + 1].type === 'punct' && tokens[closeParen + 1].value === '{') {
            scopeByBraceIndex.set(closeParen + 1, { type: 'for', hoistTarget: false, vars: loopVars });
          } else {
            for (const v of loopVars) addLexicalVar(v);
          }
        }
      }
      continue;
    }

    // 5. var / let / const 变量声明（支持逗号多声明与对象/数组解构）
    if (
      t.type === 'ident' &&
      (t.value === 'var' || t.value === 'let' || t.value === 'const') &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const isHoisted = t.value === 'var';
      // 向后扫描直到语句结束 `;`（顶层深度 0）或换行无续行符或 `of`/`in`
      let cursor = i + 1;
      while (cursor < tokens.length) {
        // 读取单个声明项左侧 pattern（可能为 ident、`{...}`、`[...]`）
        const patStart = cursor;
        let patEnd = cursor;
        const first = tokens[cursor];
        if (!first) break;
        if (first.type === 'punct' && first.value === '{') {
          const closeB = findMatchingIndex(tokens, cursor, '{', '}');
          if (closeB === -1) break;
          patEnd = closeB;
        } else if (first.type === 'punct' && first.value === '[') {
          const closeB = findMatchingIndex(tokens, cursor, '[', ']');
          if (closeB === -1) break;
          patEnd = closeB;
        } else if (first.type === 'ident' && !KEYWORDS.has(first.value)) {
          patEnd = cursor;
        } else {
          break;
        }

        const names = [];
        collectPatternBindings(tokens, patStart, patEnd, names, bindingTokenIndices);
        for (const nm of names) {
          if (isHoisted) addHoistedVar(nm);
          else addLexicalVar(nm);
        }

        cursor = patEnd + 1;
        // 若紧跟 `= initExpr`，跳过初始化表达式直到顶层 `,` 或语句结束（初始化表达式本身仍会被外层 for 循环正常扫描引用！）
        if (tokens[cursor] && tokens[cursor].type === 'punct' && tokens[cursor].value === '=') {
          cursor += 1;
          let dP = 0, dB = 0, dC = 0;
          while (cursor < tokens.length) {
            const cur = tokens[cursor];
            if (cur.type === 'punct') {
              if (cur.value === '(') dP += 1;
              else if (cur.value === ')') {
                if (dP === 0) break;
                dP -= 1;
              } else if (cur.value === '[') dB += 1;
              else if (cur.value === ']') dB -= 1;
              else if (cur.value === '{') dC += 1;
              else if (cur.value === '}') {
                if (dC === 0) break;
                dC -= 1;
              } else if ((cur.value === ',' || cur.value === ';') && dP === 0 && dB === 0 && dC === 0) {
                break;
              }
            }
            // ASI 换行断句检测：若深度全为 0，且下一行开始了新语句关键字
            if (
              dP === 0 && dB === 0 && dC === 0 &&
              cursor > patEnd + 2 &&
              cur.line > tokens[cursor - 1].line &&
              cur.type === 'ident' &&
              ['const', 'let', 'var', 'function', 'return', 'if', 'for', 'while', 'try', 'switch', 'throw', 'class'].includes(cur.value) &&
              !(tokens[cursor - 1].type === 'punct' && ['=', '+', '-', '*', '/', '&&', '||', '??', '?', ':', '(', ','].includes(tokens[cursor - 1].value))
            ) {
              break;
            }
            cursor += 1;
          }
        }
        if (tokens[cursor] && tokens[cursor].type === 'punct' && tokens[cursor].value === ',') {
          cursor += 1;
          continue;
        }
        break;
      }
      continue;
    }

    // 6. 单参数箭头函数：`ident => ...`
    if (
      t.type === 'ident' &&
      !KEYWORDS.has(t.value) &&
      next &&
      next.type === 'punct' &&
      next.value === '=>'
    ) {
      bindingTokenIndices.add(i);
      if (tokens[i + 2] && tokens[i + 2].type === 'punct' && tokens[i + 2].value === '{') {
        scopeByBraceIndex.set(i + 2, { type: 'arrow', hoistTarget: false, vars: [t.value] });
      } else {
        let dP = 0, dB = 0, dC = 0;
        for (let k = i + 2; k < tokens.length; k += 1) {
          const tk = tokens[k];
          if (tk.type === 'punct') {
            if (tk.value === '(') dP += 1;
            else if (tk.value === ')') {
              if (dP === 0) break;
              dP -= 1;
            } else if (tk.value === '[') dB += 1;
            else if (tk.value === ']') {
              if (dB === 0) break;
              dP = dP; dB -= 1;
            } else if (tk.value === '{') dC += 1;
            else if (tk.value === '}') {
              if (dC === 0) break;
              dC -= 1;
            } else if ((tk.value === ',' || tk.value === ';') && dP === 0 && dB === 0 && dC === 0) {
              break;
            }
          }
          if (tk.type === 'ident' && tk.value === t.value) {
            skipRefIndices.add(k);
          }
        }
      }
      continue;
    }

    // 7. 括号参数箭头函数：`(a, { b } = {}) => ...`
    if (t.type === 'punct' && t.value === '(') {
      const closeParen = findMatchingIndex(tokens, i, '(', ')');
      if (closeParen !== -1 && tokens[closeParen + 1] && tokens[closeParen + 1].type === 'punct' && tokens[closeParen + 1].value === '=>') {
        const params = [];
        collectPatternBindings(tokens, i + 1, closeParen - 1, params, bindingTokenIndices);
        const paramSet = new Set(params);
        if (tokens[closeParen + 2] && tokens[closeParen + 2].type === 'punct' && tokens[closeParen + 2].value === '{') {
          scopeByBraceIndex.set(closeParen + 2, { type: 'arrow', hoistTarget: false, vars: params });
        } else {
          let dP = 0, dB = 0, dC = 0;
          for (let k = closeParen + 2; k < tokens.length; k += 1) {
            const tk = tokens[k];
            if (tk.type === 'punct') {
              if (tk.value === '(') dP += 1;
              else if (tk.value === ')') {
                if (dP === 0) break;
                dP -= 1;
              } else if (tk.value === '[') dB += 1;
              else if (tk.value === ']') {
                if (dB === 0) break;
                dB -= 1;
              } else if (tk.value === '{') dC += 1;
              else if (tk.value === '}') {
                if (dC === 0) break;
                dC -= 1;
              } else if ((tk.value === ',' || tk.value === ';') && dP === 0 && dB === 0 && dC === 0) {
                break;
              }
            }
            if (tk.type === 'ident' && paramSet.has(tk.value)) {
              skipRefIndices.add(k);
            }
          }
        }
      }
      continue;
    }

    // 8. 对象/类简写方法与 getter/setter：`{ foo(a, b) { ... } }` / `{ get foo() { ... } }`
    if (
      t.type === 'ident' &&
      (t.value === 'get' || t.value === 'set') &&
      next &&
      next.type === 'ident' &&
      tokens[i + 2] &&
      tokens[i + 2].type === 'punct' &&
      tokens[i + 2].value === '('
    ) {
      bindingTokenIndices.add(i);
      continue;
    }
    if (
      t.type === 'ident' &&
      !KEYWORDS.has(t.value) &&
      next &&
      next.type === 'punct' &&
      next.value === '(' &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const closeParen = findMatchingIndex(tokens, i + 1, '(', ')');
      if (closeParen !== -1 && tokens[closeParen + 1] && tokens[closeParen + 1].type === 'punct' && tokens[closeParen + 1].value === '{') {
        const beforeMethod = prev;
        const isMethodDef =
          beforeMethod &&
          ((beforeMethod.type === 'punct' && (beforeMethod.value === '{' || beforeMethod.value === ',' || beforeMethod.value === '}' || beforeMethod.value === ';')) ||
            (beforeMethod.type === 'ident' && ['async', 'static', 'get', 'set'].includes(beforeMethod.value)));
        if (isMethodDef) {
          bindingTokenIndices.add(i);
          const params = [];
          collectPatternBindings(tokens, i + 2, closeParen - 1, params, bindingTokenIndices);
          scopeByBraceIndex.set(closeParen + 1, { type: 'function', hoistTarget: true, vars: params });
          continue;
        }
      }
    }

    // 9. 普通标识符引用收集
    if (t.type !== 'ident') continue;
    if (KEYWORDS.has(t.value)) continue;
    if (bindingTokenIndices.has(i) || skipRefIndices.has(i)) continue;

    // 排除成员属性访问 `obj.prop` / `obj?.prop`
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;

    // 排除对象字面量属性键 `{ key: val }` 或标签 `label:`（注意三元 `cond ? a : b` 已由 ternaryDepth 区分）
    if (next && next.type === 'punct' && next.value === ':' && ternaryDepth === 0) continue;

    // 排除 `break label` / `continue label`
    if (prev && prev.type === 'ident' && (prev.value === 'break' || prev.value === 'continue')) continue;

    // 排除安全 `typeof someGlobal` 探测（如 `typeof CustomEvent !== 'undefined'`、`typeof require`）
    if (prev && prev.type === 'ident' && prev.value === 'typeof') continue;

    refs.push({
      name: t.value,
      line: t.line,
      col: t.col,
      scope: currentScope,
    });
  }

  // Pass 2：沿词法作用域链向上解析
  const undefinedRefs = [];
  for (const ref of refs) {
    if (globals.has(ref.name)) continue;
    let found = false;
    let s = ref.scope;
    while (s) {
      if (s.vars.has(ref.name)) {
        found = true;
        break;
      }
      s = s.parent;
    }
    if (!found) {
      undefinedRefs.push({ name: ref.name, line: ref.line, col: ref.col });
    }
  }

  return undefinedRefs;
}

module.exports = {
  checkNoUndef,
  NODE_GLOBALS,
  BROWSER_GLOBALS,
};
