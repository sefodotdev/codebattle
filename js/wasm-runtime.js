/**
 * The C++ side of the arena.
 *
 * A compiled bot is a wasm32-wasip1 module that exports:
 *   arena_state_ptr()  -> pointer to the ArenaState the engine fills
 *   arena_state_size() -> sizeof(ArenaState), checked against this encoder
 *   arena_action()     -> pointer to the five floats it answers with
 *   bot_tick(state)    -> called once per tick, returns the action pointer
 *   bot_init()         -> optional, called once before the match
 *
 * The struct layout below is the one in bots/cpp/bot.h. If the two ever drift,
 * arena_state_size() stops the match with a clear message instead of producing
 * a silent pile of nonsense.
 */

import { createWasi } from './wasi.js';

const MAX_TANKS = 8;
const MAX_BULLETS = 64;
const MAX_WALLS = 8;

const OFFSETS = {
  tick: 0,
  time: 4,
  me: 8,
  zoneHw: 12,
  zoneHh: 16,
  arenaHw: 20,
  arenaHh: 24,
  wallCount: 28,
  walls: 32,
  tankCount: 32 + MAX_WALLS * 16,
  tanks: 32 + MAX_WALLS * 16 + 4,
  bulletCount: 32 + MAX_WALLS * 16 + 4 + MAX_TANKS * 40,
  bullets: 32 + MAX_WALLS * 16 + 4 + MAX_TANKS * 40 + 4,
};
OFFSETS.total = OFFSETS.bullets + MAX_BULLETS * 20;

export const STATE_SIZE = OFFSETS.total;

/** Pack a state object into the fixed binary struct bot.h expects. */
export function encodeState(state, buffer) {
  const dv = new DataView(buffer);
  dv.setInt32(OFFSETS.tick, state.tick | 0, true);
  dv.setFloat32(OFFSETS.time, state.time, true);
  dv.setInt32(OFFSETS.me, state.meIndex | 0, true);
  dv.setFloat32(OFFSETS.zoneHw, state.zone[0], true);
  dv.setFloat32(OFFSETS.zoneHh, state.zone[1], true);
  dv.setFloat32(OFFSETS.arenaHw, state.arena[0], true);
  dv.setFloat32(OFFSETS.arenaHh, state.arena[1], true);

  const wallCount = Math.min(state.walls.length, MAX_WALLS);
  dv.setInt32(OFFSETS.wallCount, wallCount, true);
  for (let i = 0; i < wallCount; i += 1) {
    const wall = state.walls[i];
    const base = OFFSETS.walls + i * 16;
    dv.setFloat32(base, wall[0], true);
    dv.setFloat32(base + 4, wall[1], true);
    dv.setFloat32(base + 8, wall[2], true);
    dv.setFloat32(base + 12, wall[3], true);
  }

  const tankCount = Math.min(state.tanks.length, MAX_TANKS);
  dv.setInt32(OFFSETS.tankCount, tankCount, true);
  for (let i = 0; i < tankCount; i += 1) {
    const tank = state.tanks[i];
    const base = OFFSETS.tanks + i * 40;
    for (let j = 0; j < 10; j += 1) {
      dv.setFloat32(base + j * 4, tank[j], true);
    }
  }

  const bulletCount = Math.min(state.bullets.length, MAX_BULLETS);
  dv.setInt32(OFFSETS.bulletCount, bulletCount, true);
  for (let i = 0; i < bulletCount; i += 1) {
    const bullet = state.bullets[i];
    const base = OFFSETS.bullets + i * 20;
    for (let j = 0; j < 5; j += 1) {
      dv.setFloat32(base + j * 4, bullet[j], true);
    }
  }
}

export class WasmBotError extends Error {}

/**
 * Load a compiled bot. Returns { tick(state), takeLog() } - the same shape the
 * Python runner exposes, which is the whole point of the seam.
 */
export async function createWasmBot(bytes, options = {}) {
  const { name = 'C++ bot', seed = 1 } = options;
  const logLines = [];
  const wasi = createWasi({
    seed,
    onStderr: (text) => {
      for (const line of text.split('\n')) {
        if (line.trim()) logLines.push(line.slice(0, 300));
      }
      if (logLines.length > 40) logLines.splice(0, logLines.length - 40);
    },
  });

  let instance;
  try {
    ({ instance } = await WebAssembly.instantiate(bytes, wasi.imports));
  } catch (error) {
    throw new WasmBotError(`could not load the module: ${error.message}`);
  }
  wasi.attach(instance);

  const exports = instance.exports;
  if (typeof exports.bot_tick !== 'function') {
    throw new WasmBotError('this module does not export bot_tick');
  }
  if (typeof exports.arena_state_ptr !== 'function') {
    throw new WasmBotError('this module does not export arena_state_ptr - did you include bots/cpp/bot.h?');
  }
  const reported = typeof exports.arena_state_size === 'function' ? exports.arena_state_size() : 0;
  if (reported !== OFFSETS.total) {
    throw new WasmBotError(
      `this module was built against a ${reported}-byte ArenaState, the arena sends ${OFFSETS.total} bytes. Rebuild with the bot.h from this repo.`,
    );
  }

  if (typeof exports.__wasm_call_ctors === 'function') exports.__wasm_call_ctors();
  if (typeof exports.bot_init === 'function') exports.bot_init();

  const statePtr = exports.arena_state_ptr();
  const buffer = new ArrayBuffer(OFFSETS.total);
  const bytesView = new Uint8Array(buffer);
  const actionBuffer = new Float32Array(5);

  return {
    name,
    kind: 'cpp',
    tick(state) {
      encodeState(state, buffer);
      // memory can grow between ticks, so take a fresh view every time
      new Uint8Array(exports.memory.buffer, statePtr, OFFSETS.total).set(bytesView);

      // Clear last tick's action first. An imperative bot (bot_tick calls
      // s->fire() and friends) only sets what it wants this tick, so anything
      // left over would otherwise stick forever.
      const bufferPtr = typeof exports.arena_action === 'function' ? exports.arena_action() : 0;
      if (bufferPtr) new Float32Array(exports.memory.buffer, bufferPtr, 5).fill(0);

      // A bot may return the action pointer (the old style) or nothing (the
      // plain style, where the helpers above already filled the buffer).
      const returned = exports.bot_tick(statePtr);
      const actionPtr = returned || bufferPtr;
      if (!actionPtr) throw new WasmBotError('bot_tick returned no action pointer');
      actionBuffer.set(new Float32Array(exports.memory.buffer, actionPtr, 5));
      return [actionBuffer[0], actionBuffer[1], actionBuffer[2], actionBuffer[3], actionBuffer[4]];
    },
    takeLog() {
      const lines = logLines.slice();
      logLines.length = 0;
      return lines;
    },
  };
}

/** Compile C++ to wasm in the browser, loading the toolchain on first use. */
const CLANG_VERSION = '22.0.0-git20695-13';
const CLANG_CDNS = [
  `https://cdn.jsdelivr.net/npm/@yowasp/clang@${CLANG_VERSION}/gen/bundle.js`,
  `https://unpkg.com/@yowasp/clang@${CLANG_VERSION}/gen/bundle.js`,
];

let clangPromise = null;

export function loadCompiler(onStatus = () => {}) {
  if (clangPromise) return clangPromise;
  clangPromise = (async () => {
    let lastError = null;
    for (const url of CLANG_CDNS) {
      try {
        onStatus('downloading the C++ toolchain (about 100 MB, once)…');
        const module = await import(/* @vite-ignore */ url);
        if (typeof module.runClang !== 'function') throw new Error('the toolchain loaded without runClang');
        return module.runClang;
      } catch (error) {
        lastError = error;
      }
    }
    clangPromise = null;
    throw new Error(`could not load the C++ toolchain: ${lastError && lastError.message}`);
  })();
  return clangPromise;
}

let headerPromise = null;

/** bot.h has to be in the compiler's virtual filesystem: every bot includes it. */
function loadHeader() {
  if (headerPromise) return headerPromise;
  headerPromise = fetch(new URL('../bots/cpp/bot.h', import.meta.url), { cache: 'no-cache' })
    .then((response) => {
      if (!response.ok) throw new Error(`could not load bots/cpp/bot.h (HTTP ${response.status})`);
      return response.text();
    })
    .catch((error) => {
      headerPromise = null;
      throw error;
    });
  return headerPromise;
}

/**
 * Compile a bot source to a wasm module.
 * @returns {Promise<Uint8Array>}
 */
export async function compileCpp(source, onStatus = () => {}) {
  const [runClang, header] = await Promise.all([loadCompiler(onStatus), loadHeader()]);
  onStatus('compiling…');
  const started = Date.now();
  const decoder = new TextDecoder();
  let stderr = '';
  let output;
  try {
    output = await runClang(
      ['clang++', '--target=wasm32-wasip1', '-O2', '-std=c++17', 'bot.cpp', '-o', 'bot.wasm'],
      { 'bot.cpp': source, 'bot.h': header },
      {
        stderr: (bytes) => {
          if (bytes) stderr += decoder.decode(bytes);
        },
      },
    );
  } catch (error) {
    const detail = stderr
      .trim()
      .split('\n')
      .filter(Boolean)
      .slice(-6)
      .join('\n');
    throw new Error(`compilation failed${detail ? `:\n${detail}` : `: ${error && error.message}`}`);
  }
  if (!output || !output['bot.wasm']) {
    const detail = stderr.trim().split('\n').filter(Boolean).slice(-6).join('\n');
    throw new Error(`the compiler produced no bot.wasm${detail ? `:\n${detail}` : ''}`);
  }
  const wasm = output['bot.wasm'];
  onStatus(`compiled in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return wasm;
}
