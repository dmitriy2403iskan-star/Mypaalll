// Действия для Bedrock: всё через команды (/tp, /setblock, /fill, /give, /kill …).
// Нужен мир с читами и бот-оператор. Чертежи построек — те же, что в Java (src/building/blueprints.js).
import { ActionError } from '../actions/util.js';
import { house, simple, custom, billOfMaterials } from '../building/blueprints.js';
import { fmt } from '../building/executor.js';
import { buildMode } from '../building/commands.js';
import { loadBlueprint, listBlueprints, toPlan } from '../building/library.js';
import { designFor, designReport, DESIGN_PARAMS, DESIGN_DESCRIPTION } from '../building/design.js';
import { blockArg, execAt, resolveBlock, nameArg } from './blocks.js';
import { isHostileType as isHostileT } from './flayer/entities.js';
import { getCreative, findBlocksNear as findNear } from './handsActions.js';
import { roomsPlan, roomBoxes, describeBuilding, findRoom, roomDemolition, itemName, floorTitle } from '../building/rooms.js';
import { handsReady, collectBlocks, placeOne, breakOne, buildByHands, craftItem, attackTarget, eatBest, giveTo, equipItem, sleepInBed, storeInChest, takeFromChest, smeltItem, pickupItems, findEntity, fight, harvestCrops } from './handsActions.js';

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
  // режим из настроек приложения: послойно руками (как игрок) или быстро командами
  const canCommand = pal.bot.commandsEnabled !== false && (!pal.bot.permissions || pal.bot.permissions.level === 'operator');
  const wantCommands = buildMode(args) === 'commands';
  if (handsReady(pal) && !(wantCommands && canCommand)) {
    const note = wantCommands ? 'Команды недоступны (нужны читы и права оператора) — строю послойно. ' : '';
    return note + await buildByHands(pal, plan, origin, title, { dryRun: args.dry_run });
  }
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
  use_commands: { type: 'boolean', description: 'Не указывай — режим стройки задан в настройках. true — быстро командами, false — послойно руками (только если игрок прямо попросил)' },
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

// ---------------------------------------------------------------- дом из комнат: проект, память, правки словами
/** Номер этажа «как говорит игрок» (1 — первый, 2 — второй, 0/-1 — подвал) → номер в плане (0, 1, -1). */
const planFloor = (f) => (f === undefined || f === null || f === '' ? undefined : Number(f) > 0 ? Number(f) - 1 : -1);

function pickBuilding(pal, name) {
  if (name) { const b = pal.memory.getBuilding(name); if (b) return b; }
  const all = pal.memory.buildings();
  if (!all.length) throw new ActionError('Я не помню построенных домов. Построй дом через build_rooms, тогда я буду знать, где что.');
  if (name) { const b = all.find((x) => x.name.includes(String(name).toLowerCase())); if (b) return b; }
  const me = pal.bot.movement?.position || pal.bot.entity?.position;
  return me ? all.sort((a, c) => Math.hypot(a.origin.x - me.x, a.origin.z - me.z) - Math.hypot(c.origin.x - me.x, c.origin.z - me.z))[0] : all[0];
}

/** Клетки, где искать: комната/этаж/весь дом. */
function scopeRooms(b, room, floor) {
  const f = planFloor(floor);
  if (room) { const r = findRoom(b, room, f); if (!r) throw new ActionError(`В доме «${b.name}» нет комнаты «${room}»${f !== undefined ? ` на этаже ${floor}` : ''}. Комнаты: ${b.rooms.map((x) => `${x.name} (${floorTitle(x.floor)})`).join(', ')}`); return [r]; }
  const list = f === undefined ? b.rooms : b.rooms.filter((r) => r.floor === f);
  if (!list.length) throw new ActionError(`В доме «${b.name}» нет этажа ${floor}.`);
  return list;
}

function findInRooms(body, rooms, item) {
  const want = itemName(item);
  const found = [];
  for (const r of rooms) {
    const { x1, x2, z1, z2, y1, y2 } = r.box;
    for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) for (let y = y1 + 1; y < y2; y++) {
      const n = body.blockAt(x, y, z)?.name;
      if (n && (n === want || n.includes(want) || (want.endsWith('bed') && n.endsWith('bed')))) found.push({ x, y, z, name: n, room: r.name, floor: r.floor });
    }
  }
  const me = body.movement.position;
  return found.sort((a, c) => Math.hypot(a.x - me.x, a.y - me.y, a.z - me.z) - Math.hypot(c.x - me.x, c.y - me.y, c.z - me.z));
}

const ROOM_ITEM = { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } }, required: ['item'] };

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
    name: 'build_rooms',
    description: 'Спроектировать и построить дом САМОМУ из комнат (как игрок): ты решаешь, какие комнаты, их размеры, этажи и что в каждой стоит. '
      + 'rooms: [{name, floor (1 — первый, 2 — второй, 0 — подвал), width, length (внешние, со стенами, ≥3), x, z (необязательно: иначе комнаты этажа ставятся в ряд и делят стену), furniture: ["верстак", "кровать", {item:"chest", count:3}, "книжная полка", "ковёр", …]}]. '
      + 'Между соседними комнатами будут проходы, лестница между этажами, окна, свет, входная дверь. Дом запоминается — потом можно осмотреть и менять. '
      + 'add=true и name существующего дома — ПРИСТРОИТЬ комнаты к нему (координаты x,z — относительно угла дома из describe_building).',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Название дома, например «дом», «база»' },
        rooms: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, floor: { type: 'number' }, width: { type: 'number' }, length: { type: 'number' }, x: { type: 'number' }, z: { type: 'number' }, furniture: { type: 'array', items: {} } }, required: ['name'] } },
        add: { type: 'boolean', description: 'Пристроить к существующему дому' },
        wall_material: { type: 'string' }, floor_material: { type: 'string' }, roof_material: { type: 'string' }, window_material: { type: 'string' }, basement_material: { type: 'string' },
        floor_height: { type: 'number' }, windows: { type: 'boolean' }, entrance: { type: 'string', description: 'Комната со входной дверью' },
        ...BUILD_POS,
      },
      required: ['rooms'],
    },
    async run(pal, args) {
      const name = String(args.name || 'дом').toLowerCase();
      const old = args.add ? pal.memory.getBuilding(name) : null;
      if (args.add && !old) throw new ActionError(`Не помню дом «${name}», к которому пристраивать. Мои дома: ${pal.memory.buildings().map((b) => b.name).join(', ') || 'нет'}`);
      const origin = old ? old.origin : originFor(pal, args);
      const fh = old?.floorHeight ?? args.floor_height;
      const rel = (r) => ({ name: r.name, floor: r.floor, x: r.box.x1 - origin.x, z: r.box.z1 - origin.z, width: r.box.x2 - r.box.x1 + 1, length: r.box.z2 - r.box.z1 + 1 });
      // этажи от игрока (1,2,0) → номера плана (0,1,-1)
      const rooms = (args.rooms || []).map((r) => ({ ...r, floor: planFloor(r.floor ?? 1) ?? 0 }));
      const plan = roomsPlan({ ...(old?.materials ? { wall_material: old.materials.wall, floor_material: old.materials.floor, roof_material: old.materials.roof, window_material: old.materials.window, basement_material: old.materials.basement } : {}), ...args, floor_height: fh, name, rooms }, old ? old.rooms.map(rel) : []);
      const result = await build(pal, plan, { ...args, x: origin.x, y: origin.y, z: origin.z }, old ? `Пристройка к «${name}»` : `«${name}»`);
      if (!args.dry_run) {
        const boxes = roomBoxes(plan.rooms, origin, plan.floorHeight);
        pal.memory.saveBuilding(name, { origin, floorHeight: plan.floorHeight, materials: plan.materials, rooms: [...(old?.rooms || []).filter((r) => !boxes.some((b) => b.name === r.name && b.floor === r.floor)), ...boxes] });
        pal.memory.saveLocation(name, { x: origin.x + 1, y: origin.y + 1, z: origin.z + 1 }, pal.bot.dimension);
      }
      return `${result}\nПлан: ${plan.summary}`;
    },
  },
  {
    name: 'describe_building',
    description: 'Осмотреть построенный дом: этажи, комнаты с координатами и что РЕАЛЬНО стоит в каждой (сканирую блоки), план каждого этажа сверху. Вызывай перед правками дома.',
    parameters: { type: 'object', properties: { name: { type: 'string' } } },
    async run(pal, { name }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const b = pickBuilding(pal, name);
      return describeBuilding(b, (x, y, z) => pal.bot.blockAt(x, y, z));
    },
  },
  {
    name: 'remove_in_building',
    description: 'Убрать предметы в доме: «убери верстак на 2 этаже», «убери все сундуки из кухни». Сам дойдёт до нужного этажа/комнаты и сломает. floor — как говорит игрок (1, 2, 0 — подвал). Без count — убирает все найденные в указанном месте.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, building: { type: 'string' }, room: { type: 'string' }, floor: { type: 'number' }, count: { type: 'number' } }, required: ['item'] },
    async run(pal, { item, building, room, floor, count }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const b = pickBuilding(pal, building);
      const list = findInRooms(pal.bot, scopeRooms(b, room, floor), item);
      if (!list.length) throw new ActionError(`Не нашёл «${item}»${room ? ` в «${room}»` : ''}${floor !== undefined ? ` на этаже ${floor}` : ''}. Осмотри дом (describe_building).`);
      let done = 0; const errs = [];
      for (const it of list.slice(0, count ?? list.length)) {
        if (pal.interrupted) break;
        try { await breakOne(pal, it); done++; } catch (e) { errs.push(e.message); }
      }
      return `Убрал ${done} × ${list[0].name} (${[...new Set(list.slice(0, done || 1).map((x) => `${x.room}, ${floorTitle(x.floor)}`))].join('; ')}).${errs.length ? ` Не вышло: ${errs[0]}` : ''}`;
    },
  },
  {
    name: 'place_in_building',
    description: 'Поставить предмет в комнату дома у стены: «поставь сундук в спальню», «добавь 2 печи на кухню». В креативе предмет берётся из меню креатива.',
    parameters: { type: 'object', properties: { ...ROOM_ITEM.properties, room: { type: 'string' }, building: { type: 'string' }, floor: { type: 'number' } }, required: ['item', 'room'] },
    async run(pal, { item, count = 1, room, building, floor }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const body = pal.bot; const b = pickBuilding(pal, building);
      const r = scopeRooms(b, room, floor)[0];
      const want = itemName(item);
      if (!body.inventory.count(want) && body.gameMode === 'creative') await getCreative(pal, want, count);
      if (!body.inventory.count(want)) throw new ActionError(`Нет ${want} в инвентаре — добудь или скрафти.`);
      const { x1, x2, z1, z2, y1 } = r.box; const y = y1 + 1;
      const air = (x, yy, z) => { const n = body.blockAt(x, yy, z)?.name; return !n || /^(air|cave_air|void_air)$/.test(n); };
      const spots = [];
      for (let x = x1 + 1; x < x2; x++) for (let z = z1 + 1; z < z2; z++) {
        const byWall = x === x1 + 1 || x === x2 - 1 || z === z1 + 1 || z === z2 - 1;
        if (byWall && air(x, y, z) && air(x, y + 1, z)) spots.push({ x, y, z, attach: [0, -1, 0] });
      }
      // не загораживать проходы: клетки у проёмов/дверей пропускаем
      const free = spots.filter((p) => ![[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => { const n = body.blockAt(p.x + dx, y, p.z + dz)?.name || ''; return /door/.test(n) || ((p.x + dx === x1 || p.x + dx === x2 || p.z + dz === z1 || p.z + dz === z2) && air(p.x + dx, y, p.z + dz)); }));
      let done = 0;
      for (const p of free) { if (done >= count || pal.interrupted) break; try { await placeOne(pal, want, p); done++; } catch { /* следующая клетка */ } }
      if (!done) throw new ActionError(`Не нашёл свободного места у стены в «${r.name}».`);
      return `Поставил ${done} × ${want} в «${r.name}» (${floorTitle(r.floor)}).`;
    },
  },
  {
    name: 'remove_room',
    description: 'Снести комнату дома целиком («мне эта комната не нужна»): стены, пол, потолок и всё внутри. Общие стены с соседними комнатами остаются. Дом в памяти обновится.',
    parameters: { type: 'object', properties: { room: { type: 'string' }, building: { type: 'string' }, floor: { type: 'number' } }, required: ['room'] },
    async run(pal, { room, building, floor }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const body = pal.bot; const b = pickBuilding(pal, building);
      const r = scopeRooms(b, room, floor)[0];
      const cells = roomDemolition(b, r).filter((c) => { const n = body.blockAt(c.x, c.y, c.z)?.name; return n && !/^(air|cave_air|void_air)$/.test(n); });
      let done = 0;
      for (const c of cells) { if (pal.interrupted) break; try { await breakOne(pal, c); done++; } catch { /* дальше */ } }
      b.rooms = b.rooms.filter((x) => x !== r);
      const { name, ...data } = b;
      if (b.rooms.length) pal.memory.saveBuilding(name, data); else pal.memory.removeBuilding(name);
      return `Снёс «${r.name}» (${floorTitle(r.floor)}): убрано блоков ${done}/${cells.length}. Осталось комнат: ${b.rooms.length}.`;
    },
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
    name: 'harvest_crops',
    description: 'Собрать зрелый урожай рядом (пшеница, морковь, картофель, свёкла), сразу посадить заново и подобрать всё. «Собери урожай», «убери грядки».',
    parameters: { type: 'object', properties: { radius: { type: 'number', description: 'по умолчанию 16' } } },
    async run(pal, { radius }) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return harvestCrops(pal, Math.min(32, radius || 16)); },
  },
  {
    name: 'build_saved',
    description: 'Построить сохранённую постройку из библиотеки приложения (её сделали в любом ИИ и загрузили во вкладке «Постройки»). Бесплатно: без проектирования. name — название (можно часть).',
    parameters: { type: 'object', properties: { name: { type: 'string' }, ...BUILD_POS }, required: ['name'] },
    async run(pal, args) {
      const bp = loadBlueprint(args.name);
      if (!bp) throw new ActionError(`Нет постройки «${args.name}» в библиотеке. Есть: ${listBlueprints().map((b) => b.name).join(', ') || 'пусто'}.`);
      return build(pal, toPlan(bp), args, `«${bp.name}»`);
    },
  },
  {
    name: 'list_saved_builds',
    description: 'Список построек в библиотеке приложения (загруженных из любого ИИ).',
    parameters: { type: 'object', properties: {} },
    async run() {
      const all = listBlueprints();
      return all.length ? all.map((b) => `${b.name}${b.size ? ` (${b.size.w}x${b.size.l}x${b.size.h})` : ''}`).join('; ') : 'Библиотека пуста. Загрузить постройку можно в приложении, вкладка «Постройки».';
    },
  },
  {
    name: 'design_build',
    description: DESIGN_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: { ...DESIGN_PARAMS, ...BUILD_POS },
      required: ['request'],
    },
    async run(pal, args) {
      let d;
      try { d = await designFor(pal, args); } catch (e) { throw new ActionError(`Проект не получился: ${e.message}`); }
      const res = await build(pal, d.plan, args, 'Постройка');
      return `${designReport(d, { withViews: args.dry_run })}\n${res}`;
    },
  },
  {
    name: 'build_custom',
    description: 'Только если игрок сам дал точную схему (для мельниц, башен и т.п. — design_build). Построить по чертежу: layers — слои снизу вверх (строки = z, символы = x), legend — ["P=oak_planks", ...], "." — не трогать, "-" — очистить.',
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
