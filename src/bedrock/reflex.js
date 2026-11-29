// Рефлексы Bedrock-бота — как ReflexEngine в Java: еда, самооборона, охрана игрока, бегство от крипера.
import { settings } from '../config.js';
import { modeProfile } from '../agent/modes.js';
import { isHostileType } from './flayer/entities.js';
import { fight, eatBest } from './handsActions.js';
import { idleTick } from './habits.js';

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Ближайшая клетка с воздухом для головы (над водой или на берегу) — куда всплывать. */
function airSpot(body, me) {
  const fx = Math.floor(me.x); const fy = Math.floor(me.y); const fz = Math.floor(me.z);
  const air = (x, y, z) => { const b = body.blockAt(x, y, z); return b && !b.solid && !/water|lava/.test(b.name); };
  let best = null; let bd = Infinity;
  for (let dx = -6; dx <= 6; dx++) for (let dz = -6; dz <= 6; dz++) for (let dy = -2; dy <= 12; dy++) {
    const x = fx + dx; const y = fy + dy; const z = fz + dz;
    if (!air(x, y + 1, z)) continue;
    const here = body.blockAt(x, y, z);
    if (!here || !(air(x, y, z) || /water/.test(here.name))) continue;
    const d = Math.hypot(dx, dy * 0.7, dz);
    if (d < bd) { bd = d; best = { x: x + 0.5, y, z: z + 0.5 }; }
  }
  return best;
}

export class BedrockReflex {
  constructor(pal) {
    this.pal = pal;
    this.body = pal.bot;
    this.lastHurt = 0;
    this.busy = false;
    this.onHurt = () => { this.lastHurt = Date.now(); };
    this.body.on('hurt', this.onHurt);
    this.timer = setInterval(() => this.tick().catch((e) => pal.log('reflex', `ошибка: ${e.message}`)), 500);
  }

  destroy() { clearInterval(this.timer); this.body.off('hurt', this.onHurt); }

  async tick() {
    const { body, pal } = this;
    if (this.busy || body.ended || !body.nativeReady || !body.movement || !body.hands) return;
    const cfg = settings.get().reflex || {};
    const mp = modeProfile(body.gameMode).reflex;
    const guarding = pal.mode?.type === 'guard';
    if (!mp.flee && !mp.defend && !mp.eat && !guarding) { if (!this.busy && Date.now() - (this.lastIdle || 0) > 1000) { this.lastIdle = Date.now(); this.busy = true; try { await idleTick(pal); } finally { this.busy = false; } } return; }
    const me = body.movement.position;
    const hostile = (from, r) => body.entities.nearest(from, (e) => isHostileType(e.type), r);
    this.busy = true;
    try {
      // 0. Тону (голова под водой > 7 с, всплыть не выходит: потолок, водоросли) — плыву к ближайшему воздуху
      if (mp.flee && body.movement.wetTicks > 140) {
        const spot = airSpot(body, me);
        pal.log('reflex', spot ? 'Кончается воздух — плыву к поверхности!' : 'Кончается воздух, а воздуха рядом не вижу — всплываю');
        if (spot) await body.goto(spot, 0.8, 6000).catch(() => {});
        return;
      }
      // 1. Крипер рядом или мало здоровья — отбежать
      const near = hostile(me, 10);
      const creeper = near?.type === 'creeper' && dist(near.position, me) < 5;
      if (mp.flee && near && (creeper || (body.health <= (cfg.fleeHealth ?? 6) && dist(near.position, me) < 8))) {
        pal.log('reflex', creeper ? 'Крипер рядом — отбегаю!' : `Мало здоровья (${Math.round(body.health)}) — отступаю`);
        const dx = me.x - near.position.x; const dz = me.z - near.position.z; const l = Math.hypot(dx, dz) || 1;
        await body.goto({ x: me.x + (dx / l) * 10, y: me.y, z: me.z + (dz / l) * 10 }, 2, 4000).catch(() => {});
        return;
      }
      // 2. Самооборона и охрана
      if (cfg.selfDefense !== false && (mp.defend || guarding)) {
        const target = guarding ? body.findPlayer(pal.mode.player)?.position : null;
        const center = target || me;
        const radius = target ? 10 : (Date.now() - this.lastHurt < 3000 ? 8 : 4);
        const enemy = hostile(center, radius);
        if (enemy && enemy.type !== 'creeper' && (target || Date.now() - this.lastHurt < 3000 || !pal.busy)) {
          pal.log('reflex', `Атакую ${enemy.type}`);
          await fight(pal, enemy, { timeoutMs: 15000 });
          return;
        }
      }
      // 3. Еда
      if (mp.eat && cfg.autoEat !== false && body.food <= 14) {
        const ate = await eatBest(pal);
        if (ate) { pal.log('reflex', `Поел: ${ate}`); return; }
      }
      // 4. Без дела — смотрю на игрока рядом, подбираю брошенное мне
      if (body.gameMode !== 'spectator' && Date.now() - (this.lastIdle || 0) > 1000) { this.lastIdle = Date.now(); await idleTick(pal); }
    } finally {
      this.busy = false;
    }
  }
}
