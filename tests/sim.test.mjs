import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Match, DT, TANK_HP, BULLET_DAMAGE, TANK_RADIUS, MAX_TICKS,
  SHRINK_START, ZONE_DAMAGE, normalizeAngle,
} from '../js/sim.js';

const idle = () => ({ tick: () => [0, 0, 0, 0, 0] });

function bots(n, make = idle, startId = 1) {
  return Array.from({ length: n }, (_, i) => ({
    id: startId + i,
    name: `B${startId + i}`,
    color: '#fff',
    controller: make(i),
  }));
}

/** One bot with an explicit id, so tests can build a pair. */
function one(id, controller) {
  return { id, name: `B${id}`, color: '#fff', controller };
}

function angleTo(a, b) {
  return normalizeAngle(Math.atan2(b.y - a.y, b.x - a.x) - a.heading);
}

/** A plain chase-and-shoot bot used for end-to-end runs. */
function hunter() {
  return {
    tick(s) {
      const me = s.tanks.find((t) => t[0] === s.me);
      if (!me) return [0, 0, 0, 0, 0];
      let best = null;
      let bestD = Infinity;
      for (const t of s.tanks) {
        if (t[0] === s.me || !t[8]) continue;
        const d = Math.hypot(t[1] - me[1], t[2] - me[2]);
        if (d < bestD) { bestD = d; best = t; }
      }
      if (!best) return [0, 0, 0, 0, 0];
      const want = normalizeAngle(Math.atan2(best[2] - me[2], best[1] - me[1]) - me[3]);
      const turn = Math.max(-1, Math.min(1, want / 0.2));
      const dist = bestD;
      const mx = dist > 200 ? Math.cos(me[3]) : Math.cos(me[3]) * -0.6;
      const my = dist > 200 ? Math.sin(me[3]) : Math.sin(me[3]) * -0.6;
      const fire = Math.abs(want) < 0.12 && me[7] <= 0 ? 1 : 0;
      return [mx, my, turn, fire, 0];
    },
  };
}

test('a match always produces a winner or a draw', () => {
  const m = new Match({ seed: 7, bots: bots(4, hunter) });
  const result = m.run();
  assert.equal(m.over, true);
  assert.ok(result.ticks > 0);
  assert.ok(result.ticks <= MAX_TICKS);
  assert.ok(result.reason.length > 0);
  assert.equal(result.standings.length, 4);
  assert.equal(m.frames.length, result.ticks + 1);
  assert.ok(result.winnerId === null || result.standings.some((s) => s.id === result.winnerId));
});

test('same seed and same bots give byte-identical matches', () => {
  const a = new Match({ seed: 12345, bots: bots(4, hunter) });
  const b = new Match({ seed: 12345, bots: bots(4, hunter) });
  const ra = a.run();
  const rb = b.run();
  assert.equal(a.hash(), b.hash());
  assert.equal(ra.winnerId, rb.winnerId);
  assert.equal(ra.ticks, rb.ticks);
});

test('a different seed changes the match', () => {
  const a = new Match({ seed: 1, bots: bots(4, hunter) });
  const b = new Match({ seed: 2, bots: bots(4, hunter) });
  a.run(); b.run();
  assert.notEqual(a.hash(), b.hash());
});

test('a bullet damages the tank it hits', () => {
  let fired = 0;
  const shooter = { tick: () => { fired += 1; return [0, 0, 0, fired === 1 ? 1 : 0, 0]; } };
  const m = new Match({ seed: 3, bots: [one(1, shooter), one(2, idle())] });
  m.tanks[0].x = -120; m.tanks[0].y = 0; m.tanks[0].heading = 0;
  m.tanks[1].x = 40; m.tanks[1].y = 0; m.tanks[1].heading = Math.PI;
  const hpBefore = m.tanks[1].hp;
  for (let i = 0; i < 30 && m.tanks[1].hp === hpBefore; i++) m.step();
  assert.ok(m.tanks[1].hp < hpBefore, 'target should have lost hp');
  assert.equal(m.tanks[1].hp, hpBefore - BULLET_DAMAGE);
  assert.equal(m.tanks[0].hits, 1);
  assert.ok(m.tanks[0].damage > 0);
});

test('a shield cuts incoming damage', () => {
  const m = new Match({ seed: 3, bots: [one(1, { tick: () => [0, 0, 0, 1, 0] }), one(2, { tick: () => [0, 0, 0, 0, 1] })] });
  m.tanks[0].x = -120; m.tanks[0].y = 0; m.tanks[0].heading = 0;
  m.tanks[1].x = 40; m.tanks[1].y = 0; m.tanks[1].heading = Math.PI;
  const hpBefore = m.tanks[1].hp;
  for (let i = 0; i < 30 && m.tanks[1].hp === hpBefore; i++) m.step();
  const lost = hpBefore - m.tanks[1].hp;
  assert.ok(lost > 0 && lost < BULLET_DAMAGE, `shield should soften the hit, lost ${lost}`);
  assert.ok(m.tanks[1].shield, 'target should be shielding');
});

test('walls stop bullets', () => {
  const m = new Match({ seed: 3, bots: [one(1, { tick: () => [0, 0, 0, 1, 0] }), one(2, idle())] });
  m.map = { id: 'test', name: 'test', walls: [{ x: -40, y: -60, w: 40, h: 120 }] };
  m.tanks[0].x = -120; m.tanks[0].y = 0; m.tanks[0].heading = 0;
  m.tanks[1].x = 60; m.tanks[1].y = 0;
  const hpBefore = m.tanks[1].hp;
  for (let i = 0; i < 40; i++) m.step();
  assert.equal(m.tanks[1].hp, hpBefore, 'the wall should eat the bullet');
  assert.equal(m.bullets.length, 0);
});

test('destroying a tank eliminates it and credits the kill', () => {
  const m = new Match({ seed: 5, bots: [one(1, { tick: () => [0, 0, 0, 1, 0] }), one(2, idle())] });
  m.tanks[0].x = -120; m.tanks[0].y = 0; m.tanks[0].heading = 0;
  m.tanks[1].x = 40; m.tanks[1].y = 0; m.tanks[1].hp = 8;
  for (let i = 0; i < 60 && m.tanks[1].alive; i++) m.step();
  assert.equal(m.tanks[1].alive, false);
  assert.equal(m.tanks[1].status, 'destroyed');
  assert.equal(m.tanks[0].kills, 1);
  assert.equal(m.over, true);
  assert.equal(m.result.winnerId, m.tanks[0].id);
});

test('a tank that throws twice is disqualified', () => {
  let calls = 0;
  const thrower = { tick: () => { calls += 1; throw new Error('boom'); } };
  const m = new Match({ seed: 9, bots: [one(1, thrower), one(2, idle())] });
  m.step();
  assert.equal(m.tanks[0].strikes, 1);
  assert.equal(m.tanks[0].alive, true, 'one strike is a warning, not a death');
  m.step();
  assert.equal(m.tanks[0].alive, false);
  assert.equal(m.tanks[0].status, 'disqualified');
  assert.ok(calls >= 2);
});

test('a bot that blows its tick budget gets two strikes then a DQ', () => {
  const slow = {
    tick: () => {
      const end = Date.now() + 30;
      while (Date.now() < end) { /* burn the budget */ }
      return [0, 0, 0, 0, 0];
    },
  };
  const m = new Match({ seed: 11, tickBudgetMs: 2, bots: [one(1, slow), one(2, idle())] });
  m.step();
  assert.equal(m.tanks[0].strikes, 1);
  m.step();
  assert.equal(m.tanks[0].alive, false);
  assert.equal(m.tanks[0].status, 'disqualified');
  assert.match(m.tanks[0].note, /budget/);
});

test('nonsense actions are clamped, not fatal', () => {
  const evil = { tick: () => [NaN, Infinity, -1e9, 1, 1] };
  const m = new Match({ seed: 13, bots: [one(1, evil), one(2, idle())] });
  for (let i = 0; i < 100; i++) m.step();
  const t = m.tanks[0];
  assert.ok(Number.isFinite(t.x) && Number.isFinite(t.y) && Number.isFinite(t.heading));
  assert.ok(Math.abs(t.x) <= 500 && Math.abs(t.y) <= 350);
});

test('a tank cannot drive through a wall or leave the arena', () => {
  const pusher = { tick: () => [1, 0, 0, 0, 0] };
  const m = new Match({ seed: 17, bots: [one(1, pusher), one(2, idle())] });
  m.tanks[0].x = 0; m.tanks[0].y = 0; m.tanks[0].heading = 0;
  for (let i = 0; i < 400; i++) m.step();
  assert.ok(m.tanks[0].x <= 500 - TANK_RADIUS + 0.01, `tank escaped to x=${m.tanks[0].x}`);
});

test('the safe zone closes and hurts whoever is outside it', () => {
  const m = new Match({ seed: 19, bots: bots(2, idle) });
  const ticks = Math.round((SHRINK_START + 20) / DT);
  for (let i = 0; i < ticks; i++) m.step();
  assert.ok(m.zone.hw < 500, 'zone should have shrunk');
  const outside = m.tanks.find((t) => Math.abs(t.x) > m.zone.hw || Math.abs(t.y) > m.zone.hh);
  if (outside) assert.ok(outside.hp < TANK_HP);
});

test('idle bots still end the match on the clock', () => {
  const m = new Match({ seed: 23, bots: bots(3, idle), maxTicks: 120 });
  const r = m.run();
  assert.equal(m.over, true);
  assert.equal(r.ticks, 120);
  assert.equal(r.reason, 'time limit');
  assert.ok(r.winnerId === null || typeof r.winnerId === 'number');
});

test('a pre-banned bot starts the match already out', () => {
  const m = new Match({
    seed: 29,
    bots: bots(2, idle),
    preBan: [{ id: 1, atTick: 0, reason: 'tick budget exceeded' }],
  });
  assert.equal(m.tanks[0].alive, false);
  assert.equal(m.tanks[0].status, 'disqualified');
  assert.equal(m.result.winnerId, 2);
});

test('the winner is the last tank standing', () => {
  const m = new Match({ seed: 31, bots: bots(3, idle) });
  m.tanks[0].hp = 0; m.tanks[0].alive = false; m.tanks[0].status = 'destroyed';
  m.tanks[1].hp = 0; m.tanks[1].alive = false; m.tanks[1].status = 'destroyed';
  m._checkEnd();
  assert.equal(m.result.winnerId, 3);
  assert.equal(m.result.reason, 'last standing');
});

test('a full 8-bot match finishes in reasonable time', () => {
  const m = new Match({ seed: 424242, bots: bots(8, hunter) });
  const started = Date.now();
  const r = m.run();
  const ms = Date.now() - started;
  assert.ok(m.over);
  assert.ok(r.ticks > 30);
  assert.ok(ms < 5000, `headless match took ${ms}ms`);
});
