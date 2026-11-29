// «Bedrock-Mineflayer»: мир + физика + поиск пути поверх bedrock-protocol.
// Подключается к BedrockBody и даёт API, похожее на Mineflayer: blockAt, goto, follow, stop.
import { BedrockWorld } from './world.js';
import { Movement, findPath } from './movement.js';
import { Inventory, Hands } from './hands.js';
import { Crafting } from './crafting.js';
import { Entities } from './entities.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const num = (v) => String(v).split('.').map(Number);
const cmp = (a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 4; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };

/**
 * Версия, для которой есть данные блоков. Мир с телефона может назваться, например, 1.26.62,
 * а данные есть только для 1.26.60 — берём ближайшую не новее (или самую новую).
 */
export function dataVersionFor(version) {
  const list = require('minecraft-data').versions.bedrock.map((v) => v.minecraftVersion).filter(Boolean);
  const known = [...new Set(list)].filter((v) => { try { return Boolean(require('minecraft-data')(`bedrock_${v}`)?.blocksByName); } catch { return false; } }).sort(cmp);
  if (!version || !known.length) return known.at(-1) || version;
  if (known.includes(version)) return version;
  return known.filter((v) => cmp(v, version) <= 0).at(-1) || known.at(-1);
}

/** Почему тело не готово — понятная причина вместо «мир не загружен». */
export function bodyProblem(body) {
  if (body.ended) return 'нет соединения с миром';
  if (body.flayerFailed) return `тело не запустилось: ${body.flayerFailed}`;
  if (!body.world) return 'мир ещё не прислал данные о себе (start_game) — подожди пару секунд';
  if (!body.movement?.timer) return 'жду появления в мире';
  const p = body.movement.position;
  if (!body.world.loaded(p.x, p.z)) return `чанк под ботом ещё не пришёл (загружено чанков: ${body.world.columns.size})`;
  return null;
}

export function attachFlayer(body) {
  const c = body.client;
  body.inventory = new Inventory(body); // слушает пакеты с самого начала (itemstates приходят в start_game)
  body.crafting = new Crafting(body); // рецепты приходят сразу после start_game
  body.entities = new Entities(body); // мобы и игроки вокруг
  c.once('start_game', (p) => {
    try {
      const version = dataVersionFor(c.options?.version || body.version);
      if (version !== (c.options?.version || body.version)) body.emit('netlog', `данные блоков: беру версию ${version} (мир назвался ${c.options?.version || body.version})`);
      body.version = version; // по ней же Hands/Crafting берут схемы пакетов
      body.world = new BedrockWorld(c, version);
      body.world.handleStartGame(p);
      body.world.on('error', (e) => body.emit('flayerError', e));
      body.movement = new Movement(body, body.world);
      body.hands = new Hands(body, body.world, body.movement, body.inventory, p);
      body.once('spawn', () => {
        try { body.movement.start(p); } catch (e) { body.nativeReady = false; body.flayerFailed = `движение: ${e.message}`; body.emit('flayerError', e); }
      });
      body.nativeReady = true;
    } catch (e) {
      body.nativeReady = false;
      body.flayerFailed = e.message;
      body.emit('flayerError', e);
    }
  });

  body.blockAt = (x, y, z) => body.world?.blockAt(x, y, z) ?? null;
  /** Дойти ногами до точки (без команд). */
  body.goto = (pos, range = 1.5, timeoutMs = 60000) => {
    if (!body.movement) return Promise.reject(new Error(bodyProblem(body) || 'тело не готово'));
    body.movement.follow = null;
    return body.movement.goto(pos, range, timeoutMs);
  };
  /** Идти за игроком, пока не вызовут stopMoving(). */
  body.followPlayer = (player, distance = 2.5) => {
    if (!body.movement) throw new Error(bodyProblem(body) || 'тело не готово');
    body.movement.setGoal(null);
    body.movement.follow = { player, distance };
  };
  body.stopMoving = () => {
    if (!body.movement) return;
    body.movement.follow = null;
    const g = body.movement.goal;
    body.movement.setGoal(null);
    g?.reject?.(new Error('Остановлено'));
  };
  body.findPath = (to, opts) => findPath(body.world, body.movement.position, to, opts);
  /** Сломать блок руками (как bot.dig). */
  body.dig = (pos) => { if (!body.hands) return Promise.reject(new Error(bodyProblem(body) || 'тело не готово')); return body.hands.dig(pos); };
  /** Поставить блок из инвентаря (как bot.placeBlock). */
  body.placeBlock = (pos, item, attach) => { if (!body.hands) return Promise.reject(new Error(bodyProblem(body) || 'тело не готово')); return body.hands.place(pos, item, attach); };
  body.bodyProblem = () => bodyProblem(body);
  return body;
}
