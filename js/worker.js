/**
 * The match worker.
 *
 * Everything slow lives here: Pyodide, the bots, the simulation. The page stays
 * responsive, and a bot that hangs can be killed from the outside, because the
 * main thread owns this worker's lifetime.
 *
 * Message in:  {type:'init'} | {type:'run', config} | {type:'abort'}
 * Message out: {type:'status'|'ready'|'progress'|'call'|'match'|'error', ...}
 */

import { Match, CONSTANTS } from './sim.js';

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

async function boot() {
  if (pyodide) return;
  if (booting) return booting;
  booting = (async () => {
    post({ type: 'status', text: 'loading Python runtime…' });
    const { loadPyodide } = await import(`${PYODIDE_BASE}pyodide.mjs`);
    pyodide = await loadPyodide({ indexURL: PYODIDE_BASE });

    const base = new URL('../arena/', import.meta.url);
    const [battleSrc, runnerSrc] = await Promise.all([
      fetch(new URL('battle.py', base)).then((r) => {
        if (!r.ok) throw new Error(`battle.py: HTTP ${r.status}`);
        return r.text();
      }),
      fetch(new URL('runner.py', base)).then((r) => {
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

/** Load one bot's source into the runtime, or report why it will not load. */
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

function controllerFor(botId) {
  return {
    tick(state) {
      post({ type: 'call', tick: state.tick, bot: botId });
      const out = RUNNER.tick_json(botId, JSON.stringify(state));
      return JSON.parse(out);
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
    await boot();

    const failures = [];
    for (const bot of config.bots) {
      const failure = loadBot(bot);
      if (failure) failures.push(failure);
    }
    const usable = config.bots.filter((b) => !failures.some((f) => f.id === b.id));
    if (usable.length < 1) {
      post({ type: 'error', message: 'no bot loaded cleanly', failures });
      return;
    }

    RUNNER.reset(config.seed);

    const match = new Match({
      seed: config.seed,
      mapId: config.mapId,
      tickBudgetMs: config.tickBudgetMs,
      bots: usable.map((bot) => ({
        id: bot.id,
        name: bot.name,
        color: bot.color,
        controller: controllerFor(bot.id),
      })),
      preBan: config.preBan || [],
    });

    // setup() runs once per bot, with the opening state
    const opening = match.stateFor(match.tanks[0].id);
    const setupFailures = [];
    for (const bot of usable) {
      try {
        RUNNER.start_bot(bot.id, JSON.stringify(opening));
      } catch (err) {
        setupFailures.push({ id: bot.id, name: bot.name, message: shortPythonError(err) });
      }
    }
    for (const failure of setupFailures) {
      const tank = match.tanks.find((t) => t.id === failure.id);
      if (tank) match.disqualify(tank.id, failure.message);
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
      const lines = RUNNER.take_output(bot.id);
      if (lines && lines.length) logs[bot.name] = lines.slice(-8);
    }

    const elapsed = Date.now() - started;
    post({
      type: 'match',
      frames: config.headless ? null : match.frames,
      result: { ...match.result, logs, failures: failures.concat(setupFailures), computeMs: elapsed },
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
