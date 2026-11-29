// Охрана построек: бот не разбирает дома и статуи, когда добывает ресурсы.
// Ресурсы берутся из природы (камень, брёвна деревьев, земля), а всё построенное трогается только по прямой просьбе (demolish).

// блоки, которых в природе почти не бывает — признак постройки (факелы, лестницы и рельсы не считаем: они бывают и в шахтах, где копать можно)
export const ARTIFICIAL = /planks|_slab$|slab$|stairs|fence|door|glass|pane|^bricks$|_bricks|brick_|wool|carpet|concrete|lantern|chest|barrel|crafting_table|furnace|smoker|^bed$|_bed$|bookshelf|sign|banner|_wall$|^polished_|^smooth_|^chiseled_|^cut_|quartz_block|quartz_pillar|^(iron|gold|diamond|emerald|lapis|redstone|coal|netherite|copper)_block$|^(exposed|weathered|oxidized|waxed)_|stripped_|cobblestone|hay_block|farmland|lever|button|pressure_plate|redstone_wire|repeater|comparator|hopper|anvil|enchanting_table|jukebox|noteblock|campfire|flower_pot|frame|beacon|bell|loom|cartography|fletching|smithing|grindstone|stonecutter|composter|lectern|brewing_stand|cauldron|shulker_box|terracotta_glazed|glazed_terracotta|sea_lantern|end_rod|dispenser|dropper|observer|piston|tnt|trapdoor|candle|lightning_rod|chain$|iron_bars|target|respawn_anchor|lodestone/;

export const isArtificial = (name) => Boolean(name) && ARTIFICIAL.test(name);

const inBox = (z, x, y, zz, pad = 0) => x >= z.x1 - pad && x <= z.x2 + pad && y >= z.y1 - pad && y <= z.y2 + pad && zz >= z.z1 - pad && zz <= z.z2 + pad;

/** Все охраняемые зоны: запомненные постройки + комнаты домов. */
export function zonesOf(pal) {
  const list = [...(pal.memory?.zones?.() || [])];
  for (const b of pal.memory?.buildings?.() || []) for (const r of b.rooms || []) if (r.box) list.push({ name: b.name, ...r.box });
  return list;
}

/** Зона, в которую попадает клетка (с запасом pad), или null. */
export function zoneAt(pal, x, y, z, pad = 1) {
  return zonesOf(pal).find((zn) => inBox(zn, x, y, z, pad)) || null;
}

/**
 * Можно ли брать этот блок как ресурс: не в постройке, сам не «построенный» и рядом (2 блока) нет построенного.
 * Возвращает причину запрета или null.
 */
export function protectedReason(pal, x, y, z, { zones, cache } = {}) {
  const body = pal.bot;
  const zs = zones || zonesOf(pal);
  const zn = zs.find((q) => inBox(q, x, y, z, 1));
  if (zn) return `это постройка «${zn.name}»`;
  // cache: «построенный ли блок в клетке» — соседи у соседних клеток общие, без кэша поиск ресурса
  // делает сотни тысяч обращений к миру и бот подвисает
  const art = (bx, by, bz) => {
    if (!cache) { const n = body.blockAt(bx, by, bz)?.name; return isArtificial(n) ? n : null; }
    const k = `${bx},${by},${bz}`;
    let v = cache.get(k);
    if (v === undefined) { const n = body.blockAt(bx, by, bz)?.name; v = isArtificial(n) ? n : null; cache.set(k, v); }
    return v;
  };
  const own = art(x, y, z);
  if (own) return `${own} — часть постройки`;
  for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
    if (!dx && !dy && !dz) continue;
    const n = art(x + dx, y + dy, z + dz);
    if (n) return `рядом постройка (${n})`;
  }
  return null;
}

/** Быстрая проверка для поиска ресурсов: общий кэш и запомненный ответ по каждой клетке. */
export function makeProtector(pal) {
  const zones = zonesOf(pal);
  const cache = new Map(); const answers = new Map();
  return (x, y, z) => {
    const k = `${x},${y},${z}`;
    if (!answers.has(k)) answers.set(k, protectedReason(pal, x, y, z, { zones, cache }));
    if (cache.size > 400000) cache.clear();
    return answers.get(k);
  };
}

/** Границы плана в мировых координатах + материалы. */
export function planBox(plan, origin) {
  let x1 = Infinity; let y1 = Infinity; let z1 = Infinity; let x2 = -Infinity; let y2 = -Infinity; let z2 = -Infinity;
  const mats = new Set();
  for (const o of plan.ops) {
    if (!o.block) continue;
    mats.add(o.block);
    x1 = Math.min(x1, o.x); y1 = Math.min(y1, o.y); z1 = Math.min(z1, o.z);
    x2 = Math.max(x2, o.x); y2 = Math.max(y2, o.y); z2 = Math.max(z2, o.z);
  }
  if (!mats.size) return null;
  return { box: { x1: origin.x + x1, y1: origin.y + y1, z1: origin.z + z1, x2: origin.x + x2, y2: origin.y + y2, z2: origin.z + z2 }, materials: [...mats] };
}

/** Пересекается ли новая постройка с уже существующей (кроме своей же, при пристройке). */
export function overlapZone(pal, box, except) {
  return zonesOf(pal).find((z) => z.name !== except && box.x1 <= z.x2 && box.x2 >= z.x1 && box.y1 <= z.y2 && box.y2 >= z.y1 && box.z1 <= z.z2 && box.z2 >= z.z1) || null;
}
