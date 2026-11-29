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
  assert.equal(actionTimeout('design_build'), 15 * 60_000);
  assert.equal(actionTimeout('collect_blocks'), 15 * 60_000);
});
