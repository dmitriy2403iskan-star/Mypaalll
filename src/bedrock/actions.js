// Действия для Bedrock: всё через команды (/tp, /setblock, /fill, /give, /kill …).
// Нужен мир с читами и бот-оператор. Чертежи построек — те же, что в Java (src/building/blueprints.js).
import { ActionError } from '../actions/util.js';
import { house, simple, custom, billOfMaterials } from '../building/blueprints.js';
import { shapes, SHAPES_HELP } from '../building/shapes.js';
import { fmt } from '../building/executor.js';
import { blockArg, execAt, resolveBlock, nameArg } from './blocks.js';
import { isHostileType as isHostileT } from './flayer/entities.js';
import { getCreative, findBlocksNear as findNear } from './handsActions.js';
import { roomsPlan, roomBoxes, describeBuilding, findRoom, roomDemolition, itemName, floorTitle } from '../building/rooms.js';
import { harvestCrops } from './handsActions.js';
import { gatherMaterials } from './gather.js';
import { protectedReason, planBox, overlapZone, zonesOf, zoneAt, isArtificial } from './protect.js';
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

/** Стройка + охрана: не строим поверх чужой постройки, построенное запоминаем как охраняемую зону. */
async function build(pal, plan, args, title) {
  const origin = originFor(pal, args);
  const pb = planBox(plan, origin);
  const base = String(args.name || args.remember_as || title.replace(/[«»]/g, '') || 'постройка').toLowerCase();
  if (pb) {
    const hit = overlapZone(pal, pb.box, args.add || args._rebuild ? base : null);
    if (hit) throw new ActionError(`Здесь уже стоит «${hit.name}» (${hit.x1} ${hit.y1} ${hit.z1} — ${hit.x2} ${hit.y2} ${hit.z2}). Поверх построек не строю — выбери место рядом (x, z) или попроси разобрать её.`);
  }
  const res = await buildRaw(pal, plan, { ...args, x: origin.x, y: origin.y, z: origin.z }, title);
  if (!args.dry_run && pb) {
    const zones = pal.memory.zones();
    let name = base; let k = 2;
    while (zones.some((z) => z.name === name) && !(args.add || args._rebuild)) name = `${base} ${k++}`;
    pal.memory.addZone(name, pb.box, pb.materials);
  }
  return res;
}

async function buildRaw(pal, plan, args, title) {
  const origin = originFor(pal, args);
  // выживание: строим руками из своего инвентаря, как в Java; креатив — быстро командами
  if (pal.gameMode !== 'creative' && handsReady(pal) && args.use_commands !== true) {
    return buildByHands(pal, plan, origin, title, { dryRun: args.dry_run });
  }
  // как игрок: руками, блок за блоком (в креативе блоки — из меню креатива). Командами — только если попросили «быстро»
  const canCommand = pal.bot.commandsEnabled !== false && (!pal.bot.permissions || pal.bot.permissions.level === 'operator');
  // большая постройка в креативе (статуя, замок) — руками это часы; командами, если можно (материалы не тратятся)
  const bigCreative = plan.ops.length > 1500 && canCommand && args.use_commands !== false;
  if (handsReady(pal) && !((args.use_commands === true || bigCreative) && canCommand)) return buildByHands(pal, plan, origin, title, { dryRun: args.dry_run });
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

// ---------------------------------------------------------------- разбор постройки по просьбе игрока
// природный рельеф: его при разборе не трогаем (статуя стоит на земле — земля остаётся)
const TERRAIN = /^(dirt|grass_block|grass|coarse_dirt|podzol|mycelium|rooted_dirt|mud|clay|sand|red_sand|gravel|stone|deepslate|andesite|diorite|granite|tuff|calcite|netherrack|bedrock|snow|snow_layer|ice|packed_ice|water|flowing_water|lava|flowing_lava|moss_block|dripstone_block|terracotta|sandstone|red_sandstone|end_stone|soul_sand|soul_soil|basalt|blackstone)$|_ore$|leaves|_log$|^log2?$/;

/** Блок, на который смотрит игрок (луч от глаз по направлению взгляда). */
function lookedAt(body, pl) {
  if (!pl?.position || !Number.isFinite(pl.yaw)) return null;
  const yaw = (pl.yaw * Math.PI) / 180; const pitch = ((pl.pitch || 0) * Math.PI) / 180;
  const d = { x: -Math.sin(yaw) * Math.cos(pitch), y: -Math.sin(pitch), z: Math.cos(yaw) * Math.cos(pitch) };
  const e = { x: pl.position.x, y: pl.position.y + 1.62, z: pl.position.z };
  for (let t = 0.5; t < 48; t += 0.25) {
    const x = Math.floor(e.x + d.x * t); const y = Math.floor(e.y + d.y * t); const z = Math.floor(e.z + d.z * t);
    const b = body.blockAt(x, y, z);
    if (b && b.solid) return { x, y, z, name: b.name };
  }
  return null;
}

async function demolish(pal, { name, x, y, z, player }) {
  const body = pal.bot;
  const air = (n) => !n || /^(air|cave_air|void_air)$/.test(n);
  let zones = []; let seed = null;
  if (name) {
    const q = String(name).toLowerCase();
    zones = zonesOf(pal).filter((zn) => zn.name === q);
    if (!zones.length) zones = zonesOf(pal).filter((zn) => zn.name.includes(q) || q.includes(zn.name));
    if (!zones.length) throw new ActionError(`Не помню постройку «${name}». Помню: ${[...new Set(zonesOf(pal).map((zn) => zn.name))].join(', ') || 'ничего'}. Можно показать: посмотри на неё и скажи «разбери вот это».`);
    zones = zonesOf(pal).filter((zn) => zn.name === zones[0].name);
  } else {
    if (x !== undefined && z !== undefined) seed = { x: Math.floor(x), y: Math.floor(y ?? body.movement.position.y), z: Math.floor(z) };
    else {
      const pl = body.findPlayer(player || pal.owner?.());
      seed = lookedAt(body, pl);
      // не видно взгляда — ближайший блок постройки возле игрока
      if (!seed && pl?.position) {
        const p = pl.position; let bd = Infinity;
        for (let dx = -10; dx <= 10; dx++) for (let dy = -3; dy <= 10; dy++) for (let dz = -10; dz <= 10; dz++) {
          const bx = Math.floor(p.x) + dx; const by = Math.floor(p.y) + dy; const bz = Math.floor(p.z) + dz;
          const n = body.blockAt(bx, by, bz)?.name;
          const dd = Math.hypot(dx, dy, dz);
          if (isArtificial(n) && dd < bd) { bd = dd; seed = { x: bx, y: by, z: bz, name: n }; }
        }
      }
      if (!seed) throw new ActionError('Не понял, какую постройку разбирать. Посмотри прямо на неё или назови её / дай координаты.');
    }
    const zn = zoneAt(pal, seed.x, seed.y, seed.z, 0);
    if (zn) zones = zonesOf(pal).filter((q) => q.name === zn.name);
  }
  // клетки для разбора
  const cells = [];
  if (zones.length) {
    const mats = new Set(zones.flatMap((zn) => zn.materials || []));
    const seen = new Set();
    for (const zn of zones) for (let bx = zn.x1; bx <= zn.x2; bx++) for (let by = zn.y1; by <= zn.y2; by++) for (let bz = zn.z1; bz <= zn.z2; bz++) {
      const k = `${bx},${by},${bz}`; if (seen.has(k)) continue; seen.add(k);
      const n = body.blockAt(bx, by, bz)?.name;
      if (air(n) || /water|lava/.test(n)) continue;
      // своё построенное (материалы постройки и мебель), природный рельеф внутри границ — не трогаем
      if (mats.size && !mats.has(n) && TERRAIN.test(n) && !isArtificial(n)) continue;
      cells.push({ x: bx, y: by, z: bz, name: n });
    }
  } else {
    // незапомненная постройка: все связанные с этой точкой блоки, кроме природного рельефа
    const ok = (n) => !air(n) && !/water|lava/.test(n) && (isArtificial(n) || !TERRAIN.test(n));
    const start = body.blockAt(seed.x, seed.y, seed.z)?.name;
    if (!ok(start)) throw new ActionError(`Там ${start || 'пусто'} — это природный блок, а не постройка. Покажи точнее.`);
    const seen = new Set([`${seed.x},${seed.y},${seed.z}`]); const queue = [seed];
    while (queue.length && cells.length < 5000) {
      const c = queue.shift();
      cells.push({ ...c, name: body.blockAt(c.x, c.y, c.z)?.name });
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const n2 = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
        const k = `${n2.x},${n2.y},${n2.z}`;
        if (seen.has(k) || Math.hypot(n2.x - seed.x, n2.z - seed.z) > 40) continue;
        seen.add(k);
        if (ok(body.blockAt(n2.x, n2.y, n2.z)?.name)) queue.push(n2);
      }
    }
  }
  if (!cells.length) throw new ActionError('Разбирать нечего — постройки там уже нет.');
  // сверху вниз, внутри слоя — к ближайшему
  const order = []; const layers = new Map();
  for (const c of cells) { if (!layers.has(c.y)) layers.set(c.y, []); layers.get(c.y).push(c); }
  let cur = body.movement.position;
  for (const ly of [...layers.keys()].sort((a, b) => b - a)) {
    const left = layers.get(ly);
    while (left.length) {
      let bi = 0; let bd = Infinity;
      for (let i = 0; i < left.length; i++) { const d = Math.hypot(left[i].x - cur.x, left[i].z - cur.z); if (d < bd) { bd = d; bi = i; } }
      cur = left.splice(bi, 1)[0]; order.push(cur);
    }
  }
  let done = 0; let fails = 0; let lastErr = '';
  for (const c of order) {
    if (pal.interrupted) break;
    try { await breakOne(pal, c); done++; } catch (e) { fails++; lastErr = e.message; }
    if (body.gameMode !== 'creative' && done && done % 24 === 0) await pickupItems(pal, 8, 6).catch(() => {});
  }
  if (body.gameMode !== 'creative') await pickupItems(pal, 12, 12).catch(() => {});
  const label = zones[0]?.name || cells[0].name;
  if (zones.length && !pal.interrupted && done >= cells.length * 0.9) {
    pal.memory.removeZone(zones[0].name);
    if (pal.memory.getBuilding(zones[0].name)) pal.memory.removeBuilding(zones[0].name);
  }
  return `Разобрал «${label}»: ${done} из ${cells.length} блоков.${fails ? ` Не вышло ${fails}: ${lastErr}` : ''}`;
}

const ROOM_ITEM = { type: 'object', properties: { item: { type: 'string' }, count: { type: 'number' } }, required: ['item'] };

export default [
  {
    name: 'collect_blocks',
    description: 'Добыть природные блоки (постройки не трогает). "log" — любые брёвна.',
    parameters: { type: 'object', properties: { block: { type: 'string' }, count: { type: 'number' } }, required: ['block'] },
    async run(pal, { block, count = 1 }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      return collectBlocks(pal, String(block).replace(/^minecraft:/, ''), count);
    },
  },
  {
    name: 'craft_item',
    description: 'Скрафтить предмет (верстак найдётся, поставится или скрафтится сам).',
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
    description: 'Сломать блок по координатам. Блок постройки — только по прямой просьбе игрока (player_asked=true).',
    parameters: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' }, player_asked: { type: 'boolean' } }, required: ['x', 'y', 'z'] },
    async run(pal, { x, y, z, player_asked }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      const why = player_asked ? null : protectedReason(pal, Math.floor(x), Math.floor(y), Math.floor(z));
      if (why) throw new ActionError(`Не ломаю: ${why}. Постройки разбираю только по прямой просьбе игрока.`);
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
    description: 'Передать предметы игроку (подойти и бросить).',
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
    description: 'Переплавить в печке (raw_iron, sand, beef…). Печь найдётся или поставится сама.',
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
    description: 'Дом из комнат по твоему проекту. rooms: [{name, floor (1, 2; 0 — подвал), width, length (≥3, со стенами), x, z (необязательно), furniture: ["верстак", {item:"chest", count:3}, …]}]. '
      + 'Проходы, лестницы, окна, свет и дверь — сами. Дом запоминается. add=true + name — пристроить (x,z от угла дома).',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        rooms: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, floor: { type: 'number' }, width: { type: 'number' }, length: { type: 'number' }, x: { type: 'number' }, z: { type: 'number' }, furniture: { type: 'array', items: {} } }, required: ['name'] } },
        add: { type: 'boolean' },
        wall_material: { type: 'string' }, floor_material: { type: 'string' }, roof_material: { type: 'string' }, window_material: { type: 'string' }, basement_material: { type: 'string' },
        floor_height: { type: 'number' }, windows: { type: 'boolean' }, entrance: { type: 'string' },
        ...BUILD_POS, use_commands: { type: 'boolean' },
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
      const result = await build(pal, plan, { ...args, name, _rebuild: Boolean(old), x: origin.x, y: origin.y, z: origin.z }, old ? `Пристройка к «${name}»` : `«${name}»`);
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
    description: 'Убрать предметы в доме («убери верстак на 2 этаже»). floor: 1, 2, 0 — подвал. Без count — все найденные.',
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
    description: 'Поставить предмет в комнату дома у стены («поставь сундук в спальню»).',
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
    description: 'Снести комнату дома целиком (общие стены с соседями остаются).',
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
    description: 'Простой дом по параметрам: «с подвалом» → basement=true, «двухэтажный» → floors=2, «из камня» → wall_material="cobblestone", «плоская крыша» → roof="flat".',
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
    name: 'build_custom',
    description: 'Маленькая постройка по точному чертежу: layers — слои снизу вверх (строки = z, символы = x), legend ["P=oak_planks"], "." — не трогать, "-" — очистить.',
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
    name: 'demolish',
    description: 'Разобрать постройку ТОЛЬКО по прямой просьбе игрока: по имени, координатам или ту, на которую он смотрит.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' }, player: { type: 'string' } } },
    async run(pal, args) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return demolish(pal, args); },
  },
  {
    name: 'build_shape',
    description: `Любая постройка из фигур (валун, башня, пирамида, арка, мост, замок, статуя: тело — цилиндры/эллипсоиды, голова — сфера, руки — line). 3-20 фигур. ${SHAPES_HELP}`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        parts: { type: 'array', items: { type: 'object', properties: { shape: { type: 'string' }, material: { type: 'string' } }, required: ['shape'] } },
        ...BUILD_POS, use_commands: { type: 'boolean' },
      },
      required: ['parts'],
    },
    async run(pal, args) {
      let plan;
      try { plan = shapes(args); } catch (e) { throw new ActionError(e.message); }
      const res = await build(pal, plan, args, `«${args.name || 'Постройка'}»`);
      if (!args.dry_run && args.name) pal.memory.add('episodic', `Построил «${args.name}» (${plan.summary})`, 3);
      return res;
    },
  },
  {
    name: 'gather_materials',
    description: 'Добыть всё нужное одним действием: сырьё, крафт и плавка по цепочке (брёвна→доски, песок→стекло). Без items — для последней постройки после dry_run.',
    parameters: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' }, description: '"oak_planks=40"' } } },
    async run(pal, { items }) {
      if (!handsReady(pal)) throw new ActionError(notReady(pal));
      let wanted = {};
      if (Array.isArray(items) && items.length) for (const e of items) { const [k, v] = String(e).split(/\s*[=:×x*]\s*/); if (k) wanted[k.trim().replace(/^minecraft:/, '')] = Math.max(1, Math.round(Number(v) || 1)); }
      else if (pal.lastBuildNeeds?.missing) wanted = pal.lastBuildNeeds.missing;
      else throw new ActionError('Не знаю, что добывать: сначала вызови постройку с dry_run=true или передай items.');
      return gatherMaterials(pal, wanted);
    },
  },
  {
    name: 'harvest_crops',
    description: 'Собрать спелый урожай фермы (пшеница, морковь, картофель, свёкла, тростник, арбузы, тыквы) и посадить заново. crop — необязательно.',
    parameters: { type: 'object', properties: { crop: { type: 'string' }, radius: { type: 'number' }, replant: { type: 'boolean' } } },
    async run(pal, args) { if (!handsReady(pal)) throw new ActionError(notReady(pal)); return harvestCrops(pal, args); },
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
