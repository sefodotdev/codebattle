import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Match, normalizeAngle } from '../js/sim.js';
import { createWasmBot, encodeState, STATE_SIZE } from '../js/wasm-runtime.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const wasmPath = `${here}../bots/cpp/sniper.wasm`;

async function loadSniper(seed = 1) {
  const bytes = await readFile(wasmPath);
  return createWasmBot(bytes, { name: 'Sniper', seed });
}

/** A plain chase-and-shoot bot, the same one the engine tests use. */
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
      const mx = Math.cos(me[3]);
      const my = Math.sin(me[3]);
      const fire = Math.abs(want) < 0.12 && me[7] <= 0 ? 1 : 0;
      return [mx, my, turn, fire, 0];
    },
  };
}

test('the state struct is the size bot.h expects', () => {
  // 9 header words + 8 walls + 8 tanks + 64 bullets, all 4 bytes
  assert.equal(STATE_SIZE, 1768);
  const buffer = new ArrayBuffer(STATE_SIZE);
  const state = {
    tick: 7,
    time: 0.5,
    me: 2,
    meIndex: 0,
    zone: [500, 350],
    arena: [500, 350],
    walls: [[1, 2, 3, 4]],
    tanks: [[1, 10, 20, 0.5, 90, 100, 80, 0.1, 1, 0]],
    bullets: [[5, 6, 7, 8, 1]],
  };
  encodeState(state, buffer);
  const dv = new DataView(buffer);
  assert.equal(dv.getInt32(0, true), 7);
  assert.equal(Math.round(dv.getFloat32(4, true) * 100), 50);
  assert.equal(dv.getInt32(8, true), 0);
  assert.equal(dv.getInt32(28, true), 1, 'one wall');
  assert.equal(dv.getFloat32(32, true), 1);
  assert.equal(dv.getInt32(160, true), 1, 'one tank');
  assert.equal(dv.getFloat32(164, true), 1);
  assert.equal(dv.getInt32(484, true), 1, 'one bullet');
  assert.equal(dv.getFloat32(488, true), 5);
});

test('a compiled C++ bot loads and answers with five numbers', async () => {
  const sniper = await loadSniper(3);
  const state = {
    tick: 1,
    time: 0.03,
    me: 1,
    meIndex: 0,
    zone: [500, 350],
    arena: [500, 350],
    walls: [],
    tanks: [
      [1, -200, 0, 0, 100, 100, 100, 0, 1, 0],
      [2, 100, 0, Math.PI, 100, 100, 100, 0, 1, 0],
    ],
    bullets: [],
  };
  const action = sniper.tick(state);
  assert.equal(action.length, 5);
  for (const value of action) assert.ok(Number.isFinite(value));
  assert.ok(action[3] === 1, 'with a clear shot at 300 units it should fire');
});

test('a C++ bot plays a whole match against a JS bot', async () => {
  const sniper = await loadSniper(11);
  const match = new Match({
    seed: 11,
    bots: [
      { id: 1, name: 'Sniper', color: '#5eead4', controller: sniper },
      { id: 2, name: 'Hunter', color: '#f472b6', controller: hunter() },
    ],
  });
  const result = match.run();
  assert.ok(match.over);
  assert.ok(result.ticks > 30);
  const cpp = result.standings.find((row) => row.name === 'Sniper');
  assert.ok(cpp, 'the C++ bot is in the standings');
  assert.ok(cpp.shots > 0, 'the C++ bot fired');
  assert.ok(result.winnerId !== undefined);
});

test('a C++ bot is deterministic across runs', async () => {
  const run = async () => {
    const sniper = await loadSniper(5);
    const match = new Match({
      seed: 5,
      bots: [
        { id: 1, name: 'Sniper', color: '#5eead4', controller: sniper },
        { id: 2, name: 'Hunter', color: '#f472b6', controller: hunter() },
        { id: 3, name: 'Hunter2', color: '#fbbf24', controller: hunter() },
      ],
    });
    match.run();
    return { hash: match.hash(), winner: match.result.winnerId };
  };
  const first = await run();
  const second = await run();
  assert.equal(first.hash, second.hash);
  assert.equal(first.winner, second.winner);
});

test('a module without bot_tick is refused with a readable message', async () => {
  // (module (memory 1)) - a valid wasm module with no exports at all
  const empty = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  await assert.rejects(() => createWasmBot(empty), /bot_tick/);
});
