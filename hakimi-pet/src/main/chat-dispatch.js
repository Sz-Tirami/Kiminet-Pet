'use strict';

/**
 * Hakimi 桌宠 · 聊天消息统一路由（Task 2.2-polish + Task 3.1）
 *
 * 把「是否口语定闹钟 / 是否看屏幕识图 / 是否已配置识图 / 是否截屏失败」的统一判定抽出来，
 * 供桌宠窗口 pet:send-chat 与微信风对话窗 chat:send 共用，保证两条入口行为完全一致：
 * - Task 3.1 口语闹钟优先：纯本地中文口语时间解析命中 → 0 秒创建闹钟并落盘、直接返回傲娇确认文案
 *   （不调用大模型，零 API 消耗）；仅当明显含闹钟意图但本地未解析出时间、且配置了可用 AI 时，
 *   才可选调用一次轻量 AI JSON 提取兜底；普通聊天绝不误拦截。
 * - 普通消息 → chatService.sendMessage(payload)（保留原始 payload 形态）
 * - 小眼睛 withScreen=true 或关键词命中（看屏幕/看这题/看报错…）→
 *     先 canUseVision() 预检（未配置不白闪截屏）→ screenCapture.capture()（同时隐身主窗 + 对话窗）
 *     → chatService.sendScreenMessage({ text, images:[dataUrl], screenshot })
 * - 永不向调用方抛异常（捕获截屏异常，返回 ok:true 的友好气泡）。
 */

const { detectVisionIntent } = require('./screen-capture.js');
const alarmParser = require('./alarm-parser.js');

function resolveNow(nowFn) {
  try {
    const value = typeof nowFn === 'function' ? nowFn() : new Date();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  } catch (err) {
    // 使用当前时间兜底
  }
  return new Date();
}

/**
 * 尝试把一句话解析为口语闹钟并创建；未命中返回 null（继续走普通聊天/识图）。
 * @param {object} deps
 * @param {string} text
 * @param {Function} nowFn
 * @returns {Promise<{ok:true, reply:string, meta:object}|null>}
 */
async function tryHandleAlarmMessage(deps, text, nowFn) {
  const alarmManager = deps && deps.alarmManager;
  if (!alarmManager || typeof alarmManager.addAlarm !== 'function') return null;
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return null;

  const nowDate = resolveNow(nowFn);
  let parsed = null;
  try {
    if (typeof alarmParser.parseAlarmText === 'function') {
      parsed = alarmParser.parseAlarmText(trimmed, nowDate);
    }
  } catch (err) {
    parsed = null;
  }
  let engine = 'alarm-local';

  // 可选 AI 回退：仅当句子明显含闹钟/提醒意图、本地未解析出时间、且提供了可用 AI 提取器时才调用
  if (
    !parsed &&
    typeof alarmParser.looksLikeAlarmIntent === 'function' &&
    alarmParser.looksLikeAlarmIntent(trimmed) &&
    typeof deps.alarmAiExtractor === 'function'
  ) {
    try {
      const aiParsed = await deps.alarmAiExtractor(trimmed);
      if (
        aiParsed &&
        typeof aiParsed === 'object' &&
        typeof aiParsed.title === 'string' &&
        aiParsed.title.trim() &&
        Number.isFinite(Number(aiParsed.triggerAt))
      ) {
        parsed = {
          title: aiParsed.title.trim(),
          triggerAt: Number(aiParsed.triggerAt),
          kind: aiParsed.kind === 'relative' ? 'relative' : 'absolute',
        };
        engine = 'alarm-ai';
      }
    } catch (err) {
      parsed = null;
    }
  }
  if (!parsed) return null;

  let created = null;
  try {
    created = alarmManager.addAlarm({
      title: parsed.title,
      triggerAt: parsed.triggerAt,
      sourceText: trimmed,
    });
  } catch (err) {
    created = null;
  }
  if (!created || created.ok !== true || !created.alarm) return null;

  const alarm = created.alarm;
  let reply = '';
  try {
    reply =
      typeof alarmParser.buildAlarmReply === 'function'
        ? alarmParser.buildAlarmReply(
            { title: alarm.title, triggerAt: alarm.triggerAt, kind: parsed.kind },
            nowDate
          )
        : '';
  } catch (err) {
    reply = '';
  }
  if (!reply) {
    reply = `哼，本喵才不是专门替你记的呢——已经帮你定好闹钟提醒「${alarm.title}」啦，到点可要乖乖点「收到啦」哦！`;
  }
  let at = '';
  try {
    at = nowDate.toISOString();
  } catch (err) {
    at = '';
  }
  return {
    ok: true,
    reply,
    meta: { engine, alarm, at },
  };
}

function stampForFile(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function formatPlanSummary(studyPlan) {
  if (!studyPlan || typeof studyPlan.getState !== 'function') return '';
  try {
    const st = studyPlan.getState();
    if (!st || !Array.isArray(st.tasks) || !st.tasks.length) return '';
    const lines = st.tasks.map((t, i) => {
      const label =
        t.status === 'done' ? '已完成' : t.status === 'overdue' ? '已超时' : t.status === 'reminded' ? '已到点未汇报' : '待完成';
      return `${i + 1}. ${t.title}（${label}）`;
    });
    return lines.join('\n');
  } catch (err) {
    return '';
  }
}

/**
 * 学习专属文件夹安全读写意图：
 * - 「把复盘/计划存进文件夹」→ 写入 .md 并告知文件名（覆写自动留 .bak）
 * - 「读一下/看一下我的笔记/资料/文件夹」→ 安全读取列表与内容作为上下文交给聊天
 * 未开启或未命中返回 null。
 */
async function handleStudyFolderIntent(d, text, nowDate, atIso) {
  const folder = d.studyFolder;
  if (!folder || typeof folder.getConfig !== 'function') return null;
  let cfg = null;
  try {
    cfg = folder.getConfig();
  } catch (err) {
    cfg = null;
  }
  if (!cfg || cfg.enabled !== true) return null;

  const writeIntent = /(?:存进|保存到|写进|存入|放进|保存进).{0,6}(?:学习)?文件夹|(?:把|帮我).{0,20}(?:复盘|学习计划|计划|笔记).{0,12}(?:存|写|保存)/;
  if (writeIntent.test(text)) {
    const stamp = stampForFile(nowDate);
    const fileName = `学习复盘-${stamp}.md`;
    const planSummary = formatPlanSummary(d.studyPlan);
    const content = [
      '# 学习复盘',
      '',
      `- 记录时间：${stamp}`,
      `- 老板原话：${text}`,
      planSummary ? `\n## 今日学习计划\n${planSummary}` : '',
      '',
    ].join('\n');
    let saved = null;
    try {
      saved = folder.writeStudyNote(fileName, content);
    } catch (err) {
      saved = { ok: false, message: '写入学习文件夹时出了点小意外。' };
    }
    if (saved && saved.ok) {
      return {
        ok: true,
        reply: `已经安全写进学习文件夹啦：${saved.name}${saved.backedUp ? `（旧文件已备份为 ${saved.backupName}）` : ''}。`,
        meta: { engine: 'study-folder', action: 'write', file: saved.name, at: atIso },
      };
    }
    return {
      ok: true,
      reply: `哼，本喵没能写进学习文件夹：${(saved && saved.message) || '请稍后再试'}。`,
      meta: { engine: 'study-folder', action: 'write-failed', at: atIso },
    };
  }

  const readIntent = /(?:读一下|看一下|看看|读读|读取|打开|帮我读|翻翻).{0,10}(?:笔记|资料|文件夹|文件)/;
  if (!readIntent.test(text)) return null;

  let listed = null;
  try {
    listed = folder.listFiles();
  } catch (err) {
    listed = { ok: false, files: [], message: '读取学习文件夹列表失败。' };
  }
  const files = listed && Array.isArray(listed.files) ? listed.files : [];
  if (!files.length) {
    return {
      ok: true,
      reply: '学习专属文件夹里目前还没有可读的 .txt / .md / .docx / .pdf 资料呢。',
      meta: { engine: 'study-folder', action: 'list-empty', at: atIso },
    };
  }
  const matched = files.filter((f) => {
    const base = String(f.name || '').replace(/\.[^.]+$/, '');
    return text.indexOf(f.name) !== -1 || (base && base.length >= 2 && text.indexOf(base) !== -1);
  });
  const targets = matched.length ? matched.slice(0, 3) : files.slice(0, 2);
  const sections = [];
  const errors = [];
  for (const f of targets) {
    let r = null;
    try {
      r = folder.readTextFile(f.name);
    } catch (err) {
      r = { ok: false, message: '读取失败。' };
    }
    if (r && r.ok) {
      sections.push(`《${r.name}》\n${r.content}${r.truncated ? '\n（内容较长，已截取前 12000 字）' : ''}`);
    } else if (r) {
      errors.push(`${f.name}：${r.message || '读取失败'}`);
    }
  }
  if (!sections.length) {
    return {
      ok: true,
      reply: `本喵试着读了学习文件夹里的资料，但没读到文字：\n${errors.join('\n') || '文件暂时无法解析'}`,
      meta: { engine: 'study-folder', action: 'read-failed', at: atIso },
    };
  }
  const listLine = files.map((f) => f.name).join('、');
  const context = [
    `【学习专属文件夹资料（共 ${files.length} 个文件：${listLine}）】`,
    ...sections,
    errors.length ? `（另有文件暂无法读取：${errors.join('；')}）` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const prompt = `${text}\n\n（系统附注：以下是老板授权学习文件夹里安全读到的资料，请结合它回答，不要编造资料里没有的内容。）\n${context}`;
  let res = null;
  if (d.chatService && typeof d.chatService.sendMessage === 'function') {
    res = await d.chatService.sendMessage(prompt);
  }
  if (!res || typeof res !== 'object') {
    res = { ok: true, reply: context, meta: {} };
  }
  res.meta = Object.assign({}, res.meta || {}, { folderFiles: files.map((f) => f.name) });
  return res;
}

/**
 * @param {{chatService: object, screenCapture?: object, alarmManager?: object, alarmAiExtractor?: Function, now?: () => Date}} deps
 * @param {string|{text?: string, withScreen?: boolean}} payload
 */
async function dispatchChatMessage(deps, payload) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const chatService = d.chatService;
  const screenCapture = d.screenCapture || null;
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date();

  let text = '';
  let withScreen = false;
  if (typeof payload === 'string') {
    text = payload;
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (typeof payload.text === 'string') text = payload.text;
    withScreen = payload.withScreen === true || payload.withScreen === 'true';
  }

  let nowDate = resolveNow(nowFn);
  let atIso = '';
  try {
    atIso = nowDate.toISOString();
  } catch (err) {
    atIso = '';
  }

  if (text && text.trim()) {
    const trimmed = text.trim();
    // 若是明确的口语定闹钟指令（不含建学习计划/打卡/延期语义，且本地闹钟解析器直接命中），优先建闹钟，
    // 防止「明天早上8点提醒我背单词」被 studyPlan 先静默记一条 scheduledFuture 后又被 alarmManager 建重复闹钟。
    const isExplicitPlanOrProgress =
      /计划[:：]|学习模式|完成了?|做完了?|学完了?|搞定了?|背完了?|刷完了?|写完了?|看完了?|推迟|顺延|延后|延迟|再给我/.test(
        trimmed
      );
    if (!isExplicitPlanOrProgress && typeof alarmParser.parseAlarmText === 'function') {
      let directAlarm = null;
      try {
        directAlarm = alarmParser.parseAlarmText(trimmed, nowDate);
      } catch (err) {
        directAlarm = null;
      }
      if (directAlarm) {
        try {
          const alarmReply = await tryHandleAlarmMessage(d, text, nowFn);
          if (alarmReply) return alarmReply;
        } catch (err) {
          // 闹钟链路异常绝不阻断后续流程
        }
      }
    }

    // Task 3.3：学习计划（建计划 / 打卡完成 / 商量延期 / 非闹钟类未来预约静默登记）优先，纯本地 0 API 消耗
    if (d.studyPlan && typeof d.studyPlan.handleMessage === 'function') {
      try {
        const planRes = d.studyPlan.handleMessage(trimmed);
        if (planRes && planRes.handled) {
          return {
            ok: true,
            reply: planRes.reply,
            meta: { engine: 'study-plan', action: planRes.action, at: atIso },
          };
        }
      } catch (err) {
        // 学习计划链路异常绝不阻断聊天
      }
    }
    // Task 3.3：学习专属文件夹安全读写（仅在已开启时生效）
    try {
      const folderRes = await handleStudyFolderIntent(d, trimmed, nowDate, atIso);
      if (folderRes) return folderRes;
    } catch (err) {
      // 文件夹链路异常绝不阻断聊天
    }
  }

  // Task 3.1：口语定闹钟优先（本地 0 秒解析，不消耗大模型接口费）
  if (text && text.trim()) {
    try {
      const alarmReply = await tryHandleAlarmMessage(d, text, nowFn);
      if (alarmReply) return alarmReply;
    } catch (err) {
      // 闹钟链路异常绝不阻断聊天
    }
  }

  const fallbackPayload = typeof payload === 'string' ? payload : text;
  const wantsVision = withScreen || detectVisionIntent(text);
  if (!wantsVision) return chatService.sendMessage(payload);

  // 需要识图：若客户端不具备高层识图入口，退回普通聊天
  if (typeof chatService.sendScreenMessage !== 'function') {
    return chatService.sendMessage(fallbackPayload);
  }
  // 未配置识图/聊天密钥时不白闪截屏，直接走普通聊天返回优雅配置提示
  if (typeof chatService.canUseVision === 'function') {
    let visionReady = true;
    try {
      const v = await chatService.canUseVision();
      visionReady = !(v && v.ready === false);
    } catch (err) {
      visionReady = false;
    }
    if (!visionReady) {
      return chatService.sendMessage(fallbackPayload);
    }
  }
  if (!screenCapture || typeof screenCapture.capture !== 'function') {
    return chatService.sendMessage(fallbackPayload);
  }
  let shot = null;
  try {
    shot = await screenCapture.capture();
  } catch (err) {
    shot = { ok: false, code: 'capture-failed', message: err && err.message ? err.message : '截屏失败' };
  }
  if (!shot || shot.ok !== true || typeof shot.dataUrl !== 'string') {
    let at = '';
    try {
      const v = nowFn();
      at = v instanceof Date ? v.toISOString() : String(v || '');
    } catch (err) {
      at = '';
    }
    return {
      ok: true,
      reply: `哼……本喵刚想偷瞄一眼屏幕，结果没看成（${
        shot && shot.message ? shot.message : '截屏失败'
      }）。直接打字问本喵也一样啦。`,
      meta: {
        engine: 'vision-error',
        error: shot && shot.code ? shot.code : 'capture-failed',
        at,
      },
    };
  }
  return chatService.sendScreenMessage({
    text,
    images: [shot.dataUrl],
    screenshot: { width: shot.width, height: shot.height },
  });
}

module.exports = { dispatchChatMessage, tryHandleAlarmMessage, handleStudyFolderIntent };
