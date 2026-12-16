'use strict';

/* 单元测试：src/main/alarm-parser.js（Task 3.1 模块 A：纯本地中文口语时间解析器） */
const test = require('node:test');
const assert = require('node:assert/strict');

const parser = require('../../src/main/alarm-parser.js');
const {
  parseAlarmText,
  looksLikeAlarmIntent,
  formatAlarmTime,
  buildAlarmReply,
  createAlarmAiExtractor,
  parseChineseNumber,
} = parser;

const NOW = new Date(2026, 11, 15, 10, 0, 0);
const MS = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi || 0, s || 0).getTime();

test('中文数字解析：一/二/两/五/十/十五/二十/三十/半/一百零五', () => {
  assert.equal(parseChineseNumber('一'), 1);
  assert.equal(parseChineseNumber('二'), 2);
  assert.equal(parseChineseNumber('两'), 2);
  assert.equal(parseChineseNumber('五'), 5);
  assert.equal(parseChineseNumber('十'), 10);
  assert.equal(parseChineseNumber('十一'), 11);
  assert.equal(parseChineseNumber('十五'), 15);
  assert.equal(parseChineseNumber('二十'), 20);
  assert.equal(parseChineseNumber('三十'), 30);
  assert.equal(parseChineseNumber('二十五'), 25);
  assert.equal(parseChineseNumber('一百零五'), 105);
  assert.equal(parseChineseNumber('半'), 0.5);
  assert.equal(parseChineseNumber('12'), 12);
  assert.equal(parseChineseNumber('abc'), null);
  assert.equal(parseChineseNumber(''), null);
});

test('相对时间正例：秒/分钟/小时/半小时/2个半小时/中文数字', () => {
  let r = parseAlarmText('10秒后提醒我喝水', NOW);
  assert.equal(r.kind, 'relative');
  assert.equal(r.title, '喝水');
  assert.equal(r.triggerAt, NOW.getTime() + 10000);

  r = parseAlarmText('25分钟后提醒喝水', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 25 * 60000);
  assert.equal(r.title, '喝水');

  r = parseAlarmText('半小时后提醒休息', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 30 * 60000);
  assert.equal(r.title, '休息');

  r = parseAlarmText('1小时30分钟后交报告', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 90 * 60000);
  assert.equal(r.title, '交报告');

  r = parseAlarmText('2个半小时后开会', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 150 * 60000);
  assert.equal(r.title, '开会');

  r = parseAlarmText('三分钟后提醒我关火', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 3 * 60000);
  assert.equal(r.title, '关火');

  r = parseAlarmText('十五分钟后提醒我', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 15 * 60000);
  assert.equal(r.title, '时间到啦！', '无事项时兜底');

  r = parseAlarmText('二十分钟后收衣服', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 20 * 60000);
  assert.equal(r.title, '收衣服');

  r = parseAlarmText('一个半小时后睡觉', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 90 * 60000);
  assert.equal(r.title, '睡觉');

  r = parseAlarmText('两个小时以后开会', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 120 * 60000);
  assert.equal(r.title, '开会');

  r = parseAlarmText('两小时半后休息', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 150 * 60000);
  assert.equal(r.title, '休息');

  r = parseAlarmText('过10秒提醒我喝水', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 10000);
  assert.equal(r.title, '喝水');
});

test('相对时间反例：非法/无时长不解析', () => {
  assert.equal(parseAlarmText('', NOW), null);
  assert.equal(parseAlarmText('   ', NOW), null);
  assert.equal(parseAlarmText(null, NOW), null);
  assert.equal(parseAlarmText('我喝水后睡觉', NOW), null);
  assert.equal(parseAlarmText('0秒后提醒我', NOW), null);
});

test('绝对时间正例：今天/明天/后天/时段换算/中文与冒号格式', () => {
  let r = parseAlarmText('今天下午3点提醒复习', NOW);
  assert.equal(r.kind, 'absolute');
  assert.equal(r.title, '复习');
  assert.equal(r.triggerAt, MS(2026, 12, 15, 15, 0, 0));

  r = parseAlarmText('晚上11点交作业', NOW);
  assert.equal(r.title, '交作业');
  assert.equal(r.triggerAt, MS(2026, 12, 15, 23, 0, 0));

  r = parseAlarmText('明天早上8点半背单词', NOW);
  assert.equal(r.title, '背单词');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 30, 0));

  r = parseAlarmText('14:30提醒开会', NOW);
  assert.equal(r.title, '开会');
  assert.equal(r.triggerAt, MS(2026, 12, 15, 14, 30, 0));

  r = parseAlarmText('下午三点提醒我交作业', NOW);
  assert.equal(r.title, '交作业');
  assert.equal(r.triggerAt, MS(2026, 12, 15, 15, 0, 0));

  r = parseAlarmText('明天上午十点开会', NOW);
  assert.equal(r.title, '开会');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 10, 0, 0));

  r = parseAlarmText('后天晚上8点交报告', NOW);
  assert.equal(r.title, '交报告');
  assert.equal(r.triggerAt, MS(2026, 12, 17, 20, 0, 0));

  r = parseAlarmText('提醒我明天上午十点开会', NOW);
  assert.equal(r.title, '开会');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 10, 0, 0));

  r = parseAlarmText('帮我定个闹钟，明天早上8点提醒我吃药', NOW);
  assert.equal(r.title, '吃药');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 0, 0));

  r = parseAlarmText('十点十五分提醒我', NOW);
  assert.equal(r.title, '时间到啦！');
  assert.equal(r.triggerAt, MS(2026, 12, 15, 10, 15, 0));

  r = parseAlarmText('8点一刻提醒我', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 15, 0), '当天 8:15 已过 → 顺延明天');

  r = parseAlarmText('中午1点吃饭', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 13, 0, 0));

  r = parseAlarmText('今天晚上12点睡觉', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 0, 0, 0));
});

test('绝对时间跨天规则：未明说今天且已过 → 顺延明天；明说今天不回滚', () => {
  const afternoon = new Date(2026, 11, 15, 15, 0, 0);
  let r = parseAlarmText('14:30提醒开会', afternoon);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 14, 30, 0));

  r = parseAlarmText('下午3点提醒复习', afternoon);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 15, 0, 0), '恰好等于当前时刻也顺延');

  const lateNight = new Date(2026, 11, 15, 23, 30, 0);
  r = parseAlarmText('晚上11点交作业', lateNight);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 23, 0, 0));

  r = parseAlarmText('今天下午3点提醒复习', afternoon);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 15, 0, 0), '明说今天固定今天');

  r = parseAlarmText('明天早上8点背单词', lateNight);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 0, 0));
});

test('普通聊天反例：绝不误拦', () => {
  for (const text of [
    '今天天气真好',
    '你觉得3点怎么样',
    '我想喝水',
    '明天会下雨吗',
    '你好呀',
    '提醒我为什么要学习',
    '我下午3点要开会好烦',
    '今天好累啊',
    '你在干嘛',
    '一点点小事而已',
    '一点儿也不困',
  ]) {
    assert.equal(parseAlarmText(text, NOW), null, `不应解析：${text}`);
  }
});

test('looksLikeAlarmIntent：意图判断正反例', () => {
  assert.equal(looksLikeAlarmIntent('设个闹钟'), true);
  assert.equal(looksLikeAlarmIntent('定个闹钟吧'), true);
  assert.equal(looksLikeAlarmIntent('提醒我喝水'), true);
  assert.equal(looksLikeAlarmIntent('到点叫我起床'), true);
  assert.equal(looksLikeAlarmIntent('今天天气真好'), false);
  assert.equal(looksLikeAlarmIntent(''), false);
  assert.equal(looksLikeAlarmIntent(null), false);
});

test('formatAlarmTime：今天/明天/月日/跨年/带秒', () => {
  assert.equal(formatAlarmTime(MS(2026, 12, 15, 18, 2, 0), NOW), '今天 18:02');
  assert.equal(formatAlarmTime(MS(2026, 12, 15, 18, 2, 15), NOW), '今天 18:02:15');
  assert.equal(formatAlarmTime(MS(2026, 12, 16, 8, 30, 0), NOW), '明天 08:30');
  assert.equal(formatAlarmTime(MS(2026, 12, 17, 20, 0, 0), NOW), '后天 20:00');
  assert.equal(formatAlarmTime(MS(2026, 12, 20, 8, 30, 0), NOW), '12月20日 08:30');
  assert.equal(formatAlarmTime(new Date(2027, 0, 2, 8, 30, 0).getTime(), NOW), '2027年1月2日 08:30');
  assert.equal(formatAlarmTime('bad', NOW), '');
});

test('buildAlarmReply：基米奈口吻，含准确响铃时间与事项', () => {
  const rel = parseAlarmText('10秒后提醒我喝水', NOW);
  const relReply = buildAlarmReply(rel, NOW);
  assert.ok(relReply.includes('喝水'));
  assert.ok(relReply.includes('今天 10:00:10'));
  assert.ok(relReply.includes('约10秒后'));
  assert.ok(relReply.includes('收到啦'));

  const abs = parseAlarmText('晚上11点交作业', NOW);
  const absReply = buildAlarmReply(abs, NOW);
  assert.ok(absReply.includes('交作业'));
  assert.ok(absReply.includes('今天 23:00'));
  assert.ok(absReply.includes('收到啦'));

  const fallback = buildAlarmReply({ title: '', triggerAt: NOW.getTime() + 60000, kind: 'relative' }, NOW);
  assert.ok(fallback.includes('时间到啦！'));
});

test('createAlarmAiExtractor：合法 JSON 解析；非 JSON/未配置/抛错/非意图均安全返回 null', async () => {
  const nowDate = new Date(2026, 11, 15, 10, 0, 0);
  const target = new Date(2026, 11, 15, 12, 0, 0);
  let calls = 0;
  const aiClient = {
    isReady: () => ({ ready: true }),
    sendChatMessage: async (input) => {
      calls += 1;
      assert.equal(input.stream, false);
      return {
        ok: true,
        content: '```json\n{"title":"交报告","triggerAt":"' + target.toISOString() + '"}\n```',
      };
    },
  };
  const aiConfigStore = { getConfig: () => ({ baseUrl: 'https://x/v1', apiKey: 'sk-x', chatModel: 'm' }) };
  const extract = createAlarmAiExtractor({ aiClient, aiConfigStore, now: () => nowDate });

  const parsed = await extract('提醒我明儿晌午交报告');
  assert.ok(parsed);
  assert.equal(parsed.title, '交报告');
  assert.equal(parsed.triggerAt, target.getTime());
  assert.equal(parsed.kind, 'absolute');
  assert.equal(calls, 1);

  // 普通聊天（无意图）不调用 AI
  assert.equal(await extract('今天天气真好'), null);
  assert.equal(calls, 1);

  // 未配置：不调用 sendChatMessage
  let notConfiguredCalls = 0;
  const notConfigured = createAlarmAiExtractor({
    aiClient: {
      isReady: () => ({ ready: false }),
      sendChatMessage: async () => {
        notConfiguredCalls += 1;
        return { ok: true, content: '' };
      },
    },
    aiConfigStore: { getConfig: () => null },
    now: () => nowDate,
  });
  assert.equal(await notConfigured('提醒我交报告'), null);
  assert.equal(notConfiguredCalls, 0);

  // 非 JSON 内容 / 抛错 / 过期时间 → null
  const badClient = {
    isReady: () => ({ ready: true }),
    sendChatMessage: async () => ({ ok: true, content: '我不知道你在说什么' }),
  };
  const badExtract = createAlarmAiExtractor({
    aiClient: badClient,
    aiConfigStore,
    now: () => nowDate,
  });
  assert.equal(await badExtract('提醒我交报告'), null);

  const throwExtract = createAlarmAiExtractor({
    aiClient: {
      isReady: () => ({ ready: true }),
      sendChatMessage: async () => {
        throw new Error('network down');
      },
    },
    aiConfigStore,
    now: () => nowDate,
  });
  assert.equal(await throwExtract('提醒我交报告'), null);

  const pastExtract = createAlarmAiExtractor({
    aiClient: {
      isReady: () => ({ ready: true }),
      sendChatMessage: async () => ({
        ok: true,
        content: JSON.stringify({ title: '过期', triggerAt: nowDate.getTime() - 1000 }),
      }),
    },
    aiConfigStore,
    now: () => nowDate,
  });
  assert.equal(await pastExtract('提醒我交报告'), null);
});

/* -------------------- 契约补充测试（Task 3.1 模块 A） -------------------- */

test('相对时间补充：半个小时/一个半小时/两小时半/钟头/分/秒钟/之后/以后/一刻钟', () => {
  let r = parseAlarmText('半个小时后提醒我', NOW);
  assert.equal(r.kind, 'relative');
  assert.equal(r.title, '时间到啦！');
  assert.equal(r.triggerAt, NOW.getTime() + 30 * 60000);

  r = parseAlarmText('一个半小时后提醒我开会', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 90 * 60000);
  assert.equal(r.title, '开会');

  r = parseAlarmText('1个半小时后提醒我开会', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 90 * 60000);
  assert.equal(r.title, '开会');

  r = parseAlarmText('两个小时后开会', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 120 * 60000);
  assert.equal(r.title, '开会');

  r = parseAlarmText('一个钟头后提醒我收衣服', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 60 * 60000);
  assert.equal(r.title, '收衣服');

  r = parseAlarmText('三十分钟后提醒我收衣服', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 30 * 60000);
  assert.equal(r.title, '收衣服');

  r = parseAlarmText('三分钟后提醒我关火', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 3 * 60000);
  assert.equal(r.title, '关火');

  r = parseAlarmText('2分30秒后提醒我关火', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 150000);
  assert.equal(r.title, '关火');

  r = parseAlarmText('10秒钟以后提醒我关灯', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 10000);
  assert.equal(r.title, '关灯');

  r = parseAlarmText('一刻钟后提醒我关火', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 15 * 60000);
  assert.equal(r.title, '关火');

  r = parseAlarmText('过一刻钟叫我', NOW);
  assert.equal(r.kind, 'relative');
  assert.equal(r.triggerAt, NOW.getTime() + 15 * 60000);
  assert.equal(r.title, '时间到啦！');

  r = parseAlarmText('30秒后提醒我看看汤', NOW);
  assert.equal(r.triggerAt, NOW.getTime() + 30000);
  assert.equal(r.title, '看看汤');
});

test('标题清洗：提醒套话/语气词/标点/空标题兜底', () => {
  let r = parseAlarmText('记得明天早上8点提醒我背单词呀', NOW);
  assert.equal(r.title, '背单词');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 0, 0));

  r = parseAlarmText('麻烦帮我定个闹钟，明天早上7点叫我起床', NOW);
  assert.equal(r.title, '起床');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 7, 0, 0));

  r = parseAlarmText('明天早上8点定个闹钟叫我起床', NOW);
  assert.equal(r.title, '起床');

  r = parseAlarmText('明天早上8点钟叫我起床', NOW);
  assert.equal(r.title, '起床');
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 0, 0));

  r = parseAlarmText('25分钟后提醒我喝水哦', NOW);
  assert.equal(r.title, '喝水');

  r = parseAlarmText('半小时后提醒我喝水吧', NOW);
  assert.equal(r.title, '喝水');

  r = parseAlarmText('10秒后提醒我，喝水！', NOW);
  assert.equal(r.title, '喝水');

  r = parseAlarmText('提醒我10秒后喝水', NOW);
  assert.equal(r.title, '喝水');
  assert.equal(r.triggerAt, NOW.getTime() + 10000);

  r = parseAlarmText('2个小时后叫我', NOW);
  assert.equal(r.title, '时间到啦！');

  r = parseAlarmText('明天下午3点提醒我', NOW);
  assert.equal(r.title, '时间到啦！');
  assert.equal(typeof r.triggerAt, 'number');
});

test('绝对时间补充：点钟/整/三刻/分秒/中文十一/今晚/明早/明晚/凌晨', () => {
  let r = parseAlarmText('明天下午3点三刻提醒我取快递', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 15, 45, 0));
  assert.equal(r.title, '取快递');

  r = parseAlarmText('明天早上7点05分提醒我出门', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 7, 5, 0));
  assert.equal(r.title, '出门');

  r = parseAlarmText('明天早上7点5分30秒提醒我出门', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 7, 5, 30));
  assert.equal(r.title, '出门');

  r = parseAlarmText('明天上午八点整提醒我开会', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 0, 0));
  assert.equal(r.title, '开会');

  r = parseAlarmText('十一点十五分提醒我开会', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 11, 15, 0));
  assert.equal(r.title, '开会');

  r = parseAlarmText('今晚8点提醒我追剧', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 20, 0, 0));
  assert.equal(r.title, '追剧');

  r = parseAlarmText('明早6点半叫我起床', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 6, 30, 0));
  assert.equal(r.title, '起床');

  r = parseAlarmText('明晚9点提醒我倒垃圾', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 21, 0, 0));
  assert.equal(r.title, '倒垃圾');

  r = parseAlarmText('14：30提醒开会', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 14, 30, 0));
  assert.equal(r.title, '开会');

  r = parseAlarmText('中午1点提醒我吃药', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 13, 0, 0));
  assert.equal(r.title, '吃药');

  r = parseAlarmText('中午12点提醒我吃饭', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 12, 0, 0));

  r = parseAlarmText('下午两点一刻提醒我开会', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 15, 14, 15, 0));
  assert.equal(r.title, '开会');

  r = parseAlarmText('晚上12点提醒我睡觉', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 0, 0, 0), '晚上12点视为次日0点');
  assert.equal(r.title, '睡觉');

  r = parseAlarmText('明天晚上12点提醒我睡觉', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 17, 0, 0, 0));

  r = parseAlarmText('8点提醒我', NOW);
  assert.equal(r.triggerAt, MS(2026, 12, 16, 8, 0, 0), '当天 8 点已过 → 顺延明天');
  assert.equal(r.title, '时间到啦！');
});

test('普通聊天反例（契约原句）：全部返回 null 且不抛异常', () => {
  for (const text of [
    '今天天气真好',
    '你觉得3点怎么样',
    '我想喝水',
    '明天会下雨吗',
    '下午3点要开会好烦',
    '你好呀',
    '提醒我为什么要学习',
    '下午3点要开会',
    '明天8点会下雨吗',
    '提醒我记得喝水',
    '',
    '   ',
  ]) {
    assert.equal(parseAlarmText(text, NOW), null, `不应解析：${JSON.stringify(text)}`);
  }
  for (const bad of [null, undefined, 123, {}, [], true]) {
    assert.equal(parseAlarmText(bad, NOW), null);
  }
});

test('looksLikeAlarmIntent：布尔返回、非字符串安全', () => {
  assert.equal(looksLikeAlarmIntent('明天早上8点提醒我'), true);
  assert.equal(looksLikeAlarmIntent('提醒一下'), true);
  assert.equal(looksLikeAlarmIntent('到点叫我起床'), true);
  assert.equal(looksLikeAlarmIntent('叫醒我'), true);
  assert.equal(looksLikeAlarmIntent('帮我定个闹钟'), true);
  assert.equal(looksLikeAlarmIntent('你觉得3点怎么样'), false);
  assert.equal(looksLikeAlarmIntent('你好呀'), false);
  assert.equal(looksLikeAlarmIntent('   '), false);
  assert.equal(looksLikeAlarmIntent(123), false);
  assert.equal(looksLikeAlarmIntent(undefined), false);
  assert.equal(typeof looksLikeAlarmIntent('提醒我'), 'boolean');
});

test('formatAlarmTime：带秒仅当天；跨年带年份；非法输入返回空串', () => {
  assert.equal(formatAlarmTime(MS(2026, 12, 15, 18, 2, 15), NOW), '今天 18:02:15');
  assert.equal(formatAlarmTime(MS(2026, 12, 16, 8, 30, 45), NOW), '明天 08:30');
  assert.equal(formatAlarmTime(MS(2026, 12, 15, 0, 5, 0), NOW), '今天 00:05');
  assert.equal(formatAlarmTime(MS(2026, 12, 20, 8, 30, 0), NOW), '12月20日 08:30');
  assert.equal(formatAlarmTime(MS(2027, 1, 2, 8, 30, 0), NOW), '2027年1月2日 08:30');
  assert.equal(formatAlarmTime(NaN, NOW), '');
});

test('buildAlarmReply：相对/绝对均含准确时间与事项；90 分钟文案', () => {
  const at = new Date(2026, 11, 15, 18, 2, 5);
  const parsed10 = parseAlarmText('10秒后提醒我喝水', at);
  assert.equal(
    buildAlarmReply(parsed10, at),
    '哼，本喵才不是专门替你记的呢——已经帮你定好闹钟：约10秒后（今天 18:02:15）提醒你「喝水」。到点可要乖乖点「收到啦」哦！'
  );

  const rel90 = parseAlarmText('1小时30分钟后交报告', NOW);
  const reply90 = buildAlarmReply(rel90, NOW);
  assert.ok(reply90.includes('约1小时30分钟后'));
  assert.ok(reply90.includes('今天 11:30'));
  assert.ok(reply90.includes('交报告'));

  const rel30 = parseAlarmText('半小时后提醒休息', NOW);
  assert.ok(buildAlarmReply(rel30, NOW).includes('约30分钟后'));

  const rel25 = parseAlarmText('25分钟后提醒喝水', NOW);
  assert.ok(buildAlarmReply(rel25, NOW).includes('约25分钟后'));

  const abs = parseAlarmText('明天早上8点半背单词', NOW);
  const absReply = buildAlarmReply(abs, NOW);
  assert.ok(absReply.includes('明天 08:30'));
  assert.ok(absReply.includes('「背单词」'));
  assert.ok(absReply.includes('收到啦'));

  assert.ok(buildAlarmReply(null, NOW).includes('时间到啦！'));
});

test('createAlarmAiExtractor：配置有效性/布尔 isReady/Date now/reply 字段/数值时间/边界', async () => {
  const nowDate = new Date(2026, 11, 15, 10, 0, 0);
  const validConfig = { baseUrl: 'https://x/v1', apiKey: 'sk-x', chatModel: 'm' };

  // getConfig 返回 {} → 视为未配置，不调用 sendChatMessage
  let emptyCalls = 0;
  const emptyConfigExtract = createAlarmAiExtractor({
    aiClient: {
      sendChatMessage: async () => {
        emptyCalls += 1;
        return { ok: true, content: '{"title":"x","triggerAt":1}' };
      },
    },
    aiConfigStore: { getConfig: () => ({}) },
    now: nowDate,
  });
  assert.equal(await emptyConfigExtract('提醒我交报告'), null);
  assert.equal(emptyCalls, 0);

  // 布尔 true 的 isReady + Date 类型 now + result.reply 字段 + 毫秒数字 triggerAt
  const targetMs = MS(2026, 12, 15, 12, 0, 0);
  let captured = null;
  const replyExtract = createAlarmAiExtractor({
    aiClient: {
      isReady: () => true,
      sendChatMessage: async (input) => {
        captured = input;
        return { ok: true, content: '', reply: JSON.stringify({ title: '', triggerAt: targetMs }) };
      },
    },
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  const viaReply = await replyExtract('提醒我中午交报告');
  assert.ok(viaReply);
  assert.equal(viaReply.title, '时间到啦！');
  assert.equal(viaReply.triggerAt, targetMs);
  assert.equal(viaReply.kind, 'absolute');
  assert.equal(captured.stream, false);
  assert.equal(captured.timeoutMs, 12000);
  assert.equal(captured.config, validConfig);
  assert.equal(captured.text, '提醒我中午交报告');
  assert.ok(typeof captured.systemPrompt === 'string' && captured.systemPrompt.includes('JSON'));

  // 布尔 false 的 isReady → null 且不调用
  let falseCalls = 0;
  const notReadyExtract = createAlarmAiExtractor({
    aiClient: {
      isReady: () => false,
      sendChatMessage: async () => {
        falseCalls += 1;
        return { ok: true, content: '{"title":"x","triggerAt":' + targetMs + '}' };
      },
    },
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  assert.equal(await notReadyExtract('提醒我交报告'), null);
  assert.equal(falseCalls, 0);

  // ok:false → null；无 sendChatMessage / getConfig 抛错 / 拒绝 → null；非字符串 → null
  const okFalse = createAlarmAiExtractor({
    aiClient: { sendChatMessage: async () => ({ ok: false, code: 'x' }) },
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  assert.equal(await okFalse('提醒我交报告'), null);

  const noMethod = createAlarmAiExtractor({
    aiClient: {},
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  assert.equal(await noMethod('提醒我交报告'), null);

  const getConfigThrows = createAlarmAiExtractor({
    aiClient: { sendChatMessage: async () => ({ ok: true, content: '{}' }) },
    aiConfigStore: { getConfig: () => { throw new Error('disk'); } },
    now: nowDate,
  });
  assert.equal(await getConfigThrows('提醒我交报告'), null);

  const rejects = createAlarmAiExtractor({
    aiClient: { sendChatMessage: async () => { throw new Error('network'); } },
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  assert.equal(await rejects('提醒我交报告'), null);
  assert.equal(await rejects(123), null);
  assert.equal(await rejects('   '), null);

  // 超出 now 之后 60 天 → null；恰好 60 天 → 通过
  const farExtract = createAlarmAiExtractor({
    aiClient: {
      sendChatMessage: async () => ({
        ok: true,
        content: JSON.stringify({ title: '太久', triggerAt: nowDate.getTime() + 60 * 86400000 + 1 }),
      }),
    },
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  assert.equal(await farExtract('提醒我交报告'), null);

  const edgeExtract = createAlarmAiExtractor({
    aiClient: {
      sendChatMessage: async () => ({
        ok: true,
        content: JSON.stringify({ title: '边界', triggerAt: nowDate.getTime() + 60 * 86400000 }),
      }),
    },
    aiConfigStore: { getConfig: () => validConfig },
    now: nowDate,
  });
  const edge = await edgeExtract('提醒我交报告');
  assert.ok(edge);
  assert.equal(edge.title, '边界');
});
