/**
 * Shared-match link tokens: encodeMatchToken/decodeMatchToken round-trip and
 * validation. The codec is pure ESM (TextEncoder/CompressionStream/btoa), so
 * it runs under node:test directly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeMatchToken, decodeMatchToken } from '../shared/lobby.js';

const match = {
  seed: 424242,
  mapId: 'yard',
  tickBudgetMs: 25,
  roster: [
    { kind: 'player', playerId: 'p1', name: 'Sam', lang: 'python', source: 'def tick(w):\n    pass\n', wasm: '', seat: 1, color: '#5eead4' },
    { kind: 'bot', playerId: null, name: 'Rookie', lang: 'python', source: 'def tick(w):\n    w.fire()\n', wasm: '', seat: 2, color: '#f472b6' },
  ],
};

test('a match token round-trips to the same fight', async () => {
  const token = await encodeMatchToken(match);
  assert.match(token, /^[uz]/);
  const decoded = await decodeMatchToken(token);
  assert.equal(decoded.seed, match.seed);
  assert.equal(decoded.mapId, 'yard');
  assert.equal(decoded.tickBudgetMs, 25);
  assert.equal(decoded.roster.length, 2);
  assert.equal(decoded.roster[0].seat, 1);
  assert.equal(decoded.roster[0].source, match.roster[0].source);
  assert.equal(decoded.bots[1].id, 2);
  assert.equal(decoded.bots[1].lang, 'python');
});

test('tokens are URL-safe', async () => {
  const token = await encodeMatchToken(match);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
});

test('garbage and truncated tokens are rejected', async () => {
  for (const bad of ['', 'x', 'hello world', 'z!!!', 'u@@@', 'q' + 'A'.repeat(20)]) {
    await assert.rejects(() => decodeMatchToken(bad), /not valid|cannot open/);
  }
});

test('a token with a bad payload is rejected', async () => {
  // 'u' + base64url of JSON that is not a match payload
  const junk = 'u' + btoa('{"v":2}').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await assert.rejects(() => decodeMatchToken(junk), /not valid/);
});

test('oversized sources are rejected on decode', async () => {
  const huge = { ...match, roster: [{ ...match.roster[0], source: 'x'.repeat(70000) }] };
  // encode allows building it; decode must refuse the field
  const token = await encodeMatchToken(huge).catch(() => null);
  if (token) await assert.rejects(() => decodeMatchToken(token), /not valid/);
});
