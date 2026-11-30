// Действия Bedrock-бота руками (без команд) — для выживания, как в Java-версии.
import { ActionError } from '../actions/util.js';
import { house, simple, custom, billOfMaterials } from '../building/blueprints.js';
import { fmt } from '../building/executor.js';
import { resolveBlock } from './blocks.js';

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
export const WOOD = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo|crimson|warped)_/;
/** Ключ «то же самое из другого дерева»: oak_planks и birch_planks → WOOD_planks. */
export function woodKey(n) { return WOOD.test(n) ? n.replace(WOOD, 'WOOD_').replace(/_stem$/, '_log') : n; }

// Семейства блоков: что игрок считает «тем же самым» (из чего выпадает нужное)
const ORES = ['coal', 'iron', 'gold', 'copper', 'diamond', 'emerald', 'lapis', 'redstone'];
const FAMILIES = {
  dirt: ['dirt', 'grass_block', 'grass', 'grass_path', 'dirt_path', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium'],
  cobblestone: ['cobblestone', 'stone'],
  stone: ['stone', 'cobblestone'],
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
export function findBlocksNear(body, name, radius = 16, max = 16, { exposedOnly = true } = {}) {
  const p = body.movement.position;
  const cx = Math.floor(p.x); const cy = Math.floor(p.y); const cz = Math.floor(p.z);
  const found = [];
  const m = blockMatcher(name);
  const open = (x, y, z) => { const b = body.blockAt(x, y, z); return !b || AIR.test(b.name) || /water|lava/.test(b.name) || !b.solid; };
  const exposed = (x, y, z) => open(x + 1, y, z) || open(x - 1, y, z) || open(x, y + 1, z) || open(x, y - 1, z) || open(x, y, z + 1) || open(x, y, z - 1);
  const dyMax = exposedOnly ? 20 : 48; // закрытую руду ищем глубже
  const dyUp = exposedOnly ? 16 : 12;
  for (let r = 0; r <= radius && found.length < max * 3; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        if (body.world?.loaded && !body.world.loaded(cx + dx, cz + dz)) continue; // чанк не пришёл — нечего смотреть
        for (let dy = -dyMax; dy <= dyUp; dy++) {
          const x = cx + dx; const y = cy + dy; const z = cz + dz;
          const b = body.blockAt(x, y, z);
          if (!b || !m.test(b.name)) continue;
          const ex = exposed(x, y, z);
          if (exposedOnly && !ex) continue;
          found.push({ x, y, z, name: b.name, exposed: ex });
        }
      }
    }
  }
  const underFeet = (b) => b.x === cx && b.z === cz && b.y < cy && b.y >= cy - 2;
  // ближе — лучше; под ногами, закрытые и «не тот, но даёт то же» (трава вместо земли) — позже
  const score = (b) => Math.hypot(b.x + 0.5 - p.x, b.y + 0.5 - (p.y + 1), b.z + 0.5 - p.z) + (underFeet(b) ? 6 : 0) + (m.exact(b.name) ? 0 : 1.5) + (b.exposed ? 0 : 4);
  return found.sort((a, b) => score(a) - score(b)).slice(0, max);
}

/**
 * Прокопаться к закрытому блоку, как игрок: тоннель высотой 2 по прямой (лесенкой вниз/вверх).
 * Останавливается у лавы и воды. Возвращает true, когда цель в досягаемости.
 */
export async function tunnelTo(pal, target) {
  const body = pal.bot;
  const N6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const danger = (x, y, z) => N6.some(([a, b, c]) => /lava/.test(body.blockAt(x + a, y + b, z + c)?.name || ''));
  const open = (x, y, z) => { const b = body.blockAt(x, y, z); return !b || AIR.test(b.name) || !b.solid; };
  // цель открыта с какой-то стороны — иначе выпавшее окажется в закрытой полости и его не подобрать
  const exposed = () => N6.some(([a, b, c]) => open(target.x + a, target.y + b, target.z + c));
  const isTarget = (c) => c.x === target.x && c.y === target.y && c.z === target.z;
  // вплотную (≤2 блока): иначе выпавшее упадёт в нишу, к которой не подойти
  const near = () => { const q = body.movement.position; return Math.hypot(target.x + 0.5 - q.x, target.y - q.y, target.z + 0.5 - q.z) <= 2.3; };
  const digCell = async (c) => {
    if (isTarget(c)) return;
    const b = body.blockAt(c.x, c.y, c.z);
    if (!b || AIR.test(b.name) || !b.solid) return;
    if (danger(c.x, c.y, c.z)) throw new ActionError('Рядом лава — дальше копать опасно, остановился.');
    await equipBestTool(body, b.name);
    if (!(await body.dig(c))) throw new ActionError(`Не смог прокопать ${b.name} на пути`);
  };
  let stuck = 0;
  for (let step = 0; step < 96 && !pal.interrupted; step++) {
    if (near() && exposed()) return true;
    // цель уже в руке (до 4 блоков) — дальше не идём, просто ломаем её
    if (body.hands.inReach(target, 4.2) && exposed()) return true;
    const p = body.movement.position;
    const fx = Math.floor(p.x); const fy = Math.floor(p.y); const fz = Math.floor(p.z);
    const dx = target.x - fx; const dy = target.y - fy; const dz = target.z - fz;
    // следующая клетка: шаг по горизонтали в сторону цели и на 1 вниз/вверх, если цель ниже/выше (лесенка)
    const hx = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 0;
    const hz = hx === 0 ? Math.sign(dz) : 0;
    const vy = dy < 0 ? -1 : dy > 1 ? 1 : 0;
    const next = { x: fx + hx, y: fy + vy, z: fz + hz };
    const vertical = hx === 0 && hz === 0;
    if (vertical) next.y = fy + Math.sign(dy || -1); // цель прямо под/над ботом
    // проход высотой 2 в следующей клетке + место для головы при переходе:
    // вниз — клетка над будущей головой (иначе бот упирается головой и стоит), вверх — над текущей головой
    const cells = [{ ...next, y: next.y + 1 }, next];
    if (vy < 0 && !vertical) cells.unshift({ ...next, y: fy + 1 });
    if (vy > 0) cells.unshift({ x: fx, y: fy + 2, z: fz });
    if (vertical && vy > 0) cells.unshift({ x: fx, y: fy + 2, z: fz });
    for (const c of cells) {
      if (isTarget(c)) break; // дошли до цели — её ломает collectBlocks (с подбором дропа)
      await digCell(c);
    }
    if (cells.some(isTarget) && body.hands.inReach(target, 4.5)) return true;
    // под ногами в новой клетке пустота — не падаем в яму/пещеру вслепую, проверяем лаву
    if (danger(next.x, next.y - 1, next.z)) throw new ActionError('Под проходом лава — остановился.');
    await body.goto({ x: next.x + 0.5, y: next.y, z: next.z + 0.5 }, 0.6, 6000).catch(() => {});
    const q = body.movement.position;
    if (Math.floor(q.x) === fx && Math.floor(q.y) === fy && Math.floor(q.z) === fz) {
      // не сдвинулся: расчищаем пошире (обе клетки над переходом) и пробуем ещё
      if (++stuck >= 4) break;
      await digCell({ x: next.x, y: Math.max(fy, next.y) + 1, z: next.z });
      await digCell({ x: fx, y: fy + 2, z: fz }).catch(() => {});
    } else stuck = 0;
  }
  return body.hands.inReach(target, 4.5) && exposed();
}

/** Соседние блоки той же жилы (руда, брёвна) — добываем их подряд, а не бегаем по всей округе. */
function veinNeighbor(body, from, m) {
  const p = body.movement.position;
  let best = null; let bestD = Infinity;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    if (!dx && !dy && !dz) continue;
    const x = from.x + dx; const y = from.y + dy; const z = from.z + dz;
    const b = body.blockAt(x, y, z);
    if (!b || !m.test(b.name)) continue;
    const d = Math.hypot(x + 0.5 - p.x, y + 0.5 - (p.y + 1), z + 0.5 - p.z);
    if (d < bestD) { bestD = d; best = { x, y, z, name: b.name }; }
  }
  if (!best) return null;
  const open = (x, y, z) => { const b = body.blockAt(x, y, z); return !b || AIR.test(b.name) || !b.solid; };
  best.exposed = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([a, b, c]) => open(best.x + a, best.y + b, best.z + c));
  return best;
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
  // как игрок: к блоку наверху (крыша, потолок) подходим снизу и дотягиваемся рукой
  let last = null;
  for (const dy of [0, -2, -3, 1]) {
    try {
      await body.goto({ x: pos.x + 0.5, y: pos.y + dy, z: pos.z + 0.5 }, dy ? 2 : range, dy ? 15000 : 30000);
      if (body.hands.inReach(pos, 5)) return;
    } catch (e) { last = e; }
  }
  if (!body.hands.inReach(pos, 5)) throw new ActionError(`Не могу подойти: ${last?.message || 'слишком далеко'}`);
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
    if (tier && !hasPickaxe(body, tier)) {
      throw new ActionError(`Чтобы добыть ${m.name}, нужна ${PICK_TIERS_RU[tier]} кирка или лучше — без неё ничего не выпадет. Сначала скрафти её (craft_item ${tier}_pickaxe).`);
    }
  }
  count = Math.min(Math.max(1, Math.round(count || 1)), 64);
  let mined = 0; let lastError = '';
  const before = { ...body.inventory.summary() };
  const m = blockMatcher(blockName);
  let last = null; let fails = 0;
  for (let i = 0; i < count && !pal.interrupted; i++) {
    // сначала — продолжение той же жилы рядом с только что добытым блоком
    let target = last ? veinNeighbor(body, last, m) : null;
    // один проход по кольцам от бота: и открытые, и закрытые (руда в толще камня); закрытый рядом лучше открытого далеко
    if (!target) target = findBlocksNear(body, blockName, 48, 1, { exposedOnly: false })[0];
    if (!target) { lastError = `рядом нет «${blockName}» (искал в радиусе 48 и на 48 вглубь)`; break; }
    try {
      if (!target.exposed) await tunnelTo(pal, target);
      await approach(pal, target);
      await equipBestTool(body, target.name);
      const ok = await body.dig(target);
      if (!ok) { lastError = 'сервер не подтвердил ломание'; last = null; if (++fails >= 4) break; i--; continue; }
      mined++; fails = 0; last = target;
      await pickupDrops(pal, target, blockName);
    } catch (e) { lastError = e.message; last = null; if (pal.interrupted || ++fails >= 4) break; i--; }
  }
  if (!mined) throw new ActionError(`Не удалось добыть ${blockName}: ${lastError}`);
  await body.inventory.resync().catch(() => {});
  // что реально прибавилось (сломать мало — надо, чтобы выпало и подобралось)
  const after = body.inventory.summary(); const gained = {};
  for (const [k, v] of Object.entries(after)) if (v > (before[k] || 0)) gained[k] = v - (before[k] || 0);
  if (!Object.keys(gained).length) throw new ActionError(`Сломал ${mined} блок(ов) ${blockName}, но ничего не получил — нужен подходящий инструмент или дроп не подобрался.`);
  return `Добыл руками: ${fmt(gained)} (сломано блоков: ${mined}/${count}).${lastError ? ` Проблема: ${lastError}.` : ''} Инвентарь: ${fmt(after)}`;
}

/** Подобрать выпавшие предметы рядом (подойти вплотную — сервер сам кладёт их в инвентарь). Сначала — то, что добывали. */
export async function pickupDrops(pal, near, want) {
  const body = pal.bot;
  const wanted = want ? blockMatcher(want) : null;
  const isWanted = (d) => wanted && (wanted.test(d.name) || String(d.name).includes(String(want).replace(/s$/, '')) || /diamond|emerald|coal|raw_|lapis|redstone|quartz/.test(d.name));
  await sleep(700); // предмет появляется не сразу и подбирается после короткой задержки
  for (let i = 0; i < 8 && !pal.interrupted; i++) {
    const drops = body.inventory.nearbyDrops(near, 6).sort((x, y) => (isWanted(y) ? 1 : 0) - (isWanted(x) ? 1 : 0));
    const drop = drops[0];
    if (!drop && i > 0) break;
    const to = drop ? drop.position : { x: near.x + 0.5, y: near.y, z: near.z + 0.5 };
    // подбор срабатывает в ~1 блоке: подходим на это расстояние (точно в клетку предмета часто не пройти — ниша, яма)
    await body.goto({ x: to.x, y: to.y, z: to.z }, 1.0, 5000).catch(() => {});
    await sleep(600);
  }
  await body.inventory.resync().catch(() => {}); // подобранное сервер в слотах не присылает — сверяемся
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
  await body.inventory.fresh?.(1000);
  const haveOf = (item) => Math.max(...bedrockNames(body, item).map((x) => body.inventory.count(x)));
  // дерево взаимозаменяемо: в чертеже дубовые доски, а у бота берёзовые — строим из берёзовых (как сделал бы игрок)
  {
    const firstBill = billOfMaterials(todo.filter((o) => o.block));
    const inv = body.inventory.summary(); const used = {}; const remap = {};
    for (const [item, n] of Object.entries(firstBill)) {
      if (haveOf(item) >= n) continue;
      const key = woodKey(item);
      if (key === item) continue;
      const alt = Object.keys(inv).filter((x) => x !== item && woodKey(x) === key && inv[x] - (used[x] || 0) >= n).sort((a, b) => inv[b] - inv[a])[0];
      if (alt) { remap[item] = alt; used[alt] = (used[alt] || 0) + n; }
    }
    if (Object.keys(remap).length) for (const op of todo) if (op.block && remap[op.block]) op.block = remap[op.block];
  }
  const bill = billOfMaterials(todo.filter((o) => o.block));
  const missing = {};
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
  if (dryRun) return `${title}: ${plan.summary}. Угол ${origin.x} ${origin.y} ${origin.z}. Нужно: ${fmt(bill)}. ${Object.keys(missing).length ? `Не хватает: ${fmt(missing)} — добудь или скрафти.` : 'Всего хватает.'} Строю руками.`;
  if (Object.keys(missing).length) throw new ActionError(`Не хватает материалов: ${fmt(missing)}. Нужно всего: ${fmt(bill)}.`);
  let dug = 0; let placed = 0; const failed = [];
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
  await body.inventory.fresh?.(2000);
  const name = body.inventory.resolve ? body.inventory.resolve(item) : String(item).replace(/^minecraft:/, '');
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
  // рука могла опустеть — показать это серверу, иначе игрок видит у бота отданную кирку
  body.inventory.refreshHand?.();
  // сверяемся с сервером: правда ли предмет ушёл (бывает, сервер молча откатывает бросок)
  if (dropped) {
    await body.inventory.resync().catch(() => {});
    const realLeft = body.inventory.count(name);
    if (realLeft > have - dropped) dropped = Math.max(0, have - realLeft);
    body.inventory.refreshHand?.();
    if (!dropped) throw new ActionError(`Сервер не дал выбросить ${name} — он всё ещё у меня.`);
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

export async function storeInChest(pal, item, count) {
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
      if (!name || (want ? name !== want : KEEP.test(name) || FOOD_PRIORITY.includes(name))) continue;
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
export async function pickupItems(pal, radius = 16) {
  const body = pal.bot;
  const before = { ...body.inventory.summary() };
  for (let i = 0; i < 20 && !pal.interrupted; i++) {
    const drop = body.inventory.nearbyDrops(body.movement.position, radius)[0];
    if (!drop) break;
    await body.goto({ x: drop.position.x, y: drop.position.y, z: drop.position.z }, 0.5, 8000).catch(() => {});
    await sleep(400);
    if (body.inventory.nearbyDrops(drop.position, 0.8).length) body.inventory.drops.forEach((d, k) => { if (d === drop) body.inventory.drops.delete(k); });
  }
  await body.inventory.resync().catch(() => {});
  const after = body.inventory.summary(); const got = {};
  for (const [k, v] of Object.entries(after)) if (v > (before[k] || 0)) got[k] = v - (before[k] || 0);
  return Object.keys(got).length ? `Подобрал: ${fmt(got)}.` : 'Рядом нечего подбирать.';
}
