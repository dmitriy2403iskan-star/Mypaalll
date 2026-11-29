// Привычки настоящего игрока — всё делается кодом, без запросов к нейросети (токены не тратятся):
//  - нет кирки, а надо камень — сам крафтит (доски → палки → верстак → кирка);
//  - в шахте ставит факелы, крафтит их из угля;
//  - полный инвентарь — выкидывает мусор (землю, гравий, диорит…), а не бросает работу;
//  - срубил дерево — сажает саженец;
//  - без дела смотрит на игроков рядом и подбирает то, что ему бросили.
import { craftItem, giveTo, storeInChest, findBlocksNear } from './handsActions.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AIR = /^(air|cave_air|void_air)$/;

async function tryCraft(pal, item, n = 1) {
  try { await craftItem(pal, item, n); return true; } catch { return false; } finally { try { pal.bot.crafting?.closeWindow(); } catch { /* */ } }
}

/** Доски из любых брёвен в инвентаре (имя досок по породе; в старых версиях — planks). */
async function ensurePlanks(pal, need) {
  const inv = pal.bot.inventory;
  const planks = () => Object.entries(inv.summary()).filter(([n]) => /planks$/.test(n)).reduce((s, [, c]) => s + c, 0);
  if (planks() >= need) return true;
  const logs = Object.keys(inv.summary()).filter((n) => /(_log|_stem)$|^log2?$/.test(n) && !/stripped/.test(n));
  for (const log of logs) {
    const p = /^log2?$/.test(log) ? 'planks' : log.replace(/_(log|stem)$/, '_planks');
    const times = Math.ceil((need - planks()) / 4);
    if (times > 0) await tryCraft(pal, p, times * 4);
    if (planks() >= need) return true;
  }
  return planks() >= need;
}

async function ensureSticks(pal, n) {
  const inv = pal.bot.inventory;
  if (inv.count('stick') >= n) return true;
  if (!(await ensurePlanks(pal, 2))) return false;
  await tryCraft(pal, 'stick', Math.max(4, n));
  return inv.count('stick') >= n;
}

/**
 * Нужна кирка уровня tier (wooden/stone/…), а её нет — крафтим из того, что есть, как игрок.
 * Возвращает true, если подходящая кирка теперь в инвентаре.
 */
export async function ensurePickaxe(pal, tier, has) {
  if (pal.bot.gameMode === 'creative') return true;
  if (has()) return true;
  const inv = pal.bot.inventory;
  const cobble = () => inv.count('cobblestone') + inv.count('cobbled_deepslate');
  // каменная: 3 булыжника; если нужна только деревянная, а булыжник есть — всё равно каменная (лучше)
  if (['wooden', 'stone'].includes(tier) && cobble() >= 3 && (await ensureSticks(pal, 2))) {
    await tryCraft(pal, 'stone_pickaxe', 1);
    if (has()) { pal.log('system', 'Скрафтил каменную кирку'); return true; }
  }
  if (tier === 'wooden' && (await ensurePlanks(pal, 3)) && (await ensureSticks(pal, 2))) {
    await ensurePlanks(pal, 3);
    await tryCraft(pal, 'wooden_pickaxe', 1);
    if (has()) { pal.log('system', 'Скрафтил деревянную кирку'); return true; }
  }
  if (tier === 'iron' && inv.count('iron_ingot') >= 3 && (await ensureSticks(pal, 2))) {
    await tryCraft(pal, 'iron_pickaxe', 1);
    if (has()) { pal.log('system', 'Скрафтил железную кирку'); return true; }
  }
  return has();
}

// ---------------------------------------------------------------- факелы
/** Над головой сплошной потолок — значит, под землёй (там темно, как в шахте). */
export function underground(body) {
  const p = body.movement.position;
  const x = Math.floor(p.x); const z = Math.floor(p.z);
  for (let y = Math.floor(p.y) + 2; y < Math.floor(p.y) + 40; y++) {
    const b = body.blockAt(x, y, z);
    if (!b) return false;
    if (b.solid && !/leaves|glass/.test(b.name)) return true;
  }
  return false;
}

async function ensureTorches(pal) {
  const inv = pal.bot.inventory;
  if (inv.count('torch')) return true;
  if (!(inv.count('coal') || inv.count('charcoal'))) return false;
  if (!(await ensureSticks(pal, 1))) return false;
  await tryCraft(pal, 'torch', 4);
  return inv.count('torch') > 0;
}

/**
 * В шахте каждые ~7 блоков пути ставим факел на стену позади себя (как игрок, чтобы не спавнились мобы и было видно дорогу).
 * state: { since, last } — хранится у вызывающего (тоннель/добыча).
 */
export async function torchIfDark(pal, state) {
  const body = pal.bot;
  if (body.gameMode === 'creative' || !underground(body)) return;
  const p = body.movement.position;
  const here = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) };
  if (state.last && Math.hypot(here.x - state.last.x, here.y - state.last.y, here.z - state.last.z) < 7) return;
  // уже есть факел рядом — не ставим
  for (let dx = -4; dx <= 4; dx++) for (let dy = -2; dy <= 3; dy++) for (let dz = -4; dz <= 4; dz++) {
    if (/torch|lantern/.test(body.blockAt(here.x + dx, here.y + dy, here.z + dz)?.name || '')) { state.last = here; return; }
  }
  if (!(await ensureTorches(pal))) return;
  // клетка рядом с ботом на уровне ног/головы, у которой есть стена сбоку или пол
  const cand = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (const dy of [1, 0]) {
      const c = { x: here.x + dx, y: here.y + dy, z: here.z + dz };
      const b = body.blockAt(c.x, c.y, c.z);
      if (!b || !AIR.test(b.name)) continue;
      for (const [ax, az] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        if (body.blockAt(c.x + ax, c.y, c.z + az)?.solid) cand.push({ ...c, attach: [ax, 0, az] });
      }
      if (body.blockAt(c.x, c.y - 1, c.z)?.solid) cand.push({ ...c, attach: [0, -1, 0] });
    }
  }
  for (const c of cand.slice(0, 4)) {
    try { if (await body.placeBlock(c, 'torch', c.attach)) { state.last = here; return; } } catch { /* следующая клетка */ }
  }
  state.last = here; // не получилось — не пытаемся на каждом шаге
}

// ---------------------------------------------------------------- инвентарь
const JUNK = ['dirt', 'gravel', 'diorite', 'andesite', 'granite', 'tuff', 'netherrack', 'cobbled_deepslate', 'rotten_flesh', 'poisonous_potato', 'flint', 'cobblestone'];

/** Инвентарь полон — выкидываем самый ненужный хлам (кроме того, что сейчас добываем). Возвращает, освободилось ли место. */
export async function dropJunkIfFull(pal, keep = () => false) {
  const inv = pal.bot.inventory;
  if (inv.slots.some((s) => !s || !inv.nameOf(s))) return true;
  const sum = inv.summary();
  // булыжник — в последнюю очередь (нужен для стройки и печек), остальное по порядку
  for (const j of JUNK) {
    if (!sum[j] || keep(j)) continue;
    if (j === 'cobblestone' && sum[j] < 128) continue;
    try {
      const n = Math.min(sum[j], 64);
      await giveTo(pal, null, j, n);
      pal.log('system', `Инвентарь полон — выкинул ${n} ${j}`);
      return true;
    } catch { /* следующий */ }
  }
  return false;
}

// ---------------------------------------------------------------- деревья
/** Срубил дерево — сажаю саженец на место ствола (если есть саженец и под ним земля). */
export async function replantSaplings(pal, spots) {
  const body = pal.bot;
  if (body.gameMode === 'creative' || !spots.length) return 0;
  let planted = 0;
  for (const s of spots) {
    if (pal.interrupted) break;
    const sapling = Object.keys(body.inventory.summary()).find((n) => /sapling|propagule/.test(n));
    if (!sapling) break;
    const here = body.blockAt(s.x, s.y, s.z); const below = body.blockAt(s.x, s.y - 1, s.z);
    if (!here || !AIR.test(here.name) || !/dirt|grass_block|podzol|mud|moss/.test(below?.name || '')) continue;
    try {
      if (!body.hands.inReach(s, 4.5)) await body.goto({ x: s.x + 0.5, y: s.y, z: s.z + 0.5 }, 3, 15000);
      if (await body.placeBlock(s, sapling, [0, -1, 0])) planted++;
    } catch { /* дальше */ }
  }
  if (planted) pal.log('system', `Посадил саженцев: ${planted}`);
  return planted;
}

// ---------------------------------------------------------------- броня
const ARMOR_SLOTS = [['head', /_helmet$|^turtle_helmet$/], ['torso', /_chestplate$/], ['legs', /_leggings$/], ['feet', /_boots$/]];
const ARMOR_TIER = (n) => (!n ? 0 : /netherite/.test(n) ? 6 : /diamond/.test(n) ? 5 : /iron/.test(n) ? 4 : /chainmail|turtle/.test(n) ? 3 : /gold/.test(n) ? 2 : /leather/.test(n) ? 1 : 0);

/** Подобрал или скрафтил броню лучше надетой — надеваю (худшую снимаю в инвентарь), как игрок. */
export async function autoArmor(pal) {
  const body = pal.bot; const inv = body.inventory; const cr = body.crafting;
  if (!cr?.wear || !inv.armor || body.gameMode === 'spectator') return false;
  let changed = false;
  for (const [where, re] of ARMOR_SLOTS) {
    const idx = { head: 0, torso: 1, legs: 2, feet: 3 }[where];
    const worn = inv.nameOf(inv.armor[idx]);
    let best = -1; let bestTier = ARMOR_TIER(worn);
    const failed = (pal._armorFail ||= new Set());
    for (let i = 0; i < 36; i++) { const n = inv.nameOf(inv.slots[i]); if (n && re.test(n) && !failed.has(n) && ARMOR_TIER(n) > bestTier) { best = i; bestTier = ARMOR_TIER(n); } }
    if (best < 0) continue;
    const name = inv.nameOf(inv.slots[best]);
    if (worn) {
      const free = inv.slots.findIndex((x, i) => i !== best && (!x || !inv.nameOf(x)));
      if (free < 0) continue; // некуда снять старую
      const r = await cr.unwear(where, free);
      if (!r.ok) continue;
    }
    const r = await cr.wear(best, where);
    if (r.ok) { changed = true; pal.log('system', `Надел ${name}${worn ? ` вместо ${worn}` : ''}`); } else failed.add(name); // сервер не дал — больше не пытаемся
  }
  return changed;
}

// ---------------------------------------------------------------- склад на базе
const BASE_NAMES = /баз|дом|склад|сундук|хран|base|home|storage|chest/i;

/**
 * Инвентарь полон — несу добычу в сундук на базе (как игрок), потом возвращаюсь на место работы.
 * keep(name) — что оставить при себе (то, что сейчас добываю). Возвращает true, если место освободилось.
 */
export async function stashAtBase(pal, keep = () => false) {
  const body = pal.bot;
  const me = body.movement.position;
  const back = { x: me.x, y: me.y, z: me.z };
  // где искать сундук: запомненный сундук, база/дом, комнаты домов
  const places = pal.memory.locations().filter((l) => BASE_NAMES.test(l.name)).map((l) => ({ name: l.name, x: l.x, y: l.y, z: l.z }));
  for (const b of pal.memory.buildings()) if (b.origin) places.push({ name: b.name, ...b.origin });
  const near = (p) => Math.hypot(p.x - me.x, p.z - me.z);
  places.sort((a, b) => (/сундук|chest|склад|storage/i.test(b.name) ? 1 : 0) - (/сундук|chest|склад|storage/i.test(a.name) ? 1 : 0) || near(a) - near(b));
  const chestHere = () => findBlocksNear(body, 'chest', 24, 1)[0] || findBlocksNear(body, 'barrel', 24, 1)[0];
  let chest = chestHere();
  if (!chest) {
    for (const p of places.filter((q) => near(q) < 200).slice(0, 3)) {
      if (pal.interrupted) return false;
      pal.log('system', `Инвентарь полон — иду к сундуку («${p.name}»)`);
      try { await body.goto({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 }, 3, 120000); } catch { continue; }
      chest = chestHere();
      if (chest) break;
    }
  }
  if (!chest) return false;
  let ok = false;
  try {
    const res = await storeInChest(pal, 'all', undefined, { keep });
    pal.log('system', res);
    pal.memory.saveLocation('сундук', chest, body.dimension);
    ok = true;
  } catch (e) { pal.log('system', `Сундук: ${e.message}`); }
  // вернуться к работе
  if (Math.hypot(back.x - body.movement.position.x, back.z - body.movement.position.z) > 4 && !pal.interrupted) {
    await body.goto(back, 2, 120000).catch(() => {});
  }
  return ok && pal.bot.inventory.slots.some((x) => !x || !pal.bot.inventory.nameOf(x));
}

/** Полный инвентарь: сначала сундук на базе, если базы/сундука нет — выкинуть хлам. */
export async function makeRoom(pal, keep = () => false) {
  const inv = pal.bot.inventory;
  if (inv.slots.some((x) => !x || !inv.nameOf(x))) return true;
  if (pal.bot.gameMode !== 'creative' && (await stashAtBase(pal, keep).catch(() => false))) return true;
  return dropJunkIfFull(pal, keep);
}

// ---------------------------------------------------------------- без дела
/** Без дела: смотрю на ближайшего игрока и подбираю предметы, которые мне бросили рядом. */
export async function idleTick(pal) {
  const body = pal.bot;
  if (pal.busy || body.movement.goal) return;
  // новая броня в инвентаре — надеть (раз в 5 с, чтобы не открывать инвентарь постоянно)
  if (Date.now() - (pal._armorCheck || 0) > 5000) { pal._armorCheck = Date.now(); if (await autoArmor(pal).catch(() => false)) return; }
  if (pal.mode || body.movement.follow) return;
  const me = body.movement.position;
  // брошенное рядом (в пределах 4 блоков) — подойти и подобрать, как игрок, которому кинули вещь
  const drop = body.inventory.nearbyDrops(me, 4)[0];
  if (drop && Math.abs(drop.position.y - me.y) < 2 && Math.hypot(drop.position.x - me.x, drop.position.z - me.z) > 0.8) {
    await body.goto({ x: drop.position.x, y: drop.position.y, z: drop.position.z }, 0.6, 3000).catch(() => {});
    return;
  }
  let best = null; let bd = 10;
  for (const [name, pl] of body.players) {
    if (name === body.username || !pl.position) continue;
    const d = Math.hypot(pl.position.x - me.x, pl.position.y - me.y, pl.position.z - me.z);
    if (d < bd) { bd = d; best = pl; }
  }
  if (best) body.movement.lookAt({ x: best.position.x, y: best.position.y + 1.62, z: best.position.z });
  await sleep(0);
}
