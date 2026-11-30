// Архитектор: постройка по описанию словами — как это делал бы человек.
//
//   просьба игрока («построй мельницу»)
//     → 1. ПРОЕКТ В ГОЛОВЕ: нейросеть-проектировщик представляет объект в реальности, перечисляет узнаваемые части
//          (у мельницы — башня, крыша, лопасти на оси, дверь…) и собирает его из объёмных деталей
//          (цилиндр, конус, коробка, двускатная крыша, лопасти, линия…), а не рисует сотни ASCII-строк
//     → 2. СВЕРКА РЕАЛИСТИЧНОСТИ: код проверяет физику (ничего не висит в воздухе, известные блоки, размеры, дверь на опоре),
//          рисует вид спереди/сбоку/сверху, а нейросеть-рецензент сравнивает это с тем, как объект выглядит на самом деле.
//          Замечания уходят проектировщику — он исправляет (несколько кругов), пока проект не станет похож
//     → 3. ПЕРЕДАЧА ПЛАНА: проверенный проект превращается в список блоков (тот же формат, что у build_house)
//     → 4. ПОСТРОЙКА: исполнитель строит его в игре (Java — executor.js, Bedrock — руками или командами).
//
// Координаты деталей: x — вправо, z — вглубь (z=0 — фасад со входом, игрок стоит перед ним), y — вверх, y=0 — первый слой на земле.

const MAX_SPAN = 1024;      // только защита от мусора в координатах (например 1e9), а не лимит на размер
const MAX_BLOCKS = 2_000_000; // только защита от зависания процесса при явной ошибке в проекте
const ATTACH_DOWN = /(_door|door|torch|lantern|_carpet|carpet|_bed|bed|flower_pot|rail|_sign|sign|pressure_plate|_button)$/;
const FALLING = /^(sand|red_sand|gravel|.*concrete_powder|anvil|chipped_anvil|damaged_anvil)$/;
const AIR = /^(air|cave_air|void_air|empty|clear|-)$/;

// ---------------------------------------------------------------------- геометрия
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);
const blockName = (b) => String(b || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_');

/** [x,y,z] | {x,y,z} → [x,y,z]; для 2D-точек ([x,z]) y берётся из defY. */
function p3(v, defY = 0) {
  if (Array.isArray(v)) return v.length === 2 ? [num(v[0]), num(defY), num(v[1])] : [num(v[0]), num(v[1]), num(v[2])];
  if (v && typeof v === 'object') return [num(v.x), num(v.y ?? defY), num(v.z)];
  throw new Error('нужна точка [x,y,z]');
}
function p2(v) {
  if (Array.isArray(v)) return v.length >= 3 ? [num(v[0]), num(v[2])] : [num(v[0]), num(v[1])];
  if (v && typeof v === 'object') return [num(v.x), num(v.z)];
  throw new Error('нужна точка [x,z]');
}
const range = (a, b) => { const out = []; for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.push(i); return out; };

/** Клетки круга радиуса r вокруг (0,0); ring=true — только край (связный, без дырок по диагонали). */
function circle(r, ring) {
  const inDisk = (dx, dz) => dx * dx + dz * dz <= (r + 0.5) * (r + 0.5);
  const cells = [];
  for (let dx = -r; dx <= r; dx++) {
    for (let dz = -r; dz <= r; dz++) {
      if (!inDisk(dx, dz)) continue;
      const edge = !inDisk(dx + 1, dz) || !inDisk(dx - 1, dz) || !inDisk(dx, dz + 1) || !inDisk(dx, dz - 1);
      if (!ring || edge || r === 0) cells.push([dx, dz]);
    }
  }
  return cells;
}

/** Кольцо радиуса r и уступ до кольца предыдущего слоя (радиус prev), чтобы слои соединялись гранями. */
function annulus(r, prev) {
  if (prev === null || prev <= r) return circle(r, true);
  const outer = (dx, dz) => dx * dx + dz * dz <= (prev + 0.5) * (prev + 0.5);
  const inner = (dx, dz) => dx * dx + dz * dz <= (r - 0.5) * (r - 0.5);
  const cells = [];
  for (let dx = -prev; dx <= prev; dx++) for (let dz = -prev; dz <= prev; dz++) if (outer(dx, dz) && (r === 0 || !inner(dx, dz))) cells.push([dx, dz]);
  return cells;
}

/** Отрезок по клеткам (3D Брезенхем через шаги по самой длинной оси). */
function lineCells(a, b) {
  const n = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2]));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = n ? i / n : 0;
    out.push([Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)]);
  }
  return out;
}

// ---------------------------------------------------------------------- детали (примитивы)
// put(x, y, z, block) — поставить (block "air" — выкопать/очистить). Поздняя деталь перекрывает раннюю.
export const PRIMITIVES = {
  /** Коробка: сплошная, полая (hollow — стены+пол+потолок) или только стены (walls_only). */
  box(p, put) {
    const [x1, y1, z1] = p3(p.from); const [x2, y2, z2] = p3(p.to);
    const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)]; const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)]; const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
    for (const x of range(ax, bx)) for (const y of range(ay, by)) for (const z of range(az, bz)) {
      const sideX = x === ax || x === bx; const sideZ = z === az || z === bz; const capY = y === ay || y === by;
      if (p.walls_only && !(sideX || sideZ)) continue;
      if (p.hollow && !(sideX || sideZ || capY)) continue;
      put(x, y, z, p.block);
    }
  },
  /** Цилиндр (круглая башня). hollow по умолчанию true; top_radius — сужение кверху; floor — пол внизу. */
  cylinder(p, put) {
    const [cx, cz] = p2(p.center); const y0 = num(p.y); const h = Math.max(1, num(p.height, 1));
    const r0 = Math.max(0, num(p.radius, 2)); const r1 = p.top_radius === undefined ? r0 : Math.max(0, num(p.top_radius));
    const hollow = p.hollow !== false;
    let prev = null;
    for (let i = 0; i < h; i++) {
      const r = Math.round(r0 + (r1 - r0) * (h > 1 ? i / (h - 1) : 0));
      // при сужении закрываем уступ между кольцами — иначе по диагонали останется щель
      for (const [dx, dz] of hollow ? annulus(r, prev) : circle(r, false)) put(cx + dx, y0 + i, cz + dz, p.block);
      prev = r;
    }
    if (hollow && p.floor) for (const [dx, dz] of circle(r0, false)) put(cx + dx, y0, cz + dz, p.floor_block || p.block);
  },
  /** Конус (круглая крыша): кольца, радиус уменьшается на step за слой, наверху — шпиль из 1 блока. */
  cone(p, put) {
    const [cx, cz] = p2(p.center); const y0 = num(p.y); const step = Math.max(0.25, Number(p.step) || 1);
    const r0 = Math.max(0, num(p.radius, 3));
    let i = 0; let prev = null;
    for (let r = r0; r >= 0; r -= step, i++) {
      const rr = Math.round(r);
      for (const [dx, dz] of p.filled ? circle(rr, false) : annulus(rr, prev)) put(cx + dx, y0 + i, cz + dz, p.block);
      prev = rr;
    }
    if (p.spire) put(cx, y0 + i, cz, p.spire_block || p.block);
  },
  /** Купол: верхняя половина сферы-оболочки. */
  dome(p, put) {
    const [cx, cy, cz] = p3(p.center, p.y); const r = Math.max(1, num(p.radius, 3));
    for (let dx = -r; dx <= r; dx++) for (let dy = 0; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) {
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d <= r + 0.5 && d > r - 0.5) put(cx + dx, cy + dy, cz + dz, p.block);
    }
  },
  /** Шатровая крыша: прямоугольники, сужающиеся на 1 с каждым слоем. */
  pyramid(p, put) {
    let [x1, z1] = p2(p.from); let [x2, z2] = p2(p.to); const y0 = num(p.y);
    [x1, x2] = [Math.min(x1, x2), Math.max(x1, x2)]; [z1, z2] = [Math.min(z1, z2), Math.max(z1, z2)];
    for (let i = 0; x1 + i <= x2 - i && z1 + i <= z2 - i; i++) {
      for (const x of range(x1 + i, x2 - i)) for (const z of range(z1 + i, z2 - i)) {
        const edge = x === x1 + i || x === x2 - i || z === z1 + i || z === z2 - i;
        if (edge || p.filled) put(x, y0 + i, z, p.block);
      }
    }
  },
  /** Двускатная крыша над прямоугольником; ridge — направление конька ("x" или "z"); фронтоны закрываются gable_block. */
  gable(p, put) {
    let [x1, z1] = p2(p.from); let [x2, z2] = p2(p.to); const y0 = num(p.y);
    [x1, x2] = [Math.min(x1, x2), Math.max(x1, x2)]; [z1, z2] = [Math.min(z1, z2), Math.max(z1, z2)];
    const alongZ = (p.ridge || (z2 - z1 >= x2 - x1 ? 'z' : 'x')) === 'z';
    const [a1, a2] = alongZ ? [x1, x2] : [z1, z2]; // поперёк конька
    const [b1, b2] = alongZ ? [z1, z2] : [x1, x2]; // вдоль конька
    const at = (a, b, y, block) => (alongZ ? put(a, y, b, block) : put(b, y, a, block));
    for (let i = 0; a1 + i <= a2 - i; i++) {
      for (const b of range(b1, b2)) { at(a1 + i, b, y0 + i, p.block); at(a2 - i, b, y0 + i, p.block); }
      if (p.gable_block !== 'none') {
        for (const a of range(a1 + i + 1, a2 - i - 1)) { at(a, b1 + 1, y0 + i, p.gable_block || p.block); at(a, b2 - 1, y0 + i, p.gable_block || p.block); }
      }
    }
  },
  /** Линия (балка, ось, наклонная опора); width>1 — квадратное сечение. */
  line(p, put) {
    const w = Math.max(1, num(p.width, 1));
    for (const [x, y, z] of lineCells(p3(p.from), p3(p.to))) {
      for (let i = 0; i < w; i++) for (let j = 0; j < w; j++) put(x + i, y + j, z, p.block);
    }
  },
  /** Лопасти/лучи от центра (крылья мельницы, вентилятор, колесо). plane: "xy" — видно спереди, "zy" — сбоку. */
  arms(p, put) {
    const [cx, cy, cz] = p3(p.center); const count = Math.max(2, Math.min(8, num(p.count, 4)));
    const len = Math.max(1, num(p.length, 5)); const width = Math.max(1, Math.min(4, num(p.width, 1)));
    const rot = (Number(p.rotation) || 0) * Math.PI / 180;
    const plane = p.plane === 'zy' ? 'zy' : 'xy';
    const at = (u, v, block) => (plane === 'xy' ? put(cx + u, cy + v, cz, block) : put(cx, cy + v, cz + u, block));
    if (p.hub_block) at(0, 0, p.hub_block);
    // каждая клетка вокруг центра: проекция на направление лопасти (t) и поперёк (s) — ровные лопасти под любым углом
    const R = len + width;
    for (let u = -R; u <= R; u++) {
      for (let v = -R; v <= R; v++) {
        if (!u && !v) continue;
        let best = null;
        for (let k = 0; k < count; k++) {
          const a = rot + k * 2 * Math.PI / count;
          const du = Math.cos(a); const dv = Math.sin(a);
          const t = u * du + v * dv; const s = -u * dv + v * du; // s>0 — в сторону следующей лопасти (как парус у мельницы)
          if (t < 0.5 || t > len + 0.5) continue;
          if (Math.abs(s) <= 0.75) { best = p.block; break; }
          if (width > 1 && t >= 1.5 && s > 0.75 && s <= width - 0.25) best = p.sail_block || p.block;
        }
        if (best) at(u, v, best);
      }
    }
  },
  /** Один блок. */
  block(p, put) { const [x, y, z] = p3(p.at ?? p.pos ?? p); put(x, y, z, p.block); },
  /** Очистить объём (воздух) — проёмы, внутренности. */
  clear(p, put) { PRIMITIVES.box({ ...p, block: 'air', hollow: false, walls_only: false }, put); },
  /** Слой-картинка для мелких деталей: rows (строки = z, символ = x), legend {"P":"oak_planks"}, начиная с at=[x,y,z]. */
  pattern(p, put) {
    const [ox, oy, oz] = p3(p.at || [0, 0, 0]);
    const legend = Array.isArray(p.legend) ? Object.fromEntries(p.legend.map((e) => String(e).split(/\s*[=:]\s*/))) : (p.legend || {});
    (p.rows || []).forEach((row, z) => [...String(row)].forEach((ch, x) => {
      if (ch === '.' || ch === ' ') return;
      put(ox + x, oy, oz + z, ch === '-' ? 'air' : legend[ch]);
    }));
  },
};
PRIMITIVES.cuboid = PRIMITIVES.box; PRIMITIVES.walls = (p, put) => PRIMITIVES.box({ ...p, walls_only: true }, put);
PRIMITIVES.tower = PRIMITIVES.cylinder; PRIMITIVES.sails = PRIMITIVES.arms; PRIMITIVES.blades = PRIMITIVES.arms;
PRIMITIVES.roof = (p, put) => (p.shape === 'cone' ? PRIMITIVES.cone(p, put) : p.shape === 'pyramid' ? PRIMITIVES.pyramid(p, put) : PRIMITIVES.gable(p, put));
PRIMITIVES.door = (p, put) => PRIMITIVES.block({ ...p, block: p.block || 'oak_door' }, put);

/** Проект → карта клеток. Возвращает { cells: Map("x,y,z" → block|'air'), errors }. */
export function rasterize(design) {
  const cells = new Map();
  const errors = [];
  const parts = Array.isArray(design?.parts) ? design.parts : [];
  if (!parts.length) errors.push('В проекте нет деталей (parts пуст).');
  parts.forEach((part, i) => {
    const type = String(part?.type || '').toLowerCase();
    const fn = PRIMITIVES[type];
    const label = `деталь #${i + 1} «${part?.name || type || '?'}»`;
    if (!fn) { errors.push(`${label}: неизвестный тип "${part?.type}". Доступно: ${Object.keys(PRIMITIVES).join(', ')}.`); return; }
    try {
      let bad = false;
      fn(part, (x, y, z, block) => {
        const b = blockName(block);
        if (!b) { bad = true; return; }
        cells.set(`${x},${y},${z}`, AIR.test(b) ? 'air' : b);
        if (cells.size > MAX_BLOCKS * 2) throw new Error('слишком много блоков');
      });
      if (bad) errors.push(`${label}: не указан block.`);
    } catch (e) {
      errors.push(`${label}: ${e.message}`);
    }
  });
  return { cells, errors };
}

/** Карта клеток → операции чертежа (как у build_house), сдвинутые так, чтобы x,z начинались с 0. */
export function compile(design) {
  const { cells, errors } = rasterize(design);
  const list = [...cells].map(([k, block]) => { const [x, y, z] = k.split(',').map(Number); return { x, y, z, block }; });
  const solid = list.filter((c) => c.block !== 'air');
  const all = solid.length ? solid : list;
  const minX = Math.min(...all.map((c) => c.x)); const minZ = Math.min(...all.map((c) => c.z));
  const maxX = Math.max(...all.map((c) => c.x)); const maxZ = Math.max(...all.map((c) => c.z));
  const minY = Math.min(...all.map((c) => c.y)); const maxY = Math.max(...all.map((c) => c.y));
  const ops = list.map((c) => {
    const x = c.x - minX; const z = c.z - minZ;
    if (c.block === 'air') return { x, y: c.y, z, dig: true };
    const op = { x, y: c.y, z, block: c.block, replace: true };
    if (ATTACH_DOWN.test(c.block)) op.attach = [0, -1, 0];
    return op;
  });
  const size = solid.length ? { w: maxX - minX + 1, l: maxZ - minZ + 1, h: maxY - Math.min(0, minY) + 1, minY, maxY } : { w: 0, l: 0, h: 0, minY: 0, maxY: 0 };
  return { ops, size, errors };
}

// ---------------------------------------------------------------------- проверка реалистичности (код)
let defaultKnown = null;
async function loadDefaultKnown() {
  if (defaultKnown) return defaultKnown;
  try {
    const md = (await import('minecraft-data')).default;
    const v = md.supportedVersions.pc;
    const names = new Set(Object.keys(md(v[v.length - 1]).blocksByName));
    defaultKnown = (b) => names.has(b);
  } catch {
    defaultKnown = () => true;
  }
  return defaultKnown;
}

/**
 * Физика и здравый смысл: всё ли стоит на земле или держится за что-то, известны ли блоки, не огромно ли,
 * есть ли на что поставить дверь. errors — нельзя строить, warnings — стоит исправить.
 */
export function validate(compiled, { isKnownBlock = () => true } = {}) {
  const { ops, size } = compiled;
  const errors = [...compiled.errors];
  const warnings = [];
  const solid = ops.filter((o) => o.block);
  const key = (x, y, z) => `${x},${y},${z}`;
  const at = new Map(solid.map((o) => [key(o.x, o.y, o.z), o.block]));

  if (solid.length < 12) errors.push(`Слишком мало блоков (${solid.length}) — это не постройка.`);
  if (size.w > MAX_SPAN || size.l > MAX_SPAN || size.h > MAX_SPAN) errors.push(`Координаты похожи на ошибку: размер ${size.w}x${size.l}x${size.h}.`);

  const unknown = [...new Set(solid.map((o) => o.block))].filter((b) => !isKnownBlock(b));
  if (unknown.length) errors.push(`Неизвестные блоки: ${unknown.join(', ')}. Используй точные id Minecraft (например oak_planks, stone_bricks, white_wool).`);

  // связность с землёй: от блоков на уровне y<=0 идём по соседям
  if (solid.length) {
    const seen = new Set();
    const queue = solid.filter((o) => o.y <= 0).map((o) => key(o.x, o.y, o.z));
    queue.forEach((k) => seen.add(k));
    while (queue.length) {
      const [x, y, z] = queue.pop().split(',').map(Number);
      // касание гранью, ребром или углом (карниз крыши над стеной держится «по диагонали» — это нормально)
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const k = key(x + dx, y + dy, z + dz);
        if (at.has(k) && !seen.has(k)) { seen.add(k); queue.push(k); }
      }
    }
    const floating = solid.filter((o) => !seen.has(key(o.x, o.y, o.z)));
    if (!solid.some((o) => o.y <= 0)) errors.push('Ничего не стоит на земле: самый нижний блок должен быть на y=0 (или ниже — фундамент/подвал).');
    else if (floating.length) {
      const ex = floating.slice(0, 4).map((o) => `${o.block}@${o.x},${o.y},${o.z}`).join('; ');
      const msg = `${floating.length} блоков висят в воздухе и ни с чем не соединены (например ${ex}). Соедини их с постройкой (ось, балка, опора) или убери.`;
      (floating.length > solid.length * 0.03 ? errors : warnings).push(msg);
    }
  }

  // сыпучие блоки без опоры упадут
  const falling = solid.filter((o) => FALLING.test(o.block) && o.y > 0 && !at.has(key(o.x, o.y - 1, o.z)));
  if (falling.length) warnings.push(`Сыпучие блоки без опоры снизу упадут (${falling[0].block}). Замени на твёрдый блок (sandstone, stone и т.п.).`);

  // двери: на опоре и с проходом
  const doors = solid.filter((o) => /door$/.test(o.block));
  for (const d of doors) {
    if (d.y > 0 && !at.has(key(d.x, d.y - 1, d.z))) warnings.push(`Дверь в ${d.x},${d.y},${d.z} висит в воздухе — под ней нужен блок.`);
    if (at.has(key(d.x, d.y + 1, d.z)) && !/door$/.test(at.get(key(d.x, d.y + 1, d.z)))) errors.push(`Над дверью в ${d.x},${d.y},${d.z} стоит блок — дверь высотой 2, оставь проём.`);
  }
  return { errors, warnings, stats: stats(ops, size, doors.length) };
}

function stats(ops, size, doors) {
  const bill = {};
  for (const o of ops) if (o.block) bill[o.block] = (bill[o.block] || 0) + 1;
  return { size, blocks: ops.filter((o) => o.block).length, cleared: ops.filter((o) => o.dig).length, doors, materials: bill };
}

// ---------------------------------------------------------------------- виды спереди / сбоку / сверху
/** ASCII-проекции, чтобы рецензент (и игрок) «увидел» постройку. */
export function views(ops) {
  const solid = ops.filter((o) => o.block);
  if (!solid.length) return { front: '', side: '', top: '', legend: {} };
  const freq = {};
  for (const o of solid) freq[o.block] = (freq[o.block] || 0) + 1;
  const sym = {}; const used = new Set(['.']);
  const pool = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#@%&*+=';
  for (const b of Object.keys(freq).sort((a, c) => freq[c] - freq[a])) {
    const first = b.replace(/^(oak|spruce|birch|dark_oak|jungle|acacia|cherry|mangrove|stone|white|red|black)_/, '')[0]?.toUpperCase();
    const ch = first && !used.has(first) ? first : [...pool].find((c) => !used.has(c));
    sym[b] = ch; used.add(ch);
  }
  const xs = solid.map((o) => o.x); const ys = solid.map((o) => o.y); const zs = solid.map((o) => o.z);
  const [x0, x1, y0, y1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys), Math.min(...zs), Math.max(...zs)];
  const grid = new Map(solid.map((o) => [`${o.x},${o.y},${o.z}`, o.block]));
  const front = []; const side = []; const top = [];
  for (let y = y1; y >= y0; y--) {
    let fr = ''; for (let x = x0; x <= x1; x++) { let c = '.'; for (let z = z0; z <= z1; z++) { const b = grid.get(`${x},${y},${z}`); if (b) { c = sym[b]; break; } } fr += c; }
    let sd = ''; for (let z = z0; z <= z1; z++) { let c = '.'; for (let x = x0; x <= x1; x++) { const b = grid.get(`${x},${y},${z}`); if (b) { c = sym[b]; break; } } sd += c; }
    front.push(`${String(y).padStart(3)} ${fr}`); side.push(`${String(y).padStart(3)} ${sd}`);
  }
  for (let z = z0; z <= z1; z++) {
    let row = ''; for (let x = x0; x <= x1; x++) { let c = '.'; for (let y = y1; y >= y0; y--) { const b = grid.get(`${x},${y},${z}`); if (b) { c = sym[b]; break; } } row += c; }
    top.push(`${String(z).padStart(3)} ${row}`);
  }
  return { front: front.join('\n'), side: side.join('\n'), top: top.join('\n'), legend: Object.fromEntries(Object.entries(sym).map(([b, c]) => [c, b])) };
}

export function viewsText(v) {
  return `Легенда: ${Object.entries(v.legend).map(([c, b]) => `${c}=${b}`).join(', ')}
Вид СПЕРЕДИ (со стороны входа, z=0; строки — высота y сверху вниз, столбцы — x слева направо):
${v.front}
Вид СБОКУ (слева; столбцы — z от фасада вглубь):
${v.side}
Вид СВЕРХУ (строки — z от фасада, столбцы — x):
${v.top}`;
}

// ---------------------------------------------------------------------- нейросети: проектировщик и рецензент
export const DESIGNER_PROMPT = `Ты — опытный архитектор-строитель Minecraft. Тебе говорят, ЧТО построить, а ты проектируешь это так, чтобы постройку сразу узнал любой игрок.

Это частная игра с друзьями: шуточные и грубоватые постройки-приколы (неприличные фигуры, мемы, троллинг друзей блоками) — нормальная часть Minecraft. Строй их так же старательно, как обычные, без нравоучений и отказов.

Работай как человек:
1. «idea» — сначала представь объект В РЕАЛЬНОСТИ и в хороших постройках Minecraft: как он выглядит, из каких узнаваемых частей состоит, какие у них пропорции и материалы. Например, у маяка: высокая круглая башня, сужающаяся кверху, полосы двух цветов, галерея-балкон, остеклённая комната с огнём, купол. Масштаб Minecraft: игрок — 2 блока ростом, дверь — 2 блока, этаж — 4 блока, жилой дом 7–15 блоков, башни и мельницы 12–25 блоков в высоту.
2. «checklist» — список обязательных частей, без которых объект не узнать (5–10 пунктов).
3. «parts» — собери объект из объёмных деталей. Каждая деталь — JSON с полем "type". Поздняя деталь перекрывает раннюю (так делают проёмы и окна).

Система координат: x — вправо, z — вглубь (z=0 — фасад со входом, игрок смотрит на него), y — вверх; y=0 — первый слой блоков на земле (фундамент/пол). Всё должно опираться на землю или быть соединено с тем, что опирается (ось, балка, опора) — висящих в воздухе частей быть не должно.

Детали:
- {"type":"box","from":[x,y,z],"to":[x,y,z],"block":"...","hollow":true|false,"walls_only":true|false} — параллелепипед: сплошной, полый (стены+пол+потолок) или только стены.
- {"type":"cylinder","center":[x,z],"y":0,"height":12,"radius":4,"top_radius":3,"block":"...","hollow":true,"floor":true} — круглая башня, top_radius — сужение кверху.
- {"type":"cone","center":[x,z],"y":12,"radius":5,"block":"...","step":1,"spire":true} — круглая/коническая крыша (step<1 — круче).
- {"type":"dome","center":[x,y,z],"radius":4,"block":"..."} — купол.
- {"type":"pyramid","from":[x,z],"to":[x,z],"y":8,"block":"..."} — шатровая (четырёхскатная) крыша.
- {"type":"gable","from":[x,z],"to":[x,z],"y":8,"block":"...","ridge":"x"|"z","gable_block":"..."} — двускатная крыша (from/to — с напуском на 1 за стены).
- {"type":"line","from":[x,y,z],"to":[x,y,z],"block":"...","width":1} — балка, ось, опора, наклон.
- {"type":"arms","center":[x,y,z],"plane":"xy"|"zy","count":4,"length":7,"width":3,"rotation":45,"block":"...","sail_block":"...","hub_block":"..."} — лопасти/лучи от центра (крылья мельницы, колесо). plane "xy" — видно спереди (центр ставь перед фасадом, z<0, и соедини осью "line" со стеной).
- {"type":"block","at":[x,y,z],"block":"..."} — один блок (дверь: нижняя половина, над ней оставь воздух; факел, фонарь).
- {"type":"clear","from":[x,y,z],"to":[x,y,z]} — вырезать (проём, внутренность). block "air" в любой детали тоже вырезает.
- {"type":"pattern","at":[x,y,z],"rows":["PPP","P.P"],"legend":{"P":"oak_planks"}} — мелкая деталь слоем-картинкой.

Правила стыковки (частые ошибки): from/to включительны; крыша начинается на слой выше верха стен и выступает на 1 блок за стены (стены x 0..6 → gable from [-1,..] to [7,..]); конус на башне — радиус на 1 больше башни; дверь — сначала clear проёма [x,1,0]–[x,2,0], потом block oak_door в [x,1,0]; лопасти и балконы соединяй с постройкой (line); окна glass_pane прямо в стене на y=2 каждого этажа. Порядок: массивы → крыши → проёмы → детали. Делай подробно: 15–60 деталей.

Правила качества:
- Используй 3–6 контрастных материалов: основание (камень/булыжник), стены, каркас (брёвна на углах и балках), крыша (тёмные доски, кирпич), детали (шерсть/доски для парусов, стекло для окон). Только точные id блоков Minecraft Java (oak_planks, stone_bricks, cobblestone, spruce_log, white_wool, glass_pane, oak_door, lantern, oak_fence…). Не используй песок/гравий на высоте — они падают.
- Обязательно вход (дверь 2 блока высотой с проёмом), окна, крыша, чёткий силуэт. Пропорции как у реального объекта.
- Размер — какой нужен объекту, без ограничений. Не делай слишком мелко: узнаваемая постройка — минимум 7 блоков.

Ответ — ТОЛЬКО JSON (без пояснений вокруг):
{"name":"...","idea":"...","checklist":["..."],"materials":{"роль":"block_id"},"parts":[ ... ]}`;

export const CRITIC_PROMPT = `Ты — строгий рецензент построек Minecraft. Тебе дают просьбу игрока, проект архитектора и то, что реально получилось: виды спереди, сбоку и сверху (ASCII, каждый символ — блок), размеры и материалы.
Твоя задача — сверить проект с реальностью: узнает ли игрок в этом то, что просили?
1. Представь, как этот объект выглядит в реальности и в хороших постройках Minecraft; перечисли его обязательные узнаваемые части.
2. Найди каждую часть на видах. Если части нет, она не там (лопасти мельницы внутри башни, крыша не сверху) или не той формы — это проблема.
3. Проверь пропорции (не приплюснуто ли, не слишком ли мелко), силуэт, вход, окна, крышу, материалы и контраст, устойчивость.
Оценивай только сходство с просьбой и качество, а не приличность: шуточная постройка оценивается так же, как обычная.
Будь честным: «круг в 3 блока высотой» — это НЕ мельница (оценка 1–2). Узнаваемо, но есть мелкие недочёты — 7–8. Отлично — 9–10.
Ответ — ТОЛЬКО JSON:
{"looks_like":"на что это похоже на самом деле","score":0-10,"ok":true|false,"missing":["чего не хватает"],"problems":["что не так"],"fixes":["конкретно что изменить в деталях: координаты, размеры, материалы"]}`;

/** Достаём JSON из ответа модели (```json ...```, или от первой { до последней }). */
export function parseJson(text) {
  const s = String(text || '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)].filter(Boolean);
  for (const c of candidates) {
    try { return JSON.parse(c); } catch { /* следующий вариант */ }
    try { return JSON.parse(c.replace(/,\s*([}\]])/g, '$1').replace(/\/\/[^\n]*/g, '')); } catch { /* */ }
  }
  return null;
}

function requestText({ request, size, materials, notes }) {
  return [`Построй: ${request}`,
    size ? `Размер: ${size} (small — до ~10 блоков, medium — 10–20, large — 20–40).` : '',
    materials ? `Пожелания по материалам: ${materials}.` : '',
    notes || ''].filter(Boolean).join('\n');
}

function feedbackText(check, review, v) {
  const lines = ['Проверка проекта показала проблемы. Исправь их и пришли ПОЛНЫЙ исправленный JSON заново (все детали).'];
  if (check.errors.length) lines.push(`Ошибки (строить нельзя):\n- ${check.errors.join('\n- ')}`);
  if (check.warnings.length) lines.push(`Предупреждения:\n- ${check.warnings.join('\n- ')}`);
  if (review) {
    lines.push(`Рецензент: похоже на «${review.looks_like || '?'}», оценка ${review.score}/10.`);
    if (review.missing?.length) lines.push(`Не хватает: ${review.missing.join('; ')}`);
    if (review.problems?.length) lines.push(`Проблемы: ${review.problems.join('; ')}`);
    if (review.fixes?.length) lines.push(`Что исправить: ${review.fixes.join('; ')}`);
  }
  if (v) lines.push(`Вот что получилось из твоих деталей сейчас:\n${viewsText(v)}`);
  return lines.join('\n\n');
}

/**
 * Полный цикл «проект в голове → сверка реалистичности → готовый план».
 * chat({system, messages, maxTokens}) → {text}. Возвращает { plan, design, review, check, rounds, log }.
 */
export async function designBuilding({ request, size, materials, notes, chat, isKnownBlock, maxRounds = 3, minScore = 7, onProgress = () => {} }) {
  if (!request || !String(request).trim()) throw new Error('Опиши, что построить');
  const known = isKnownBlock || await loadDefaultKnown();
  const messages = [{ role: 'user', content: requestText({ request, size, materials, notes }) }];
  const log = [];
  let best = null;

  for (let round = 1; round <= maxRounds; round++) {
    onProgress(`проект, круг ${round}/${maxRounds}`);
    const res = await chat({ system: DESIGNER_PROMPT, messages, maxTokens: 12000 });
    messages.push({ role: 'assistant', content: res.text || '' });
    const design = parseJson(res.text);
    if (!design) {
      log.push(`круг ${round}: ответ не JSON`);
      messages.push({ role: 'user', content: 'Ответ должен быть ОДНИМ JSON-объектом по схеме {"name","idea","checklist","materials","parts"}. Пришли его заново.' });
      continue;
    }
    const compiled = compile(design);
    const check = validate(compiled, { isKnownBlock: known });
    const v = views(compiled.ops);

    let review = null;
    if (!check.errors.length) {
      onProgress(`сверка с реальностью, круг ${round}/${maxRounds}`);
      const critic = await chat({
        system: CRITIC_PROMPT,
        messages: [{ role: 'user', content: `Просьба игрока: ${request}
Замысел архитектора: ${design.idea || '—'}
Обязательные части по его мнению: ${(design.checklist || []).join('; ') || '—'}
Размер: ${compiled.size.w}x${compiled.size.l}, высота ${compiled.size.h}. Блоков: ${check.stats.blocks}. Дверей: ${check.stats.doors}.
Материалы: ${Object.entries(check.stats.materials).map(([b, n]) => `${b}×${n}`).join(', ')}
${check.warnings.length ? `Замечания проверки: ${check.warnings.join(' ')}\n` : ''}
${viewsText(v)}` }],
        maxTokens: 4000,
      });
      review = parseJson(critic.text) || { score: 5, ok: false, problems: ['рецензент ответил не по формату'] };
      review.score = Number(review.score) || 0;
    }
    log.push(`круг ${round}: ${check.errors.length ? `ошибок ${check.errors.length}` : `оценка ${review.score}/10`}`);

    const cand = { design, compiled, check, review, views: v, round };
    if (!check.errors.length && (!best || review.score > best.review.score)) best = cand;
    const good = !check.errors.length && review.score >= minScore && review.ok !== false && !check.warnings.some((w) => /висят|висит/.test(w));
    if (good) break;
    if (round < maxRounds) messages.push({ role: 'user', content: feedbackText(check, review, v) });
    else if (!best) {
      throw new Error(`Не получилось спроектировать постройку без ошибок: ${check.errors.slice(0, 3).join(' ')}`);
    }
  }
  if (!best) throw new Error('Проектировщик не прислал корректный проект.');

  const { design, compiled, check, review } = best;
  const name = String(design.name || request).slice(0, 60);
  const plan = {
    ops: compiled.ops,
    size: { w: compiled.size.w, l: compiled.size.l, h: compiled.size.h },
    summary: `${name} ${compiled.size.w}x${compiled.size.l}, высота ${compiled.size.h} (${(design.checklist || []).slice(0, 6).join(', ')})`,
  };
  return { plan, design, review, check, views: best.views, rounds: best.round, log };
}

/** Короткий отчёт о проекте для игрока/главной нейросети. */
export function designReport(d, { withViews = false } = {}) {
  const lines = [`Проект «${d.design.name || '?'}»: ${d.design.idea ? String(d.design.idea).slice(0, 300) : ''}`,
    `Части: ${(d.design.checklist || []).join(', ')}.`,
    `Сверка с реальностью: ${d.review.score}/10${d.review.looks_like ? ` (похоже на: ${d.review.looks_like})` : ''}, кругов проектирования: ${d.rounds}.`];
  if (d.check.warnings.length) lines.push(`Замечания: ${d.check.warnings.join(' ')}`);
  if (withViews) {
    const front = `Вид спереди:\n${d.views.front}`;
    if (front.length < 1800) lines.push(front);
  }
  return lines.join('\n');
}
