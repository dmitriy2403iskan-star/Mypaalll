// Привычки настоящего игрока — всё делается кодом, без запросов к нейросети (токены не тратятся):
//  - нет кирки, а надо камень — сам крафтит (доски → палки → верстак → кирка);
//  - в шахте ставит факелы, крафтит их из угля;
//  - полный инвентарь — выкидывает мусор (землю, гравий, диорит…), а не бросает работу;
//  - срубил дерево — сажает саженец;
//  - без дела смотрит на игроков рядом и подбирает то, что ему бросили.
import { craftItem, giveTo } from './handsActions.js';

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

// ---------------------------------------------------------------- без дела
/** Без дела: смотрю на ближайшего игрока и подбираю предметы, которые мне бросили рядом. */
export async function idleTick(pal) {
  const body = pal.bot;
  if (pal.busy || pal.mode || body.movement.goal || body.movement.follow) return;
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
