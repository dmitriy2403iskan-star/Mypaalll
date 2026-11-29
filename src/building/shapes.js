// Постройки из фигур: нейросеть описывает ЧТО (несколько фигур с размерами и материалом), а блоки считает код.
// Так любую постройку — валун, башню, пирамиду, арку, маяк, статую — можно задать 3-15 фигурами,
// без огромных послойных чертежей (это дёшево по токенам).
//
// У каждой фигуры: x, z — центр (относительно угла постройки), y — низ фигуры (0 — уровень земли).
// Фигуры накладываются по порядку: следующая перекрывает предыдущую; material "air" — вырезать (окна, проёмы, арки).

const MAX_BLOCKS = 20000;
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const lim = (v, d, a, b) => Math.max(a, Math.min(b, num(v, d)));

/** Детерминированный «шум» для неровных форм (валун, скала): одинаковый результат при одинаковых параметрах. */
function noise(x, y, z, seed) {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647 + seed * 144269) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Клетки одной фигуры: вызывает put(x, y, z) в относительных координатах. */
function voxelize(p, put) {
  const shape = String(p.shape || 'box').toLowerCase();
  const cx = num(p.x, 0); const cz = num(p.z, 0); const y0 = Math.round(num(p.y, 0));
  const hollow = Boolean(p.hollow);
  const w = Math.round(lim(p.width ?? p.w ?? p.size, 3, 1, 64));
  const l = Math.round(lim(p.length ?? p.l ?? p.size ?? w, w, 1, 64));
  const h = Math.round(lim(p.height ?? p.h, 3, 1, 128));
  const r = lim(p.radius ?? p.r, 3, 0.5, 40);
  const x0 = Math.round(cx - (w - 1) / 2); const z0 = Math.round(cz - (l - 1) / 2);

  switch (shape) {
    case 'box': case 'cube': case 'cuboid': case 'wall': case 'floor': {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let z = 0; z < l; z++) {
        const shell = x === 0 || z === 0 || x === w - 1 || z === l - 1 || y === 0 || y === h - 1;
        if (!hollow || shell) put(x0 + x, y0 + y, z0 + z);
      }
      return;
    }
    case 'frame': { // только рёбра коробки (каркас, беседка)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let z = 0; z < l; z++) {
        const ex = x === 0 || x === w - 1; const ez = z === 0 || z === l - 1; const ey = y === 0 || y === h - 1;
        if ((ex && ez) || (ex && ey) || (ez && ey)) put(x0 + x, y0 + y, z0 + z);
      }
      return;
    }
    case 'cylinder': case 'tube': case 'tower': case 'disc': {
      // tube — только стенка (труба, башня без пола); cylinder hollow — стенка + пол и крыша
      const hh = shape === 'disc' ? 1 : h;
      const R = Math.ceil(r);
      for (let y = 0; y < hh; y++) for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
        const d = Math.hypot(dx, dz);
        if (d > r + 0.35) continue;
        const wallCell = d > r - 0.75;
        if (shape === 'tube' && !wallCell) continue;
        if (hollow && !wallCell && y !== 0 && y !== hh - 1) continue;
        put(Math.round(cx + dx), y0 + y, Math.round(cz + dz));
      }
      return;
    }
    case 'cone': case 'spire': case 'pyramid': case 'stepped_pyramid': {
      // радиус (или полуширина) уменьшается от низа к верху; top_radius — у вершины (0 — острая)
      const pyr = shape.includes('pyramid');
      const base = pyr ? (w - 1) / 2 : r;
      const top = lim(p.top_radius, 0, 0, 40);
      const H = pyr && p.height === undefined && p.h === undefined ? Math.ceil(base) + 1 : h;
      const R = Math.ceil(Math.max(base, top));
      for (let y = 0; y < H; y++) {
        const t = H === 1 ? 0 : y / (H - 1);
        const cur = shape === 'stepped_pyramid' ? Math.max(0, base - y) : base + (top - base) * t;
        const inner = cur - 1;
        for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) {
          const d = pyr ? Math.max(Math.abs(dx), Math.abs(dz)) : Math.hypot(dx, dz);
          if (d > cur + (pyr ? 0 : 0.35)) continue;
          if (hollow && d <= inner && y !== 0) continue;
          put(Math.round(cx + dx), y0 + y, Math.round(cz + dz));
        }
      }
      return;
    }
    case 'sphere': case 'ball': case 'dome': case 'ellipsoid': case 'rock': case 'boulder': {
      // эллипсоид: radius или rx/ry/rz; dome — верхняя половина; rock/boulder — неровный валун
      const rx = lim(p.rx, r, 0.5, 40); const ry = lim(p.ry, shape === 'rock' || shape === 'boulder' ? r * 0.75 : r, 0.5, 64); const rz = lim(p.rz, r, 0.5, 40);
      const dome = shape === 'dome';
      const rough = shape === 'rock' || shape === 'boulder' ? lim(p.roughness, 0.25, 0, 0.8) : 0;
      const seed = Math.round(num(p.seed, 7));
      const cy = dome ? y0 : y0 + Math.ceil(ry);
      const RX = Math.ceil(rx); const RY = Math.ceil(ry); const RZ = Math.ceil(rz);
      for (let dy = dome ? 0 : -RY; dy <= RY; dy++) for (let dx = -RX; dx <= RX; dx++) for (let dz = -RZ; dz <= RZ; dz++) {
        const d = Math.hypot(dx / rx, dy / ry, dz / rz);
        const edge = 1 + (rough ? (noise(dx >> 1, dy >> 1, dz >> 1, seed) - 0.5) * 2 * rough : 0);
        if (d > edge + 0.05) continue;
        if (hollow && d < edge - 1.2 / Math.min(rx, ry, rz)) continue;
        const y = cy + dy;
        if (y < y0 && !dome && (shape === 'rock' || shape === 'boulder')) continue;
        put(Math.round(cx + dx), y, Math.round(cz + dz));
      }
      return;
    }
    case 'arch': { // арка вдоль x: ширина w, высота h, толщина l
      const half = (w - 1) / 2;
      for (let x = 0; x < w; x++) for (let z = 0; z < l; z++) for (let y = 0; y < h; y++) {
        const dx = Math.abs(x - half);
        const innerTop = (h - 2) * Math.sqrt(Math.max(0, 1 - (dx / Math.max(half - 1, 0.5)) ** 2));
        const inside = dx < half - 0.5 && y < innerTop;
        if (!inside) put(x0 + x, y0 + y, z0 + z);
      }
      return;
    }
    case 'line': case 'beam': { // от точки from до to (относительно угла): [x,y,z]
      const a = (p.from || [cx, y0, cz]).map(Number); const b = (p.to || [cx, y0 + h - 1, cz]).map(Number);
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2]))));
      const t2 = Math.max(1, Math.round(num(p.thickness, 1)));
      for (let i = 0; i <= n; i++) {
        const x = a[0] + ((b[0] - a[0]) * i) / n; const y = a[1] + ((b[1] - a[1]) * i) / n; const z = a[2] + ((b[2] - a[2]) * i) / n;
        for (let ox = 0; ox < t2; ox++) for (let oz = 0; oz < t2; oz++) put(Math.round(x) + ox, Math.round(y), Math.round(z) + oz);
      }
      return;
    }
    default:
      throw new Error(`Неизвестная фигура «${shape}». Есть: box, frame, cylinder, tube, disc, cone, pyramid, stepped_pyramid, sphere, dome, ellipsoid, rock, arch, line`);
  }
}

/**
 * Чертёж из фигур. parts: [{shape, material, x, y, z, width/length/height | radius/rx/ry/rz | top_radius | from/to, hollow}].
 * Возвращает план в формате build(): { ops, summary, size }.
 */
export function shapes({ parts, name } = {}) {
  if (!Array.isArray(parts) || !parts.length) throw new Error('parts — непустой список фигур');
  if (parts.length > 60) throw new Error('Слишком много фигур (максимум 60)');
  const cells = new Map();
  for (const p of parts) {
    const mat = String(p.material || p.block || 'stone').replace(/^minecraft:/, '');
    const carve = /^(air|none|empty)$/.test(mat);
    voxelize(p, (x, y, z) => {
      const k = `${x},${y},${z}`;
      if (carve) { cells.delete(k); return; }
      cells.delete(k); // новая фигура поверх — и в конец порядка
      cells.set(k, { x, y, z, block: mat });
      if (cells.size > MAX_BLOCKS) throw new Error(`Слишком большая постройка (больше ${MAX_BLOCKS} блоков) — уменьши размеры или сделай полой (hollow=true)`);
    });
  }
  const ops = [...cells.values()];
  if (!ops.length) throw new Error('Фигуры не дали ни одного блока');
  // сдвигаем так, чтобы угол постройки был в (0, 0): как у остальных чертежей
  let mx = Infinity; let mz = Infinity; let Mx = -Infinity; let Mz = -Infinity; let My = -Infinity;
  for (const o of ops) { mx = Math.min(mx, o.x); mz = Math.min(mz, o.z); Mx = Math.max(Mx, o.x); Mz = Math.max(Mz, o.z); My = Math.max(My, o.y); }
  for (const o of ops) { o.x -= mx; o.z -= mz; o.replace = true; if (/torch|lantern$/.test(o.block)) o.attach = [0, -1, 0]; }
  const size = { w: Mx - mx + 1, l: Mz - mz + 1, h: My + 1 };
  return { ops, summary: `${name || 'постройка из фигур'} ${size.w}x${size.l}, высота ${size.h}, блоков ${ops.length}`, size };
}

/** Для описания инструмента — коротко, чтобы не тратить токены. */
export const SHAPES_HELP = 'Фигура: x,z — центр, y — низ (0 — земля), material ("air" — вырезать проём); следующая перекрывает предыдущую. '
  + 'shape и размеры: box/frame (width,length,height), cylinder/tube/disc (radius,height), cone/pyramid/stepped_pyramid (radius|width,height,top_radius), '
  + 'sphere/dome/ellipsoid (radius|rx,ry,rz), rock (radius,roughness), arch (width,height,length), line (from,to:[x,y,z],thickness); hollow=true — полая.';
