/**
 * The lobby over real HTTP, with two clients, ending in a real match.
 *
 * This starts the dev server, has two "browsers" create and join a game, ready
 * up, start it, and then runs the match twice from the roster both of them got
 * back. Both runs must agree, because that is the promise the whole design
 * rests on: the server never simulates anything, every client does, and a
 * deterministic engine makes those two simulations the same match.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Match } from '../js/sim.js';
import { createWasmBot } from '../js/wasm-runtime.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const PORT = 18900 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
let server = null;

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/lobby?action=health`);
      if (response.ok) return await response.json();
    } catch (_) { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the dev server never answered');
}

async function call(method, path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  return { status: response.status, body: payload };
}

const post = (body) => call('POST', '/api/lobby', body);

before(async () => {
  server = spawn(process.execPath, ['server/dev.mjs', String(PORT)], { stdio: 'pipe' });
  server.stderr.on('data', (chunk) => process.stderr.write(chunk));
  const health = await waitForServer();
  assert.equal(health.ok, true);
  assert.equal(health.store, 'memory', 'the dev server uses the in-memory store');
});

after(() => {
  if (server) server.kill();
});

test('two clients play a whole game through the lobby', async () => {
  const sniperSource = await readFile(`${here}../bots/cpp/sniper.cpp`, 'utf8');
  const sniperWasm = (await readFile(`${here}../bots/cpp/sniper.wasm`)).toString('base64');

  // --- player one creates the game
  const created = await post({ action: 'create', name: 'Sam' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const { code, playerId, token } = created.body;
  assert.match(code, /^[A-Z0-9]{6}$/);
  assert.equal(created.body.lobby.players.length, 1);
  assert.equal(created.body.lobby.players[0].leader, true);

  // --- player two joins with the code
  const joined = await post({ action: 'join', code, name: 'Ada' });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  const ada = { playerId: joined.body.playerId, token: joined.body.token };
  assert.equal(joined.body.lobby.players.length, 2);
  assert.equal(joined.body.lobby.players[1].leader, false);

  // --- a wrong code is a clear 404
  const missing = await post({ action: 'join', code: 'ZZZZZZ', name: 'Nobody' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'not_found');

  // --- both write their bot (a compiled C++ bot, the hardest path)
  const saveA = await post({
    action: 'save', code, playerId, token, lang: 'cpp', source: sniperSource, wasm: sniperWasm,
  });
  assert.equal(saveA.status, 200, JSON.stringify(saveA.body));
  const saveB = await post({
    action: 'save', code, ...ada, lang: 'cpp', source: sniperSource, wasm: sniperWasm,
  });
  assert.equal(saveB.status, 200, JSON.stringify(saveB.body));

  // --- polling with the current version is cheap and says so
  const unchanged = await call('GET', `/api/lobby?code=${code}&player=${playerId}&since=${saveB.body.version}`);
  assert.equal(unchanged.body.unchanged, true);

  // --- the leader cannot start while someone is still writing
  const early = await post({ action: 'start', code, playerId, token });
  assert.equal(early.status, 409);
  assert.match(early.body.error, /still waiting on Sam, Ada/);

  // --- both ready up
  assert.equal((await post({ action: 'ready', code, playerId, token, ready: true })).status, 200);
  assert.equal((await post({ action: 'ready', code, ...ada, ready: true })).status, 200);

  // --- only the leader can start
  const notLeader = await post({ action: 'start', code, ...ada });
  assert.equal(notLeader.status, 403);

  const started = await post({ action: 'start', code, playerId, token });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.lobby.status, 'running');
  const { match } = started.body.lobby;
  assert.ok(match.seed > 0);
  assert.equal(match.roster.length, 2);
  assert.equal(match.tickBudgetMs, 25);

  // --- what the other client sees is the same fight
  const asAda = await call('GET', `/api/lobby?code=${code}&player=${ada.playerId}`);
  assert.equal(asAda.body.lobby.match.seed, match.seed);
  assert.deepEqual(asAda.body.lobby.match.roster, match.roster);

  // --- two independent clients run it
  const runAsClient = async () => {
    const controllers = [];
    for (const entry of match.roster) {
      const bytes = Buffer.from(entry.wasm, 'base64');
      controllers.push(await createWasmBot(bytes, { name: entry.name, seed: match.seed * 31 + entry.seat }));
    }
    const sim = new Match({
      seed: match.seed,
      mapId: match.mapId,
      tickBudgetMs: match.tickBudgetMs,
      bots: match.roster.map((entry, index) => ({
        id: entry.seat, name: entry.name, color: entry.color, controller: controllers[index],
      })),
    });
    const result = sim.run();
    return { hash: sim.hash(), winner: result.winnerId, ticks: result.ticks, standings: result.standings };
  };

  const clientA = await runAsClient();
  const clientB = await runAsClient();
  assert.equal(clientA.hash, clientB.hash, 'the same roster and seed must produce the same match');
  assert.equal(clientA.winner, clientB.winner);
  assert.equal(clientA.ticks, clientB.ticks);
  assert.equal(clientA.standings.length, 2);

  // --- back to the lobby, then player two leaves
  const reset = await post({ action: 'reset', code, ...ada });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.lobby.status, 'lobby');

  const left = await post({ action: 'leave', code, ...ada });
  assert.equal(left.status, 200);
  assert.equal(left.body.lobby.players.length, 1);

  const last = await post({ action: 'leave', code, playerId, token });
  assert.equal(last.body.closed, true, 'the last player out closes the game');

  const gone = await call('GET', `/api/lobby?code=${code}`);
  assert.equal(gone.status, 404);
});

test('a lobby that does not exist says so instead of inventing one', async () => {
  const response = await call('GET', '/api/lobby?code=NOPE01');
  assert.equal(response.status, 404);
  assert.equal(response.body.code, 'not_found');
});

test('a request with a bad body is refused cleanly', async () => {
  const response = await fetch(`${BASE}/api/lobby`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(response.status, 400);
});

test('the static site is served next to the function', async () => {
  const page = await fetch(`${BASE}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /js\/app\.js/);
  const module = await fetch(`${BASE}/shared/lobby.js`);
  assert.equal(module.status, 200);
  assert.match(await module.text(), /export function applyAction/);
});
