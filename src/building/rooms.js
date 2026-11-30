// Дом из комнат: нейросеть сама решает, какие комнаты, где и что в них стоит, а код превращает план в блоки.
// План дома запоминается (этажи, комнаты с границами), поэтому потом можно менять дом словами:
// «убери верстак на 2 этаже», «снеси спальню», «пристрой кухню».
//
// Координаты в плане — относительно угла дома (origin). Этаж 0 — первый, 1 — второй, -1 — подвал.
// Комната: { name, floor, x, z, width, length, furniture: ["верстак", {item:"chest", count:2}, …] }
// width/length — внешние размеры вместе со стенами (минимум 3). Соседние комнаты делят стену.

import { doorFor } from './blueprints.js';

const RU_ITEMS = {
  верстак: 'crafting_table', печь: 'furnace', печка: 'furnace', сундук: 'chest', сундуки: 'chest', кровать: 'red_bed', полка: 'bookshelf',
  'книжная полка': 'bookshelf', полки: 'bookshelf', бочка: 'barrel', наковальня: 'anvil', ковёр: 'red_carpet', ковер: 'red_carpet',
  факел: 'torch', фонарь: 'lantern', 'стол зачарований': 'enchanting_table', зачарования: 'enchanting_table', 'варочная стойка': 'brewing_stand',
  коптильня: 'smoker', 'доменная печь': 'blast_furnace', точило: 'grindstone', ткацкий: 'loom', камнерез: 'stonecutter', котёл: 'cauldron',
  горшок: 'flower_pot', цветок: 'flower_pot', 'картография': 'cartography_table', кафедра: 'lectern', колокол: 'bell', 'стол': 'crafting_table',
};
export const itemName = (v) => { const s = String(v || '').trim().toLowerCase().replace(/^minecraft:/, ''); return RU_ITEMS[s] || s.replace(/\s+/g, '_'); };

/** Блоки «конструкции» (не мебель): по ним сканер отличает стены от того, что стоит в комнате. */
export const STRUCTURAL = /(_planks|_log|_wood|_stem|planks|log2?|cobblestone|stone_bricks|^stone$|bricks|glass|glass_pane|ladder|_door|door|_slab|_stairs|concrete|terracotta|sandstone|deepslate|quartz_block|dirt|grass_block|grass|sand|gravel|bedrock|water|lava)$/;
const AIR = /^(air|cave_air|void_air)$/;

/** Разложить комнаты: если координат нет — ставим их в ряд по этажу, соседние делят стену. */
function layout(rooms) {
  const cursor = {};
  return rooms.map((r, i) => {
    const floor = Math.round(r.floor ?? 0);
    const width = Math.max(3, Math.min(256, Math.round(r.width ?? 6)));
    const length = Math.max(3, Math.min(256, Math.round(r.length ?? 6)));
    let { x, z } = r;
    if (x === undefined || z === undefined) { x = cursor[floor] ?? 0; z = 0; }
    cursor[floor] = Math.max(cursor[floor] ?? 0, x + width - 1);
    return { name: String(r.name || `комната ${i + 1}`), floor, x: Math.round(x), z: Math.round(z), width, length, furniture: r.furniture || [], lights: r.lights !== false };
  });
}

const inside = (r, x, z) => x >= r.x && x <= r.x + r.width - 1 && z >= r.z && z <= r.z + r.length - 1;
const interior = (r, x, z) => x > r.x && x < r.x + r.width - 1 && z > r.z && z < r.z + r.length - 1;
const onEdge = (r, x, z) => inside(r, x, z) && !interior(r, x, z);

/**
 * План → операции. existing — комнаты, которые уже стоят (для пристройки: прорубить проходы, не трогать их стены).
 */
export function roomsPlan(spec, existing = []) {
  const fh = Math.max(3, Math.min(6, Math.round(spec.floor_height ?? 4)));
  const wall = spec.wall_material || 'oak_planks';
  const floorMat = spec.floor_material || wall;
  const roofMat = spec.roof_material || floorMat;
  const winMat = spec.window_material || 'glass_pane';
  const bWall = spec.basement_material || 'stone_bricks';
  const rooms = layout(spec.rooms || []);
  const all = [...existing, ...rooms];
  const ops = [];
  const key = (x, y, z) => `${x},${y},${z}`;
  const placed = new Map();
  const set = (x, y, z, block, extra = {}) => { placed.set(key(x, y, z), { x, y, z, block, ...extra }); };
  const dig = (x, y, z) => { placed.set(key(x, y, z), { x, y, z, dig: true }); };
  const yOf = (floor) => floor * fh;
  const sameFloor = (r) => all.filter((o) => o !== r && o.floor === r.floor);
  const topFloor = Math.max(...all.map((r) => r.floor));
  const occupied = new Set();

  for (const r of rooms) {
    const y0 = yOf(r.floor); const yc = y0 + fh;
    const mat = r.floor < 0 ? bWall : wall;
    const x2 = r.x + r.width - 1; const z2 = r.z + r.length - 1;
    for (let x = r.x; x <= x2; x++) {
      for (let z = r.z; z <= z2; z++) {
        set(x, y0, z, r.floor < 0 ? bWall : floorMat);                         // пол
        const above = all.some((o) => o.floor === r.floor + 1 && inside(o, x, z));
        if (!above) set(x, yc, z, r.floor === topFloor || r.floor >= 0 ? roofMat : mat); // потолок/крыша (если сверху нет комнаты)
        for (let y = y0 + 1; y < yc; y++) {
          if (onEdge(r, x, z)) {
            // стену, общую с уже стоящей соседней комнатой, не трогаем
            if (existing.some((o) => o.floor === r.floor && onEdge(o, x, z))) continue;
            set(x, y, z, mat);
          } else dig(x, y, z);
        }
      }
    }
    // окна во внешних стенах (не общих), через одну клетку, не в углах; в подвале окон нет
    if (r.floor >= 0 && spec.windows !== false) {
      const wy = y0 + 2;
      for (let x = r.x + 1; x < x2; x++) for (const z of [r.z, z2]) {
        if ((x - r.x) % 2 === 0 && !sameFloor(r).some((o) => inside(o, x, z))) set(x, wy, z, winMat);
      }
      for (let z = r.z + 1; z < z2; z++) for (const x of [r.x, x2]) {
        if ((z - r.z) % 2 === 0 && !sameFloor(r).some((o) => inside(o, x, z))) set(x, wy, z, winMat);
      }
    }
  }

  // проходы между соседними комнатами одного этажа (середина общей стены, 2 блока высотой)
  for (const r of rooms) {
    for (const o of all) {
      if (o === r || o.floor !== r.floor) continue;
      const shared = [];
      for (let x = r.x; x <= r.x + r.width - 1; x++) for (let z = r.z; z <= r.z + r.length - 1; z++) {
        if (onEdge(r, x, z) && onEdge(o, x, z) && !(x === r.x || x === r.x + r.width - 1) !== !(z === r.z || z === r.z + r.length - 1)) shared.push({ x, z });
      }
      const mid = shared.filter((c) => interior(r, c.x + 1, c.z) || interior(r, c.x - 1, c.z) || interior(r, c.x, c.z + 1) || interior(r, c.x, c.z - 1));
      if (!mid.length) continue;
      const c = mid[Math.floor(mid.length / 2)];
      const y0 = yOf(r.floor);
      dig(c.x, y0 + 1, c.z); dig(c.x, y0 + 2, c.z);
      occupied.add(key(c.x, y0 + 1, c.z));
    }
  }

  // входная дверь: в передней стене (минимальный z) комнаты-входа первого этажа
  const entrance = rooms.find((r) => r.name === spec.entrance) || rooms.find((r) => r.floor === 0);
  if (entrance && spec.door !== false && !existing.length) {
    const dx = entrance.x + Math.floor(entrance.width / 2);
    set(dx, 1, entrance.z, null, { dig: true });
    set(dx, 2, entrance.z, null, { dig: true });
    ops.push({ x: dx, y: 1, z: entrance.z, block: spec.door_material || doorFor(wall), attach: [0, -1, 0] });
    occupied.add(key(dx, 1, entrance.z + 1));
  }

  // лестница между этажами: одна шахта у задней левой стены первой комнаты, через все этажи, где она внутри комнаты
  const base = rooms.find((r) => r.floor === Math.min(...all.map((q) => q.floor))) || rooms[0];
  if (base && new Set(all.map((r) => r.floor)).size > 1) {
    const sx = base.x + 1; const sz = base.z + base.length - 2;
    const floors = [...new Set(all.filter((r) => interior(r, sx, sz)).map((r) => r.floor))].sort((a, b) => a - b);
    for (let i = 0; i + 1 < floors.length; i++) {
      if (floors[i + 1] !== floors[i] + 1) continue;
      const y0 = yOf(floors[i]);
      dig(sx, yOf(floors[i + 1]), sz); // люк в перекрытии
      for (let y = y0 + 1; y <= yOf(floors[i + 1]); y++) { ops.push({ x: sx, y, z: sz, block: 'ladder', attach: [-1, 0, 0] }); occupied.add(key(sx, y, sz)); }
      // выход с лестницы наверху свободен (не ставить туда кровать/сундук)
      const yt = yOf(floors[i + 1]);
      for (const [ax, az] of [[0, 0], [1, 0], [0, -1]]) { occupied.add(key(sx + ax, yt + 1, sz + az)); occupied.add(key(sx + ax, yt + 2, sz + az)); }
    }
  }

  // мебель вдоль внутренних стен комнаты; свет — на стене
  for (const r of rooms) {
    const y = yOf(r.floor) + 1;
    const spots = [];
    for (let x = r.x + 1; x < r.x + r.width - 1; x++) spots.push({ x, z: r.z + r.length - 2, face: [0, 0, 1] }, { x, z: r.z + 1, face: [0, 0, -1] });
    for (let z = r.z + 2; z < r.z + r.length - 2; z++) spots.push({ x: r.x + 1, z, face: [-1, 0, 0] }, { x: r.x + r.width - 2, z, face: [1, 0, 0] });
    const freeSpot = () => spots.find((sp) => !occupied.has(key(sp.x, y, sp.z)) && !occupied.has(key(sp.x, y + 1, sp.z)));
    const wish = [];
    for (const f of r.furniture) {
      const it = typeof f === 'string' ? { item: f } : f;
      for (let n = 0; n < Math.min(12, Math.max(1, Math.round(it.count ?? 1))); n++) wish.push(itemName(it.item));
    }
    for (const it of wish) {
      if (/_bed$|^bed$/.test(it)) {
        // кровать — 2 клетки вдоль стены
        const sp = spots.find((a) => !occupied.has(key(a.x, y, a.z)) && spots.some((b) => !occupied.has(key(b.x, y, b.z)) && Math.abs(b.x - a.x) + Math.abs(b.z - a.z) === 1 && b.face.join() === a.face.join()));
        if (!sp) continue;
        const nb = spots.find((b) => !occupied.has(key(b.x, y, b.z)) && Math.abs(b.x - sp.x) + Math.abs(b.z - sp.z) === 1 && b.face.join() === sp.face.join());
        occupied.add(key(sp.x, y, sp.z)); occupied.add(key(nb.x, y, nb.z));
        ops.push({ x: sp.x, y, z: sp.z, block: it === 'bed' ? 'red_bed' : it, attach: [0, -1, 0], optional: true, bed: true });
        continue;
      }
      const sp = /carpet$/.test(it) ? { x: r.x + Math.floor(r.width / 2), z: r.z + Math.floor(r.length / 2) } : freeSpot();
      if (!sp || occupied.has(key(sp.x, y, sp.z))) continue;
      occupied.add(key(sp.x, y, sp.z));
      ops.push({ x: sp.x, y, z: sp.z, block: it, attach: [0, -1, 0], optional: true });
    }
    if (r.lights) {
      const sp = spots.find((a) => !occupied.has(key(a.x, y + 1, a.z)) && !placed.get(key(a.x - a.face[0], y + 1, a.z - a.face[2]))?.block?.includes('glass'));
      if (sp) { occupied.add(key(sp.x, y + 1, sp.z)); ops.push({ x: sp.x, y: y + 1, z: sp.z, block: 'torch', attach: sp.face, optional: true }); }
    }
  }

  const structure = [...placed.values()].filter((o) => o.block || o.dig);
  const all2 = [...structure, ...ops];
  const floorsList = [...new Set(rooms.map((r) => r.floor))].sort((a, b) => a - b);
  return {
    ops: all2.map((op) => ({ ...op, replace: true })),
    rooms, floorHeight: fh,
    materials: { wall, floor: floorMat, roof: roofMat, window: winMat, basement: bWall },
    summary: `${spec.name || 'дом'}: ${rooms.map((r) => `${r.name} (${r.floor < 0 ? 'подвал' : `${r.floor + 1} этаж`}, ${r.width}x${r.length}${r.furniture.length ? `: ${r.furniture.map((f) => (typeof f === 'string' ? f : `${f.item}×${f.count || 1}`)).join(', ')}` : ''})`).join('; ')}. Этажей: ${floorsList.length}.`,
  };
}

/** Комнаты плана → абсолютные коробки (для памяти и правок). */
export function roomBoxes(rooms, origin, fh) {
  return rooms.map((r) => ({
    name: r.name, floor: r.floor,
    box: { x1: origin.x + r.x, z1: origin.z + r.z, x2: origin.x + r.x + r.width - 1, z2: origin.z + r.z + r.length - 1, y1: origin.y + r.floor * fh, y2: origin.y + (r.floor + 1) * fh },
  }));
}

const floorTitle = (f) => (f < 0 ? `подвал${f < -1 ? ` ${-f}` : ''}` : `${f + 1} этаж`);

/**
 * Осмотр дома по НАСТОЯЩИМ блокам: что стоит в каждой комнате (мебель, свет), план каждого этажа сверху.
 * blockAt(x, y, z) → { name } | null.
 */
export function describeBuilding(b, blockAt) {
  const lines = [`Дом «${b.name}», угол ${b.origin.x} ${b.origin.y} ${b.origin.z}, высота этажа ${b.floorHeight}.`];
  const floors = [...new Set(b.rooms.map((r) => r.floor))].sort((a, b2) => a - b2);
  for (const f of floors) {
    const rooms = b.rooms.filter((r) => r.floor === f);
    lines.push(`\n## ${floorTitle(f)}`);
    for (const r of rooms) {
      const items = {};
      const { x1, x2, z1, z2, y1, y2 } = r.box;
      for (let x = x1 + 1; x < x2; x++) for (let z = z1 + 1; z < z2; z++) for (let y = y1 + 1; y < y2; y++) {
        const n = blockAt(x, y, z)?.name;
        if (!n || AIR.test(n) || STRUCTURAL.test(n)) continue;
        (items[n] ||= []).push(`${x} ${y} ${z}`);
      }
      // предметы на стенах (факелы) — внутри коробки, но на краю тоже считаем
      const list = Object.entries(items).map(([n, at]) => `${n}×${at.length} (${at.slice(0, 3).join('; ')}${at.length > 3 ? '…' : ''})`);
      lines.push(`- ${r.name}: от ${x1} ${z1} до ${x2} ${z2}, пол y=${y1}. ${list.length ? `Стоит: ${list.join(', ')}` : 'Пусто'}`);
    }
    // план сверху (уровень над полом): # стена, . пусто, буквы — мебель
    const all = rooms.map((r) => r.box);
    const X1 = Math.min(...all.map((q) => q.x1)); const X2 = Math.max(...all.map((q) => q.x2));
    const Z1 = Math.min(...all.map((q) => q.z1)); const Z2 = Math.max(...all.map((q) => q.z2));
    const y = all[0].y1 + 1;
    const legend = {}; const codes = 'abcdefghijkmnpqrstuvwxyz'; let ci = 0;
    const rows = [];
    for (let z = Z1; z <= Z2; z++) {
      let row = '';
      for (let x = X1; x <= X2; x++) {
        const n = blockAt(x, y, z)?.name;
        if (!n || AIR.test(n)) row += all.some((q) => x >= q.x1 && x <= q.x2 && z >= q.z1 && z <= q.z2) ? '.' : ' ';
        else if (/door/.test(n)) row += 'D';
        else if (/glass/.test(n)) row += 'o';
        else if (/ladder/.test(n)) row += 'H';
        else if (STRUCTURAL.test(n)) row += '#';
        else { if (!legend[n]) legend[n] = codes[ci++ % codes.length]; row += legend[n]; }
      }
      rows.push(row);
    }
    lines.push(`План (# стена, o окно, D дверь, H лестница; x вправо от ${X1}, z вниз от ${Z1}):\n${rows.join('\n')}${Object.keys(legend).length ? `\nОбозначения: ${Object.entries(legend).map(([n, c]) => `${c}=${n}`).join(', ')}` : ''}`);
  }
  return lines.join('\n');
}

/** Найти комнату по названию/этажу (нечётко). */
export function findRoom(b, name, floor) {
  const norm = (v) => String(v ?? '').trim().toLowerCase();
  const cand = b.rooms.filter((r) => floor === undefined || floor === null || r.floor === floor);
  return cand.find((r) => norm(r.name) === norm(name)) || cand.find((r) => norm(r.name).includes(norm(name)) || norm(name).includes(norm(r.name))) || null;
}

/** Блоки, которые надо убрать, чтобы снести комнату: всё в её коробке, кроме общего с другими комнатами. */
export function roomDemolition(b, room) {
  const others = b.rooms.filter((r) => r !== room);
  const cells = [];
  const { x1, x2, z1, z2, y1, y2 } = room.box;
  for (let y = y2; y >= y1; y--) for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) {
    if (others.some((o) => x >= o.box.x1 && x <= o.box.x2 && z >= o.box.z1 && z <= o.box.z2 && y >= o.box.y1 && y <= o.box.y2)) continue;
    cells.push({ x, y, z });
  }
  return cells;
}

export { floorTitle };
