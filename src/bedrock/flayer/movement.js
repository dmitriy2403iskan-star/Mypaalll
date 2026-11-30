// Движение Bedrock-бота без команд: физика (prismarine-physics, как в Mineflayer) + пакеты движения + A*.
import { createRequire } from 'node:module';
import vec3pkg from 'vec3';

const require = createRequire(import.meta.url);
const Vec3 = vec3pkg.Vec3 || vec3pkg;
const EYE = 1.62;
const JAVA_PHYSICS_VERSION = '1.20.4'; // данные Java-версии нужны только для форм блоков и констант физики

// ---------------------------------------------------------------- мир для физики (Bedrock-блок → Java-блок с формой)
class PhysicsWorld {
  constructor(world) {
    this.world = world;
    this.jreg = require('prismarine-registry')(JAVA_PHYSICS_VERSION);
    this.JBlock = require('prismarine-block')(this.jreg);
    this.kinds = new Map();   // вид → готовый Java-блок (переиспользуем, меняем только позицию)
    this.tickCache = new Map(); // клетка → вид, очищается каждый тик
  }

  /** Bedrock-блок → Java-блок той же формы (плита, забор, сундук…), иначе сервер откатывает бота назад. */
  static kindOf(b) {
    if (!b) return 'stone'; // незагруженный чанк — не проваливаемся
    const n = b.name;
    if (/water/.test(n)) return 'water';
    if (/lava/.test(n)) return 'lava';
    if (/ladder|vine/.test(n)) return 'ladder';
    if (/web/.test(n)) return 'cobweb';
    if (b.solid) return 'stone';
    if (/fence_gate/.test(n)) return 'air';
    if (/fence|(^|_)wall$|cobblestone_wall|border_block/.test(n)) return 'oak_fence';
    if (/pane|iron_bars/.test(n)) return 'stone';
    if (/slab/.test(n)) return /double/.test(n) ? 'stone' : 'stone_slab';
    if (/stairs/.test(n)) return 'stone_slab'; // нижняя половина: на ступеньку заходят шагом
    if (/chest|ender_chest/.test(n)) return 'chest';
    if (/(^|_)bed$/.test(n)) return 'red_bed';
    if (/farmland|grass_path|dirt_path/.test(n)) return 'farmland';
    if (/carpet/.test(n)) return 'white_carpet';
    if (/cauldron|anvil|hopper|lectern|enchanting_table|brewing_stand|grindstone|stonecutter|composter|bell$|campfire/.test(n)) return 'stone';
    return 'air';
  }

  javaBlock(kind) {
    let jb = this.kinds.get(kind);
    if (!jb) {
      const def = this.jreg.blocksByName[kind] || this.jreg.blocksByName.stone;
      jb = this.JBlock.fromStateId(def.defaultState, 0);
      this.kinds.set(kind, jb);
    }
    return jb;
  }

  kindAt(x, y, z) {
    const k = `${x},${y},${z}`;
    let kind = this.tickCache.get(k);
    if (kind === undefined) { kind = PhysicsWorld.kindOf(this.world.blockAt(x, y, z)); this.tickCache.set(k, kind); }
    return kind;
  }

  getBlock(pos) {
    const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
    const jb = this.javaBlock(this.kindAt(x, y, z));
    jb.position = new Vec3(x, y, z); // физика сразу читает форму и позицию — общий объект безопасен
    return jb;
  }
}

// ---------------------------------------------------------------- пакет движения под конкретную версию
export function authInputBuilder(version) {
  const md = require('minecraft-data')(`bedrock_${version}`);
  const t = md.protocol.types;
  const fields = t.packet_player_auth_input?.[1] || [];
  const inputField = fields.find((f) => f.name === 'input_data');
  const asArray = Array.isArray(inputField?.type) && inputField.type[0] === 'array';
  const names = new Set(fields.map((f) => f.name));
  return (s) => {
    const flags = s.flags || [];
    const input_data = asArray ? flags : Object.fromEntries(flags.map((f) => [f, true]));
    const p = {
      pitch: s.pitch, yaw: s.yaw, position: s.position, move_vector: s.moveVector, head_yaw: s.yaw,
      input_data, input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair',
      interact_rotation: { x: s.pitch, z: s.yaw }, gaze_direction: undefined,
      tick: BigInt(s.tick), delta: s.delta,
      transaction: s.transaction || (asArray ? null : undefined), item_stack_request: null, vehicle_rotation: null, predicted_vehicle: null,
      block_action: s.blockActions?.length ? s.blockActions : (asArray ? null : undefined),
      analogue_move_vector: s.moveVector, camera_orientation: s.cameraOrientation, raw_move_vector: s.moveVector,
    };
    for (const k of Object.keys(p)) if (!names.has(k)) delete p[k];
    return p;
  };
}

// ---------------------------------------------------------------- поиск пути A*
/** Двоичная куча по f — O(log n) вместо перебора всего списка на каждом шаге. */
class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(v) { const a = this.a; a.push(v); let i = a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= a[i].f) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1; const r = l + 1; let m = i; if (l < a.length && a[l].f < a[m].f) m = l; if (r < a.length && a[r].f < a[m].f) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } }
    return top;
  }
}

export function findPath(world, start, goal, { range = 1, maxNodes = 3000 } = {}) {
  // кэш блоков на время одного поиска: каждый blockAt — разбор чанка, это главная нагрузка на телефоне
  const cache = new Map();
  const at = (x, y, z) => { const k = `${x},${y},${z}`; if (!cache.has(k)) cache.set(k, world.blockAt(x, y, z)); return cache.get(k); };
  const climb = (x, y, z) => /ladder|vine/.test(at(x, y, z)?.name || '');
  const kind = (x, y, z) => PhysicsWorld.kindOf(at(x, y, z));
  // на что можно встать: полный блок, плита, ступенька, сундук, грядка (не забор — он 1.5 блока)
  const solid = (x, y, z) => { const k = kind(x, y, z); return k === 'stone' || k === 'stone_slab' || k === 'chest' || k === 'farmland' || k === 'red_bed'; };
  // где можно стоять/идти: воздух, трава, вода, лестница; не лава, не забор, не плита (в ней не стоят)
  const free = (x, y, z) => { const b = at(x, y, z); if (!b || /lava|fire/.test(b.name)) return false; const k = kind(x, y, z); return k === 'air' || k === 'water' || k === 'ladder' || k === 'white_carpet'; };
  const wet = (x, y, z) => /water/.test(at(x, y, z)?.name || '');
  const standable = (x, y, z) => free(x, y, z) && free(x, y + 1, z) && (solid(x, y - 1, z) || wet(x, y, z) || wet(x, y - 1, z) || climb(x, y, z) || climb(x, y - 1, z));
  const key = (x, y, z) => `${x},${y},${z}`;
  const h = (x, y, z) => Math.hypot(x - goal.x, (y - goal.y) * 1.5, z - goal.z);
  const s = { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) };
  const open = new Heap();
  const first = { ...s, g: 0, f: h(s.x, s.y, s.z), parent: null };
  open.push(first);
  const seen = new Map([[key(s.x, s.y, s.z), 0]]);
  let best = first;
  let n = 0;
  while (open.size && n++ < maxNodes) {
    const cur = open.pop();
    if (cur.g > (seen.get(key(cur.x, cur.y, cur.z)) ?? Infinity)) continue; // устаревшая запись
    if (h(cur.x, cur.y, cur.z) < h(best.x, best.y, best.z)) best = cur;
    if (Math.hypot(cur.x - goal.x, cur.z - goal.z) <= range && Math.abs(cur.y - goal.y) <= 1.5) return rebuild(cur);
    // вверх/вниз по лестнице (по вертикали в той же клетке)
    for (const dy of [1, -1]) {
      const y = cur.y + dy;
      const onLadder = climb(cur.x, cur.y, cur.z) || climb(cur.x, y, cur.z);
      if (!onLadder || !free(cur.x, y, cur.z) || !free(cur.x, y + 1, cur.z)) continue;
      const k = key(cur.x, y, cur.z); const g = cur.g + 1.2;
      if (seen.has(k) && seen.get(k) <= g) continue;
      seen.set(k, g);
      open.push({ x: cur.x, y, z: cur.z, g, f: g + h(cur.x, y, cur.z), parent: cur });
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      for (const dy of [0, 1, -1, -2, -3]) {
        const x = cur.x + dx; const y = cur.y + dy; const z = cur.z + dz;
        if (!standable(x, y, z)) continue;
        if (dy === 1 && !free(cur.x, cur.y + 2, cur.z)) continue; // прыжок — нужен потолок
        if (dx && dz && (!free(cur.x + dx, cur.y, cur.z) || !free(cur.x, cur.y, cur.z + dz))) continue; // не срезаем углы
        if (dy < 0) { let ok = true; for (let k = 0; k > dy; k--) if (!free(x, cur.y + k, z) || !free(x, cur.y + k + 1, z)) ok = false; if (!ok) continue; }
        const g = cur.g + (dx && dz ? 1.414 : 1) + (dy > 0 ? 0.6 : 0) + (dy < 0 ? -dy * 0.3 : 0) + (wet(x, y, z) ? 2 : 0);
        const k = key(x, y, z);
        if (seen.has(k) && seen.get(k) <= g) continue;
        seen.set(k, g);
        open.push({ x, y, z, g, f: g + h(x, y, z), parent: cur });
        break; // одна высота на направление
      }
    }
  }
  return { path: rebuild(best).path, partial: true };

  function rebuild(node) {
    const path = [];
    for (let p = node; p; p = p.parent) path.unshift({ x: p.x, y: p.y, z: p.z });
    return { path, partial: false };
  }
}

// ---------------------------------------------------------------- контроллер движения
export class Movement {
  constructor(body, world) {
    this.body = body;
    this.world = world;
    this.client = body.client;
    const { Physics, PlayerState } = require('prismarine-physics');
    this.PlayerState = PlayerState;
    this.pworld = new PhysicsWorld(world);
    this.physics = Physics(this.pworld.jreg, this.pworld);
    this.fake = {
      version: JAVA_PHYSICS_VERSION,
      entity: { position: new Vec3(0, 0, 0), velocity: new Vec3(0, 0, 0), onGround: false, yaw: 0, pitch: 0, attributes: {}, effects: {} },
      jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0,
      inventory: { slots: [] },
    };
    this.controls = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
    this.tick = 0;
    this.path = [];
    this.goal = null;
    this.follow = null;
    this.handledTeleport = false;
    this.blockActions = []; // действия с блоками (ломание) — уходят в ближайшем player_auth_input
    this.itemInteract = null; // использование предмета (поставить блок) — тоже внутри player_auth_input (1.19+)
    this.build = null;
    this.timer = null;
    this.stuck = 0;
  }

  start(startGame) {
    this.build = authInputBuilder(this.body.version);
    this.tick = Number(startGame?.current_tick ?? 0);
    this.authority = startGame?.movement_authority || 'server';
    const p = this.body.entity?.position;
    if (p) this.fake.entity.position = new Vec3(p.x, p.y, p.z);
    this.client.on('move_player', (pk) => {
      if (String(pk.runtime_id) !== String(this.body.runtimeId)) return;
      this.fake.entity.position = new Vec3(pk.position.x, pk.position.y - EYE, pk.position.z);
      this.fake.entity.velocity = new Vec3(0, 0, 0);
      this.handledTeleport = true;
    });
    this.client.on('correct_player_move_prediction', (pk) => {
      this.fake.entity.position = new Vec3(pk.position.x, pk.position.y - EYE, pk.position.z);
      if (pk.delta) this.fake.entity.velocity = new Vec3(pk.delta.x, pk.delta.y, pk.delta.z);
      this.corrections = (this.corrections || 0) + 1;
    });
    // новые серверы (1.21.20+) держат игрока неподвижным, пока клиент не сообщит о конце загрузочного экрана
    try {
      const t = require('minecraft-data')(`bedrock_${this.body.version}`).protocol.types;
      if (t.packet_serverbound_loading_screen) {
        this.client.queue('serverbound_loading_screen', { type: 1 }); // начало
        setTimeout(() => { try { this.client.queue('serverbound_loading_screen', { type: 2 }); } catch { /* */ } }, 300); // конец
      }
    } catch { /* нет данных версии */ }
    this.timer = setInterval(() => this.onTick(), 50);
  }

  stop() {
    clearInterval(this.timer); this.timer = null;
    // соединения нет — ожидающие goto() не должны висеть вечно
    const g = this.goal; this.goal = null;
    g?.reject?.(new Error('Нет соединения с сервером'));
  }

  get position() { return this.fake.entity.position; }

  /** Повернуться к точке (радианы в соглашении Mineflayer). */
  lookAt(target) {
    this.lookLock = Date.now() + 1000;
    const p = this.fake.entity.position;
    const dx = target.x - p.x; const dz = target.z - p.z; const dy = target.y - (p.y + EYE);
    this.fake.entity.yaw = Math.atan2(-dx, -dz);
    this.fake.entity.pitch = Math.atan2(dy, Math.hypot(dx, dz));
  }

  /**
   * Анти-зависание: каждые 2.5 с смотрим, сдвинулись ли. Нет — прыжок и шаг вбок + новый путь;
   * 4 раза подряд (~10 с) без прогресса — goto завершается ошибкой «застрял», а не висит до таймаута.
   */
  unstick(pos) {
    const now = Date.now();
    const p = this.progress;
    if (!p || p.goal !== (this.goal || this.follow)) { this.progress = { goal: this.goal || this.follow, at: now, x: pos.x, y: pos.y, z: pos.z, n: 0 }; return false; }
    if (p.wiggleUntil > now) { this.controls.jump = true; this.controls[p.side] = true; }
    if (now - p.at < 2500) return false;
    const moved = Math.hypot(pos.x - p.x, pos.y - p.y, pos.z - p.z);
    p.n = moved < 0.5 ? p.n + 1 : 0;
    Object.assign(p, { at: now, x: pos.x, y: pos.y, z: pos.z });
    if (!p.n) return false;
    if (p.n >= 4 && this.goal && !this.follow) {
      const failed = this.goal; this.goal = null; this.path = []; this.progress = null;
      failed.reject?.(new Error('Застрял — не могу пройти'));
      return true;
    }
    p.side = p.n % 2 ? 'left' : 'right';
    p.wiggleUntil = now + 600;
    this.path = []; this.repathAt = 0;
    return false;
  }

  clearControls() { for (const k of Object.keys(this.controls)) this.controls[k] = false; }

  setGoal(goal) {
    this.goal = goal;
    this.path = [];
    this.repathAt = 0;
    if (!goal) this.clearControls();
  }

  /** Дойти до точки: Promise, который завершается по прибытии или с ошибкой. */
  goto(target, range = 1.5, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      if (this.body.ended) { reject(new Error('Нет соединения с сервером')); return; }
      const started = Date.now();
      this.setGoal({ ...target, range, resolve, reject, started, timeoutMs });
    });
  }

  onTick() {
    const ent = this.fake.entity;
    if (!this.world.loaded(ent.position.x, ent.position.z)) { this.send(); return; }
    this.pworld.tickCache.clear();
    this.drive();
    const state = new this.PlayerState(this.fake, this.controls);
    this.physics.simulatePlayer(state, this.pworld);
    state.apply(this.fake);
    if (this.body.entity) this.body.entity.position = { x: ent.position.x, y: ent.position.y, z: ent.position.z };
    this.send();
  }

  drive() {
    this.clearControls();
    const g = this.follow ? this.followTarget() : this.goal;
    const pos = this.fake.entity.position;
    if (!g) { this.idleLook(pos); return; }
    const dist = Math.hypot(g.x - pos.x, g.z - pos.z);
    if (dist <= (g.range ?? 1.5) && Math.abs(g.y - pos.y) < 2) {
      if (this.goal && !this.follow) { const done = this.goal; this.goal = null; done.resolve?.(); }
      this.path = [];
      this.idleLook(pos);
      return;
    }
    if (this.goal && Date.now() - this.goal.started > this.goal.timeoutMs) {
      const failed = this.goal; this.goal = null; failed.reject?.(new Error('Не успел дойти (таймаут)')); return;
    }
    // путь пересчитываем, только когда нужно: кончился, цель ушла, сбились с пути — и не чаще раза в 0.5 с
    const now = Date.now();
    const goalMoved = !this.pathGoal || Math.hypot(g.x - this.pathGoal.x, g.z - this.pathGoal.z) > 1.5 || Math.abs(g.y - this.pathGoal.y) > 1;
    const offPath = this.path[0] && Math.hypot(this.path[0].x + 0.5 - pos.x, this.path[0].z + 0.5 - pos.z) > 2.5;
    if ((!this.path.length || goalMoved || offPath || now > (this.repathAt || 0)) && now > (this.repathMin || 0)) {
      const r = findPath(this.world, pos, g, { range: g.range ?? 1.5 });
      this.path = r.path.slice(1);
      this.pathGoal = { x: g.x, y: g.y, z: g.z };
      this.repathAt = now + 4000;
      this.repathMin = now + 500;
      if (!this.path.length && r.partial && this.goal) {
        const failed = this.goal; this.goal = null; failed.reject?.(new Error('Пути нет')); return;
      }
    }
    let next = this.path[0];
    // точка пройдена: подошли вплотную или уже ближе к следующей, чем она сама (проскочили — не возвращаемся)
    const d2 = (a, x, z) => Math.hypot(a.x + 0.5 - x, a.z + 0.5 - z);
    while (next && Math.abs(next.y - pos.y) < 1 && (d2(next, pos.x, pos.z) < 0.5
      || (this.path[1] && this.path[1].y === next.y && d2(this.path[1], pos.x, pos.z) < d2(this.path[1], next.x + 0.5, next.z + 0.5)))) { this.path.shift(); next = this.path[0]; }
    // смотрим на точку дальше по ровному участку — без зигзагов от клетки к клетке
    let aimNode = next;
    if (next && this.path[1] && this.path[1].y === next.y && Math.abs(next.y - Math.floor(pos.y)) < 1) aimNode = this.path[1];
    const aim = aimNode ? { x: aimNode.x + 0.5, y: aimNode.y, z: aimNode.z + 0.5 } : g;
    const turn = this.turnTo({ x: aim.x, y: pos.y + EYE, z: aim.z }, 45);
    // резкий поворот — сначала развернуться (2–3 тика), потом идти: без кругов вокруг точки
    if (turn > 75 && this.fake.entity.onGround) { this.fake.entity.velocity.x *= 0.5; this.fake.entity.velocity.z *= 0.5; return; }
    this.controls.forward = true;
    if (this.unstick(pos)) return;
    // бег — когда идти далеко и сытость позволяет (при голоде ≤ 6 сервер бег запрещает и откатывает бота)
    this.controls.sprint = dist > 6 && (this.body.food ?? 20) > 6 && !this.fake.entity.isInWater;
    // прыжок: ступенька, упёрлись в стену или плывём (держимся на поверхности)
    if ((next && next.y > Math.floor(pos.y)) || this.fake.entity.isCollidedHorizontally || this.fake.entity.isInWater) this.controls.jump = true;
  }

  /** Плавный поворот: не больше maxDeg за тик — бот не дёргает головой от точки к точке. */
  turnTo(target, maxDeg = 40) {
    const e = this.fake.entity;
    const p = e.position;
    const dx = target.x - p.x; const dz = target.z - p.z; const dy = target.y - (p.y + EYE);
    const wantYaw = Math.atan2(-dx, -dz); const wantPitch = Math.atan2(dy, Math.hypot(dx, dz));
    const max = (maxDeg * Math.PI) / 180;
    let d = wantYaw - e.yaw;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    e.yaw += Math.max(-max, Math.min(max, d));
    e.yaw = Math.atan2(Math.sin(e.yaw), Math.cos(e.yaw)); // держим угол в −180…180
    e.pitch += Math.max(-max, Math.min(max, wantPitch - e.pitch));
    return Math.abs(d) * 180 / Math.PI; // сколько градусов оставалось повернуть
  }

  /** В покое — смотреть на ближайшего игрока (как живой напарник), а не застывать взглядом в пустоту. */
  idleLook(pos) {
    if (this.lookLock && Date.now() < this.lookLock) return; // только что повернулись вручную (удар, установка блока)
    const me = String(this.body.runtimeId);
    const pl = this.body.entities?.nearest?.(pos, (e) => e.type === 'player' && String(e.id) !== me, 12);
    if (pl?.position) this.turnTo({ x: pl.position.x, y: pl.position.y + EYE, z: pl.position.z }, 15);
    else if (Math.abs(this.fake.entity.pitch) > 0.05) this.fake.entity.pitch *= 0.8; // взгляд к горизонту
  }

  followTarget() {
    const p = this.body.findPlayer?.(this.follow.player);
    if (!p?.position) return null;
    return { x: p.position.x, y: p.position.y, z: p.position.z, range: this.follow.distance ?? 2.5 };
  }

  send() {
    const ent = this.fake.entity;
    this.tick++;
    const yawDeg = ((Math.PI - ent.yaw) * 180 / Math.PI + 360) % 360;
    const yaw = yawDeg > 180 ? yawDeg - 360 : yawDeg;
    const pitch = -ent.pitch * 180 / Math.PI;
    const c = this.controls;
    const moveVector = { x: (c.left ? 1 : 0) - (c.right ? 1 : 0), z: (c.forward ? 1 : 0) - (c.back ? 1 : 0) };
    const flags = [];
    if (c.forward) flags.push('up');
    if (c.back) flags.push('down');
    if (c.left) flags.push('left');
    if (c.right) flags.push('right');
    if (c.jump) flags.push('jump_down', 'jumping', 'want_up', 'start_jumping');
    if (c.sprint) flags.push('sprinting', 'sprint_down');
    if (this.handledTeleport) { flags.push('handled_teleport'); this.handledTeleport = false; }
    const blockActions = this.blockActions.splice(0);
    if (blockActions.length) flags.push('block_action');
    const transaction = this.itemInteract;
    this.itemInteract = null;
    if (transaction) flags.push('item_interact');
    const position = { x: ent.position.x, y: ent.position.y + EYE, z: ent.position.z };
    try {
      if (this.authority === 'client') {
        this.client.queue('move_player', {
          runtime_id: this.body.runtimeId, position, pitch, yaw, head_yaw: yaw, mode: 'normal', on_ground: ent.onGround,
          ridden_runtime_id: 0, tick: BigInt(this.tick),
        });
      } else {
        const rad = (yawDeg * Math.PI) / 180;
        this.client.queue('player_auth_input', this.build({
          pitch, yaw, position, moveVector, flags, tick: this.tick, blockActions, transaction,
          delta: { x: ent.velocity.x, y: ent.velocity.y, z: ent.velocity.z },
          cameraOrientation: { x: -Math.sin(rad), y: 0, z: Math.cos(rad) },
        }));
      }
    } catch (e) {
      if (!this.sendError) { this.sendError = e.message; this.body.emit('error', new Error(`движение: ${e.message}`)); }
    }
  }
}
