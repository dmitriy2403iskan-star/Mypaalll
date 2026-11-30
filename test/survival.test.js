// Тесты: быстрые команды без нейросети, урожай, сторож зависаний.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mypal-surv-'));
const { quickCommand } = await import('../src/agent/quick.js');
const { cropRipe } = await import('../src/bedrock/handsActions.js');

const pal = { edition: 'bedrock', snapshot: () => ({ health: 18, food: 20, position: { x: 1, y: 64, z: 2 }, inventory: { bread: 3 } }) };

test('Быстрые команды: частые фразы без нейросети', () => {
  assert.deepEqual(quickCommand('иди сюда!', 'Steve', pal), { action: 'go_to_player', args: { player: 'Steve' } });
  assert.deepEqual(quickCommand('Пойдём за мной', 'Steve', pal), { action: 'follow_player', args: { player: 'Steve' } });
  assert.deepEqual(quickCommand('убей зомби', 'Steve', pal), { action: 'attack', args: { target: 'zombie' } });
  assert.deepEqual(quickCommand('убей скелета', 'Steve', pal), { action: 'attack', args: { target: 'skeleton' } });
  assert.deepEqual(quickCommand('убей всех мобов', 'Steve', pal), { action: 'clear_hostiles', args: { player: 'Steve' } });
  assert.deepEqual(quickCommand('убей всех мобов', 'Steve', { ...pal, edition: 'java' }), { action: 'attack', args: { target: 'hostile' } });
  assert.equal(quickCommand('поешь пожалуйста', 'S', pal).action, 'eat');
  assert.equal(quickCommand('иди спать', 'S', pal).action, 'sleep_in_bed');
  assert.equal(quickCommand('собери урожай', 'S', pal).action, 'harvest_crops');
  assert.match(quickCommand('что у тебя есть?', 'S', pal).reply, /bread×3/);
  assert.match(quickCommand('как здоровье', 'S', pal).reply, /18\/20/);
  // всё, что требует подумать, — нейросети
  assert.equal(quickCommand('построй мельницу', 'S', pal), null);
  assert.equal(quickCommand('убей того странного моба у реки', 'S', pal), null);
  assert.equal(quickCommand('собери 10 дерева', 'S', pal), null);
});

test('Урожай: зрелость в Bedrock и Java', () => {
  assert.equal(cropRipe('wheat', { growth: 7 }), true);
  assert.equal(cropRipe('wheat', { growth: 3 }), false);
  assert.equal(cropRipe('carrots', { age: 7 }), true);
  assert.equal(cropRipe('beetroots', { age: 3 }), true);
  assert.equal(cropRipe('beetroot', { growth: 7 }), true);
});

test('Сторож: короткие действия ограничены, долгие — нет', async () => {
  const { actionTimeout } = await import('../src/actions/index.js');
  assert.equal(actionTimeout('go_to_player'), 90_000);
  assert.equal(actionTimeout('collect_blocks'), 15 * 60_000);
});

test('Библиотека: ответ любого ИИ во всех форматах → постройка по имени', async () => {
  const { importBlueprint, saveBlueprint, listBlueprints, loadBlueprint, removeBlueprint, importPrompt, toPlan } = await import('../src/building/library.js');
  assert.match(importPrompt('мельница'), /мельница[\s\S]*"parts"/);
  // ответ ИИ с текстом вокруг JSON
  const answer = 'Конечно! Вот проект:\n```json\n{"format":"mypal-build","name":"Мельница","parts":[{"type":"cylinder","center":[4,4],"y":0,"height":8,"radius":3,"block":"oak_planks"},{"type":"cone","center":[4,4],"y":8,"radius":4,"block":"spruce_planks"}]}\n```\nУдачи!';
  const p = importBlueprint(answer);
  assert.equal(p.name, 'Мельница'); assert.equal(p.format, 'parts'); assert.ok(p.blocks > 50);
  assert.equal(importBlueprint({ name: 'Стенка', legend: { S: 'stone' }, layers: [['SSS'], ['SSS']] }).blocks, 6);
  assert.equal(importBlueprint([[0, 0, 0, 'stone'], [1, 0, 0, 'stone'], [0, 1, 0, 'stone'], [1, 1, 0, 'stone'], [2, 0, 0, 'stone'], [2, 1, 0, 'stone'], [3, 0, 0, 'stone'], [3, 1, 0, 'stone'], [4, 0, 0, 'stone'], [4, 1, 0, 'stone'], [5, 0, 0, 'stone'], [5, 1, 0, 'stone']], { nameHint: 'ряд' }).format, 'blocks');
  assert.throws(() => importBlueprint('просто текст'), /JSON/);
  assert.throws(() => importBlueprint({ parts: [{ type: 'laser' }] }), /Неизвестные детали/);

  saveBlueprint(answer);
  assert.deepEqual(listBlueprints().map((b) => b.name), ['Мельница']);
  assert.ok(toPlan(loadBlueprint('мельн')).ops.length > 50);
  assert.equal(loadBlueprint('мельн', { exact: true }), null);
  assert.deepEqual(quickCommand('построй мельницу', 'S', pal), null); // «мельницу» ≠ «мельница» — решит нейросеть
  assert.deepEqual(quickCommand('построй мельница', 'S', pal), { action: 'build_saved', args: { name: 'Мельница' } });
  assert.ok(removeBlueprint('Мельница'));
  assert.deepEqual(listBlueprints(), []);
});

test('Промпт: пример из промпта собирается без ошибок, лимитов размера нет', async () => {
  const { importPrompt, importBlueprint } = await import('../src/building/library.js');
  const text = importPrompt('дом');
  const ex = text.slice(text.indexOf('{"format"'), text.indexOf('═══ ШАГ 6'));
  const bp = importBlueprint(ex);
  assert.equal(bp.name, 'Домик');
  assert.deepEqual(bp.warnings, []);
  assert.deepEqual(bp.size, { w: 9, l: 9, h: 10 });
  // большая постройка (100x100) больше не отклоняется
  const big = importBlueprint({ name: 'Площадь', parts: [{ type: 'box', from: [0, 0, 0], to: [99, 0, 99], block: 'stone' }] });
  assert.equal(big.blocks, 10000);
  const { actionTimeout } = await import('../src/actions/index.js');
  assert.equal(actionTimeout('build_saved'), 0);
  assert.equal(actionTimeout('design_build'), 0);
});

test('Ходьба Bedrock: обход забора, подъём, коридор — без кружения и застревания', async () => {
  const { Movement } = await import('../src/bedrock/flayer/movement.js');
  const body = { client: { on() {}, queue() {} }, version: '1.21.50', entities: { nearest: () => null }, food: 20 };
  const air = { name: 'air', solid: false }; const stone = { name: 'stone', solid: true };
  const walk = (blockAt, goal) => {
    const m = new Movement(body, { blockAt, loaded: () => true }); m.send = () => {};
    m.fake.entity.position.set(0.5, 64, 0.5);
    let ok = false;
    m.goal = { ...goal, range: 1.2, started: Date.now(), timeoutMs: 1e9, resolve: () => { ok = true; }, reject: () => {} };
    for (let i = 0; i < 800 && m.goal; i++) m.onTick();
    return ok;
  };
  assert.ok(walk((x, y, z) => (y < 64 ? stone : y === 64 && x === 5 && z !== 10 ? { name: 'oak_fence', solid: false } : air), { x: 20, y: 64, z: 0 }), 'забор');
  assert.ok(walk((x, y) => (y < 64 + Math.max(0, Math.floor(x / 2)) ? stone : air), { x: 16, y: 72, z: 0 }), 'подъём');
  const maze = (x, y, z) => { if (x < -1 || z < -1 || z > 9) return y < 67 ? stone : air; if (y < 64) return stone; if (y > 66) return air; return (x === 3 && z < 8) || (x === 6 && z > 1) || (x === 9 && z < 8) ? stone : air; };
  assert.ok(walk(maze, { x: 12, y: 64, z: 0 }), 'коридор');
});
