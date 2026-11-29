// Тесты: генератор построек, база крафтов, лимиты.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mypal-feat-'));
fs.mkdirSync(path.join(process.env.DATA_DIR, 'recipes'));
// своя запись в формате спецификации (как будет из TXT)
fs.writeFileSync(path.join(process.env.DATA_DIR, 'recipes', 'custom.json'), JSON.stringify([
  { id: 'minecraft:magic_wand', introduced_in: '1.99', recipe: { type: 'crafting_shaped', station: 'crafting_table', pattern: [['minecraft:stick']], output: { count: 1 } } },
  { id: 'minecraft:stick', recipes: [{ type: 'crafting_shaped', station: 'inventory', pattern: [['minecraft:dead_bush']], output: { count: 1 }, recipe_introduced_in: '1.0' }] },
]));

const md = (await import('minecraft-data')).default;
const { RecipeDB, cmpVersion } = await import('../src/knowledge/recipes.js');
const { house, custom, simple, billOfMaterials } = await import('../src/building/blueprints.js');
const { isLimitError, parseHeaders, usage, LimitExhaustedError } = await import('../src/llm/usage.js');
const { settings } = await import('../src/config.js');

const db = new RecipeDB(md('1.20.4'));

test('Рецепт: точная матрица, слоты, 3x3', () => {
  const r = db.record('iron_pickaxe').recipes[0];
  assert.deepEqual(r.pattern, [['iron_ingot', 'iron_ingot', 'iron_ingot'], [null, 'stick', null], [null, 'stick', null]]);
  assert.deepEqual(r.slots, { iron_ingot: [0, 1, 2], stick: [4, 7] });
  assert.equal(r.allowed_grid, '3x3');
  assert.equal(r.requires_crafting_table, true);
});

test('Рецепт: 2x2 в инвентаре, двери ×3, вариации отдельно', () => {
  assert.equal(db.record('crafting_table').recipes[0].allowed_grid, '2x2');
  assert.equal(db.record('oak_door').recipes[0].output.count, 3);
  const picks = db.family('pickaxe');
  for (const p of ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'golden_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']) assert.ok(picks.includes(p));
});

test('Smithing и плавка', () => {
  const n = db.record('netherite_pickaxe').recipes[0];
  assert.equal(n.station, 'smithing_table');
  assert.ok(n.ingredients.diamond_pickaxe && n.ingredients.netherite_ingot);
  assert.equal(db.record('glass').recipes[0].type, 'smelting');
});

test('Проверка версий', () => {
  assert.equal(new RecipeDB(md('1.16.5')).record('cherry_door').exists_in_version, false);
  assert.equal(new RecipeDB(md('1.20.4')).record('cherry_door').exists_in_version, true);
  assert.equal(cmpVersion('1.20.4', '1.20'), 1);
  assert.equal(cmpVersion('1.19', '1.20'), -1);
});

test('Свои записи из data/recipes подмешиваются', () => {
  const stick = db.record('stick');
  assert.ok(stick.recipes.some((r) => r.source === 'custom' && r.ingredients.dead_bush === 1));
});

test('План крафта: каменная кирка с нуля и с инвентарём', () => {
  const p = db.craftPlan('stone_pickaxe', 1, {});
  assert.equal(p.gather.cobblestone, 3);
  assert.ok(Object.keys(p.gather).some((k) => k.endsWith('_log')));
  assert.equal(p.steps.at(-1).item, 'stone_pickaxe');
  const p2 = db.craftPlan('stone_pickaxe', 1, { cobblestone: 5, stick: 4 });
  assert.deepEqual(p2.gather, {});
  assert.equal(p2.steps.length, 1);
  const iron = db.craftPlan('iron_ingot', 3, {});
  assert.equal(iron.gather.raw_iron, 3); // плавка из сырья, а не разбор блока
});

test('Дом без подвала и с подвалом', () => {
  const a = house({ width: 7, length: 7 });
  const b = house({ width: 7, length: 7, basement: true, basement_depth: 3 });
  assert.ok(!a.ops.some((o) => o.y < 0));
  assert.ok(b.ops.some((o) => o.dig && o.y === -3));
  assert.ok(b.ops.some((o) => o.block === 'ladder' && o.y < 0), 'в подвал ведёт лестница');
  assert.ok(!a.ops.some((o) => o.block === 'ladder'), 'одноэтажному дому без подвала лестница не нужна');
  assert.match(a.summary, /без подвала/);
  assert.match(b.summary, /подвал-кладовая глубиной 3/);
  // подвал — комната: каменные стены и пол, свет на стенах, сундуки; в доме — мебель
  assert.ok(b.ops.some((o) => o.block === 'stone_bricks' && o.y === -2 && (o.x === 0 || o.z === 0)), 'стены подвала');
  assert.ok(b.ops.some((o) => o.block === 'chest' && o.y === -3), 'сундуки в подвале');
  assert.ok(b.ops.some((o) => o.block === 'torch' && o.y < 0 && o.attach[1] === 0), 'факел в подвале на стене');
  for (const it of ['crafting_table', 'furnace', 'chest', 'bookshelf']) assert.ok(a.ops.some((o) => o.block === it && o.y === 1), `в доме ${it}`);
  assert.ok(a.ops.some((o) => /_bed$/.test(o.block)), 'кровать');
  assert.ok(!a.ops.some((o) => o.block === 'torch' && o.attach[1] === -1), 'факелы не на полу');
  assert.ok(a.ops.some((o) => o.block === 'oak_log'), 'углы из брёвен');
  assert.ok(!house({ furnish: false }).ops.some((o) => o.block === 'crafting_table'), 'мебель можно отключить');
});

test('Двухэтажный дом: окна, дверь, лестница, материалы', () => {
  const h = house({ floors: 2, wall_material: 'cobblestone', window_material: 'glass', roof: 'flat' });
  const bill = billOfMaterials(h.ops);
  assert.ok(bill.cobblestone > 50);
  assert.ok(bill.glass > 0);
  assert.equal(bill.oak_door, 1);
  assert.ok(bill.ladder >= 4);
  // проём двери не заставлен стеной
  assert.ok(!h.ops.some((o) => o.x === 3 && o.z === 0 && o.y === 2 && o.block));
});

test('Свой чертёж и простые формы', () => {
  const c = custom({ layers: [['PPP', 'P-P', 'PPP'], ['G.G']], legend: ['P=oak_planks', 'G=glass'], base_y: -1 });
  assert.equal(billOfMaterials(c.ops).oak_planks, 8);
  assert.ok(c.ops.some((o) => o.dig && o.y === -1));
  assert.throws(() => custom({ layers: [['X']], legend: {} }), /legend/);
  assert.equal(simple('pit', { width: 2, length: 2, height: 2 }).ops.length, 8);
});

test('Лимиты: классификация ошибок и заголовков', () => {
  assert.equal(isLimitError(429, '{"error":{"code":"insufficient_quota"}}').level, 'exhausted');
  assert.equal(isLimitError(429, 'RESOURCE_EXHAUSTED: Quota exceeded').level, 'exhausted');
  assert.equal(isLimitError(400, 'Your credit balance is too low').level, 'exhausted');
  assert.equal(isLimitError(429, 'rate limited').level, 'warning');
  assert.equal(isLimitError(500, 'oops'), null);
  const h = parseHeaders(new Headers({ 'anthropic-ratelimit-tokens-limit': '1000', 'anthropic-ratelimit-tokens-remaining': '50' }));
  assert.deepEqual([h.limitTokens, h.remainingTokens], [1000, 50]);
});

test('Лимиты: предупреждение при остатке ≤ порога и один раз за эпизод', () => {
  const events = [];
  usage.on('warning', (e) => events.push(['warning', e]));
  usage.on('exhausted', (e) => events.push(['exhausted', e]));
  const headers = (rem) => new Headers({ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': String(rem) });
  usage.record('openai', { inputTokens: 10, outputTokens: 5, headers: headers(50) });
  assert.equal(events.length, 0);
  usage.record('openai', { headers: headers(8) });
  usage.record('openai', { headers: headers(7) });
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'warning');
  assert.equal(events[0][1].percent, 8);
  usage.record('openai', { headers: headers(0) });
  assert.equal(events.at(-1)[0], 'exhausted', 'с warning эскалирует до exhausted');
});

test('Лимиты: свой дневной бюджет блокирует запросы', async () => {
  settings.update({ limits: { dailyTokenBudget: 100 } });
  usage.record('gemini', { inputTokens: 80, outputTokens: 30 });
  assert.ok(usage.budgetExhausted('gemini'));
  const { chat } = await import('../src/llm/router.js');
  await assert.rejects(chat({ provider: 'gemini', messages: [] }), LimitExhaustedError);
  settings.update({ limits: { dailyTokenBudget: 0 } });
});

test('Bedrock: чертёж → команды /fill и /setblock', async () => {
  const { opsToCommands } = await import('../src/bedrock/actions.js');
  const { BEDROCK_ACTIONS, ACTIONS } = await import('../src/actions/index.js');
  const plain = { width: 5, length: 5, basement: true, basement_depth: 2, roof: 'flat', furnish: false, corner_material: 'none' };
  const cmds = opsToCommands({ x: 10, y: 64, z: 20 }, house(plain).ops);
  assert.ok(cmds.some((c) => /^fill \S+ \S+ \S+ \S+ \S+ \S+ air$/.test(c)), 'подвал копается через /fill … air');
  assert.ok(cmds.some((c) => c.startsWith('fill ') && c.endsWith(' oak_planks')), 'ряды блоков сжаты в /fill');
  assert.ok(cmds.some((c) => c.includes('wooden_door ["upper_block_bit"=true]')), 'дверь — две половины, Bedrock-id');
  assert.ok(cmds.some((c) => c.includes('ladder ["facing_direction"=5]')), 'лестница повернута от стены');
  assert.ok(cmds.length < house(plain).ops.length / 2, 'команд заметно меньше, чем блоков');
  // копание идёт раньше установки
  assert.ok(cmds.findIndex((c) => c.endsWith(' air')) < cmds.findIndex((c) => c.endsWith(' oak_planks')));
  const names = BEDROCK_ACTIONS.map((a) => a.name);
  for (const n of ['follow_player', 'build_house', 'run_command', 'plan_crafting', 'remember']) assert.ok(names.includes(n), n);
  assert.ok(names.includes('collect_blocks') && names.includes('place_block') && names.includes('craft_item'), 'в Bedrock есть добыча, установка и крафт руками');
  assert.equal(new Set(names).size, names.length, 'без дубликатов');
  assert.ok(ACTIONS.find((a) => a.name === 'build_structure').parameters.properties.type.enum.includes('hut'), 'старый тип hut сохранён');
});

test('Версии: Java 1.16.5 – новейшая, Bedrock 1.16.201 – новейшая', async () => {
  const { supportedVersions, checkVersion } = await import('../src/versions.js');
  const v = supportedVersions();
  assert.equal(v.java.min, '1.16.5');
  assert.equal(v.bedrock.min, '1.16.201');
  assert.ok(v.java.list.includes('1.16.5') && v.java.list.includes(v.java.max));
  assert.ok(v.bedrock.list.includes('1.16.201') && v.bedrock.list.includes(v.bedrock.max));
  assert.equal(checkVersion('java', '1.16.5'), null);
  assert.equal(checkVersion('java', v.java.max), null);
  assert.match(checkVersion('java', '1.12.2'), /слишком старая/);
  assert.match(checkVersion('java', '99.1'), /новее/);
  assert.equal(checkVersion('bedrock', '1.16.201'), null);
  // база крафтов работает на самой старой и самой новой Java
  assert.ok(new RecipeDB(md('1.16.5')).record('iron_pickaxe').recipes.length);
  assert.ok(new RecipeDB(md(v.java.max)).record('iron_pickaxe').recipes.length);
});

test('Bedrock: старые версии — data-значения и старый /execute', async () => {
  const { blockArg, execAt } = await import('../src/bedrock/blocks.js');
  assert.equal(blockArg('oak_planks', '1.16.201'), 'planks');
  assert.equal(blockArg('spruce_planks', '1.16.201'), 'planks 1');
  assert.equal(blockArg('red_wool', '1.16.201'), 'wool 14');
  assert.equal(blockArg('oak_door', '1.16.201', { upper_block_bit: true }, 8), 'wooden_door 8');
  assert.equal(blockArg('spruce_planks', '1.20.0'), 'planks ["wood_type"="spruce"]');
  assert.equal(blockArg('oak_planks', '1.26.60'), 'oak_planks');
  assert.equal(blockArg('stone_bricks', '1.26.60'), 'stone_bricks');
  assert.equal(execAt('1.16.201', 'Steve', 'tp @s ~ ~ ~'), 'execute Steve ~ ~ ~ tp @s ~ ~ ~');
  assert.equal(execAt('1.16.201', 'Steve', 'tp @s ^1 ^ ^-2', 'Alex'), 'execute Steve ~ ~ ~ tp Alex ^1 ^ ^-2');
  assert.equal(execAt('1.26.60', 'Steve', 'tp @s ^1 ^ ^-2', 'Alex'), 'execute at Steve run tp @s ^1 ^ ^-2');
  assert.equal(execAt('1.26.60', 'Big Steve', 'tp @s ~ ~ ~'), 'execute at "Big Steve" run tp @s ~ ~ ~');
  assert.equal(execAt('1.26.60', 'Steve', 'tp @s ~ ~ ~'), 'execute at Steve run tp @s ~ ~ ~');
});

test('Режимы игры: инструменты и правила зависят от выживания/креатива', async () => {
  const { actionAllowed, modePrompt, normalizeMode, modeProfile } = await import('../src/agent/modes.js');
  const { toolSchemas } = await import('../src/actions/index.js');
  const names = (mode, edition = 'java') => toolSchemas({ gameMode: mode, edition }).map((t) => t.name);
  // выживание: добыча и крафт есть, get_item нет
  assert.ok(names('survival').includes('collect_blocks') && names('survival').includes('craft_item'));
  assert.ok(!names('survival').includes('get_item'));
  // креатив: наоборот
  assert.ok(names('creative').includes('get_item') && names('creative').includes('build_house'));
  assert.ok(!names('creative').includes('collect_blocks') && !names('creative').includes('eat'));
  // приключение: нельзя строить; наблюдатель: только движение и разговор
  assert.ok(!names('adventure').includes('build_house') && names('adventure').includes('attack'));
  assert.ok(!names('spectator').includes('attack') && names('spectator').includes('follow_player'));
  // Bedrock: правила те же, что в Java
  assert.ok(!names('adventure', 'bedrock').includes('build_house') && names('adventure', 'bedrock').includes('attack'));
  assert.ok(names('creative', 'bedrock').includes('get_item') && !names('survival', 'bedrock').includes('get_item'));
  for (const a of ['attack', 'eat', 'equip', 'drop_items', 'give_items', 'sleep_in_bed', 'store_in_chest', 'take_from_chest', 'smelt_item', 'pickup_items', 'build_rooms', 'describe_building', 'remove_in_building', 'place_in_building', 'remove_room']) {
    assert.ok(names('survival', 'bedrock').includes(a), `в Bedrock есть ${a}`);
  }
  assert.equal(normalizeMode('creative_spectator'), 'spectator');
  assert.equal(normalizeMode(1), 'creative');
  assert.equal(modeProfile('creative').reflex.eat, false);
  assert.equal(modeProfile('survival').reflex.flee, true);
  assert.match(modePrompt('creative'), /get_item/);
  assert.match(modePrompt('survival'), /добывать/);
  assert.equal(actionAllowed('collect_blocks', 'creative'), false);
});

test('Дом из комнат: план, проходы, лестница, мебель, осмотр, снос комнаты', async () => {
  const { roomsPlan, roomBoxes, describeBuilding, findRoom, roomDemolition, itemName } = await import('../src/building/rooms.js');
  const p = roomsPlan({ rooms: [
    { name: 'кухня', floor: 0, width: 6, length: 6, furniture: ['печь', 'верстак'] },
    { name: 'гостиная', floor: 0, width: 6, length: 6 },
    { name: 'спальня', floor: 1, x: 0, z: 0, width: 6, length: 6, furniture: ['кровать'] },
  ] });
  assert.equal(itemName('верстак'), 'crafting_table');
  assert.equal(p.rooms[1].x, 5, 'соседние комнаты делят стену');
  assert.ok(p.ops.some((o) => o.dig && o.x === 5 && o.y === 1), 'проход между кухней и гостиной');
  assert.ok(p.ops.some((o) => o.block === 'ladder' && o.y === 4), 'лестница на 2 этаж');
  assert.ok(p.ops.some((o) => /_door$/.test(o.block || '')), 'входная дверь');
  const world = new Map(); for (const o of p.ops) world.set(`${o.x},${o.y},${o.z}`, o.dig ? 'air' : o.block);
  const b = { name: 'дом', origin: { x: 0, y: 0, z: 0 }, floorHeight: p.floorHeight, rooms: roomBoxes(p.rooms, { x: 0, y: 0, z: 0 }, p.floorHeight) };
  const text = describeBuilding(b, (x, y, z) => ({ name: world.get(`${x},${y},${z}`) || 'air' }));
  assert.match(text, /кухня.*crafting_table/s);
  assert.match(text, /2 этаж[\s\S]*red_bed/);
  const bedroom = findRoom(b, 'спальн', 1);
  const cells = roomDemolition(b, bedroom);
  assert.ok(cells.length > 0 && !cells.some((c) => c.y === 4 && c.x <= 5 && c.z <= 5), 'пол спальни = потолок кухни — не сносится');
});


test('Постройки из фигур: валун, статуя, вырез проёма', async () => {
  const { shapes } = await import('../src/building/shapes.js');
  const rock = shapes({ parts: [{ shape: 'rock', material: 'stone', radius: 5 }] });
  assert.ok(rock.ops.length > 100 && rock.ops.every((o) => o.y >= 0 && o.x >= 0 && o.z >= 0), 'валун стоит на земле, угол в 0,0');
  const statue = shapes({ parts: [
    { shape: 'stepped_pyramid', material: 'stone_bricks', width: 13 },
    { shape: 'cone', material: 'oxidized_copper', y: 7, radius: 3.5, top_radius: 2, height: 12 },
    { shape: 'sphere', material: 'oxidized_copper', y: 19, radius: 2 },
    { shape: 'line', material: 'gold_block', from: [2, 16, 0], to: [4, 26, 0] },
  ] });
  assert.ok(statue.size.h >= 27 && statue.ops.length > 500);
  const box = shapes({ parts: [{ shape: 'box', material: 'stone', width: 5, height: 3 }, { shape: 'box', material: 'air', width: 1, length: 5, height: 2 }] });
  assert.equal(box.ops.length, 75 - 10, 'air вырезает');
  assert.throws(() => shapes({ parts: [{ shape: 'blob' }] }), /Неизвестная фигура/);
});

test('Охрана построек: дом не ресурс, камень у дерева — можно', async () => {
  const { protectedReason, isArtificial, planBox, overlapZone } = await import('../src/bedrock/protect.js');
  const { findBlocksNear, blockMatcher } = await import('../src/bedrock/handsActions.js');
  const world = new Map();
  const put = (x, y, z, name) => world.set(`${x},${y},${z}`, name);
  for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) { put(x, 63, z, 'stone'); put(x, 64, z, 'grass_block'); }
  for (let y = 65; y <= 67; y++) { put(5, y, 5, 'cobblestone'); put(6, y, 5, 'oak_log'); put(7, y, 5, 'oak_planks'); } // стена дома
  for (let y = 65; y <= 68; y++) put(-8, y, -8, 'oak_log'); put(-8, 69, -8, 'oak_leaves'); // дерево
  const blockAt = (x, y, z) => { const n = world.get(`${x},${y},${z}`) || 'air'; return { name: n, solid: n !== 'air' }; };
  const pal = { bot: { blockAt, movement: { position: { x: 0.5, y: 65, z: 0.5 } } }, memory: { zones: () => [], buildings: () => [] } };
  assert.ok(isArtificial('cobblestone') && isArtificial('oak_planks') && !isArtificial('stone') && !isArtificial('oak_log'));
  assert.ok(protectedReason(pal, 6, 66, 5), 'бревно в стене дома — постройка');
  assert.equal(protectedReason(pal, -8, 66, -8), null, 'бревно дерева — ресурс');
  assert.ok(!blockMatcher('cobblestone').test('cobblestone') && blockMatcher('cobblestone').test('stone'), 'булыжник — из камня');
  const skip = (x, y, z) => Boolean(protectedReason(pal, x, y, z));
  const logs = findBlocksNear(pal.bot, 'log', 24, 10, { skip });
  assert.ok(logs.length && logs.every((b) => b.x === -8), 'брёвна только с дерева');
  const zonePal = { ...pal, memory: { zones: () => [{ name: 'статуя', x1: 0, y1: 64, z1: 0, x2: 4, y2: 90, z2: 4 }], buildings: () => [] } };
  assert.match(protectedReason(zonePal, 2, 70, 2), /статуя/);
  const pb = planBox({ ops: [{ x: 0, y: 0, z: 0, block: 'stone' }, { x: 3, y: 5, z: 3, block: 'gold_block' }] }, { x: 1, y: 64, z: 1 });
  assert.equal(overlapZone(zonePal, pb.box)?.name, 'статуя', 'поверх постройки не строим');
});

test('OpenRouter 402 «can only afford» — повтор с меньшим max_tokens, без «лимит исчерпан»', async () => {
  const { registerProvider, chat } = await import('../src/llm/router.js');
  const calls = [];
  registerProvider('openrouter', {
    async chat(o) {
      calls.push(o.maxTokens);
      if (calls.length === 1) { const e = new Error('402'); e.status = 402; e.body = JSON.stringify({ error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 2048 tokens, but can only afford 1500.', code: 402 } }); throw e; }
      return { text: 'ok', toolCalls: [], usage: {} };
    },
  });
  let exhausted = false;
  usage.once('exhausted', () => { exhausted = true; });
  const r = await chat({ provider: 'openrouter', system: 's', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.text, 'ok');
  assert.equal(calls[1], 1436, 'повтор с max_tokens ниже доступного');
  assert.equal(exhausted, false, 'никакого спама «лимит исчерпан»');
});

test('Gemini: понятные ошибки и автоподбор модели', async () => {
  const { explain, pickModel } = await import('../src/llm/gemini.js');
  assert.match(explain(400, JSON.stringify({ error: { message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } }), 'm'), /стране/);
  assert.match(explain(400, JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }), 'm'), /ключ не подходит/);
  assert.match(explain(404, '{}', 'gemini-old'), /не найдена/);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ models: [
    { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3-flash-image', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  ] }) });
  try { assert.equal(await pickModel('https://x', 'k'), 'gemini-3-flash'); } finally { globalThis.fetch = realFetch; }
});
