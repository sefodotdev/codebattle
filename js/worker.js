/**
 * The match worker.
 *
 * Everything slow lives here: Pyodide, the bots, the simulation. The page stays
 * responsive, and a bot that hangs can be killed from the outside, because the
 * main thread owns this worker's lifetime.
 *
 * Both languages sit behind the same seam: a controller is any object with a
 * `tick(state)` method that returns five numbers. Python goes through
 * arena/runner.py inside Pyodide; C++ goes through a WASI host. The engine
 * cannot tell them apart.
 *
 * Message in:  {type:'init'} | {type:'run', config} | {type:'abort'}
 * Message out: {type:'status'|'ready'|'progress'|'call'|'match'|'error', ...}
 */

import { Match, CONSTANTS } from './sim.js';
import { createWasmBot } from './wasm-runtime.js';

const PYODIDE_VERSION = '0.29.0';
const PYODIDE_BASE = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

let pyodide = null;
let RUNNER = null;
let booting = null;
let aborted = false;
let busy = false;

const post = (message) => self.postMessage(message);

function shortPythonError(err) {
  const text = String((err && err.message) || err);
  const lines = text.trim().split('\n').filter(Boolean);
  const last = lines[lines.length - 1] || text;
  return last.replace(/^[\w.]*BotError:\s*/, '');
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function boot() {
  // RUNNER, not pyodide: between loading Pyodide and finishing the setup below
  // there is a window where pyodide exists but the runner does not, and a match
  // that arrives in that window has to wait for the runner.
  if (RUNNER) return;
  if (booting) return booting;
  booting = (async () => {
    post({ type: 'status', text: 'loading Python runtime…' });
    const { loadPyodide } = await import(`${PYODIDE_BASE}pyodide.mjs`);
    pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });

    const base = new URL('../arena/', import.meta.url);
    const [battleSrc, runnerSrc] = await Promise.all([
      fetch(new URL('battle.py', base), { cache: 'no-cache' }).then((r) => {
        if (!r.ok) throw new Error(`battle.py: HTTP ${r.status}`);
        return r.text();
      }),
      fetch(new URL('runner.py', base), { cache: 'no-cache' }).then((r) => {
        if (!r.ok) throw new Error(`runner.py: HTTP ${r.status}`);
        return r.text();
      }),
    ]);

    pyodide.FS.writeFile('/home/pyodide/battle.py', battleSrc);
    pyodide.FS.writeFile('/home/pyodide/runner.py', runnerSrc);
    pyodide.globals.set('CONSTANTS_JSON', JSON.stringify(CONSTANTS));
    pyodide.runPython(`
import json, sys
sys.path.insert(0, '/home/pyodide')
import battle, runner
runner.configure(json.loads(CONSTANTS_JSON))
RUNNER = runner.Runner()
`);
    RUNNER = pyodide.globals.get('RUNNER');
    post({ type: 'status', text: `Python ${pyodide.runPython('sys.version.split()[0]')} ready` });
  })();
  return booting;
}

/** Load one Python bot's source into the runtime, or report why it will not load. */
function loadBot(bot) {
  try {
    RUNNER.add_bot(bot.id, bot.name, bot.source);
    return null;
  } catch (err) {
    try {
      RUNNER.remove(bot.id);
    } catch (_) { /* nothing to remove */ }
    return { id: bot.id, name: bot.name, message: shortPythonError(err) };
  }
}

/** One controller shape for both languages. */
function pythonController(botId) {
  return {
    tick(state) {
      post({ type: 'call', tick: state.tick, bot: botId });
      return JSON.parse(RUNNER.tick_json(botId, JSON.stringify(state)));
    },
  };
}

function wasmController(runtime, botId) {
  return {
    tick(state) {
      post({ type: 'call', tick: state.tick, bot: botId });
      return runtime.tick(state);
    },
  };
}

async function runMatch(config) {
  if (busy) {
    post({ type: 'error', message: 'a match is already running' });
    return;
  }
  busy = true;
  aborted = false;
  const started = Date.now();
  try {
    const failures = [];
    const controllers = new Map();
    const runtimes = new Map();
    const needsPython = config.bots.some((bot) => bot.lang !== 'cpp');

    if (needsPython) await boot();

    for (const bot of config.bots) {
      if (bot.lang === 'cpp') {
        try {
          if (!bot.wasm) throw new Error('this C++ bot has not been compiled yet');
          const runtime = await createWasmBot(base64ToBytes(bot.wasm), {
            name: bot.name,
            seed: config.seed * 31 + bot.id,
          });
          runtimes.set(bot.id, runtime);
          controllers.set(bot.id, wasmController(runtime, bot.id));
        } catch (err) {
          failures.push({ id: bot.id, name: bot.name, message: err.message });
        }
      } else {
        const failure = loadBot(bot);
        if (failure) failures.push(failure);
        else controllers.set(bot.id, pythonController(bot.id));
      }
    }

    const usable = config.bots.filter((bot) => controllers.has(bot.id));
    if (!usable.length) {
      const detail = failures.map((f) => `${f.name}: ${f.message}`).join('; ');
      post({ type: 'error', message: `no bot loaded cleanly${detail ? ` (${detail})` : ''}`, failures });
      return;
    }

    if (needsPython) RUNNER.reset(config.seed);

    const match = new Match({
      seed: config.seed,
      mapId: config.mapId,
      tickBudgetMs: config.tickBudgetMs,
      bots: usable.map((bot) => ({
        id: bot.id,
        name: bot.name,
        color: bot.color,
        controller: controllers.get(bot.id),
      })),
      preBan: config.preBan || [],
    });

    // setup() runs once per Python bot, with the opening state
    const opening = match.stateFor(match.tanks[0].id);
    if (needsPython) {
      const setupFailures = [];
      for (const bot of usable) {
        if (bot.lang === 'cpp') continue;
        try {
          RUNNER.start_bot(bot.id, JSON.stringify(opening));
        } catch (err) {
          setupFailures.push({ id: bot.id, name: bot.name, message: shortPythonError(err) });
        }
      }
      for (const failure of setupFailures) {
        match.disqualify(failure.id, failure.message);
        failures.push(failure);
      }
    }

    // step in chunks, so the page can draw a progress bar and cancel cleanly
    while (!match.over) {
      for (let i = 0; i < 20 && !match.over; i++) match.step();
      post({ type: 'progress', tick: match.tick, total: match.maxTicks });
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (aborted) {
        post({ type: 'error', message: 'match cancelled' });
        return;
      }
    }

    const logs = {};
    for (const bot of usable) {
      const lines = bot.lang === 'cpp'
        ? runtimes.get(bot.id).takeLog()
        : RUNNER.take_output(bot.id);
      if (lines && lines.length) logs[bot.name] = lines.slice(-8);
    }

    post({
      type: 'match',
      frames: config.headless ? null : match.frames,
      result: {
        ...match.result,
        logs,
        failures,
        computeMs: Date.now() - started,
      },
    });
  } catch (err) {
    post({ type: 'error', message: shortPythonError(err) || String(err) });
  } finally {
    busy = false;
  }
}

self.onmessage = async (event) => {
  const message = event.data || {};
  if (message.type === 'init') {
    try {
      await boot();
      post({ type: 'ready' });
    } catch (err) {
      post({ type: 'error', message: `could not start Python: ${shortPythonError(err)}` });
    }
  } else if (message.type === 'run') {
    await runMatch(message.config);
  } else if (message.type === 'abort') {
    aborted = true;
  }
};
