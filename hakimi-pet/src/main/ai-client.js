'use strict';

/**
 * Hakimi 桌宠 · AI 客户端（纯 Node，内置 fetch，OpenAI 兼容 Chat Completions，无第三方依赖）
 *
 * - 任何导出函数都不向调用方抛异常 / reject：失败统一返回 `{ ok: false, code, message, status? }`
 * - 请求头仅在有 apiKey 时附带 `Authorization: Bearer <apiKey>`；本地地址 / local 预设允许空 Key
 * - HTTP 错误映射为中文 code + 友好 message；响应体回显的 apiKey 一律脱敏为 `***` 并截断摘要
 * - 日志只在传入自定义 warn 时输出，形如 `[Hakimi] AI 请求失败：<code>`，绝不包含 Key 或完整 URL query
 * - 超时：AbortController + setTimeout，并用 Promise.race 兜底（即使注入的 fetch 不理会 signal）
 */

const { normalizeAiConfig, normalizeReasoningEffort } = require('./ai-config.js');

const DEFAULT_TIMEOUT_MS = 90000;
const TEST_CONNECTION_TIMEOUT_MS = 60000;
const TEST_CONNECTION_MAX_TOKENS = 2048;
const FETCH_MODELS_TIMEOUT_MS = 15000;
const GOOGLE_OFFICIAL_HOST = 'generativelanguage.googleapis.com';
const MAX_SUMMARY_LENGTH = 160;
const MAX_HISTORY_ITEMS = 20;
const LOCAL_HOSTNAMES = Object.freeze(['127.0.0.1', 'localhost', '::1']);

const NETWORK_ERROR_MESSAGE =
  '无法连接到接口地址，请检查网络或 Base URL 是否正确（可顺手确认代理/本地端口是否已启动）';

/**
 * 目标地址是否为谷歌官方 OpenAI 兼容端点（generativelanguage.googleapis.com）。
 * 官方思考模型（3.8flash / 4.x 等）默认高强度思考，需要附加 reasoning_effort 防止长时间无正文。
 * @param {*} baseUrl
 * @returns {boolean}
 */
function isGoogleOfficialEndpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
  try {
    const u = new URL(baseUrl.trim());
    return u.hostname.toLowerCase() === GOOGLE_OFFICIAL_HOST;
  } catch (err) {
    return false;
  }
}

/**
 * 计算本次请求应附加的 reasoning_effort（返回 null 表示不附加）：
 * - 用户显式选择 low / medium / high → 原样附加；
 * - 用户显式选择「模型默认 (不指定)」（default / none / off / ''）→ 尊重用户选择，任何接口均不附加（返回 null）；
 * - 未传（undefined/null）→ 仅谷歌官方接口兜底附加 'low'，其余不附加。
 * @param {*} baseUrl
 * @param {*} requested
 * @returns {'low'|'medium'|'high'|null}
 */
function resolveRequestReasoningEffort(baseUrl, requested) {
  const google = isGoogleOfficialEndpoint(baseUrl);
  if (typeof requested === 'string') {
    const v = requested.trim().toLowerCase();
    if (v === 'low' || v === 'medium' || v === 'high') return v;
    if (v === 'default' || v === 'none' || v === 'off' || v === '') return null;
  }
  return google ? 'low' : null;
}

/**
 * 从 delta/message 中提取思考过程片段（reasoning_content / reasoning / thought），
 * 仅用于跳过与计数，绝不拼入正文 content。
 */
function extractReasoningPiece(obj) {
  if (!isPlainObject(obj)) return '';
  const fields = ['reasoning_content', 'reasoning', 'thought'];
  let out = '';
  for (const key of fields) {
    const val = obj[key];
    if (typeof val === 'string' && val) {
      out += val;
    } else if (Array.isArray(val)) {
      for (const part of val) {
        if (typeof part === 'string') out += part;
        else if (isPlainObject(part) && typeof part.text === 'string') out += part.text;
      }
    }
  }
  return out;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTimeoutMs(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return fallback;
}

function collapseWhitespace(text) {
  return String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把文本中出现的明文密钥替换为 `***`。 */
function maskSecret(text, secret) {
  let out = String(text == null ? '' : text);
  if (typeof secret !== 'string' || !secret) return out;
  const trimmed = secret.trim();
  if (trimmed) out = out.split(trimmed).join('***');
  if (secret !== trimmed) out = out.split(secret).join('***');
  return out;
}

/** 截断摘要到 max 字以内（超长时末尾用 … 补足，总长不超过 max）。 */
function truncateSummary(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function isAbortError(err) {
  return !!err && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/**
 * 规范化并拼接 Chat Completions 接口地址（纯函数，非法返回 ''）：
 * - 空 / 非字符串 / 非 http(s):// → ''
 * - 已以 `/chat/completions` 结尾 → 原样返回（去掉多余尾斜杠）
 * - 否则去掉末尾 `/` 后追加 `/chat/completions`
 * @param {*} baseUrl
 * @returns {string}
 */
function buildChatCompletionsUrl(baseUrl) {
  if (typeof baseUrl !== 'string') return '';
  const trimmed = baseUrl.trim();
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  try {
    // 只做合法性校验，保留用户输入的原样路径
    // eslint-disable-next-line no-new
    new URL(trimmed);
  } catch (err) {
    return '';
  }
  const cleaned = trimmed.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(cleaned)) return cleaned;
  return `${cleaned}/chat/completions`;
}

/**
 * 规范化并拼接模型列表接口地址（GET {baseUrl}/models）：
 * - 空 / 非字符串 / 非 http(s):// → ''
 * - 已以 `/models` 结尾 → 原样返回
 * - 以 `/chat/completions` 结尾 → 去掉该后缀再拼 `/models`
 * - 否则去掉末尾 `/` 后追加 `/models`
 * @param {*} baseUrl
 * @returns {string}
 */
function buildModelsUrl(baseUrl) {
  if (typeof baseUrl !== 'string') return '';
  const trimmed = baseUrl.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    // eslint-disable-next-line no-new
    new URL(trimmed);
  } catch (err) {
    return '';
  }
  let cleaned = trimmed.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(cleaned)) {
    cleaned = cleaned.slice(0, -'/chat/completions'.length);
  }
  if (/\/models$/i.test(cleaned)) return cleaned;
  return `${cleaned}/models`;
}

/**
 * 解析模型列表：兼容 `data: [{ id }]` 与 `models: [{ name }]`（也接受字符串项 / 顶层数组）；
 * 自动去除 `models/` 前缀、去重并排序。
 * @param {*} payload
 * @returns {string[]}
 */
function normalizeModelList(payload) {
  const raw = [];
  const collect = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === 'string') raw.push(item);
      else if (isPlainObject(item)) {
        if (typeof item.id === 'string') raw.push(item.id);
        else if (typeof item.name === 'string') raw.push(item.name);
        else if (typeof item.model === 'string') raw.push(item.model);
      }
    }
  };
  if (Array.isArray(payload)) {
    collect(payload);
  } else if (isPlainObject(payload)) {
    collect(payload.data);
    collect(payload.models);
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    let name = String(item || '').trim();
    if (!name) continue;
    name = name.replace(/^models\//i, '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * 解析实际生效的端点配置：
 * - 未开启 visionSeparate：vision 与 chat 完全相同（同一 Base URL / Key / 模型）
 * - 开启 visionSeparate：vision 优先取 vision* 字段，留空时逐项回退 chat 字段
 * @param {*} config 任意 AI 配置（内部会 normalize）
 * @returns {{chat: {baseUrl: string, apiKey: string, model: string}, vision: {baseUrl: string, apiKey: string, model: string}}}
 */
function resolveEndpoints(config) {
  const c = normalizeAiConfig(config);
  const chat = { baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.chatModel };
  let vision;
  if (c.visionSeparate) {
    vision = {
      baseUrl: c.visionBaseUrl || c.baseUrl,
      apiKey: c.visionApiKey || c.apiKey,
      model: c.visionModel || c.chatModel,
    };
  } else {
    vision = { baseUrl: chat.baseUrl, apiKey: chat.apiKey, model: chat.model };
  }
  return { chat, vision };
}

/**
 * 是否允许不填 API Key：local 预设，或 Base URL 主机为本机回环地址
 * （127.0.0.1 / localhost / ::1）。
 * @param {*} config
 * @returns {boolean}
 */
function allowsEmptyKey(config) {
  try {
    const c = normalizeAiConfig(config);
    if (c.presetId === 'local') return true;
    if (!c.baseUrl) return false;
    let hostname = '';
    try {
      hostname = new URL(c.baseUrl).hostname.toLowerCase();
    } catch (err) {
      return false;
    }
    hostname = hostname.replace(/^\[/, '').replace(/\]$/, '');
    return LOCAL_HOSTNAMES.indexOf(hostname) !== -1;
  } catch (err) {
    return false;
  }
}

/**
 * 校验配置是否具备发起请求的条件（永不抛异常）。
 * @param {*} config
 * @param {'chat'|'vision'} [mode]
 * @returns {{ready: boolean, code?: string, message?: string}}
 */
function isReady(config, mode) {
  try {
    const m = mode === 'vision' ? 'vision' : 'chat';
    const normalized = normalizeAiConfig(config);
    const ep = resolveEndpoints(normalized)[m];
    const label = m === 'vision' ? '识图接口' : '对话接口';
    if (!ep.baseUrl) {
      return { ready: false, code: 'missing-base-url', message: `请先填写${label}的 Base URL` };
    }
    if (!buildChatCompletionsUrl(ep.baseUrl)) {
      return {
        ready: false,
        code: 'invalid-base-url',
        message: `${label}的 Base URL 格式不正确，需以 http:// 或 https:// 开头`,
      };
    }
    if (!ep.model) {
      return { ready: false, code: 'missing-model', message: `请先填写${label}的模型名称` };
    }
    if (!ep.apiKey && !allowsEmptyKey(normalized)) {
      return { ready: false, code: 'missing-api-key', message: `请先填写${label}的 API Key` };
    }
    return { ready: true };
  } catch (err) {
    return { ready: false, code: 'invalid-config', message: 'AI 配置异常，请检查后重试' };
  }
}

/** HTTP 状态码 → 中文错误码与友好提示。 */
function mapHttpError(status) {
  if (status === 401 || status === 403) {
    return { code: 'invalid-api-key', message: 'API Key 无效或没有访问权限，请检查密钥是否填对' };
  }
  if (status === 402) {
    return { code: 'insufficient-quota', message: '账户额度不足，请充值或更换密钥' };
  }
  if (status === 429) {
    return { code: 'rate-limited', message: '请求太频繁或额度不足，请稍后再试' };
  }
  if (status === 404) {
    return { code: 'not-found', message: '接口地址或模型名称有误（HTTP 404）' };
  }
  if (status === 400) {
    return { code: 'bad-request', message: '请求被服务端拒绝（HTTP 400），请检查模型名称是否正确' };
  }
  if (status >= 500 && status <= 599) {
    return { code: 'server-error', message: `模型服务暂时异常（HTTP ${status}），请稍后再试` };
  }
  return { code: 'http-error', message: `请求失败（HTTP ${status}）` };
}

/** 从响应体中提取可读的错误摘要（error.message / error / message / 非 HTML 纯文本）。 */
function extractErrorDetail(parsed, parseOk, rawText) {
  if (parseOk && isPlainObject(parsed)) {
    const e = parsed.error;
    if (isPlainObject(e) && typeof e.message === 'string') return e.message;
    if (typeof e === 'string') return e;
    if (typeof parsed.message === 'string') return parsed.message;
    if (typeof parsed.detail === 'string') return parsed.detail;
    return '';
  }
  if (typeof rawText === 'string') {
    const trimmed = rawText.trim();
    if (trimmed && !/^</.test(trimmed)) return trimmed;
  }
  return '';
}

/** 解析 OpenAI 兼容 SSE 流式响应文本（兼容 data: {...} 与 [DONE]）。
 *  思考过程片段（delta.reasoning_content / delta.reasoning / delta.thought / message.*）只计数并跳过，
 *  只要持续收到正文 delta.content 即正常拼接。 */
function parseSseText(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const lines = rawText.split(/\r?\n/);
  let content = '';
  let model = '';
  let usage = null;
  let reasoningChars = 0;
  let sawChunk = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      sawChunk = true;
      break;
    }
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch (err) {
      continue;
    }
    if (!isPlainObject(obj)) continue;
    sawChunk = true;
    if (typeof obj.model === 'string' && obj.model.trim()) model = obj.model.trim();
    if (isPlainObject(obj.usage)) usage = obj.usage;
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const first = choices.length > 0 && isPlainObject(choices[0]) ? choices[0] : null;
    const delta = first && isPlainObject(first.delta) ? first.delta : null;
    const msg = first && isPlainObject(first.message) ? first.message : null;
    // 思考过程片段：跳过并计数（不进入正文 content）
    const reasoningPiece = extractReasoningPiece(delta) || extractReasoningPiece(msg);
    if (reasoningPiece) reasoningChars += reasoningPiece.length;
    let piece = delta ? delta.content : msg ? msg.content : '';
    if (Array.isArray(piece)) {
      piece = piece
        .map((part) => {
          if (typeof part === 'string') return part;
          if (isPlainObject(part) && typeof part.text === 'string') return part.text;
          return '';
        })
        .join('');
    }
    if (typeof piece === 'string' && piece) content += piece;
  }
  if (!sawChunk) return null;
  return { content, model, usage, reasoningChars };
}

/** 读取响应体：SSE 场景下读到 data: [DONE] 立即结束，避免部分代理保持长连接拖到超时。 */
async function readBodyText(res, preferStreamReader, timeoutPromise) {
  if (preferStreamReader && res && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
    let acc = '';
    try {
      while (true) {
        const step = await Promise.race([
          reader.read().then(
            (chunk) => ({ kind: 'chunk', chunk }),
            (err) => ({ kind: 'error', err })
          ),
          timeoutPromise,
        ]);
        if (step.kind === 'timeout') {
          try {
            reader.cancel();
          } catch (e) {
            // ignore
          }
          return { kind: 'timeout' };
        }
        if (step.kind === 'error') return { kind: 'error' };
        const { value, done } = step.chunk || {};
        if (value) {
          acc += decoder ? decoder.decode(value, { stream: !done }) : Buffer.from(value).toString('utf8');
        }
        if (done || /(?:^|\r?\n)\s*data:\s*\[DONE\]\s*(?:\r?\n|$)/.test(acc)) {
          if (!done) {
            try {
              reader.cancel();
            } catch (e) {
              // ignore
            }
          }
          break;
        }
      }
      return { kind: 'text', tx: acc };
    } catch (err) {
      return { kind: 'error' };
    }
  }

  const readPromise =
    res && typeof res.text === 'function' ? Promise.resolve(res.text()) : Promise.resolve('');
  return Promise.race([
    readPromise.then(
      (tx) => ({ kind: 'text', tx }),
      (err) => ({ kind: 'error', err })
    ),
    timeoutPromise,
  ]);
}

/** 归一化多轮 history：仅保留 user/assistant 且 content 为非空字符串的项，最多取末尾 20 条。 */
function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const valid = [];
  for (const item of history) {
    if (!isPlainObject(item)) continue;
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    if (typeof item.content !== 'string' || !item.content.trim()) continue;
    valid.push({ role: item.role, content: item.content });
  }
  return valid.slice(-MAX_HISTORY_ITEMS);
}

/**
 * 创建 AI 客户端实例。
 * @param {{fetchImpl?: Function, timeoutMs?: number, now?: Function|Date, warn?: (message: string) => void}} [options]
 */
function createAiClient(options) {
  const opts = isPlainObject(options) ? options : {};
  const injectedFetch = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : null;
  const defaultTimeoutMs = normalizeTimeoutMs(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
  const customWarn = typeof opts.warn === 'function' ? opts.warn : null;
  const nowOption = opts.now;

  /** 仅当调用方传入自定义 warn 时才记录失败日志（只含错误码，绝不含 Key / URL）。 */
  function logWarn(code) {
    if (!customWarn) return;
    try {
      customWarn(`[Hakimi] AI 请求失败：${code}`);
    } catch (err) {
      // ignore
    }
  }

  function currentMs() {
    try {
      if (typeof nowOption === 'function') {
        const v = nowOption();
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (v instanceof Date && !Number.isNaN(v.getTime())) return v.getTime();
      } else if (nowOption instanceof Date && !Number.isNaN(nowOption.getTime())) {
        return nowOption.getTime();
      }
    } catch (err) {
      // ignore
    }
    return Date.now();
  }

  function resolveFetch() {
    if (injectedFetch) return injectedFetch;
    try {
      // 优先使用 Electron net.fetch，自动继承 Windows 系统代理（如 Clash/v2ray），避免直连超时
      // eslint-disable-next-line global-require
      const electron = require('electron');
      if (electron && electron.net && typeof electron.net.fetch === 'function') {
        return electron.net.fetch.bind(electron.net);
      }
    } catch (err) {
      // 纯 Node 单测环境回退到 globalThis.fetch
    }
    if (typeof globalThis.fetch === 'function') return globalThis.fetch.bind(globalThis);
    return null;
  }

  /**
   * 单次 Chat Completions 请求（不做 reasoning_effort 回退；永不 reject / 抛异常）。
   * @param {object} params
   * @param {'low'|'medium'|null} forcedEffort 非 null 时在请求体附加 reasoning_effort
   * @param {boolean} quietWarn 为 true 时首次尝试失败不写 warn 日志（给自动回退重试留干净日志）
   */
  async function chatCompletionOnce(params, forcedEffort, quietWarn) {
    const input = isPlainObject(params) ? params : {};
    const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    const messages = Array.isArray(input.messages) ? input.messages.slice() : [];

    const buildFailure = (code, message, status) => {
      if (!quietWarn) logWarn(code);
      const out = { ok: false, code, message: maskSecret(message, apiKey) };
      if (typeof status === 'number' && status > 0) out.status = status;
      return out;
    };

    try {
      const url = buildChatCompletionsUrl(baseUrl);
      if (!baseUrl) return buildFailure('missing-base-url', '请先填写接口 Base URL');
      if (!url) {
        return buildFailure('invalid-base-url', '接口 Base URL 格式不正确，需以 http:// 或 https:// 开头');
      }
      if (!model) return buildFailure('missing-model', '请先填写模型名称');
      if (!messages.length) return buildFailure('missing-messages', '缺少对话消息内容');

      const timeoutMs = normalizeTimeoutMs(input.timeoutMs, defaultTimeoutMs);
      const useStream = input.stream === true;
      const body = { model, messages, stream: useStream };
      if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
        body.temperature = input.temperature;
      }
      if (
        typeof input.maxTokens === 'number' &&
        Number.isFinite(input.maxTokens) &&
        input.maxTokens > 0
      ) {
        body.max_tokens = Math.max(1, Math.round(input.maxTokens));
      }
      if (forcedEffort === 'low' || forcedEffort === 'medium') {
        body.reasoning_effort = forcedEffort;
      }

      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const fetchFn = resolveFetch();
      if (typeof fetchFn !== 'function') {
        return buildFailure('fetch-unavailable', '当前环境不支持网络请求');
      }

      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      const headerTimeoutMessage = `请求超时（超过 ${seconds} 秒），等待服务器响应超时（可尝试切换代理节点或换用更快的模型）`;
      const bodyTimeoutMessage = `请求超时（超过 ${seconds} 秒），接收回复内容超时，请稍后再试`;

      let controller = null;
      try {
        if (typeof AbortController === 'function') controller = new AbortController();
      } catch (err) {
        controller = null;
      }

      let timer = null;
      let timedOut = false;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          try {
            if (controller) controller.abort();
          } catch (abortErr) {
            // ignore
          }
          resolve({ kind: 'timeout' });
        }, timeoutMs);
      });

      const started = currentMs();
      try {
        let rawFetchPromise;
        try {
          const init = { method: 'POST', headers, body: JSON.stringify(body) };
          if (controller) init.signal = controller.signal;
          rawFetchPromise = Promise.resolve(fetchFn(url, init));
        } catch (err) {
          rawFetchPromise = Promise.reject(err);
        }

        const first = await Promise.race([
          rawFetchPromise.then(
            (res) => ({ kind: 'response', res }),
            (err) => ({ kind: 'error', err })
          ),
          timeoutPromise,
        ]);

        if (first.kind === 'timeout') return buildFailure('timeout', headerTimeoutMessage);
        if (first.kind === 'error') {
          if (isAbortError(first.err) || timedOut) return buildFailure('timeout', headerTimeoutMessage);
          return buildFailure('network-error', NETWORK_ERROR_MESSAGE);
        }

        const res = first.res;
        if (!res || typeof res !== 'object') {
          return buildFailure('invalid-response', '模型返回的数据格式异常');
        }

        const status =
          typeof res.status === 'number' && Number.isFinite(res.status) ? res.status : 0;
        const okFlag =
          typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
        const contentType =
          res.headers && typeof res.headers.get === 'function'
            ? String(res.headers.get('content-type') || '').toLowerCase()
            : '';
        const preferStreamReader = okFlag && (useStream || contentType.includes('text/event-stream'));

        let text = '';
        let textFailed = false;
        try {
          const second = await readBodyText(res, preferStreamReader, timeoutPromise);
          if (second.kind === 'timeout') return buildFailure('timeout', bodyTimeoutMessage);
          if (second.kind === 'error') textFailed = true;
          else text = typeof second.tx === 'string' ? second.tx : '';
        } catch (err) {
          textFailed = true;
        }

        let parsed = null;
        let parseOk = false;
        try {
          parsed = JSON.parse(text);
          parseOk = true;
        } catch (err) {
          parseOk = false;
        }

        if (!okFlag) {
          const mapped = mapHttpError(status);
          let message = mapped.message;
          if (!textFailed) {
            const detail = extractErrorDetail(parsed, parseOk, text);
            const safeDetail = truncateSummary(
              maskSecret(collapseWhitespace(detail), apiKey),
              MAX_SUMMARY_LENGTH
            );
            if (safeDetail) message = `${mapped.message}：${safeDetail}`;
          }
          return buildFailure(mapped.code, message, status);
        }

        let content = '';
        let resolvedModel = model;
        let resolvedUsage = null;

        if (parseOk && isPlainObject(parsed)) {
          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          const firstChoice = choices.length > 0 && isPlainObject(choices[0]) ? choices[0] : null;
          const messageObj =
            firstChoice && isPlainObject(firstChoice.message) ? firstChoice.message : null;
          content = messageObj ? messageObj.content : '';
          if (Array.isArray(content)) {
            content = content
              .map((part) => {
                if (typeof part === 'string') return part;
                if (isPlainObject(part) && typeof part.text === 'string') return part.text;
                return '';
              })
              .join('');
          }
          if (typeof parsed.model === 'string' && parsed.model.trim()) {
            resolvedModel = parsed.model.trim();
          }
          if (isPlainObject(parsed.usage)) resolvedUsage = parsed.usage;
        } else {
          const sse = parseSseText(text);
          if (!sse) {
            return buildFailure('invalid-response', '模型返回的数据格式异常');
          }
          content = sse.content;
          if (sse.model) resolvedModel = sse.model;
          if (sse.usage) resolvedUsage = sse.usage;
        }

        if (typeof content !== 'string') content = '';
        content = content.trim();
        if (!content) {
          return buildFailure('empty-response', '模型返回了空内容，请稍后再试或检查模型名称');
        }

        const latencyMs = Math.max(0, Math.round(currentMs() - started));
        const result = {
          ok: true,
          content,
          model: resolvedModel,
          latencyMs,
        };
        if (resolvedUsage) result.usage = resolvedUsage;
        return result;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err) {
      return buildFailure('unexpected-error', '请求过程中发生未知异常，请稍后再试');
    }
  }

  /**
   * 发起一次 Chat Completions 请求（永不 reject / 抛异常）。
   * - reasoning_effort 规则见 resolveRequestReasoningEffort：谷歌官方接口或显式 low/medium 时附加；
   * - 自动兜底：若服务端因不识别 reasoning_effort 返回 HTTP 400，自动去掉该字段重试一次，兼容所有中转站与旧模型。
   * @param {{baseUrl?: string, apiKey?: string, model?: string, messages?: Array, timeoutMs?: number, temperature?: number, maxTokens?: number, reasoningEffort?: string}} params
   * @returns {Promise<{ok: true, content: string, model: string, latencyMs: number, usage?: object}|{ok: false, code: string, message: string, status?: number}>}
   */
  async function chatCompletion(params) {
    try {
      const input = isPlainObject(params) ? params : {};
      const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
      const effort = resolveRequestReasoningEffort(baseUrl, input.reasoningEffort);
      const first = await chatCompletionOnce(input, effort, effort !== null);
      if (effort && first && first.ok === false && first.status === 400) {
        // 服务端可能不识别 reasoning_effort：去掉后重试一次（此时 quietWarn=false，若仍失败照常记录）
        return chatCompletionOnce(input, null, false);
      }
      return first;
    } catch (err) {
      logWarn('unexpected-error');
      return {
        ok: false,
        code: 'unexpected-error',
        message: '请求过程中发生未知异常，请稍后再试',
      };
    }
  }

  /** 读取配置中生效的思考速度档位（用于附加 reasoning_effort）。 */
  function readConfigReasoningEffort(config, override) {
    if (override !== undefined) return normalizeReasoningEffort(override);
    try {
      if (isPlainObject(config) && config.reasoningEffort !== undefined) {
        return normalizeReasoningEffort(config.reasoningEffort);
      }
    } catch (err) {
      // ignore
    }
    return 'low';
  }

  /**
   * 发送多轮对话消息（文本）：先校验 chat 配置，再拼接 system/history/user 后调用 chatCompletion。
   */
  function sendChatMessage(input) {
    try {
      const o = isPlainObject(input) ? input : {};
      const ready = isReady(o.config, 'chat');
      if (!ready.ready) {
        return Promise.resolve({ ok: false, code: ready.code, message: ready.message });
      }
      const ep = resolveEndpoints(o.config).chat;
      const messages = [];
      if (typeof o.systemPrompt === 'string' && o.systemPrompt.trim()) {
        messages.push({ role: 'system', content: o.systemPrompt.trim() });
      }
      for (const item of sanitizeHistory(o.history)) messages.push(item);
      const text = typeof o.text === 'string' ? o.text : '';
      messages.push({ role: 'user', content: text });

      const params = {
        baseUrl: ep.baseUrl,
        apiKey: ep.apiKey,
        model: ep.model,
        messages,
        stream: o.stream !== false,
        reasoningEffort: readConfigReasoningEffort(o.config, o.reasoningEffort),
      };
      if (o.timeoutMs !== undefined) params.timeoutMs = o.timeoutMs;
      return chatCompletion(params);
    } catch (err) {
      return Promise.resolve({
        ok: false,
        code: 'unexpected-error',
        message: '发送消息失败，请稍后再试',
      });
    }
  }

  /**
   * 发送识图消息：user 消息 content 为多模态数组 `[{type:'text'}, {type:'image_url'}]`；
   * 图片仅接受 `data:image/...` 开头的 data URL，其余过滤；无合法图片时退回纯文本字符串。
   */
  function sendVisionMessage(input) {
    try {
      const o = isPlainObject(input) ? input : {};
      const ready = isReady(o.config, 'vision');
      if (!ready.ready) {
        return Promise.resolve({ ok: false, code: ready.code, message: ready.message });
      }

      const text = typeof o.text === 'string' ? o.text : '';
      const validImages = [];
      if (Array.isArray(o.images)) {
        for (const item of o.images) {
          if (typeof item !== 'string') continue;
          const trimmed = item.trim();
          if (!/^data:image\//i.test(trimmed)) continue;
          validImages.push(trimmed);
        }
      }
      if (!validImages.length && !text.trim()) {
        return Promise.resolve({
          ok: false,
          code: 'missing-input',
          message: '请提供文字或图片内容后再发送',
        });
      }

      const ep = resolveEndpoints(o.config).vision;
      const messages = [];
      if (typeof o.systemPrompt === 'string' && o.systemPrompt.trim()) {
        messages.push({ role: 'system', content: o.systemPrompt.trim() });
      }
      for (const item of sanitizeHistory(o.history)) messages.push(item);

      let userContent;
      if (validImages.length) {
        const parts = [];
        if (text.trim()) parts.push({ type: 'text', text });
        for (const url of validImages) {
          parts.push({ type: 'image_url', image_url: { url } });
        }
        userContent = parts;
      } else {
        userContent = text;
      }
      messages.push({ role: 'user', content: userContent });

      const params = {
        baseUrl: ep.baseUrl,
        apiKey: ep.apiKey,
        model: ep.model,
        messages,
        stream: o.stream !== false,
        reasoningEffort: readConfigReasoningEffort(o.config, o.reasoningEffort),
      };
      if (o.timeoutMs !== undefined) params.timeoutMs = o.timeoutMs;
      return chatCompletion(params);
    } catch (err) {
      return Promise.resolve({
        ok: false,
        code: 'unexpected-error',
        message: '发送识图消息失败，请稍后再试',
      });
    }
  }

  /**
   * 获取模型列表：GET {baseUrl}/models（走主进程 resolveFetch() 自动继承系统代理）。
   * 兼容返回 `data: [{ id }]` 或 `models: [{ name }]`，自动去除 `models/` 前缀并去重排序；
   * 超时 15s、错误与日志均对密钥脱敏、永不抛异常。
   * @param {*} config
   * @param {*} [overrides]
   * @returns {Promise<{ok: true, models: string[], count: number}|{ok: false, code: string, message: string, status?: number}>}
   */
  async function fetchModels(config, overrides) {
    let apiKey = '';
    const buildFailure = (code, message, status) => {
      logWarn(code);
      const out = { ok: false, code, message: maskSecret(message, apiKey) };
      if (typeof status === 'number' && status > 0) out.status = status;
      return out;
    };
    try {
      const base = normalizeAiConfig(config);
      const merged = isPlainObject(overrides) ? Object.assign({}, base, overrides) : base;
      const normalized = normalizeAiConfig(merged);
      const ep = resolveEndpoints(normalized).chat;
      apiKey = ep.apiKey;
      if (!ep.baseUrl) return buildFailure('missing-base-url', '请先填写接口 Base URL');
      const url = buildModelsUrl(ep.baseUrl);
      if (!url) {
        return buildFailure('invalid-base-url', '接口 Base URL 格式不正确，需以 http:// 或 https:// 开头');
      }
      if (!ep.apiKey && !allowsEmptyKey(normalized)) {
        return buildFailure('missing-api-key', '请先填写 API Key');
      }
      const fetchFn = resolveFetch();
      if (typeof fetchFn !== 'function') {
        return buildFailure('fetch-unavailable', '当前环境不支持网络请求');
      }

      const timeoutMs = FETCH_MODELS_TIMEOUT_MS;
      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      const timeoutMessage = `获取模型列表超时（超过 ${seconds} 秒），请检查网络或稍后再试`;

      let controller = null;
      try {
        if (typeof AbortController === 'function') controller = new AbortController();
      } catch (err) {
        controller = null;
      }
      let timer = null;
      let timedOut = false;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          try {
            if (controller) controller.abort();
          } catch (abortErr) {
            // ignore
          }
          resolve({ kind: 'timeout' });
        }, timeoutMs);
      });

      try {
        let rawFetchPromise;
        try {
          const headers = { Accept: 'application/json' };
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
          const init = { method: 'GET', headers };
          if (controller) init.signal = controller.signal;
          rawFetchPromise = Promise.resolve(fetchFn(url, init));
        } catch (err) {
          rawFetchPromise = Promise.reject(err);
        }

        const first = await Promise.race([
          rawFetchPromise.then(
            (res) => ({ kind: 'response', res }),
            (err) => ({ kind: 'error', err })
          ),
          timeoutPromise,
        ]);
        if (first.kind === 'timeout') return buildFailure('timeout', timeoutMessage);
        if (first.kind === 'error') {
          if (isAbortError(first.err) || timedOut) return buildFailure('timeout', timeoutMessage);
          return buildFailure('network-error', NETWORK_ERROR_MESSAGE);
        }
        const res = first.res;
        if (!res || typeof res !== 'object') {
          return buildFailure('invalid-response', '模型列表返回的数据格式异常');
        }
        const status = typeof res.status === 'number' && Number.isFinite(res.status) ? res.status : 0;
        const okFlag = typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;

        let text = '';
        let textFailed = false;
        try {
          const readPromise = typeof res.text === 'function' ? Promise.resolve(res.text()) : Promise.resolve('');
          const second = await Promise.race([
            readPromise.then(
              (tx) => ({ kind: 'text', tx }),
              (err) => ({ kind: 'error', err })
            ),
            timeoutPromise,
          ]);
          if (second.kind === 'timeout') return buildFailure('timeout', timeoutMessage);
          if (second.kind === 'error') textFailed = true;
          else text = typeof second.tx === 'string' ? second.tx : '';
        } catch (err) {
          textFailed = true;
        }

        let parsed = null;
        let parseOk = false;
        try {
          parsed = JSON.parse(text);
          parseOk = true;
        } catch (err) {
          parseOk = false;
        }

        if (!okFlag) {
          const mapped = mapHttpError(status);
          let message = mapped.message;
          if (!textFailed) {
            const detail = extractErrorDetail(parsed, parseOk, text);
            const safeDetail = truncateSummary(
              maskSecret(collapseWhitespace(detail), apiKey),
              MAX_SUMMARY_LENGTH
            );
            if (safeDetail) message = `${mapped.message}：${safeDetail}`;
          }
          return buildFailure(mapped.code, message, status);
        }
        if (!parseOk) {
          return buildFailure('invalid-response', '模型列表返回的数据格式异常（不是合法 JSON）');
        }
        const models = normalizeModelList(parsed);
        if (!models.length) {
          return buildFailure('empty-models', '接口返回的模型列表为空，请检查 Base URL 是否为 OpenAI 兼容接口');
        }
        return { ok: true, models, count: models.length };
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err) {
      return buildFailure('unexpected-error', '获取模型列表失败，请稍后再试');
    }
  }

  /**
   * 连接测试：合并 config 与 overrides（同 ai-config 字段结构），发送最小对话请求验证可用性。
   * @returns {Promise<{ok: true, code: 'ok', message: string, model: string, latencyMs: number}|{ok: false, code: string, message: string}>}
   */
  async function testConnection(config, overrides) {
    try {
      const base = normalizeAiConfig(config);
      const merged = isPlainObject(overrides) ? Object.assign({}, base, overrides) : base;
      const normalized = normalizeAiConfig(merged);
      const ready = isReady(normalized, 'chat');
      if (!ready.ready) {
        return { ok: false, code: ready.code, message: ready.message };
      }
      const ep = resolveEndpoints(normalized).chat;
      const res = await chatCompletion({
        baseUrl: ep.baseUrl,
        apiKey: ep.apiKey,
        model: ep.model,
        messages: [{ role: 'user', content: '你好，请只回复：OK' }],
        // 思考模型会先消耗思考 token：放宽到 2048，避免思考占满后正文为空；超时放宽到 60s
        maxTokens: TEST_CONNECTION_MAX_TOKENS,
        stream: true,
        timeoutMs: TEST_CONNECTION_TIMEOUT_MS,
        reasoningEffort: readConfigReasoningEffort(normalized, overrides && overrides.reasoningEffort),
      });
      if (res && res.ok) {
        return {
          ok: true,
          code: 'ok',
          message: `连接成功（模型：${res.model}，耗时 ${res.latencyMs} ms）`,
          model: res.model,
          latencyMs: res.latencyMs,
        };
      }
      const friendly = res && res.message ? res.message : '未知错误，请稍后再试';
      return {
        ok: false,
        code: res && res.code ? res.code : 'unknown-error',
        message: `连接测试失败：${friendly}`,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'unexpected-error',
        message: '连接测试失败：发生未知错误，请稍后再试',
      };
    }
  }

  return {
    isReady,
    chatCompletion,
    sendChatMessage,
    sendVisionMessage,
    testConnection,
    fetchModels,
  };
}

module.exports = {
  buildChatCompletionsUrl,
  buildModelsUrl,
  normalizeModelList,
  resolveEndpoints,
  allowsEmptyKey,
  isGoogleOfficialEndpoint,
  resolveRequestReasoningEffort,
  parseSseText,
  createAiClient,
  DEFAULT_TIMEOUT_MS,
  TEST_CONNECTION_TIMEOUT_MS,
  TEST_CONNECTION_MAX_TOKENS,
  FETCH_MODELS_TIMEOUT_MS,
};
