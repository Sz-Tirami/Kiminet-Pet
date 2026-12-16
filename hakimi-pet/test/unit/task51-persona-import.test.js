'use strict';

/**
 * Task 5.1 模块 B 单测：双人设（猫娘 + userPersona）向后兼容 / chat-service 注入
 * + parsePersonaFile（.txt / .md / .json：SillyTavern v1/v2 与通用字段）。全程 os.tmpdir()。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const personaMod = require('../../src/main/persona-store.js');
const personaImportMod = require('../../src/main/persona-import.js');
const { createChatService } = require('../../src/main/chat-service.js');

function tmpDir(t, prefix = 'hk-task51-persona-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* ignore */
    }
  });
  return dir;
}

test('persona-store：userPersona 默认空字符串；旧版 persona.json（仅 persona/text）自动补空', (t) => {
  const dataDir = tmpDir(t);
  const store = personaMod.createPersonaStore({ dataDir });
  const def = store.getPersona();
  assert.equal(def.userPersona, '');
  assert.equal(store.getUserPersona(), '');
  assert.equal(fs.existsSync(path.join(dataDir, 'persona.json')), false, '只读不得创建文件');

  // 旧版文件只含 text + updatedAt
  fs.writeFileSync(
    path.join(dataDir, 'persona.json'),
    JSON.stringify({ version: 1, text: '旧版猫娘人设', updatedAt: '2026-01-01T00:00:00.000Z' }),
    'utf8'
  );
  const old = personaMod.createPersonaStore({ dataDir }).getPersona();
  assert.equal(old.text, '旧版猫娘人设');
  assert.equal(old.userPersona, '');
  assert.equal(old.isDefault, false);
});

test('persona-store：savePersona 同时/局部保存 { persona, userPersona }，上限 4000；resetPersona 支持分别重置', (t) => {
  const dataDir = tmpDir(t);
  const store = personaMod.createPersonaStore({ dataDir });
  const file = path.join(dataDir, 'persona.json');

  const r1 = store.savePersona({ persona: '板着脸的猫娘', userPersona: '我是大二学生小王' });
  assert.equal(r1.ok, true);
  assert.equal(r1.persisted, true);
  assert.equal(r1.persona.text, '板着脸的猫娘');
  assert.equal(r1.persona.userPersona, '我是大二学生小王');
  const disk1 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk1.text, '板着脸的猫娘');
  assert.equal(disk1.userPersona, '我是大二学生小王');
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.endsWith('.tmp')), []);

  // 局部只保存 userPersona，保留猫娘人设
  const r2 = store.savePersona({ userPersona: '喜欢被温柔督促' });
  assert.equal(r2.persona.text, '板着脸的猫娘');
  assert.equal(r2.persona.userPersona, '喜欢被温柔督促');

  // 局部只保存猫娘人设，保留 userPersona
  const r3 = store.savePersona({ text: '新的猫娘人设' });
  assert.equal(r3.persona.text, '新的猫娘人设');
  assert.equal(r3.persona.userPersona, '喜欢被温柔督促');

  // 旧字符串接口仍然兼容（保留 userPersona）
  const r4 = store.savePersona('旧接口人设');
  assert.equal(r4.persona.text, '旧接口人设');
  assert.equal(r4.persona.userPersona, '喜欢被温柔督促');

  // 上限 4000
  const long = '主'.repeat(5000);
  const r5 = store.savePersona({ userPersona: long });
  assert.equal(r5.persona.userPersona.length, 4000);

  // 重置主人设定：只清空 userPersona，保留猫娘人设
  const r6 = store.resetPersona('userPersona');
  assert.equal(r6.ok, true);
  assert.equal(r6.persona.userPersona, '');
  assert.equal(r6.persona.text, '旧接口人设');
  assert.equal(r6.persona.isDefault, false);

  // 重置猫娘人设：恢复默认但不影响 userPersona
  store.savePersona({ userPersona: '保留我' });
  const r7 = store.resetPersona();
  assert.equal(r7.persona.isDefault, true);
  assert.equal(r7.persona.text, personaMod.DEFAULT_PERSONA_TEXT);
  assert.equal(r7.persona.userPersona, '保留我');

  // 新实例读盘一致
  const fresh = personaMod.createPersonaStore({ dataDir }).getPersona();
  assert.equal(fresh.isDefault, true);
  assert.equal(fresh.userPersona, '保留我');
});

test('chat-service：userPersona 非空时在猫娘人设后附加【关于主人（User）的设定】，为空不追加任何多余文字', async (t) => {
  const dataDir = tmpDir(t);
  const store = personaMod.createPersonaStore({ dataDir });
  store.savePersona({ persona: '你是傲娇猫娘。', userPersona: '主人叫小王，正在备考高数。' });

  const calls = [];
  const aiClient = {
    isReady: () => ({ ready: true }),
    async sendChatMessage(req) {
      calls.push(req);
      return { ok: true, content: '哼，本喵知道了。', model: 'mock-model', latencyMs: 3 };
    },
  };
  const svc = createChatService({
    aiClient,
    config: { presetId: 'local', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', chatModel: 'm' },
    personaStore: store,
  });

  const r1 = await svc.sendMessage('你好呀');
  assert.equal(r1.ok, true);
  const p1 = calls[0].systemPrompt;
  assert.ok(p1.startsWith('你是傲娇猫娘。'));
  assert.ok(p1.includes('【关于主人（User）的设定】\n主人叫小王，正在备考高数。'));
  assert.ok(p1.indexOf('你是傲娇猫娘。') < p1.indexOf('【关于主人（User）的设定】'));

  // 清空 userPersona => 不追加任何多余文字，提示词与旧版一致
  store.savePersona({ userPersona: '' });
  await svc.sendMessage('再问一次');
  const p2 = calls[1].systemPrompt;
  assert.equal(p2.startsWith('你是傲娇猫娘。'), true);
  assert.equal(p2.includes('【关于主人（User）的设定】'), false);
  assert.equal(p2.includes('userPersona'), false);

  // 空白 userPersona 也不追加
  store.savePersona({ userPersona: '   \n  ' });
  await svc.sendMessage('第三次');
  assert.equal(calls[2].systemPrompt.includes('【关于主人（User）的设定】'), false);
});

test('parsePersonaFile：.txt / .md 直接返回 UTF-8 文本（去 BOM）', () => {
  const txt = personaMod.parsePersonaFile('a.txt', '\uFEFF你是猫娘\n喜欢学习');
  assert.equal(txt, '你是猫娘\n喜欢学习');
  const md = personaMod.parsePersonaFile('b.md', '# 标题\n\n正文内容');
  assert.equal(md, '# 标题\n\n正文内容');
  const filePath = path.join(os.tmpdir(), `hk-persona-${process.pid}-${Date.now()}.txt`);
  try {
    fs.writeFileSync(filePath, '从文件读取的人设', 'utf8');
    assert.equal(personaMod.parsePersonaFile(filePath), '从文件读取的人设');
  } finally {
    try {
      fs.unlinkSync(filePath);
    } catch (err) {
      /* ignore */
    }
  }
});

test('parsePersonaFile：SillyTavern v2（data 嵌套）/ v1（顶层）角色卡智能拼中文小标题', () => {
  const v2 = JSON.stringify({
    spec: 'chara_card_v2',
    data: {
      name: '星野',
      description: '来自星空的猫娘',
      personality: '傲娇、嘴硬心软',
      scenario: '在桌面陪伴主人学习',
      system_prompt: '始终保持猫娘口吻',
      first_mes: '哼，又在偷懒？',
      mes_example: '<START>\n{{user}}: 你好\n{{char}}: 喵。',
    },
  });
  const outV2 = personaMod.parsePersonaFile('card.json', v2);
  for (const needle of ['【角色名称】', '星野', '【角色描述】', '来自星空的猫娘', '【性格】', '傲娇、嘴硬心软', '【场景】', '在桌面陪伴主人学习', '【系统提示词】', '始终保持猫娘口吻', '【开场白】', '哼，又在偷懒？', '【对话示例】']) {
    assert.ok(outV2.includes(needle), `v2 解析应包含 ${needle}`);
  }
  assert.equal(outV2.includes('"spec"'), false);

  const v1 = JSON.stringify({
    name: '旧版卡片',
    description: '顶层描述',
    personality: '安静',
    first_mes: '你好',
  });
  const outV1 = personaMod.parsePersonaFile('v1.json', v1);
  assert.ok(outV1.includes('【角色名称】\n旧版卡片'));
  assert.ok(outV1.includes('【角色描述】\n顶层描述'));
  assert.ok(outV1.includes('【性格】\n安静'));
  assert.ok(outV1.includes('【开场白】\n你好'));
});

test('parsePersonaFile：通用 JSON 字段（persona/userPersona/text/content/prompt）与未知 JSON 回退', () => {
  const both = personaMod.parsePersonaFile(
    'g.json',
    JSON.stringify({ persona: '猫娘设定A', userPersona: '主人设定B' })
  );
  assert.ok(both.includes('猫娘设定A'));
  assert.ok(both.includes('主人设定B'));
  assert.ok(both.includes('【人设】'));
  assert.ok(both.includes('【关于主人（User）的设定】'));

  assert.equal(personaMod.parsePersonaFile('t.json', JSON.stringify({ text: '只取 text 字段' })), '只取 text 字段');
  assert.equal(personaMod.parsePersonaFile('c.json', JSON.stringify({ content: '只取 content' })), '只取 content');
  assert.equal(personaMod.parsePersonaFile('p.json', JSON.stringify({ prompt: '只取 prompt' })), '只取 prompt');
  assert.equal(personaMod.parsePersonaFile('u.json', JSON.stringify({ userPersona: '只取主人设定' })), '只取主人设定');

  const unknown = personaMod.parsePersonaFile('x.json', JSON.stringify({ foo: 1, bar: 'baz' }));
  assert.ok(unknown.includes('"foo": 1'));
  assert.ok(unknown.includes('"bar": "baz"'));

  assert.equal(personaMod.parsePersonaFile('bad.json', '{ not json'), '{ not json');

  // 独立入口别名同源
  assert.equal(typeof personaImportMod.parsePersonaFile, 'function');
  assert.equal(personaImportMod.parsePersonaFile('a.txt', 'abc'), 'abc');
});
