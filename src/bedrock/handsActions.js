// Действия Bedrock-бота руками (без команд) — для выживания, как в Java-версии.
import { ActionError } from '../actions/util.js';
import { house, simple, custom, billOfMaterials } from '../building/blueprints.js';
import { fmt } from '../building/executor.js';
import { resolveBlock } from './blocks.js';
import { protectedReason, makeProtector, isArtificial } from './protect.js';
import { ensurePickaxe, torchIfDark, makeRoom, replantSaplings } from './habits.js';

/** Имена предмета/блока в этой версии Bedrock: oak_door → wooden_door, oak_planks → planks (1.16), red_bed → bed… */
export function bedrockNames(body, name) {
  const n = String(name).replace(/^minecraft:/, '');
  const out = [n];
  try { const id = resolveBlock(n, body.version)?.id; if (id && !out.includes(id)) out.push(id); } catch { /* */ }
  if (/_bed$/.test(n)) out.push('bed');
  if (/_door$/.test(n) && n.startsWith('oak_')) out.push('wooden_door');
  return out;
}
/** Какое имя предмета реально есть (в инвентаре или в меню креатива). */
export function itemFor(body, name) {
  const names = bedrockNames(body, name);
  return names.find((x) => body.inventory.count(x)) || names.find((x) => body.crafting?.creative?.has(x)) || names[names.length > 1 ? 1 : 0];
}
const sameBlock = (body, cur, want) => Boolean(cur) && bedrockNames(body, want).includes(cur);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const handsReady = (pal) => Boolean(pal.bot?.hands && pal.bot?.nativeReady);

/** Проверка прав мира перед действием: Посетителю сервер молча не даёт ломать/ставить/открывать. */
export function needPermission(pal, what) {
  const why = pal.bot?.permissionProblem?.(what);
  if (why) throw new ActionError(`Не могу: ${why}.`);
}
const AIR = /^(air|cave_air|void_air)$/;

// Семейства блоков: что игрок считает «тем же самым» (из чего выпадает нужное)
const ORES = ['coal', 'iron', 'gold', 'copper', 'diamond', 'emerald', 'lapis', 'redstone'];
const FAMILIES = {
  dirt: ['dirt', 'grass_block', 'grass', 'grass_path', 'dirt_path', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium'],
  // булыжник добывают из природного камня (stone → cobblestone); блоки булыжника — это постройки
  cobblestone: ['stone'],
  stone: ['stone'],
  cobbled_deepslate: ['cobbled_deepslate', 'deepslate'],
  sand: ['sand'],
  gravel: ['gravel'],
  clay: ['clay'],
};
const ALIASES = { земля: 'dirt', дёрн: 'dirt', дерн: 'dirt', трава: 'dirt', камень: 'stone', булыжник: 'cobblestone', песок: 'sand', гравий: 'gravel',
  дерево: 'log', бревно: 'log', брёвна: 'log', wood: 'log', logs: 'log', алмаз: 'diamond', алмазы: 'diamond', diamonds: 'diamond',
  железо: 'iron', уголь: 'coal', золото: 'gold', медь: 'copper', изумруд: 'emerald', лазурит: 'lapis', редстоун: 'redstone' };

/** Проверка «это нужный ресурс?» по имени блока: семейства, руды (и глубинные), любые брёвна. */
export function blockMatcher(want) {
  let w = String(want).toLowerCase().replace(/^minecraft:/, '').trim();
  w = ALIASES[w] || w;
  const base = w.replace(/^(raw_|deepslate_)/, '').replace(/_ore$|_ingot$|s$/, '');
  if (FAMILIES[w]) return { name: w, exact: (n) => n === w, test: (n) => FAMILIES[w].includes(n) };
  if (ORES.includes(base) || /_ore$/.test(w)) {
    const ore = `${base}_ore`;
    return { name: ore, exact: (n) => n === ore, test: (n) => n === ore || n === `deepslate_${ore}` || (base === 'redstone' && /redstone_ore/.test(n)) };
  }
  if (w === 'log' || /(_log|_wood|_stem)$/.test(w)) {
    return { name: w, exact: (n) => n === w, test: (n) => (w === 'log' ? /(_log|_stem)$|^log2?$/.test(n) && !/stripped/.test(n) : n === w) };
  }
  return { name: w, exact: (n) => n === w, test: (n) => n === w || n.includes(w) };
}

/**
 * Ближайшие ОТКРЫТЫЕ блоки по имени (или его части) — как выбрал бы игрок: хотя бы одна грань касается воздуха/воды,
 * блок под ногами бота — в последнюю очередь (иначе бот «тычет в землю» под травой, а сервер не засчитывает).
 */
export function findBlocksNear(body, name, radius = 16, max = 16, { exposedOnly = true, skip = null } = {}) {
  const p = body.movement.position;
  const cx = Math.floor(p.x); const cy = Math.floor(p.y); const cz = Math.floor(p.z);
  const found = [];
  const m = blockMatcher(name);
  const open = (x, y, z) => { const b = body.blockAt(x, y, z); return !b || AIR.test(b.name) || /water|lava/.test(b.name) || !b.solid; };
  const exposed = (x, y, z) => open(x + 1, y, z) || open(x - 1, y, z) || open(x, y + 1, z) || open(x, y - 1, z) || open(x, y, z + 1) || open(x, y, z - 1);
  const dyMax = exposedOnly ? 8 : 24; // закрытую руду ищем глубже
  for (let r = 0; r <= radius && found.length < max * 3; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy = -dyMax; dy <= 8; dy++) {
          const x = cx + dx; const y = cy + dy; const z = cz + dz;
          const b = body.blockAt(x, y, z);
          if (!b || !m.test(b.name)) continue;
          const ex = exposed(x, y, z);
          if (exposedOnly && !ex) continue;
          if (dx === 0 && dz === 0 && dy < 0) continue; // прямо под ногами не копаем (как игрок: колодцем вниз нельзя)
          if (skip && skip(x, y, z)) continue; // постройка — не трогаем
          found.push({ x, y, z, name: b.name, exposed: ex });
        }
      }
    }
  }
  const underFeet = (b) => b.x === cx && b.z === cz && b.y < cy && b.y >= cy - 2;
  // сколько воды над блоком: глубоко под водой — опасно (можно утонуть), берём в последнюю очередь
  const waterAbove = (b) => { let n = 0; while (n < 4 && /water/.test(body.blockAt(b.x, b.y + 1 + n, b.z)?.name || '')) n++; return n; };
  // ближе — лучше; под ногами, закрытые и «не тот, но даёт то же» (трава вместо земли) — позже
  const score = (b) => Math.hypot(b.x + 0.5 - p.x, b.y + 0.5 - (p.y + 1), b.z + 0.5 - p.z) + (underFeet(b) ? 6 : 0) + (m.exact(b.name) ? 0 : 1.5) + (b.exposed ? 0 : 4) + (waterAbove(b) >= 2 ? 12 : 0);
  return found.sort((a, b) => score(a) - score(b)).slice(0, max);
}

/**
 * Прокопаться к закрытому блоку, как это делает игрок:
 *  - вниз — ЛЕСЕНКОЙ: впереди снимаем блок на уровне головы, ног и ступеньку ниже, потом шагаем вниз
 *    (сначала снимается дёрн и земля, потом камень — всё, что выкопал, подбирается по пути);
 *  - по прямой — тоннель 1x2; вверх — ступеньками с прыжком.
 * Никогда не копает прямо под себя. Останавливается у лавы, воды, обрыва и построек.
 */
export async function tunnelTo(pal, target, torch = {}) {
  const body = pal.bot;
  const at = (x, y, z) => body.blockAt(x, y, z);
  const open = (x, y, z) => { const b = at(x, y, z); return !b || AIR.test(b.name) || !b.solid; };
  const liquid = (x, y, z) => /water|lava/.test(at(x, y, z)?.name || '');
  const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  // цель открыта с какой-то стороны — иначе выпавшее окажется в закрытой полости и его не подобрать
  const exposed = () => SIDES.some(([a, b, c]) => open(target.x + a, target.y + b, target.z + c));
  const isTarget = (c) => c.x === target.x && c.y === target.y && c.z === target.z;
  let dir = null; let stuck = 0;
  for (let step = 0; step < 80 && !pal.interrupted; step++) {
    const q = body.movement.position;
    if (exposed() && Math.hypot(target.x + 0.5 - q.x, target.y - q.y, target.z + 0.5 - q.z) <= 2.6) return true;
    const fx = Math.floor(q.x); const fy = Math.floor(q.y + 0.01); const fz = Math.floor(q.z);
    const dx = target.x - fx; const dy = target.y - fy; const dz = target.z - fz;
    // направление — по большей горизонтальной разнице; цель прямо под ногами — лесенкой в сторону, а не колодцем вниз
    let hx = 0; let hz = 0;
    if (dx !== 0 && Math.abs(dx) >= Math.abs(dz)) hx = Math.sign(dx);
    else if (dz !== 0) hz = Math.sign(dz);
    else if (dir) [hx, hz] = dir;
    else {
      // выбираем сторону, где не вода/лава и не постройка
      const opts = [[1, 0], [0, 1], [-1, 0], [0, -1]].filter(([a, c]) => !liquid(fx + a, fy, fz + c) && !liquid(fx + a, fy - 1, fz + c) && !protectedReason(pal, fx + a, fy, fz + c));
      [hx, hz] = opts[0] || [1, 0];
    }
    dir = [hx, hz];
    const nx = fx + hx; const nz = fz + hz;
    let cells; let dest;
    if (dy < 0) {
      // ступенька вниз: голова, ноги и пол впереди-ниже (иначе голова упрётся при спуске)
      cells = [{ x: nx, y: fy + 1, z: nz }, { x: nx, y: fy, z: nz }, { x: nx, y: fy - 1, z: nz }];
      dest = { x: nx, y: fy - 1, z: nz };
    } else if (dy > 1) {
      // ступенька вверх: над головой, впереди на уровне головы и выше
      cells = [{ x: fx, y: fy + 2, z: fz }, { x: nx, y: fy + 1, z: nz }, { x: nx, y: fy + 2, z: nz }];
      dest = { x: nx, y: fy + 1, z: nz };
    } else {
      cells = [{ x: nx, y: fy, z: nz }, { x: nx, y: fy + 1, z: nz }];
      dest = { x: nx, y: fy, z: nz };
    }
    for (const c of cells) {
      if (isTarget(c)) { if (body.hands.inReach(target, 4.5)) return true; continue; }
      if (SIDES.some(([a, b, d]) => /lava/.test(at(c.x + a, c.y + b, c.z + d)?.name || ''))) throw new ActionError('Рядом лава — дальше копать опасно, остановился.');
      if (SIDES.some(([a, b, d]) => b <= 0 && /water/.test(at(c.x + a, c.y + b, c.z + d)?.name || ''))) throw new ActionError('Впереди вода — затопит проход, копаю в другом месте.');
      const b = at(c.x, c.y, c.z);
      if (!b || AIR.test(b.name) || !b.solid) continue;
      const why = protectedReason(pal, c.x, c.y, c.z);
      if (why) throw new ActionError(`На пути постройка (${why}) — копать через неё не буду.`);
      await equipBestTool(body, b.name);
      if (!(await body.dig(c))) throw new ActionError(`Не смог прокопать ${b.name} на пути`);
    }
    if (isTarget(dest)) continue; // цель — сама ступенька: дальше её добудет collect
    // пол на новом месте: пещера/обрыв глубже 3 блоков — не прыгаем в неизвестность
    let drop = 0;
    while (drop < 4 && open(dest.x, dest.y - 1 - drop, dest.z)) drop++;
    if (drop >= 4) throw new ActionError('Впереди обрыв или пещера — спускаться туда опасно.');
    await torchIfDark(pal, torch).catch(() => {}); // в шахте — факел на стену каждые ~7 блоков
    const before = `${fx},${fy},${fz}`;
    await body.goto({ x: dest.x + 0.5, y: dest.y, z: dest.z + 0.5 }, 0.5, 6000).catch(() => {});
    const p2 = body.movement.position;
    if (`${Math.floor(p2.x)},${Math.floor(p2.y + 0.01)},${Math.floor(p2.z)}` === before) { if (++stuck > 2) throw new ActionError('Застрял в проходе.'); } else stuck = 0;
  }
  return body.hands.inReach(target, 4.5) && exposed();
}

/** Какой инструмент нужен блоку: по материалу из данных игры и по имени (руда, камень, земля, брёвна…). */
function toolKind(body, blockName) {
  const material = body.world?.registry?.blocksByName?.[blockName]?.material || '';
  const n = blockName;
  if (/_ore$|^(stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff|calcite|sandstone|red_sandstone|netherrack|basalt|blackstone|end_stone|obsidian|furnace|bricks|stone_bricks|terracotta)$|_terracotta$|concrete$/.test(n) || /rock|stone|metal|ore/.test(material)) return 'pickaxe';
  if (/(_log|_wood|_stem|_hyphae|_planks)$|^(log|log2|planks|crafting_table|chest|bookshelf)$/.test(n) || /wood/.test(material)) return '_axe';
  if (/^(dirt|grass_block|grass|grass_path|dirt_path|coarse_dirt|rooted_dirt|podzol|mycelium|sand|red_sand|gravel|clay|snow|snow_layer|soul_sand|soul_soil|mud|farmland)$/.test(n) || /dirt|sand|gravel|grass|snow|clay/.test(material)) return 'shovel';
  return null;
}

/** Взять лучший подходящий инструмент (из хотбара или рюкзака). */
async function equipBestTool(body, blockName) {
  const kind = toolKind(body, blockName);
  if (!kind) return null;
  for (const tier of ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden']) {
    const name = `${tier}${kind.startsWith('_') ? kind : `_${kind}`}`;
    if (body.inventory.count(name)) {
      if (!(await holdItem(body, name))) body.emit('flayerError', new Error(`не смог взять в руку ${name} (не переложился в хотбар)`));
      return name;
    }
  }
  return null;
}

async function approach(pal, pos, range = 3.5) {
  const body = pal.bot;
  if (body.hands.inReach(pos, range + 0.5)) return;
  // стою на своём столбе, а цель отсюда не достать — сначала спускаюсь (иначе с 1x1 столба никуда не уйти)
  if (pal._scaffold?.length) await pillarDown(pal);
  if (body.hands.inReach(pos, 5)) return;
  // как игрок: к блоку наверху (крыша, потолок) подходим снизу и дотягиваемся рукой
  let last = null;
  const feet = body.movement.position.y;
  const high = pos.y - feet > 4;
  for (const dy of high ? [-3, 0] : [0, -2, -3, 1]) {
    try {
      await body.goto({ x: pos.x + 0.5, y: pos.y + dy, z: pos.z + 0.5 }, dy ? 2 : range, dy ? 15000 : 30000);
      if (body.hands.inReach(pos, 5)) return;
    } catch (e) { last = e; if (pal.interrupted) break; }
  }
  // высоко (статуя, башня): ставлю столб под себя рядом с целью, как игрок
  if (!body.hands.inReach(pos, 5) && pos.y - body.movement.position.y > 3 && await pillarTo(pal, pos)) return;
  if (!body.hands.inReach(pos, 5)) throw new ActionError(`Не могу подойти: ${last?.message || 'слишком далеко'}`);
}

// ---------------------------------------------------------------- столб под себя (леса), чтобы строить высоко
const SCAFFOLD = ['dirt', 'cobblestone', 'netherrack', 'cobbled_deepslate', 'stone', 'sand', 'gravel', 'oak_planks', 'planks'];

async function scaffoldItem(pal) {
  const body = pal.bot;
  const have = SCAFFOLD.find((n) => body.inventory.count(n) >= 2);
  if (have) return have;
  if (body.gameMode === 'creative' && body.crafting?.creative?.size) {
    try { await getCreative(pal, 'dirt', 64); return 'dirt'; } catch { /* нет в меню */ }
  }
  return null;
}

/** Встать на столб рядом с высокой целью: найти колонну воздуха возле цели (не в самой постройке), подойти и строить вверх. */
async function pillarTo(pal, pos) {
  const body = pal.bot;
  const item = await scaffoldItem(pal);
  if (!item) return false;
  const planned = pal._planCells; // клетки постройки: туда леса не ставим
  const air = (x, y, z) => { const b = body.blockAt(x, y, z); return b && !b.solid; };
  const me = body.movement.position;
  let best = null; let bd = Infinity;
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (!dx && !dz) continue;
    const x = pos.x + dx; const z = pos.z + dz;
    // земля под колонной: ищем вниз от высоты цели
    let g = null;
    for (let y = pos.y; y > pos.y - 64; y--) { const b = body.blockAt(x, y - 1, z); if (!b) break; if (b.solid) { g = y; break; } }
    if (g === null) continue;
    let ok = true;
    for (let y = g; y <= pos.y + 1 && ok; y++) if (!air(x, y, z) || planned?.has(`${x},${y},${z}`)) ok = false;
    if (!ok) continue;
    const d = Math.hypot(x - me.x, z - me.z) + (pos.y - g) * 0.5;
    if (d < bd) { bd = d; best = { x, z, g }; }
  }
  if (!best) return false;
  try { await body.goto({ x: best.x + 0.5, y: best.g, z: best.z + 0.5 }, 0.35, 20000); } catch { return false; }
  pal._scaffold ||= [];
  for (let i = 0; i < 70 && !pal.interrupted; i++) {
    if (body.hands.inReach(pos, 4.5)) return true;
    const p = body.movement.position;
    const fx = Math.floor(p.x); const fy = Math.floor(p.y); const fz = Math.floor(p.z);
    if (!air(fx, fy + 2, fz)) return body.hands.inReach(pos, 5); // потолок над головой
    if (body.inventory.count(item) < 1) return body.hands.inReach(pos, 5);
    body.movement.jump(4);
    await sleep(280); // верхняя точка прыжка — ставим блок под ноги
    let placed = false;
    try { placed = await body.placeBlock({ x: fx, y: fy, z: fz }, item, [0, -1, 0]); } catch { /* */ }
    if (placed) pal._scaffold.push({ x: fx, y: fy, z: fz });
    await sleep(placed ? 250 : 400);
  }
  return body.hands.inReach(pos, 5);
}

/** Спуститься со своего столба: ломаю блок под ногами, пока не окажусь на земле. Леса убираются. */
async function pillarDown(pal) {
  const body = pal.bot;
  const stack = pal._scaffold || [];
  for (let i = 0; i < 80 && stack.length && !pal.interrupted; i++) {
    const p = body.movement.position;
    const under = { x: Math.floor(p.x), y: Math.floor(p.y + 0.01) - 1, z: Math.floor(p.z) };
    const k = stack.findIndex((c) => c.x === under.x && c.y === under.y && c.z === under.z);
    if (k < 0) break; // под ногами уже не мои леса
    try { await equipBestTool(body, body.blockAt(under.x, under.y, under.z)?.name || 'dirt'); await body.dig(under); } catch { break; }
    stack.splice(k, 1);
    await sleep(350); // падаю на блок ниже
  }
  // остальное (не под ногами) — сломать с земли, что достаю
  for (const c of [...stack]) {
    if (pal.interrupted) break;
    if (body.hands.inReach(c, 5)) { try { await body.dig(c); } catch { /* */ } }
  }
  pal._scaffold = [];
}

// какая кирка нужна, чтобы из блока что-то выпало (как в игре)
const PICK_TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];
const PICK_TIERS_RU = { wooden: 'деревянная', stone: 'каменная', iron: 'железная', diamond: 'алмазная' };
function pickaxeNeeded(name) {
  if (/diamond_ore|gold_ore|emerald_ore|redstone_ore/.test(name)) return 'iron';
  if (/iron_ore|copper_ore|lapis_ore/.test(name)) return 'stone';
  if (/^(stone|cobblestone|deepslate|cobbled_deepslate|coal_ore|deepslate_coal_ore|andesite|diorite|granite|sandstone|furnace)$/.test(name)) return 'wooden';
  if (/obsidian|ancient_debris/.test(name)) return 'diamond';
  return null;
}
function hasPickaxe(body, tier) {
  const need = PICK_TIERS.indexOf(tier);
  return PICK_TIERS.some((t, i) => i >= need && body.inventory.count(`${t}_pickaxe`) > 0) || (need <= 1 && body.inventory.count('golden_pickaxe') > 0 && need === 0);
}

export async function collectBlocks(pal, blockName, count) {
  needPermission(pal, 'mine');
  const body = pal.bot;
  if (body.gameMode !== 'creative') {
    const m = blockMatcher(blockName);
    const tier = pickaxeNeeded(m.name);
    // нет кирки — как игрок, сначала крафтит её сам из того, что есть
    if (tier && !hasPickaxe(body, tier)) await ensurePickaxe(pal, tier, () => hasPickaxe(body, tier));
    if (tier && !hasPickaxe(body, tier)) {
      throw new ActionError(`Чтобы добыть ${m.name}, нужна ${PICK_TIERS_RU[tier]} кирка или лучше — без неё ничего не выпадет. Сначала скрафти её (craft_item ${tier}_pickaxe).`);
    }
  }
  if (isArtificial(blockMatcher(blockName).name)) {
    throw new ActionError(`${blockMatcher(blockName).name} в природе не растёт — это блоки построек. Их крафтят (доски — из брёвен, стекло — из песка в печке), а постройки я ломаю только по прямой просьбе игрока (demolish).`);
  }
  count = Math.min(Math.max(1, Math.round(count || 1)), 64);
  let mined = 0; let lastError = '';
  const before = { ...body.inventory.summary() };
  // ресурсы — только из природы: постройки (дома, статуи, всё рядом с ними) не трогаем
  const guard = makeProtector(pal); // кэш: проверка «постройка ли» без подвисаний
  let skipped = 0;
  const skip = (x, y, z) => { if (guard(x, y, z)) { skipped++; return true; } return false; };
  const matcher = blockMatcher(blockName);
  const torch = {}; const stumps = [];
  for (let i = 0; i < count && !pal.interrupted; i++) {
    // полный инвентарь — отнести добычу в сундук на базе (или выкинуть хлам), а не бросать работу
    if (!(await makeRoom(pal, (n) => matcher.test(n)))) { lastError = 'инвентарь полон'; break; }
    let target = findBlocksNear(body, blockName, 24, 1, { skip })[0];
    // открытого нет — ищем закрытый (руда в толще, земля под травой) и прокапываемся к нему
    if (!target) target = findBlocksNear(body, blockName, 16, 1, { exposedOnly: false, skip })[0];
    if (!target) { lastError = `рядом нет природного «${blockName}» (искал в радиусе 24 и вглубь${skipped ? '; блоки построек не трогаю' : ''})`; break; }
    try {
      if (!target.exposed) await tunnelTo(pal, target, torch);
      await approach(pal, target);
      await equipBestTool(body, target.name);
      const ok = await body.dig(target);
      if (!ok) { lastError = 'сервер не подтвердил ломание'; continue; }
      mined++;
      // ствол дерева на земле — сюда потом посадить саженец
      if (/(_log|_stem)$|^log2?$/.test(target.name) && /dirt|grass_block|podzol/.test(body.blockAt(target.x, target.y - 1, target.z)?.name || '')) stumps.push({ x: target.x, y: target.y, z: target.z });
      await pickupDrops(pal, target, blockName, { resync: false });
      await torchIfDark(pal, torch).catch(() => {});
    } catch (e) { lastError = e.message; if (pal.interrupted) break; }
  }
  if (!mined) throw new ActionError(`Не удалось добыть ${blockName}: ${lastError}`);
  // что-то осталось лежать (скатилось, упало ниже) — одним проходом в конце
  if (body.inventory.nearbyDrops(body.movement.position, 8).length) await pickupItems(pal, 8, 6).catch(() => {});
  if (stumps.length) { await pickupItems(pal, 10, 8).catch(() => {}); await replantSaplings(pal, stumps).catch(() => {}); } // листва осыпается — саженцы подбираются
  await body.inventory.resync().catch(() => {});
  // что реально прибавилось (сломать мало — надо, чтобы выпало и подобралось)
  const after = body.inventory.summary(); const gained = {};
  for (const [k, v] of Object.entries(after)) if (v > (before[k] || 0)) gained[k] = v - (before[k] || 0);
  if (!Object.keys(gained).length) throw new ActionError(`Сломал ${mined} блок(ов) ${blockName}, но ничего не получил — нужен подходящий инструмент или дроп не подобрался.`);
  return `Добыл руками: ${fmt(gained)} (сломано блоков: ${mined}/${count}).${lastError ? ` Проблема: ${lastError}.` : ''} Инвентарь: ${fmt(after)}`;
}

/** Подобрать выпавшие предметы рядом (подойти вплотную — сервер сам кладёт их в инвентарь). Сначала — то, что добывали. */
export async function pickupDrops(pal, near, want, { resync = true } = {}) {
  const body = pal.bot;
  const wanted = want ? blockMatcher(want) : null;
  const isWanted = (d) => wanted && (wanted.test(d.name) || String(d.name).includes(String(want).replace(/s$/, '')) || /diamond|emerald|coal|raw_|lapis|redstone|quartz/.test(d.name));
  await sleep(350); // предмет появляется не сразу
  const me = () => body.movement.position;
  for (let i = 0; i < 4 && !pal.interrupted; i++) {
    const drops = body.inventory.nearbyDrops(near, 6).sort((x, y) => (isWanted(y) ? 1 : 0) - (isWanted(x) ? 1 : 0));
    const drop = drops[0];
    if (!drop) {
      if (i > 0) break;
      // дроп ещё не появился: подходим к месту блока (если далеко) — подберётся сам
      if (Math.hypot(near.x + 0.5 - me().x, near.z + 0.5 - me().z) > 1.5) await body.goto({ x: near.x + 0.5, y: near.y, z: near.z + 0.5 }, 1.0, 4000).catch(() => {});
      await sleep(250);
      continue;
    }
    // уже рядом (подбор в ~1 блоке) — не ходим лишний раз, только ждём подбора
    if (Math.hypot(drop.position.x - me().x, drop.position.y - me().y, drop.position.z - me().z) > 1.3) {
      await body.goto({ x: drop.position.x, y: drop.position.y, z: drop.position.z }, 1.0, 4000).catch(() => {});
    }
    await sleep(300);
  }
  if (resync) await body.inventory.resync().catch(() => {}); // подобранное сервер в слотах не присылает — сверяемся
}

export async function placeOne(pal, item, pos) {
  needPermission(pal, 'build');
  await approach(pal, pos, 4);
  const ok = await pal.bot.placeBlock(pos, itemFor(pal.bot, item), pos.attach);
  if (!ok) throw new ActionError('Сервер не подтвердил установку');
  return `Поставил ${item}.`;
}

export async function breakOne(pal, pos) {
  needPermission(pal, 'mine');
  const b = pal.bot.blockAt(pos.x, pos.y, pos.z);
  if (!b || AIR.test(b.name)) return 'Там пусто.';
  await approach(pal, pos);
  await equipBestTool(pal.bot, b.name);
  const ok = await pal.bot.dig(pos);
  if (!ok) throw new ActionError('Сервер не подтвердил ломание');
  return `Сломал ${b.name}.`;
}

/** Порядок установки как у игрока: по слоям, внутри слоя — жадный обход от текущей точки; навесное (факелы, двери) — в конце слоя. */
export function orderLikePlayer(ops, start) {
  const out = [];
  const layers = new Map();
  for (const op of ops) { const k = op.y; if (!layers.has(k)) layers.set(k, []); layers.get(k).push(op); }
  let cur = { x: start.x, z: start.z };
  for (const y of [...layers.keys()].sort((a, b) => a - b)) {
    const rest = layers.get(y);
    const solid = rest.filter((o) => !o.attach || (o.attach[1] === -1 && !/torch|door|bed|carpet/.test(o.block)));
    const hang = rest.filter((o) => !solid.includes(o));
    for (const group of [solid, hang]) {
      const left = [...group];
      while (left.length) {
        let bi = 0; let bd = Infinity;
        for (let i = 0; i < left.length; i++) { const d = Math.hypot(left[i].x - cur.x, left[i].z - cur.z); if (d < bd) { bd = d; bi = i; } }
        const op = left.splice(bi, 1)[0];
        out.push(op); cur = op;
      }
    }
  }
  return out;
}

/** Стройка руками по чертежу (выживание): копаем, затем ставим снизу вверх. */
export async function buildByHands(pal, plan, origin, title, { dryRun = false } = {}) {
  const body = pal.bot;
  const abs = plan.ops.map((op) => ({ ...op, x: origin.x + op.x, y: origin.y + op.y, z: origin.z + op.z }));
  const todo = abs.filter((op) => { const b = body.blockAt(op.x, op.y, op.z); return op.dig ? b && !AIR.test(b.name) : !b || !sameBlock(body, b.name, op.block); });
  const bill = billOfMaterials(todo.filter((o) => o.block));
  const missing = {};
  const haveOf = (item) => Math.max(...bedrockNames(body, item).map((x) => body.inventory.count(x)));
  for (const [item, n] of Object.entries(bill)) { const have = haveOf(item); if (have < n) missing[item] = n - have; }
  // креатив без команд: недостающие блоки берём из меню креатива
  if (!dryRun && body.gameMode === 'creative' && body.crafting?.creative?.size) {
    // и мебель/свет (optional) — в креативе тоже берём
    const extra = {};
    for (const o of todo) if (o.block && o.optional) extra[o.block] = (extra[o.block] || 0) + 1;
    for (const [item, n] of Object.entries(extra)) { const need = n - haveOf(item); if (need > 0) missing[item] = (missing[item] || 0) + need; }
    for (const [item, n] of Object.entries(missing)) {
      try { await getCreative(pal, item, Math.min(n, 64 * 4)); delete missing[item]; } catch { /* останется в «не хватает» */ }
    }
    for (const [item] of Object.entries(extra)) delete missing[item]; // мебель не обязательна
  }
  if (dryRun) pal.lastBuildNeeds = { title, summary: plan.summary, missing: { ...missing }, bill }; // для gather_materials
  if (dryRun) return `${title}: ${plan.summary}. Угол ${origin.x} ${origin.y} ${origin.z}. Нужно: ${fmt(bill)}. ${Object.keys(missing).length ? `Не хватает: ${fmt(missing)} — добудь или скрафти.` : 'Всего хватает.'} Строю руками.`;
  if (Object.keys(missing).length) {
    pal.lastBuildNeeds = { title, summary: plan.summary, missing: { ...missing }, bill };
    throw new ActionError(`Не хватает материалов: ${fmt(missing)}. Нужно всего: ${fmt(bill)}. Вызови gather_materials — добуду всё сам.`);
  }
  let dug = 0; let placed = 0; const failed = [];
  pal._planCells = new Set(abs.filter((o) => o.block).map((o) => `${o.x},${o.y},${o.z}`)); // леса не ставить в постройку
  try {
  for (const op of todo.filter((o) => o.dig).sort((a, b) => b.y - a.y)) {
    if (pal.interrupted) break;
    try { await breakOne(pal, op); dug++; } catch (e) { failed.push(`копать ${op.x} ${op.y} ${op.z}: ${e.message}`); }
  }
  // как игрок: снизу вверх, слой за слоем; внутри слоя — к ближайшему следующему блоку (обход по кругу, без метаний)
  const places = orderLikePlayer(todo.filter((o) => o.block), body.movement.position);
  for (let pass = 0; pass < 2 && !pal.interrupted; pass++) {
    for (const op of places) {
      if (pal.interrupted) break;
      const cur = body.blockAt(op.x, op.y, op.z);
      if (cur && sameBlock(body, cur.name, op.block)) continue;
      if (op.optional && !haveOf(op.block) && body.gameMode !== 'creative') continue;
      // на месте другой блок (трава под полом, земля в стене) — сначала сломать, как игрок
      if (cur && !AIR.test(cur.name) && !/water|lava/.test(cur.name) && op.replace !== false) {
        try { await breakOne(pal, op); } catch { /* не вышло — попробуем поставить как есть */ }
      }
      try { await placeOne(pal, op.block, op); placed++; } catch (e) { if (pass === 1) failed.push(`${op.block} ${op.x} ${op.y} ${op.z}: ${e.message}`); }
    }
  }
  } finally {
    pal._planCells = null;
    if (pal._scaffold?.length) await pillarDown(pal).catch(() => {}); // слезть и убрать леса
  }
  pal.memory.add('episodic', `Построил руками ${plan.summary} в ${origin.x} ${origin.y} ${origin.z}`, 3);
  return `${title} — готово руками: ${plan.summary}. Поставлено ${placed}, выкопано ${dug}.${failed.length ? ` Не вышло ${failed.length}: ${failed.slice(0, 2).join('; ')}` : ''}`;
}

/** Поставить блок из инвентаря на свободное место рядом (не туда, где стоят игроки). Возвращает позицию. */
export async function placeNear(pal, item) {
  const body = pal.bot;
  const me = body.movement.position;
  const bx = Math.floor(me.x); const by = Math.floor(me.y); const bz = Math.floor(me.z);
  let why = '';
  const cells = [];
  for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 1], [1, 2], [-2, -1], [-1, -2], [2, -1], [-1, 2], [1, -2], [-2, 1], [3, 0], [0, 3], [-3, 0], [0, -3]]) {
    for (const dy of [0, 1, -1]) cells.push({ x: bx + dx, y: by + dy, z: bz + dz });
  }
  for (const c of cells) {
    const here = body.blockAt(c.x, c.y, c.z); const up = body.blockAt(c.x, c.y + 1, c.z); const down = body.blockAt(c.x, c.y - 1, c.z);
    if (!here || !AIR.test(here.name) || !down?.solid || (up && !AIR.test(up.name) && up.solid)) continue;
    try { if (await body.placeBlock(c, item)) return c; why = 'сервер не подтвердил'; } catch (e) { why = e.message; }
  }
  throw new ActionError(`Не получилось поставить ${item} рядом${why ? `: ${why}` : ''}`);
}

/** Верстак рядом: найти, иначе поставить из инвентаря, иначе скрафтить из досок (как craft_item в Java). */
async function ensureTable(pal) {
  const body = pal.bot;
  let table = findBlocksNear(body, 'crafting_table', 24, 1)[0];
  if (!table) {
    if (!body.inventory.count('crafting_table')) await craftItem(pal, 'crafting_table', 1, { noTable: true });
    body.crafting.closeWindow();
    table = await placeNear(pal, 'crafting_table');
  }
  await approach(pal, table, 3);
  if (!(await body.crafting.openTable(table))) throw new ActionError('Верстак не открылся');
  return table;
}

/** Запасной крафт для серверов без серверного инвентаря: /clear ингредиентов и /give результата. */
async function craftByCommands(pal, r) {
  const body = pal.bot; const cr = body.crafting; const inv = body.inventory;
  const use = cr.plan(r, 1);
  if (!use) return { ok: false, error: 'не хватает ингредиентов' };
  const who = body.username;
  for (const [slot, n] of use) {
    const it = inv.slots[slot];
    const res = await body.command(`clear ${who} ${inv.nameOf(it)} ${it.metadata || 0} ${n}`, 4000);
    if (!res.success) return { ok: false, error: `сервер не принимает крафт из инвентаря, а команды недоступны (${res.output})` };
    inv.slots[slot] = it.count > n ? { ...it, count: it.count - n } : null;
  }
  const out = r.output[0];
  const g = await body.command(`give ${who} ${inv.nameOf(out)} ${out.count || 1} ${out.metadata || 0}`, 4000);
  if (!g.success) return { ok: false, error: `не выдался результат (${g.output})` };
  const dest = cr.destSlot(out, out.count || 1);
  if (dest >= 0) cr.addOutput(dest, out, out.count || 1);
  return { ok: true, viaCommands: true };
}

/** Скрафтить предмет руками (2x2 в инвентаре, 3x3 — у верстака). */
export async function craftItem(pal, item, count = 1, { noTable = false } = {}) {
  const body = pal.bot;
  const cr = body.crafting;
  const name = String(item).replace(/^minecraft:/, '');
  if (!cr?.recipes.length) throw new ActionError('Сервер ещё не прислал рецепты — подожди пару секунд.');
  const list = cr.recipesFor(name);
  if (!list.length) throw new ActionError(`Для «${name}» нет рецепта крафта на этом сервере.`);
  count = Math.min(Math.max(1, Math.round(count || 1)), 256);
  const before = body.inventory.count(cr.outputName(list[0]));
  let made = 0; let usedTable = false;
  try {
    while (made < count && !pal.interrupted) {
      const r = list.find((x) => cr.plan(x, 1) && !(noTable && cr.needsTable(x)));
      if (!r) {
        if (made) break;
        const cands = list.filter((x) => !(noTable && cr.needsTable(x)));
        const total = (x) => Object.values(cr.missingFor(x)).reduce((a, b) => a + b, 0);
        const best = (cands.length ? cands : list).sort((a, b) => total(a) - total(b))[0];
        throw new ActionError(`Не хватает материалов для ${name}: ${fmt(cr.missingFor(best))}. Инвентарь: ${fmt(body.inventory.summary())}`);
      }
      if (cr.needsTable(r) && !usedTable) { needPermission(pal, 'openContainers'); await ensureTable(pal); usedTable = true; }
      let res = cr.silent ? { ok: false, error: 'timeout' } : await cr.craftOnce(r, 1, { table: cr.needsTable(r) });
      // старые сервера (1.16) молчат на запросы инвентаря — крафтим командами, если у бота есть права
      if (!res.ok && /timeout/.test(res.error) && !/ok/.test(res.error)) { cr.silent = true; res = await craftByCommands(pal, r); }
      if (!res.ok) { if (made) break; throw new ActionError(`Крафт ${name} не удался: ${res.error}`); }
      made += r.output[0].count || 1;
      await sleep(80);
    }
  } finally {
    cr.closeWindow(); // закрыть верстак/инвентарь: всё, что осталось в сетке, вернётся в инвентарь
  }
  const outName = cr.outputName(list[0]);
  return `Скрафтил ${made} ${outName}${made < count ? ` (на ${count} не хватило материалов)` : ''}. Теперь в инвентаре: ${body.inventory.count(outName) || before + made}.`;
}

export { house, simple, custom };

// ====================================================================== ферма: собрать спелое и посадить заново
const CROPS = {
  wheat: { seed: 'wheat_seeds', max: 7, key: 'growth' },
  carrots: { seed: 'carrot', max: 7, key: 'growth' },
  potatoes: { seed: 'potato', max: 7, key: 'growth' },
  beetroot: { seed: 'beetroot_seeds', max: 7, key: 'growth' },
  nether_wart: { seed: 'nether_wart', max: 3, key: 'age' },
};
const CROP_ALIASES = { пшеница: 'wheat', морковь: 'carrots', морковка: 'carrots', carrot: 'carrots', картошка: 'potatoes', картофель: 'potatoes', potato: 'potatoes',
  свёкла: 'beetroot', свекла: 'beetroot', тростник: 'reeds', sugar_cane: 'reeds', арбуз: 'melon_block', melon: 'melon_block', тыква: 'pumpkin', адский_нарост: 'nether_wart' };

/**
 * Собрать урожай как игрок: только СПЕЛОЕ (недозрелое не трогаем), обход по ближайшим, сразу посадить семена обратно.
 * Тростник срезается со второго блока (корень остаётся), арбузы/тыквы — только у стебля.
 */
export async function harvestCrops(pal, { crop, radius = 16, replant = true, max = 64 } = {}) {
  needPermission(pal, 'mine');
  const body = pal.bot;
  const want = crop ? (CROP_ALIASES[String(crop).toLowerCase()] || String(crop).toLowerCase().replace(/^minecraft:/, '')) : null;
  const props = (x, y, z) => body.world?.propsAt?.(x, y, z) || {};
  const nameAt = (x, y, z) => body.blockAt(x, y, z)?.name || '';
  const isCane = (n) => n === 'reeds' || n === 'sugar_cane';
  const me0 = body.movement.position;
  const cx = Math.floor(me0.x); const cy = Math.floor(me0.y); const cz = Math.floor(me0.z);
  const R = Math.min(32, Math.max(4, Math.round(radius)));
  const ripe = [];
  for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) for (let dy = -4; dy <= 4; dy++) {
    const x = cx + dx; const y = cy + dy; const z = cz + dz;
    const n = nameAt(x, y, z);
    if (!n || AIR.test(n)) continue;
    const c = CROPS[n];
    if (c) {
      if (want && want !== n && !n.startsWith(want)) continue;
      if (Number(props(x, y, z)[c.key] ?? 0) >= c.max) ripe.push({ x, y, z, name: n, seed: c.seed });
    } else if (isCane(n) && (!want || want === 'reeds')) {
      if (isCane(nameAt(x, y - 1, z)) && !isCane(nameAt(x, y - 2, z))) ripe.push({ x, y, z, name: n }); // второй блок над корнем
    } else if ((n === 'melon_block' || n === 'pumpkin') && (!want || want === n)) {
      const stem = n === 'pumpkin' ? 'pumpkin_stem' : 'melon_stem';
      if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([a, b]) => nameAt(x + a, y, z + b).includes(stem))) ripe.push({ x, y, z, name: n });
    }
  }
  if (!ripe.length) return `Спелого урожая в радиусе ${R} не нашёл${want ? ` (${want})` : ''}.`;
  // обход как у игрока: всегда к ближайшему следующему (без метаний по полю)
  const order = []; const left = [...ripe]; let cur = { x: me0.x, z: me0.z };
  while (left.length && order.length < max) {
    let bi = 0; let bd = Infinity;
    for (let i = 0; i < left.length; i++) { const d = Math.hypot(left[i].x - cur.x, left[i].z - cur.z); if (d < bd) { bd = d; bi = i; } }
    cur = left.splice(bi, 1)[0]; order.push(cur);
  }
  const before = { ...body.inventory.summary() };
  let done = 0; let planted = 0; const later = [];
  for (const c of order) {
    if (pal.interrupted) break;
    try {
      if (!body.hands.inReach(c, 4.5)) await approach(pal, c, 3);
      if (!(await body.dig(c))) continue;
      done++;
      if (replant && c.seed) {
        await sleep(150);
        if (body.inventory.count(c.seed) && nameAt(c.x, c.y - 1, c.z).match(/farmland|soul_sand/)) {
          try { if (await body.placeBlock(c, c.seed, [0, -1, 0])) planted++; else later.push(c); } catch { later.push(c); }
        } else later.push(c);
      }
      // дроп рядом подберётся сам, когда пройду мимо; далеко отлетевший — заберу в конце
    } catch (e) { if (pal.interrupted) break; }
  }
  await pickupItems(pal, Math.min(R, 12), 12).catch(() => {});
  // семена появились после подбора — досаживаем пустые грядки
  for (const c of later) {
    if (pal.interrupted || !body.inventory.count(c.seed)) continue;
    if (!AIR.test(nameAt(c.x, c.y, c.z)) || !/farmland|soul_sand/.test(nameAt(c.x, c.y - 1, c.z))) continue;
    try { if (!body.hands.inReach(c, 4.5)) await approach(pal, c, 3); if (await body.placeBlock(c, c.seed, [0, -1, 0])) planted++; } catch { /* дальше */ }
  }
  await body.inventory.resync().catch(() => {});
  const after = body.inventory.summary(); const got = {};
  for (const [k, v] of Object.entries(after)) if (v > (before[k] || 0)) got[k] = v - (before[k] || 0);
  return `Собрал спелое: ${done} из ${ripe.length}${replant ? `, посадил заново ${planted}` : ''}. Получено: ${fmt(got) || 'ничего (дроп не подобрался)'}.`;
}

// ====================================================================== как в Java: бой, еда, предметы, контейнеры
import { isHostileType } from './flayer/entities.js';

const FOOD_PRIORITY = ['golden_carrot', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_salmon', 'cooked_chicken', 'cooked_cod',
  'baked_potato', 'bread', 'cooked_rabbit', 'pumpkin_pie', 'apple', 'carrot', 'beef', 'porkchop', 'mutton', 'chicken', 'potato', 'sweet_berries',
  'melon_slice', 'cookie', 'beetroot', 'dried_kelp', 'cod', 'salmon', 'rabbit', 'golden_apple'];
const WEAPON_ORDER = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'];
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Взять предмет в руку (из рюкзака переложить в хотбар). */
export async function holdItem(body, name) {
  if (body.inventory.nameOf?.(body.inventory.held?.()) === name) return true; // уже в руке — без лишней паузы
  let slot = body.inventory.findSlot(name, true);
  if (slot < 0 && body.inventory.count(name)) slot = await body.crafting.toHotbar(name);
  if (slot < 0) return false;
  body.inventory.select(slot);
  await sleep(120);
  return true;
}

async function equipWeapon(body) {
  for (const w of WEAPON_ORDER) if (body.inventory.count(w)) { await holdItem(body, w); return w; }
  return null;
}

/** Креатив: взять предметы из меню креатива (без команд). Возвращает, сколько взято. */
export async function getCreative(pal, item, count = 1) {
  const body = pal.bot; const cr = body.crafting;
  const name0 = String(item).replace(/^minecraft:/, '');
  if (body.gameMode !== 'creative') throw new ActionError('Брать из меню креатива можно только в креативе.');
  const name = bedrockNames(body, name0).find((x) => cr.creative.has(x)) || name0;
  if (!cr.creative.size) throw new ActionError('Мир не прислал меню креатива.');
  if (!cr.creative.has(name)) {
    const like = [...cr.creative.keys()].filter((n) => n.includes(name) || name.includes(n)).slice(0, 8);
    throw new ActionError(`В меню креатива нет «${name}».${like.length ? ` Похожие: ${like.join(', ')}` : ''}`);
  }
  let left = Math.min(Math.max(1, Math.round(count)), 64 * 36); let got = 0;
  while (left > 0) {
    const n = Math.min(64, left);
    const r = await cr.takeCreative(name, n);
    if (!r.ok) { if (!got) throw new ActionError(`Не получилось взять ${name}: ${r.error}`); break; }
    got += n; left -= n;
  }
  return got;
}

/** Найти существо по имени/типу или 'hostile'. */
export function findEntity(body, target, radius = 32) {
  const t = String(target || '').toLowerCase().replace(/^minecraft:/, '');
  return body.entities.nearest(body.movement.position, (e) => {
    if (String(e.id) === String(body.runtimeId)) return false;
    if (t === 'hostile') return isHostileType(e.type);
    return e.type === t || (e.name && e.name.toLowerCase() === t);
  }, radius);
}

/** Бой до победы (как bot.pvp.attack): подходить, бить с кулдауном, следить за смертью цели. */
export async function fight(pal, entity, { timeoutMs = 30000 } = {}) {
  const body = pal.bot;
  await equipWeapon(body);
  const t0 = Date.now();
  let hits = 0;
  while (Date.now() - t0 < timeoutMs && !pal.interrupted && !body.ended) {
    const e = body.entities.get(String(entity.id));
    if (!e || !e.alive) return { won: true, hits };
    const me = body.movement.position;
    if (dist(me, e.position) > 3) {
      await body.goto({ x: e.position.x, y: e.position.y, z: e.position.z }, 2.2, 2500).catch(() => {});
      continue;
    }
    body.hands.attack(e);
    hits++;
    await sleep(650); // кулдаун удара оружием
  }
  const e = body.entities.get(String(entity.id));
  return { won: !e || !e.alive, hits };
}

export async function attackTarget(pal, target) {
  needPermission(pal, 'attackMobs');
  const body = pal.bot;
  const e = findEntity(body, target);
  if (!e) throw new ActionError(`Рядом нет ${target}.`);
  if (e.type === 'player' && e.name === pal.owner?.()) throw new ActionError('Я не буду атаковать своего напарника.');
  const { won, hits } = await fight(pal, e);
  return won ? `Победил ${e.name || e.type} (ударов: ${hits}).` : `Бой с ${e.name || e.type} прерван (ударов: ${hits}).`;
}

/** Съесть лучшую еду (как eatBest в Java). */
export async function eatBest(pal) {
  const body = pal.bot;
  const have = FOOD_PRIORITY.filter((f) => body.inventory.count(f));
  if (!have.length) return null;
  const food = have[0];
  if (!(await holdItem(body, food))) return null;
  const ok = await body.hands.eat(body.inventory.selected);
  return ok ? food : null;
}

/** Отдать игроку: подойти, посмотреть на него и выбросить (как bot.toss). */
export async function giveTo(pal, player, item, count) {
  const body = pal.bot;
  const name = String(item).replace(/^minecraft:/, '');
  const have = body.inventory.count(name);
  if (!have) throw new ActionError(`Нет ${name} в инвентаре. Есть: ${fmt(body.inventory.summary())}`);
  if (player) {
    const p = body.findPlayer(player)?.position;
    if (!p) throw new ActionError(`Не вижу ${player}.`);
    await body.goto(p, 1.6, 30000).catch((e) => { throw new ActionError(`Не дошёл до ${player}: ${e.message}`); });
    const pp = body.findPlayer(player)?.position || p;
    body.movement.lookAt({ x: pp.x, y: pp.y + 0.5, z: pp.z }); // бросаем под ноги игроку — он сам подберёт
    await sleep(150);
  }
  let left = Math.min(count ?? have, have);
  let dropped = 0;
  while (left > 0) {
    const slot = await body.crafting.toHotbar(name);
    if (slot < 0) break;
    const n = Math.min(left, body.inventory.slots[slot]?.count || 0);
    const r = await body.crafting.drop(slot, n);
    if (!r.ok) { if (!dropped) throw new ActionError(`Не получилось выбросить: ${r.error}`); break; }
    dropped += n; left -= n;
  }
  // отойти от брошенного, чтобы не подобрать своё же обратно (задержка подбора короткая)
  if (player && dropped) {
    const me = body.movement.position; const pp = body.findPlayer(player)?.position;
    if (pp) {
      const dx = me.x - pp.x; const dz = me.z - pp.z; const l = Math.hypot(dx, dz) || 1;
      await body.goto({ x: me.x + (dx / l) * 3, y: me.y, z: me.z + (dz / l) * 3 }, 0.8, 3000).catch(() => {});
    }
  }
  return dropped;
}

/** Надеть броню или взять в руку. */
export async function equipItem(pal, item, where) {
  const body = pal.bot;
  const name = String(item).replace(/^minecraft:/, '');
  if (!body.inventory.count(name)) throw new ActionError(`Нет ${name}.`);
  const auto = /helmet|_head$|skull|carved_pumpkin/.test(name) ? 'head' : /chestplate|elytra/.test(name) ? 'torso' : /leggings/.test(name) ? 'legs' : /boots/.test(name) ? 'feet' : name === 'shield' || name === 'totem_of_undying' ? 'off-hand' : 'hand';
  const slotName = where || auto;
  if (slotName === 'hand') { await holdItem(body, name); return `Взял ${name} в руку.`; }
  const slot = body.inventory.findSlot(name);
  const r = await body.crafting.wear(slot, slotName);
  if (!r.ok) throw new ActionError(`Не получилось надеть ${name}: ${r.error}`);
  return `Экипировал ${name} (${slotName}).`;
}

/** Лечь в ближайшую кровать. */
export async function sleepInBed(pal) {
  const body = pal.bot;
  const bed = findBlocksNear(body, 'bed', 32, 1)[0];
  if (!bed) throw new ActionError('Рядом нет кровати.');
  await approach(pal, bed, 2.5);
  const before = body.movement.position;
  await body.hands.useBlock(bed);
  await sleep(1500);
  const after = body.movement.position;
  return dist(before, after) > 0.3 || body.sleeping ? 'Лёг спать. Проснусь утром.' : 'Нажал на кровать (спать можно только ночью или в грозу, и рядом не должно быть монстров).';
}

async function openNearest(pal, what) {
  const body = pal.bot;
  const block = findBlocksNear(body, what, 32, 1)[0];
  if (!block) return null;
  await approach(pal, block, 3);
  if (!(await body.crafting.openBlock(block))) throw new ActionError(`${block.name} не открылся.`);
  return block;
}

const KEEP = /pickaxe|_axe|sword|shovel|hoe|helmet|chestplate|leggings|boots|shield/;

export async function storeInChest(pal, item, count, { keep = () => false } = {}) {
  needPermission(pal, 'openContainers');
  const body = pal.bot; const cr = body.crafting; const inv = body.inventory;
  const chest = await openNearest(pal, 'chest') || await openNearest(pal, 'barrel');
  if (!chest) throw new ActionError('Рядом нет сундука.');
  const stored = {};
  try {
    const want = item === 'all' ? null : String(item).replace(/^minecraft:/, '');
    let left = count ?? Infinity;
    for (let i = 0; i < 36 && left > 0; i++) {
      const it = inv.slots[i]; const name = inv.nameOf(it);
      if (!name || (want ? name !== want : KEEP.test(name) || FOOD_PRIORITY.includes(name) || /torch/.test(name) || keep(name))) continue;
      const n = Math.min(it.count, left);
      const cont = cr.containers.get(String(cr.window?.id)) || [];
      const size = Math.max(27, cont.length);
      let dest = -1;
      for (let k = 0; k < size; k++) { const c = cont[k]; if (c?.network_id === it.network_id && c.count + n <= 64) { dest = k; break; } }
      if (dest < 0) for (let k = 0; k < size; k++) if (!cont[k]?.network_id) { dest = k; break; }
      if (dest < 0) break;
      const r = await cr.transfer('in', i, dest, n);
      if (!r.ok) { if (!Object.keys(stored).length) throw new ActionError(`Не получилось положить: ${r.error}`); break; }
      stored[name] = (stored[name] || 0) + n; left -= n;
    }
  } finally { cr.closeWindow(); }
  if (!Object.keys(stored).length) throw new ActionError(`Нет ${item} для хранения.`);
  return `Положил в сундук: ${fmt(stored)}.`;
}

export async function takeFromChest(pal, item, count = 1) {
  needPermission(pal, 'openContainers');
  const body = pal.bot; const cr = body.crafting; const inv = body.inventory;
  const chest = await openNearest(pal, 'chest') || await openNearest(pal, 'barrel');
  if (!chest) throw new ActionError('Рядом нет сундука.');
  try {
    const items = cr.containerItems();
    const contents = {};
    for (const i of items) contents[i.name] = (contents[i.name] || 0) + i.count;
    if (!item) return `В сундуке: ${fmt(contents) || 'пусто'}`;
    const name = String(item).replace(/^minecraft:/, '');
    if (!contents[name]) throw new ActionError(`В сундуке нет ${name}. Есть: ${fmt(contents) || 'пусто'}`);
    let left = Math.min(count, contents[name]); let took = 0;
    for (const it of items.filter((x) => x.name === name)) {
      if (left <= 0) break;
      const n = Math.min(left, it.count);
      const dest = cr.destSlot(it.item, n);
      if (dest < 0) break;
      const r = await cr.transfer('out', dest, it.slot, n);
      if (!r.ok) { if (!took) throw new ActionError(`Не получилось взять: ${r.error}`); break; }
      took += n; left -= n;
    }
    return `Взял ${took} ${name}.`;
  } finally { cr.closeWindow(); }
}

const FUELS = [['coal', 8], ['charcoal', 8], ['coal_block', 80], ['blaze_rod', 12], ['lava_bucket', 100], ['_log', 1.5], ['_planks', 1.5], ['log', 1.5], ['planks', 1.5], ['stick', 0.5]];

/** Переплавить в печке (как smelt_item в Java). */
export async function smeltItem(pal, item, count = 1) {
  needPermission(pal, 'openContainers');
  const body = pal.bot; const cr = body.crafting; const inv = body.inventory;
  const name = String(item).replace(/^minecraft:/, '');
  const have = inv.count(name);
  if (!have) throw new ActionError(`Нет ${name} для переплавки.`);
  count = Math.min(count, have, 64);
  let furnace = findBlocksNear(body, 'furnace', 24, 1)[0];
  if (!furnace) {
    if (!inv.count('furnace')) await craftItem(pal, 'furnace', 1);
    cr.closeWindow();
    furnace = await placeNear(pal, 'furnace');
  }
  await approach(pal, furnace, 3);
  // старые сервера не сразу принимают клик после установки блока/закрытия окна — повторяем с паузой
  let opened = false;
  for (let k = 0; k < 3 && !opened; k++) { if (k) await sleep(1200); opened = await cr.openBlock(furnace); }
  if (!opened) throw new ActionError('Печь не открылась.');
  try {
    const slotsNow = () => cr.containers.get(String(cr.window?.id)) || [];
    // топливо
    const fuelSlot0 = slotsNow()[1];
    if (!fuelSlot0?.network_id) {
      let fuel = null;
      for (const [f, per] of FUELS) {
        const slot = inv.findSlot((n) => (f.startsWith('_') ? n.endsWith(f) : n === f) && n !== name);
        if (slot >= 0) { fuel = { slot, per }; break; }
      }
      if (!fuel) throw new ActionError('Нет топлива (уголь, доски, брёвна).');
      const need = Math.min(inv.slots[fuel.slot].count, Math.ceil(count / fuel.per));
      const r = await cr.transfer('in', fuel.slot, 1, need);
      if (!r.ok) throw new ActionError(`Не положил топливо: ${r.error}`);
    }
    const src = inv.findSlot(name);
    const r = await cr.transfer('in', src, 0, count);
    if (!r.ok) throw new ActionError(`Не положил ${name} в печь: ${r.error}`);
    // ждём результат: 10 с на предмет
    const deadline = Date.now() + count * 10500 + 3000;
    let out = 0;
    while (Date.now() < deadline && !pal.interrupted) {
      await sleep(1000);
      out = slotsNow()[2]?.count || 0;
      const inLeft = slotsNow()[0]?.count || 0;
      if (out >= count || (!inLeft && out)) break;
    }
    const outItem = slotsNow()[2];
    if (!outItem?.network_id) throw new ActionError('Печь ничего не выдала (кончилось топливо?).');
    const outName = inv.nameOf(outItem);
    const dest = cr.destSlot(outItem, outItem.count);
    const t = await cr.transfer('out', dest, 2, outItem.count);
    if (!t.ok) throw new ActionError(`Не забрал ${outName}: ${t.error}`);
    return `Переплавил: получил ${outItem.count} ${outName}.`;
  } finally { cr.closeWindow(); }
}

/** Подобрать лежащие предметы вокруг. */
export async function pickupItems(pal, radius = 16, maxSteps = 20) {
  const body = pal.bot;
  const before = { ...body.inventory.summary() };
  for (let i = 0; i < maxSteps && !pal.interrupted; i++) {
    const drop = body.inventory.nearbyDrops(body.movement.position, radius)[0];
    if (!drop) break;
    await body.goto({ x: drop.position.x, y: drop.position.y, z: drop.position.z }, 0.8, 8000).catch(() => {});
    await sleep(250);
    if (body.inventory.nearbyDrops(drop.position, 0.8).length) body.inventory.drops.forEach((d, k) => { if (d === drop) body.inventory.drops.delete(k); });
  }
  await body.inventory.resync().catch(() => {});
  const after = body.inventory.summary(); const got = {};
  for (const [k, v] of Object.entries(after)) if (v > (before[k] || 0)) got[k] = v - (before[k] || 0);
  return Object.keys(got).length ? `Подобрал: ${fmt(got)}.` : 'Рядом нечего подбирать.';
}
