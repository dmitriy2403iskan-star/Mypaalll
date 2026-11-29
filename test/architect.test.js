// Тесты архитектора: проект в голове → сверка реалистичности → план → (стройка).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, validate, views, designBuilding, parseJson, PRIMITIVES } from '../src/building/architect.js';

const MILL = {
  name: 'Ветряная мельница',
  idea: 'Каменное основание, деревянная сужающаяся башня, коническая крыша, четыре лопасти с парусами на оси спереди',
  checklist: ['основание', 'башня', 'крыша', 'ось', 'лопасти', 'дверь'],
  parts: [
    { type: 'cylinder', center: [6, 6], y: 0, height: 4, radius: 4, block: 'cobblestone', floor: true },
    { type: 'cylinder', center: [6, 6], y: 4, height: 10, radius: 4, top_radius: 3, block: 'oak_planks' },
    { type: 'cone', center: [6, 6], y: 14, radius: 4, block: 'dark_oak_planks', spire: true },
    { type: 'line', from: [6, 11, 3], to: [6, 11, -1], block: 'spruce_log' },
    { type: 'arms', center: [6, 11, -1], plane: 'xy', count: 4, length: 7, width: 3, rotation: 45, block: 'spruce_fence', sail_block: 'white_wool', hub_block: 'spruce_log' },
    { type: 'clear', from: [6, 1, 2], to: [6, 2, 2] },
    { type: 'block', at: [6, 1, 2], block: 'oak_door' },
  ],
};
const CIRCLE = { name: 'Мельница', parts: [{ type: 'cylinder', center: [2, 2], y: 0, height: 3, radius: 2, block: 'oak_planks' }] };

test('Архитектор: мельница из деталей компилируется без ошибок, лопасти и крыша на месте', () => {
  const c = compile(MILL);
  const v = validate(c);
  assert.deepEqual(v.errors, []);
  assert.ok(c.size.h >= 18, `высота ${c.size.h}`);
  assert.ok(v.stats.materials.white_wool > 20, 'паруса');
  assert.equal(v.stats.doors, 1);
  assert.ok(c.ops.every((o) => o.x >= 0 && o.z >= 0), 'координаты сдвинуты к 0');
  const door = c.ops.find((o) => o.block === 'oak_door');
  assert.deepEqual(door.attach, [0, -1, 0]);
  const f = views(c.ops);
  assert.ok(f.front.split('\n').length >= 18);
});

test('Архитектор: висящие в воздухе лопасти и неизвестные блоки — ошибки', () => {
  const floating = compile({ parts: [...MILL.parts.filter((p) => p.type !== 'line')] });
  assert.ok(validate(floating).errors.some((e) => /висят в воздухе/.test(e)));
  const unknown = compile({ parts: [{ type: 'box', from: [0, 0, 0], to: [4, 3, 4], block: 'super_block', hollow: true }] });
  assert.ok(validate(unknown, { isKnownBlock: (b) => b !== 'super_block' }).errors.some((e) => /Неизвестные блоки/.test(e)));
  const blockedDoor = compile({ parts: [{ type: 'box', from: [0, 0, 0], to: [4, 3, 4], block: 'stone', hollow: true }, { type: 'block', at: [2, 1, 0], block: 'oak_door' }] });
  assert.ok(validate(blockedDoor).errors.some((e) => /Над дверью/.test(e)));
});

test('Архитектор: все детали рисуются', () => {
  for (const [type, p] of Object.entries({
    box: { from: [0, 0, 0], to: [2, 2, 2] }, cylinder: { center: [0, 0], height: 3 }, cone: { center: [0, 0], radius: 3 }, dome: { center: [0, 0, 0], radius: 3 },
    pyramid: { from: [0, 0], to: [4, 4] }, gable: { from: [0, 0], to: [6, 8] }, line: { from: [0, 0, 0], to: [5, 3, 0] }, arms: { center: [0, 5, 0] },
    block: { at: [0, 0, 0] }, pattern: { rows: ['XX'], legend: { X: 'stone' } },
  })) {
    let n = 0; PRIMITIVES[type]({ block: 'stone', ...p }, () => n++);
    assert.ok(n > 0, type);
  }
});

test('Архитектор: «круг 3 блока» отклоняется, проект исправляется по замечаниям', async () => {
  const calls = [];
  let designs = 0;
  const chat = async ({ system, messages }) => {
    calls.push(system.includes('рецензент') ? 'critic' : 'designer');
    if (system.includes('рецензент')) {
      const views = messages[0].content;
      const isMill = views.includes('white_wool');
      return { text: JSON.stringify(isMill ? { looks_like: 'мельница', score: 9, ok: true } : { looks_like: 'бочка', score: 2, ok: false, missing: ['лопасти', 'крыша'], fixes: ['добавь arms'] }) };
    }
    designs++;
    if (designs > 1) assert.match(messages.at(-1).content, /лопасти/); // замечания рецензента дошли до проектировщика
    return { text: `Вот проект:\n\`\`\`json\n${JSON.stringify(designs === 1 ? CIRCLE : MILL)}\n\`\`\`` };
  };
  const d = await designBuilding({ request: 'мельница', chat, isKnownBlock: () => true });
  assert.deepEqual(calls, ['designer', 'critic', 'designer', 'critic']);
  assert.equal(d.rounds, 2);
  assert.equal(d.review.score, 9);
  assert.ok(d.plan.ops.length > 300);
  assert.ok(d.plan.size.h >= 18);
  assert.match(d.plan.summary, /мельница/i);
});

test('Архитектор: битый JSON и ошибки физики не доходят до стройки', async () => {
  let n = 0;
  const chat = async ({ system }) => {
    if (system.includes('рецензент')) return { text: '{"score":8,"ok":true}' };
    n++;
    if (n === 1) return { text: 'не json' };
    return { text: JSON.stringify(n === 2 ? { parts: [{ type: 'arms', center: [0, 9, 0], block: 'stone' }] } : MILL) };
  };
  const d = await designBuilding({ request: 'мельница', chat, isKnownBlock: () => true });
  assert.equal(d.rounds, 3);
  assert.equal(n, 3);
  await assert.rejects(designBuilding({ request: 'x', chat: async () => ({ text: '{}' }), maxRounds: 2, isKnownBlock: () => true }));
});

test('parseJson: висячие запятые и комментарии', () => {
  assert.deepEqual(parseJson('```json\n{"a":[1,2,],} // ок\n```'), { a: [1, 2] });
});

test('Режимы стройки: настройка приложения и команды Java', async () => {
  const { buildMode, javaCommands } = await import('../src/building/commands.js');
  const { settings } = await import('../src/config.js');
  const { house } = await import('../src/building/blueprints.js');
  settings.data.agent.buildMode = 'layers';
  assert.equal(buildMode({}), 'layers');
  assert.equal(buildMode({ use_commands: true }), 'commands');
  settings.data.agent.buildMode = 'commands';
  assert.equal(buildMode({}), 'commands');
  assert.equal(buildMode({ use_commands: false }), 'layers');
  settings.data.agent.buildMode = 'layers';

  const cmds = javaCommands({ x: 100, y: 64, z: 200 }, house({ floors: 2 }).ops);
  assert.ok(cmds.some((c) => /^fill 100 64 200 100 64 206 oak_planks$/.test(c)), 'ряды сжаты в /fill');
  assert.ok(cmds.some((c) => /oak_door\[half=upper/.test(c)) && cmds.some((c) => /oak_door\[half=lower/.test(c)));
  assert.ok(cmds.some((c) => /ladder\[facing=east\]/.test(c)));
  assert.ok(cmds.some((c) => /red_bed\[part=head/.test(c)));
  const firstDoor = cmds.findIndex((c) => /door/.test(c));
  const lastPlain = cmds.findLastIndex((c) => /oak_planks$/.test(c));
  assert.ok(firstDoor > lastPlain, 'навесное ставится после стен');
  const c2 = compile(MILL);
  assert.ok(javaCommands({ x: 0, y: 64, z: 0 }, c2.ops).length < c2.ops.length, 'мельница сжата в меньшее число команд');
});
