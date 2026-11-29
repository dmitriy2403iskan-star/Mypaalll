// Действия для Bedrock: всё через команды (/tp, /setblock, /fill, /give, /kill …).
// Нужен мир с читами и бот-оператор. Чертежи построек — те же, что в Java (src/building/blueprints.js).
import { ActionError } from '../actions/util.js';
import { house, simple, custom, billOfMaterials } from '../building/blueprints.js';
import { fmt } from '../building/executor.js';
import { blockArg, execAt, resolveBlock, nameArg } from './blocks.js';
import { isHostileType as isHostileT } from './flayer/entities.js';
import { getCreative } from './handsActions.js';
import { handsReady, collectBlocks, placeOne, breakOne, buildByHands, craftItem, attackTarget, eatBest, giveTo, equipItem, sleepInBed, storeInChest, takeFromChest, smeltItem, pickupItems, findEntity, fight } from './handsActions.js';

// Bedrock: ladder facing_direction 2=north 3=south 4=west 5=east (куда «смотрит» лестница)
const LADDER_FACING = { '-1,0,0': 5, '1,0,0': 4, '0,0,-1': 3, '0,0,1': 2 };

const q = (name) => nameArg(name);

/** Сжимаем операции в команды: одинаковые блоки в ряд по z → один /fill. version — версия Bedrock-сервера. */
export function opsToCommands(origin, ops, version) {
  const blockSpec = (op) => {
    if (op.block === 'ladder' && op.attach) {
      const f = LADDER_FACING[op.attach.join(',')] ?? 5;
      return blockArg('ladder', version, { facing_direction: f }, f);
    }
    return blockArg(op.block, version);
  };
  const abs = ops.map((op) => ({ ...op, x: origin.x + op.x, y: origin.y + op.y, z: origin.z + op.z }));
  const digs = abs.filter((o) => o.dig).sort((a, b) => b.y - a.y);
  const places = abs.filter((o) => o.block);
  const plain = places.filter((o) => !o.attach).sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
  const attached = places.filter((o) => o.attach);
  const cmds = [];
  const runs = (list, spec) => {
    let i = 0;
    while (i < list.length) {
      const a = list[i];
      let j = i;
      while (j + 1 < list.length && list[j + 1].y === a.y && list[j + 1].x === a.x && list[j + 1].z === list[j].z + 1 && spec(list[j + 1]) === spec(a)) j++;
      const b = list[j];
      cmds.push(i === j ? `setblock ${a.x} ${a.y} ${a.z} ${spec(a)}` : `fill ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} ${spec(a)}`);
      i = j + 1;
    }
  };
  runs(digs.sort((a, b) => b.y - a.y || a.x - b.x || a.z - b.z), () => 'air');
  runs(plain, blockSpec);
  for (const o of attached) {
    if (/door$/.test(o.block)) {
      cmds.push(`setblock ${o.x} ${o.y} ${o.z} ${blockArg(o.block, version, { upper_block_bit: false }, 0)}`);
      cmds.push(`setblock ${o.x} ${o.y + 1} ${o.z} ${blockArg(o.block, version, { upper_block_bit: true }, 8)}`);
    } else {
      cmds.push(`setblock ${o.x} ${o.y} ${o.z} ${blockSpec(o)}`);
    }
  }
  return cmds;
}

async function runCommands(pal, cmds) {
  const body = pal.bot;
  let ok = 0; const errors = [];
  for (let i = 0; i < cmds.length; i += 6) {
    if (pal.interrupted) break;
    const batch = cmds.slice(i, i + 6);
    const res = await Promise.all(batch.map((c) => body.command(c)));
    res.forEach((r, k) => (r.success ? ok++ : errors.push(`${batch[k]} → ${r.output}`)));
  }
  return { ok, errors };
}

function originFor(pal, args) {
  const me = pal.bot.entity?.position;
  if (!me) throw new ActionError('Не знаю своей позиции');
  if (args.x !== undefined && args.z !== undefined) return { x: Math.round(args.x), y: Math.round(args.y ?? me.y), z: Math.round(args.z) };
  return { x: Math.floor(me.x) + 2, y: Math.floor(me.y), z: Math.floor(me.z) + 2 };
}

async function build(pal, plan, args, title) {
  const origin = originFor(pal, args);
  // выживание: строим руками из своего инвентаря, как в Java; креатив — быстро командами
  if (pal.gameMode !== 'creative' && handsReady(pal) && args.use_commands !== true) {
    return buildByHands(pal, plan, origin, title, { dryRun: args.dry_run });
  }
  // креатив без читов или без прав оператора: команды не сработают (а ответа может не быть) — сразу руками из креатива
  const canCommand = pal.bot.commandsEnabled !== false && (!pal.bot.permissions || pal.bot.permissions.level === 'operator');
  if (!canCommand && handsReady(pal) && args.use_commands !== true) return buildByHands(pal, plan, origin, title, { dryRun: args.dry_run });
  const cmds = opsToCommands(origin, plan.ops, pal.bot.version);
  const bill = billOfMaterials(plan.ops);
  if (args.dry_run) return `${title}: ${plan.summary}. Угол ${origin.x} ${origin.y} ${origin.z}. Блоков: ${fmt(bill)}. Команд: ${cmds.length}. (Bedrock: строю командами, материалы не тратятся.)`;
  const r = await runCommands(pal, cmds);
  // команд нет (мир без читов/бот не оператор) — строим руками, блоки берём из меню креатива
  if (!r.ok && handsReady(pal)) return buildByHands(pal, plan, origin, title);
  if (!r.ok) throw new ActionError(`Команды не сработали (нужны читы и права оператора): ${r.errors.slice(0, 2).join('; ')}`);
  pal.memory.add('episodic', `Построил ${plan.summary} в ${origin.x} ${origin.y} ${origin.z}`, 3);
  if (args.remember_as) pal.memory.saveLocation(args.remember_as, { x: origin.x + Math.floor(plan.size.w / 2), y: origin.y + 1, z: origin.z - 1 }, pal.bot.dimension);
  return `${title} — готово: ${plan.summary}. Команд выполнено ${r.ok}/${cmds.length}.${r.errors.length ? ` Ошибки: ${r.errors.slice(0, 2).join('; ')}` : ''}`;
}

const BUILD_POS = {
  x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
  dry_run: { type: 'boolean' }, remember_as: { type: 'string' },
};

const BLOCKED = /^\/?(op|deop|stop|kick|ban|ban-ip|pardon|whitelist|allowlist|permission|reload|save|transfer|setmaxplayers|changesetting)\b/i;

/** Своё тело (ходьба без команд) готово? */
const canWalk = (pal) => Boolean(pal.bot?.nativeReady && pal.bot?.movement && pal.settings?.().minecraft?.bedrock?.nativeMovement !== false);

/** Дойти ногами; если пути нет или далеко/долго — телепорт командой (если разрешён). */
async function walkOrTp(pal, target, range, tpCommand, label) {
  if (canWalk(pal)) {
    const me = pal.bot.movement.position;
    const far = Math.hypot(target.x - me.x, target.z - me.z) > 96;
    if (!far) {
      try {
        await pal.bot.goto(target, range, 60000);
        return `Дошёл ${label}.`;
      } catch (e) {
        if (pal.interrupted) throw new ActionError('Прервано');
        if (!tpCommand) throw new ActionError(`Не могу дойти: ${e.message}`);
        const r = await pal.bot.command(tpCommand);
        if (!r.success) throw new ActionError(`Пешком не дошёл (${e.message}), а телепорт не сработал: ${r.output}`);
        return `Пешком пути не нашёл (${e.message}) — переместился командой ${label}.`;
      }
    }
  }
  if (!tpCommand) throw new ActionError(notReady(pal));
  const r = await pal.bot.command(tpCommand);
  if (!r.success) throw new ActionError(`Не получилось: ${r.output}. Нужны читы/оператор.`);
  return `Переместился ${label}.`;
}

/** Точная причина, почему тело сейчас не может действовать. */
function notReady(pal) {
  const why = pal.bot?.bodyProblem?.();
  return `Тело не готово: ${why || 'мир ещё загружается — подожди пару секунд'}.`;
}

export default [
  {
    name: 'collect_blocks',
    description: 'Добыть блоки руками (подойти, сломать, подобрать). Можно часть имени: "log" — любые брёвна. Лучший инструмент из хотбара берётся сам.',
    parameters: { type: 'object', properties: { block: { type: 'string' }, count: { type: 'number' } }, required: ['block'] },
    async run(pal, { block, count = 1 }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      return collectBlocks(pal, String(block).replace(/^minecraft:/, ''), count);
    },
  },
  {
    name: 'craft_item',
    description: 'Скрафтить предмет руками по рецептам сервера: 2x2 в инвентаре, 3x3 у верстака (верстак найдётся рядом, будет поставлен или скрафчен). Примеры: oak_planks, stick, crafting_table, wooden_pickaxe, furnace, torch.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number', description: 'Сколько предметов нужно получить' } }, required: ['item'] },
    async run(pal, { item, count = 1 }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      return craftItem(pal, item, count);
    },
  },
  {
    name: 'place_block',
    description: 'Поставить блок из инвентаря (хотбара) руками по координатам.',
    parameters: { type: 'object', properties: { block: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['block', 'x', 'y', 'z'] },
    async run(pal, { block, x, y, z }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      return placeOne(pal, block, { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
    },
  },
  {
    name: 'break_block',
    description: 'Сломать блок руками по координатам.',
    parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'y', 'z'] },
    async run(pal, { x, y, z }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      return breakOne(pal, { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
    },
  },
  {
    name: 'find_block',
    description: 'Найти ближайшие блоки нужного типа и вернуть координаты.',
    parameters: { type: 'object', properties: { block: { type: 'string' } }, required: ['block'] },
    async run(pal, { block }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const { findBlocksNear } = await import('./handsActions.js');
      const list = findBlocksNear(pal.bot, String(block), 24, 5);
      return list.length ? list.map((b) => `${b.name} ${b.x} ${b.y} ${b.z}`).join('\n') : `Рядом нет «${block}».`;
    },
  },
  {
    name: 'go_to_player',
    description: 'Подойти к игроку (пешком; если пути нет — телепорт командой).',
    parameters: { type: 'object', properties: { player: { type: 'string' } }, required: ['player'] },
    async run(pal, { player }) {
      const target = pal.bot.findPlayer(player)?.position;
      if (!target && !canWalk(pal)) { /* позиция неизвестна — только телепорт */ }
      const tp = execAt(pal.bot.version, player, 'tp @s ^1 ^ ^-1', pal.bot.username);
      if (!target) {
        const r = await pal.bot.command(tp);
        if (!r.success) throw new ActionError(`Не вижу ${player}: ${r.output}`);
        return `Переместился к ${player}.`;
      }
      return walkOrTp(pal, target, 2, tp, `до ${player}`);
    },
  },
  {
    name: 'explore',
    description: 'Пройтись и осмотреться в случайном или заданном направлении (пешком).',
    parameters: { type: 'object', properties: { distance: { type: 'number' }, direction: { type: 'string', enum: ['north', 'south', 'east', 'west', 'random'] } } },
    async run(pal, { distance = 30, direction = 'random' }) {
      if (!canWalk(pal)) throw new ActionError(notReady(pal));
      const dirs = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
      let [dx, dz] = dirs[direction] || [];
      if (dx === undefined) { const a = Math.random() * Math.PI * 2; dx = Math.cos(a); dz = Math.sin(a); }
      const p = pal.bot.movement.position;
      const target = { x: p.x + dx * Math.min(distance, 60), y: p.y, z: p.z + dz * Math.min(distance, 60) };
      await pal.bot.goto(target, 3, 90000).catch((e) => { throw new ActionError(`Дальше пройти не смог: ${e.message}`); });
      const q2 = pal.bot.movement.position;
      return `Прошёл, сейчас в ${Math.round(q2.x)} ${Math.round(q2.y)} ${Math.round(q2.z)}.`;
    },
  },
  {
    name: 'follow_player',
    description: 'Следовать за игроком в фоне (держится позади него), пока не скажут stop.',
    parameters: { type: 'object', properties: { player: { type: 'string' }, distance: { type: 'number' } }, required: ['player'] },
    async run(pal, { player, distance = 3 }) {
      pal.setMode('follow', player, { distance });
      return `Следую за ${player}.`;
    },
  },
  {
    name: 'guard',
    description: 'Охранять игрока: следовать за ним и бить враждебных мобов вокруг (руками, оружием). Выключается через stop.',
    parameters: { type: 'object', properties: { player: { type: 'string' } }, required: ['player'] },
    async run(pal, { player }) {
      pal.setMode('guard', player, { distance: 3 });
      return `Охраняю ${player}.`;
    },
  },
  {
    name: 'clear_hostiles',
    description: 'Перебить враждебных мобов вокруг игрока или себя (руками, оружием из инвентаря).',
    parameters: { type: 'object', properties: { player: { type: 'string' }, radius: { type: 'number' } } },
    async run(pal, { player, radius = 16 }) {
      const r = Math.min(64, radius);
      if (!handsReady(pal) || pal.gameMode === 'creative') {
        const res = await pal.bot.command(player ? execAt(pal.bot.version, player, `kill @e[family=monster,r=${r}]`) : `kill @e[family=monster,r=${r}]`);
        return res.success ? `Мобы вокруг уничтожены (${res.output}).` : `Враждебных мобов рядом нет (${res.output}).`;
      }
      const body = pal.bot;
      const center = () => (player ? body.findPlayer(player)?.position : null) || body.movement.position;
      let killed = 0;
      for (let i = 0; i < 12 && !pal.interrupted; i++) {
        const c = center();
        const e = body.entities.nearest(c, (x) => isHostileT(x.type), r);
        if (!e) break;
        const res = await fight(pal, e, { timeoutMs: 20000 });
        if (res.won) killed++;
      }
      return killed ? `Убил враждебных мобов: ${killed}.` : 'Враждебных мобов рядом нет.';
    },
  },
  {
    name: 'stop',
    description: 'Остановить фоновые режимы (следование, охрана).',
    parameters: { type: 'object', properties: {} },
    async run(pal) { pal.stopAll(); pal.bot.stopMoving?.(); return 'Остановился.'; },
  },
  {
    name: 'go_to_coords',
    description: 'Переместиться к координатам.',
    parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'z'] },
    async run(pal, { x, y, z }) {
      const ty = y ?? pal.bot.entity?.position?.y ?? 64;
      return walkOrTp(pal, { x, y: ty, z }, 1.5, `tp @s ${x} ${y ?? '~'} ${z}`, `до ${x} ${Math.round(ty)} ${z}`);
    },
  },
  {
    name: 'save_location',
    description: 'Запомнить место (по умолчанию — где стоит бот).',
    parameters: { type: 'object', properties: { name: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['name'] },
    async run(pal, { name, x, y, z }) {
      const me = pal.bot.entity?.position;
      const pos = x !== undefined && z !== undefined ? { x, y: y ?? me?.y ?? 64, z } : me;
      if (!pos) throw new ActionError('Не знаю позиции');
      pal.memory.saveLocation(name, pos, pal.bot.dimension);
      return `Запомнил "${name}": ${Math.round(pos.x)} ${Math.round(pos.y)} ${Math.round(pos.z)}.`;
    },
  },
  {
    name: 'go_to_location',
    description: 'Переместиться в сохранённое место.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    async run(pal, { name }) {
      const loc = pal.memory.getLocation(name);
      if (!loc) throw new ActionError(`Не знаю места "${name}". Известные: ${pal.memory.locations().map((l) => l.name).join(', ') || 'нет'}`);
      return walkOrTp(pal, { x: loc.x, y: loc.y, z: loc.z }, 2, `tp @s ${loc.x} ${loc.y} ${loc.z}`, `в «${name}»`);
    },
  },
  {
    name: 'give_items',
    description: 'Передать предметы игроку: подойти и выбросить ему (как в Java). В креативе выдаёт командой /give.',
    parameters: { type: 'object', properties: { player: { type: 'string' }, item: { type: 'string' }, count: { type: 'number' } }, required: ['player', 'item'] },
    async run(pal, { player, item, count = 1 }) {
      const name = String(item).replace(/^minecraft:/, '');
      if (handsReady(pal) && pal.bot.inventory.count(name)) {
        const n = await giveTo(pal, player, name, count);
        return `Отдал ${n} ${name} игроку ${player}.`;
      }
      if (pal.gameMode !== 'creative') throw new ActionError(`Нет ${name} в инвентаре — сначала добудь или скрафти.`);
      // креатив: взять из меню креатива и бросить игроку (без команд)
      if (handsReady(pal) && pal.bot.crafting?.creative?.has(name)) {
        await getCreative(pal, name, count);
        const n = await giveTo(pal, player, name, count);
        return `Взял из креатива и отдал ${n} ${name} игроку ${player}.`;
      }
      const b = resolveBlock(item, pal.bot.version);
      const r = await pal.bot.command(`give ${q(player)} ${b.id} ${Math.min(Math.max(1, count), 64 * 36)}${b.data ? ` ${b.data}` : ''}`);
      if (!r.success) throw new ActionError(`Не вышло: ${r.output}`);
      return `Выдал ${count} ${item} игроку ${player}.`;
    },
  },
  {
    name: 'get_item',
    description: 'Креатив: взять себе любой предмет из меню креатива (как игрок, без команд), в любом количестве.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } }, required: ['item'] },
    async run(pal, { item, count = 1 }) {
      if (handsReady(pal) && pal.bot.crafting?.creative?.size) {
        const n = await getCreative(pal, item, count);
        return `Взял из креатива ${n} ${String(item).replace(/^minecraft:/, '')}.`;
      }
      const b = resolveBlock(item, pal.bot.version);
      const r = await pal.bot.command(`give ${q(pal.bot.username)} ${b.id} ${Math.min(Math.max(1, count), 64 * 36)}${b.data ? ` ${b.data}` : ''}`);
      if (!r.success) throw new ActionError(`Не вышло: ${r.output}`);
      return `Взял ${count} ${item}.`;
    },
  },
  {
    name: 'drop_items',
    description: 'Выбросить предметы из инвентаря.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } }, required: ['item'] },
    async run(pal, { item, count }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const n = await giveTo(pal, null, item, count);
      return `Выбросил ${n} ${item}.`;
    },
  },
  {
    name: 'equip',
    description: 'Взять предмет в руку или надеть броню.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, slot: { type: 'string', enum: ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'] } }, required: ['item'] },
    async run(pal, { item, slot }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      return equipItem(pal, item, slot);
    },
  },
  {
    name: 'eat',
    description: 'Поесть (лучшую еду из инвентаря).',
    parameters: { type: 'object', properties: {} },
    async run(pal) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      if (pal.bot.food >= 20) return 'Я сыт.';
      const ate = await eatBest(pal);
      if (!ate) throw new ActionError(pal.bot.inventory.count ? 'Нет еды в инвентаре (или сервер не засчитал).' : 'Нет еды.');
      return `Съел ${ate}. Сытость: ${Math.round(pal.bot.food)}/20.`;
    },
  },
  {
    name: 'sleep_in_bed',
    description: 'Лечь спать в ближайшую кровать (только ночью).',
    parameters: { type: 'object', properties: {} },
    async run(pal) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return sleepInBed(pal); },
  },
  {
    name: 'attack',
    description: 'Атаковать ближайшее существо по имени (zombie, cow, skeleton...) или "hostile" — ближайшего враждебного моба.',
    parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    async run(pal, { target }) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return attackTarget(pal, target); },
  },
  {
    name: 'store_in_chest',
    description: 'Положить предметы в ближайший сундук. item="all" — всё, кроме инструментов, брони и еды.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } }, required: ['item'] },
    async run(pal, { item, count }) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return storeInChest(pal, item, count); },
  },
  {
    name: 'take_from_chest',
    description: 'Взять предметы из ближайшего сундука. Без item — просто посмотреть содержимое.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } } },
    async run(pal, { item, count = 1 }) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return takeFromChest(pal, item, count); },
  },
  {
    name: 'smelt_item',
    description: 'Переплавить предметы в печке (raw_iron → iron_ingot, sand → glass, beef → cooked_beef, cobblestone → stone). Печь найдётся рядом, будет поставлена или скрафчена.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } }, required: ['item'] },
    async run(pal, { item, count = 1 }) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return smeltItem(pal, item, count); },
  },
  {
    name: 'pickup_items',
    description: 'Подобрать лежащие на земле предметы вокруг.',
    parameters: { type: 'object', properties: { radius: { type: 'number' } } },
    async run(pal, { radius = 16 }) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return pickupItems(pal, Math.min(32, radius)); },
  },
  {
    name: 'build_house',
    description: 'Построить дом по параметрам (командами /fill и /setblock). «с подвалом» → basement=true, «без подвала» → false, «двухэтажный» → floors=2, «из камня» → wall_material="cobblestone", «плоская крыша» → roof="flat".',
    parameters: {
      type: 'object',
      properties: {
        width: { type: 'number' }, length: { type: 'number' }, floors: { type: 'number' }, floor_height: { type: 'number' },
        basement: { type: 'boolean' }, basement_depth: { type: 'number' }, basement_lined: { type: 'boolean' },
        roof: { type: 'string', enum: ['gable', 'flat', 'none'] },
        wall_material: { type: 'string' }, floor_material: { type: 'string' }, roof_material: { type: 'string' }, corner_material: { type: 'string' },
        windows: { type: 'boolean' }, window_material: { type: 'string' }, door: { type: 'boolean' }, door_material: { type: 'string' }, torches: { type: 'boolean' },
        ...BUILD_POS,
      },
    },
    async run(pal, args) { return build(pal, house(args), args, 'Дом'); },
  },
  {
    name: 'build_structure',
    description: 'Простая форма: wall, platform, tower, box, pillar, pit.',
    parameters: {
      type: 'object',
      properties: { type: { type: 'string', enum: ['wall', 'platform', 'tower', 'box', 'pillar', 'pit'] }, material: { type: 'string' }, width: { type: 'number' }, length: { type: 'number' }, height: { type: 'number' }, ...BUILD_POS },
      required: ['type'],
    },
    async run(pal, args) { return build(pal, simple(args.type, args), args, 'Постройка'); },
  },
  {
    name: 'build_custom',
    description: 'Построить по своему чертежу: layers — слои снизу вверх (строки = z, символы = x), legend — ["P=oak_planks", ...], "." — не трогать, "-" — очистить.',
    parameters: {
      type: 'object',
      properties: { layers: { type: 'array', items: { type: 'array', items: { type: 'string' } } }, legend: { type: 'array', items: { type: 'string' } }, base_y: { type: 'number' }, name: { type: 'string' }, ...BUILD_POS },
      required: ['layers', 'legend'],
    },
    async run(pal, args) {
      const plan = custom(args);
      if (args.name) plan.summary = `${args.name} (${plan.summary})`;
      return build(pal, plan, args, 'Постройка');
    },
  },
  {
    name: 'run_command',
    description: 'Выполнить любую игровую команду Bedrock (time set day, weather clear, effect, summon, fill…). Опасные админ-команды запрещены.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    async run(pal, { command }) {
      if (BLOCKED.test(command.trim())) throw new ActionError('Эту команду мне выполнять нельзя.');
      const r = await pal.bot.command(command);
      return `${r.success ? 'OK' : 'Ошибка'}: ${r.output}`;
    },
  },
  {
    name: 'inspect_surroundings',
    description: 'Позиция, здоровье, игроки рядом.',
    parameters: { type: 'object', properties: {} },
    async run(pal) { return JSON.stringify(pal.bot.snapshot()); },
  },
];

/** Фоновый цикл режимов follow/guard для Bedrock. */
export function startBedrockModes(pal) {
  let busy = false;
  const timer = setInterval(async () => {
    const mode = pal.mode;
    const body = pal.bot;
    if (!mode || busy || !body || body.ended) return;
    busy = true;
    try {
      // своё тело: следуем пешком; телепорт — только если игрок очень далеко (другой берег, телепорт игрока)
      if (body.nativeReady && body.movement && pal.settings?.().minecraft?.bedrock?.nativeMovement !== false) {
        if (!body.movement.follow || body.movement.follow.player !== mode.player) body.followPlayer(mode.player, mode.distance || 2.5);
        const target = body.findPlayer(mode.player);
        const me = body.movement.position;
        if (target?.position && Math.hypot(target.position.x - me.x, target.position.z - me.z) > 48) {
          await body.command(execAt(body.version, mode.player, `tp @s ^1 ^ ^-${mode.distance || 2}`, body.username), 2500);
        }
        // охрана своим телом: мобов бьёт рефлекс (src/bedrock/reflex.js)
        return;
      }
      const target = body.findPlayer(mode.player);
      const me = body.entity?.position;
      const far = !target?.position || !me || Math.hypot(target.position.x - me.x, target.position.z - me.z) > (mode.distance || 3) + 2;
      if (far) await body.command(execAt(body.version, mode.player, `tp @s ^1 ^ ^-${mode.distance || 2}`, body.username), 2500);
      if (mode.type === 'guard') await body.command(execAt(body.version, mode.player, 'kill @e[family=monster,r=12]'), 2500);
    } finally {
      busy = false;
    }
  }, 1500);
  return () => clearInterval(timer);
}
