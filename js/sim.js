/**
 * The battle simulation.
 *
 * Determinism rules this file follows:
 *   - fixed timestep, everything advances by DT
 *   - the only randomness comes from createRng(seed), never Math.random
 *   - no Date, no performance timing inside the physics
 *     (the per-tick budget guard reads a clock, but it can only ever remove a
 *      bot from the match; it never changes a position, a heading or a hit)
 *   - tanks are processed in a fixed order, bullets in spawn order
 *
 * So a match is a pure function of (seed, map, bot sources). Same inputs, same
 * frames, same winner.
 */
import { createRng, rngRange } from './rng.js';

export const DT = 1 / 30;

export const TURN_RATE = 4.0;        // rad/s of heading change at turn = 1
export const SPEED = 130;            // units/s at move magnitude 1
export const TANK_RADIUS = 14;
export const TANK_HP = 100;

export const BULLET_SPEED = 340;
export const BULLET_RADIUS = 3;
export const BULLET_LIFE = 2.5;      // s
export const BULLET_DAMAGE = 8;

export const FIRE_COST = 8;          // energy per shot
export const FIRE_COOLDOWN = 0.32;   // s between shots
export const ENERGY_MAX = 100;
export const ENERGY_REGEN = 6;       // per second when not shielding
export const SHIELD_DRAIN = 22;      // energy per second while shielding
export const SHIELD_FACTOR = 0.45;   // damage multiplier while shielding
export const SHIELD_MIN_ENERGY = 5;  // below this the shield cuts out

export const ARENA_HW = 500;         // half width
export const ARENA_HH = 350;         // half height

export const SHRINK_START = 30;      // s: the safe zone starts closing
export const SHRINK_END = 100;       // s: it is at its smallest
export const ZONE_MIN_HW = 150;
export const ZONE_MIN_HH = 105;
export const ZONE_DAMAGE = 7;        // hp/s outside the safe zone

export const SUDDEN_DEATH = 110;     // s: everyone starts losing hp
export const SUDDEN_DAMAGE = 4;      // hp/s, plus 4 more per second elapsed
export const MAX_TIME = 120;         // s: hard cap
export const MAX_TICKS = Math.round(MAX_TIME / DT);

export const MAX_STRIKES = 2;        // 1st strike = warning, 2nd = disqualified
export const DEFAULT_TICK_BUDGET_MS = 25;

// Every constant a bot-side helper needs, so the Python and C++ helpers never
// drift from the engine.
export const CONSTANTS = {
  dt: DT,
  turn_rate: TURN_RATE,
  speed: SPEED,
  tank_radius: TANK_RADIUS,
  bullet_speed: BULLET_SPEED,
  bullet_radius: BULLET_RADIUS,
  bullet_damage: BULLET_DAMAGE,
  fire_cost: FIRE_COST,
  fire_cooldown: FIRE_COOLDOWN,
  energy_max: ENERGY_MAX,
  arena_hw: ARENA_HW,
  arena_hh: ARENA_HH,
  max_time: MAX_TIME,
  zone_damage: ZONE_DAMAGE,
  shrink_start: SHRINK_START,
  shrink_end: SHRINK_END,
};

export const MAPS = [
  {
    id: 'yard',
    name: 'The Yard',
    walls: [
      { x: -60, y: -290, w: 120, h: 60 },
      { x: -60, y: 230, w: 120, h: 60 },
      { x: -400, y: -60, w: 60, h: 120 },
      { x: 340, y: -60, w: 60, h: 120 },
      { x: -200, y: -20, w: 46, h: 46 },
      { x: 154, y: -20, w: 46, h: 46 },
    ],
  },
  {
    id: 'pillars',
    name: 'Pillars',
    walls: [
      { x: -260, y: -190, w: 70, h: 70 },
      { x: 190, y: -190, w: 70, h: 70 },
      { x: -260, y: 120, w: 70, h: 70 },
      { x: 190, y: 120, w: 70, h: 70 },
      { x: -35, y: -35, w: 70, h: 70 },
      { x: -470, y: -20, w: 60, h: 40 },
      { x: 410, y: -20, w: 60, h: 40 },
    ],
  },
  {
    id: 'cross',
    name: 'Cross',
    walls: [
      { x: -330, y: -25, w: 260, h: 50 },
      { x: 70, y: -25, w: 260, h: 50 },
      { x: -25, y: -250, w: 50, h: 160 },
      { x: -25, y: 90, w: 50, h: 160 },
      { x: -430, y: -300, w: 70, h: 70 },
      { x: 360, y: 230, w: 70, h: 70 },
    ],
  },
];

export function getMap(id) {
  return MAPS.find((m) => m.id === id) || MAPS[0];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

const clock = () =>
  typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

export class Match {
  /**
   * @param {object} opts
   * @param {number} opts.seed
   * @param {Array<{id:number,name:string,color:string,controller:object}>} opts.bots
   * @param {string} [opts.mapId]
   * @param {number} [opts.tickBudgetMs]
   * @param {number} [opts.maxTicks]
   * @param {Array<{id:number,atTick:number,reason:string}>} [opts.preBan]
   */
  constructor(opts = {}) {
    const {
      seed = 1,
      bots = [],
      mapId = 'yard',
      tickBudgetMs = DEFAULT_TICK_BUDGET_MS,
      maxTicks = MAX_TICKS,
      preBan = [],
    } = opts;

    if (!bots.length) throw new Error('a match needs at least one bot');

    this.seed = seed >>> 0;
    this.rng = createRng(this.seed);
    this.map = getMap(mapId);
    this.tickBudgetMs = tickBudgetMs;
    this.maxTicks = maxTicks;
    this.preBan = preBan;

    this.tick = 0;
    this.time = 0;
    this.frames = [];
    this.events = [];
    this.bullets = [];
    this.nextBulletId = 1;
    this.over = false;
    this.result = null;
    this.zone = { hw: ARENA_HW, hh: ARENA_HH };

    this.tanks = bots.map((b, i) => this._spawnTank(b, i, bots.length));
    // pre-ban: a bot that already hung a previous attempt at this tick
    for (const ban of preBan) {
      const t = this.tanks.find((x) => x.id === ban.id);
      if (t && ban.atTick <= 0) this._disqualify(t, ban.reason || 'tick budget exceeded');
    }
    this._separateTanks();
    this.frames.push(this._frame());
    this.events.push({ tick: 0, time: 0, kind: 'start', text: `Match started (seed ${this.seed}, map ${this.map.name})` });
    this._checkEnd();
  }

  _spawnTank(bot, i, count) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / count + rngRange(this.rng, -0.08, 0.08);
    const rx = 430;
    const ry = 250;
    let x = Math.cos(angle) * rx;
    let y = Math.sin(angle) * ry;
    // push out of anything the spawn ring happens to intersect
    for (let iter = 0; iter < 8; iter++) {
      const p = this._resolveCircle(x, y, TANK_RADIUS);
      if (p.x === x && p.y === y) break;
      x = p.x;
      y = p.y;
    }
    return {
      id: bot.id,
      name: bot.name || `Bot ${bot.id}`,
      color: bot.color || '#6cf',
      controller: bot.controller,
      x,
      y,
      heading: Math.atan2(-y, -x), // face the middle
      hp: TANK_HP,
      maxHp: TANK_HP,
      energy: ENERGY_MAX,
      cooldown: 0,
      alive: true,
      shield: false,
      strikes: 0,
      status: 'alive',
      damage: 0,
      kills: 0,
      shots: 0,
      hits: 0,
      note: '',
    };
  }

  // ---- geometry -----------------------------------------------------------

  _hitsWall(x, y, r) {
    for (const w of this.map.walls) {
      const cx = clamp(x, w.x, w.x + w.w);
      const cy = clamp(y, w.y, w.y + w.h);
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy < r * r) return w;
    }
    return null;
  }

  _outOfBounds(x, y, r) {
    return x < -ARENA_HW + r || x > ARENA_HW - r || y < -ARENA_HH + r || y > ARENA_HH - r;
  }

  _blocked(x, y, r) {
    return this._outOfBounds(x, y, r) || this._hitsWall(x, y, r) !== null;
  }

  /** Push a circle out of walls and back inside the arena. */
  _resolveCircle(x, y, r) {
    let px = clamp(x, -ARENA_HW + r, ARENA_HW - r);
    let py = clamp(y, -ARENA_HH + r, ARENA_HH - r);
    for (let iter = 0; iter < 4; iter++) {
      let moved = false;
      for (const w of this.map.walls) {
        const cx = clamp(px, w.x, w.x + w.w);
        const cy = clamp(py, w.y, w.y + w.h);
        let dx = px - cx;
        let dy = py - cy;
        let d2 = dx * dx + dy * dy;
        if (d2 >= r * r) continue;
        moved = true;
        if (d2 < 1e-9) {
          // centre is inside the rect: push out along the nearest face
          const left = px - w.x;
          const right = w.x + w.w - px;
          const top = py - w.y;
          const bottom = w.y + w.h - py;
          const m = Math.min(left, right, top, bottom);
          if (m === left) px = w.x - r;
          else if (m === right) px = w.x + w.w + r;
          else if (m === top) py = w.y - r;
          else py = w.y + w.h + r;
        } else {
          const d = Math.sqrt(d2);
          px = cx + (dx / d) * r;
          py = cy + (dy / d) * r;
        }
      }
      px = clamp(px, -ARENA_HW + r, ARENA_HW - r);
      py = clamp(py, -ARENA_HH + r, ARENA_HH - r);
      if (!moved) break;
    }
    return { x: px, y: py };
  }

  // ---- state handed to a bot ---------------------------------------------

  /** The one thing every runtime sees: a plain object of arrays. */
  stateFor(tankId) {
    const meIndex = this.tanks.findIndex((t) => t.id === tankId);
    return {
      tick: this.tick,
      time: this.time,
      dt: DT,
      me: tankId,
      meIndex,
      zone: [this.zone.hw, this.zone.hh],
      arena: [ARENA_HW, ARENA_HH],
      walls: this.map.walls.map((w) => [w.x, w.y, w.w, w.h]),
      tanks: this.tanks.map((t) => [
        t.id, t.x, t.y, t.heading, t.hp, t.maxHp, t.energy, t.cooldown, t.alive ? 1 : 0, t.shield ? 1 : 0,
      ]),
      bullets: this.bullets.map((b) => [b.x, b.y, b.vx, b.vy, b.owner]),
    };
  }

  // ---- the tick -----------------------------------------------------------

  step() {
    if (this.over) return this.frames[this.frames.length - 1];

    this.tick += 1;
    this.time = this.tick * DT;

    this._updateZone();
    for (const t of this.tanks) {
      if (!t.alive) continue;
      this._tankTick(t);
    }
    this._stepBullets();
    this._separateTanks();
    this._applyZoneDamage();
    this._applySuddenDeath();

    const frame = this._frame();
    this.frames.push(frame);
    this._checkEnd();
    return frame;
  }

  _updateZone() {
    if (this.time <= SHRINK_START) {
      this.zone = { hw: ARENA_HW, hh: ARENA_HH };
      return;
    }
    const p = clamp((this.time - SHRINK_START) / (SHRINK_END - SHRINK_START), 0, 1);
    this.zone = {
      hw: ARENA_HW + (ZONE_MIN_HW - ARENA_HW) * p,
      hh: ARENA_HH + (ZONE_MIN_HH - ARENA_HH) * p,
    };
  }

  _tankTick(tank) {
    const state = this.stateFor(tank.id);
    const action = this._callController(tank, state);
    const [mx, my, turn, fire, shield] = action;

    // heading + turret
    tank.heading = normalizeAngle(tank.heading + clamp(turn, -1, 1) * TURN_RATE * DT);

    // movement, axis separated so a tank slides along a wall instead of sticking
    let dx = mx;
    let dy = my;
    const mag = Math.hypot(dx, dy);
    if (mag > 1) {
      dx /= mag;
      dy /= mag;
    }
    if (dx || dy) {
      const nx = tank.x + dx * SPEED * DT;
      if (!this._blocked(nx, tank.y, TANK_RADIUS)) tank.x = nx;
      const ny = tank.y + dy * SPEED * DT;
      if (!this._blocked(tank.x, ny, TANK_RADIUS)) tank.y = ny;
    }

    // shield and energy
    tank.shield = !!shield && tank.energy > SHIELD_MIN_ENERGY;
    if (tank.shield) tank.energy = Math.max(0, tank.energy - SHIELD_DRAIN * DT);
    else tank.energy = Math.min(ENERGY_MAX, tank.energy + ENERGY_REGEN * DT);

    // firing
    tank.cooldown = Math.max(0, tank.cooldown - DT);
    if (fire && tank.cooldown <= 0 && tank.energy >= FIRE_COST) {
      const h = tank.heading;
      const nose = TANK_RADIUS + BULLET_RADIUS + 1;
      this.bullets.push({
        id: this.nextBulletId++,
        x: tank.x + Math.cos(h) * nose,
        y: tank.y + Math.sin(h) * nose,
        vx: Math.cos(h) * BULLET_SPEED,
        vy: Math.sin(h) * BULLET_SPEED,
        owner: tank.id,
        life: BULLET_LIFE,
      });
      tank.cooldown = FIRE_COOLDOWN;
      tank.energy -= FIRE_COST;
      tank.shots += 1;
    }
  }

  _callController(tank, state) {
    const t0 = clock();
    let raw = null;
    let err = null;
    try {
      raw = tank.controller ? tank.controller.tick(state) : null;
    } catch (e) {
      err = e;
    }
    const ms = clock() - t0;

    if (err) {
      this._strike(tank, `error: ${(err && err.message) || err}`);
      return [0, 0, 0, 0, 0];
    }
    if (ms > this.tickBudgetMs) {
      this._strike(tank, `tick budget exceeded (${ms.toFixed(0)} ms > ${this.tickBudgetMs} ms)`);
      return [0, 0, 0, 0, 0];
    }
    if (!raw) return [0, 0, 0, 0, 0];
    return [
      clamp(num(raw[0]), -1, 1),
      clamp(num(raw[1]), -1, 1),
      clamp(num(raw[2]), -1, 1),
      num(raw[3]) ? 1 : 0,
      num(raw[4]) ? 1 : 0,
    ];
  }

  _strike(tank, reason) {
    tank.strikes += 1;
    if (tank.strikes >= MAX_STRIKES) {
      this._disqualify(tank, reason);
    } else {
      tank.note = reason;
      this.events.push({
        tick: this.tick,
        time: this.time,
        kind: 'strike',
        tankId: tank.id,
        text: `${tank.name}: strike 1/2, ${reason}`,
      });
    }
  }

  /** Public: throw a bot out of the match (bad code, hang, budget). */
  disqualify(tankId, reason) {
    const tank = this.tanks.find((t) => t.id === tankId);
    if (tank) this._disqualify(tank, reason);
  }

  _disqualify(tank, reason) {
    if (!tank.alive) return;
    tank.alive = false;
    tank.hp = 0;
    tank.status = 'disqualified';
    tank.note = reason;
    this.events.push({
      tick: this.tick,
      time: this.time,
      kind: 'dq',
      tankId: tank.id,
      text: `${tank.name} was disqualified: ${reason}`,
    });
  }

  _stepBullets() {
    const alive = [];
    for (const b of this.bullets) {
      b.x += b.vx * DT;
      b.y += b.vy * DT;
      b.life -= DT;
      if (b.life <= 0) continue;
      if (this._outOfBounds(b.x, b.y, 0)) continue;
      if (this._hitsWall(b.x, b.y, BULLET_RADIUS)) continue;

      let hit = null;
      for (const t of this.tanks) {
        if (!t.alive || t.id === b.owner) continue;
        const dx = t.x - b.x;
        const dy = t.y - b.y;
        const rr = TANK_RADIUS + BULLET_RADIUS;
        if (dx * dx + dy * dy <= rr * rr) {
          hit = t;
          break;
        }
      }
      if (hit) {
        this._damage(hit, b.owner);
        continue;
      }
      alive.push(b);
    }
    this.bullets = alive;
  }

  _damage(target, sourceId) {
    const source = this.tanks.find((t) => t.id === sourceId);
    let amount = BULLET_DAMAGE;
    if (target.shield) amount *= SHIELD_FACTOR;
    target.hp = Math.max(0, target.hp - amount);
    if (source) {
      source.damage += amount;
      source.hits += 1;
    }
    if (target.hp <= 0) {
      target.alive = false;
      target.status = 'destroyed';
      target.hp = 0;
      if (source) source.kills += 1;
      this.events.push({
        tick: this.tick,
        time: this.time,
        kind: 'kill',
        tankId: target.id,
        text: `${target.name} destroyed${source ? ` by ${source.name}` : ''}`,
      });
    }
  }

  _separateTanks() {
    const alive = this.tanks.filter((t) => t.alive);
    for (let i = 0; i < alive.length; i++) {
      for (let j = i + 1; j < alive.length; j++) {
        const a = alive[i];
        const b = alive[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d = Math.hypot(dx, dy);
        const min = TANK_RADIUS * 2;
        if (d >= min) continue;
        if (d < 1e-6) {
          dx = 1;
          dy = 0;
          d = 1;
        }
        const push = (min - d) / 2;
        const ux = dx / d;
        const uy = dy / d;
        const ax = a.x - ux * push;
        const ay = a.y - uy * push;
        const bx = b.x + ux * push;
        const by = b.y + uy * push;
        if (!this._blocked(ax, ay, TANK_RADIUS)) {
          a.x = ax;
          a.y = ay;
        }
        if (!this._blocked(bx, by, TANK_RADIUS)) {
          b.x = bx;
          b.y = by;
        }
      }
    }
  }

  _applyZoneDamage() {
    if (this.time <= SHRINK_START) return;
    for (const t of this.tanks) {
      if (!t.alive) continue;
      if (Math.abs(t.x) > this.zone.hw || Math.abs(t.y) > this.zone.hh) {
        t.hp = Math.max(0, t.hp - ZONE_DAMAGE * DT);
        if (t.hp <= 0) {
          t.alive = false;
          t.status = 'destroyed';
          this.events.push({
            tick: this.tick,
            time: this.time,
            kind: 'kill',
            tankId: t.id,
            text: `${t.name} was caught outside the safe zone`,
          });
        }
      }
    }
  }

  _applySuddenDeath() {
    if (this.time < SUDDEN_DEATH) return;
    const ramp = SUDDEN_DAMAGE + (this.time - SUDDEN_DEATH) * 4;
    for (const t of this.tanks) {
      if (!t.alive) continue;
      t.hp = Math.max(0, t.hp - ramp * DT);
      if (t.hp <= 0) {
        t.alive = false;
        t.status = 'destroyed';
        this.events.push({
          tick: this.tick,
          time: this.time,
          kind: 'kill',
          tankId: t.id,
          text: `${t.name} went down in sudden death`,
        });
      }
    }
  }

  _frame() {
    return {
      t: this.tick,
      zone: [this.zone.hw, this.zone.hh],
      tanks: this.tanks.map((t) => [
        t.id, round2(t.x), round2(t.y), round3(t.heading), round2(t.hp), t.alive ? 1 : 0, t.shield ? 1 : 0, round2(t.energy),
      ]),
      bullets: this.bullets.map((b) => [round2(b.x), round2(b.y), b.owner]),
    };
  }

  _checkEnd() {
    if (this.over) return;
    const alive = this.tanks.filter((t) => t.alive);
    if (alive.length > 1 && this.tick < this.maxTicks) return;

    let winnerId = null;
    let reason = 'last standing';
    if (alive.length === 1) {
      winnerId = alive[0].id;
    } else if (alive.length === 0) {
      reason = 'everyone destroyed';
    } else {
      reason = 'time limit';
      const ranked = [...alive].sort((a, b) => b.hp - a.hp || b.damage - a.damage);
      const [a, b] = ranked;
      if (a.hp === b.hp && a.damage === b.damage) winnerId = null;
      else winnerId = a.id;
    }
    this.over = true;
    this.result = {
      seed: this.seed,
      mapId: this.map.id,
      mapName: this.map.name,
      ticks: this.tick,
      time: this.time,
      reason,
      winnerId,
      standings: this.standings(),
      events: this.events,
    };
    const w = this.tanks.find((t) => t.id === winnerId);
    this.events.push({
      tick: this.tick,
      time: this.time,
      kind: 'end',
      text: w ? `${w.name} wins (${reason})` : `Draw (${reason})`,
    });
  }

  standings() {
    return [...this.tanks]
      .sort((a, b) => {
        const sa = a.alive ? 0 : 1;
        const sb = b.alive ? 0 : 1;
        if (sa !== sb) return sa - sb;
        if (b.hp !== a.hp) return b.hp - a.hp;
        if (b.damage !== a.damage) return b.damage - a.damage;
        return a.id - b.id;
      })
      .map((t) => ({
        id: t.id,
        name: t.name,
        color: t.color,
        hp: round2(t.hp),
        damage: round2(t.damage),
        kills: t.kills,
        shots: t.shots,
        hits: t.hits,
        status: t.alive ? 'alive' : t.status,
        strikes: t.strikes,
        note: t.note,
      }));
  }

  /** Run the whole match. Returns the result. */
  run(onProgress) {
    while (!this.over) {
      this.step();
      if (onProgress && this.tick % 30 === 0) onProgress(this.tick, this.maxTicks);
    }
    return this.result;
  }

  /** Cheap fingerprint of every frame, used by the determinism tests. */
  hash() {
    let h = 2166136261 >>> 0;
    for (const f of this.frames) {
      h = mix(h, f.t);
      h = mix(h, f.zone[0]);
      h = mix(h, f.zone[1]);
      for (const t of f.tanks) for (const v of t) h = mix(h, v);
      for (const b of f.bullets) for (const v of b) h = mix(h, v);
    }
    return h >>> 0;
  }
}

function mix(h, v) {
  const n = Math.round((typeof v === 'number' ? v : 0) * 1000) | 0;
  h ^= n;
  h = Math.imul(h, 16777619) >>> 0;
  return h;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}
function round3(v) {
  return Math.round(v * 1000) / 1000;
}
export function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}
