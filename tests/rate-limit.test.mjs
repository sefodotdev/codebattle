/**
 * Per-IP rate limits on lobby create/join, exercised in-process against the
 * handler with the in-memory store (the dev path). Each test uses its own
 * client IP so the shared 'unknown' bucket and other tests stay isolated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/lobby.js';
import { createStore } from '../api/_lib/store.js';

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name.toLowerCase()] = String(value); },
    end(text) { this.body = text ? JSON.parse(text) : null; },
  };
}

function post(body, headers = {}) {
  const res = fakeRes();
  return handler({ method: 'POST', url: '/api/lobby', headers, body }, res).then(() => res);
}

const ip = (n) => ({ 'x-forwarded-for': `10.0.0.${n}` });

test('create is limited to 5 per hour per IP', async () => {
  const headers = ip(1);
  for (let i = 0; i < 5; i += 1) {
    const res = await post({ action: 'create', name: `P${i}` }, headers);
    assert.equal(res.statusCode, 200, `create ${i + 1} should pass`);
  }
  const blocked = await post({ action: 'create', name: 'P5' }, headers);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, 'rate_limited');
  assert.ok(Number(blocked.headers['retry-after']) > 0);
});

test('join is limited to 20 per hour per IP, counting failed attempts', async () => {
  const headers = ip(2);
  for (let i = 0; i < 20; i += 1) {
    const res = await post({ action: 'join', code: 'ZZZZZZ', name: 'Nobody' }, headers);
    assert.equal(res.statusCode, 404, `join ${i + 1} should reach the lobby lookup`);
  }
  const blocked = await post({ action: 'join', code: 'ZZZZZZ', name: 'Nobody' }, headers);
  assert.equal(blocked.statusCode, 429);
});

test('limits are per-IP: a different address is unaffected', async () => {
  const res = await post({ action: 'create', name: 'Other' }, ip(3));
  assert.equal(res.statusCode, 200);
});

test('requests without IP headers share the unknown bucket', async () => {
  for (let i = 0; i < 5; i += 1) {
    const res = await post({ action: 'create', name: `Anon${i}` }, {});
    assert.equal(res.statusCode, 200);
  }
  const blocked = await post({ action: 'create', name: 'Anon5' }, {});
  assert.equal(blocked.statusCode, 429);
});

test('other actions are not rate limited', async () => {
  const res = await post({ action: 'save', code: 'ZZZZZZ' }, ip(4));
  assert.equal(res.statusCode, 404, 'save hits the lobby lookup, not the limiter');
});

test('store.incr counts up and expires with its TTL', async () => {
  const store = createStore();
  assert.equal(await store.incr('test:incr:a', 0.05), 1);
  assert.equal(await store.incr('test:incr:a', 0.05), 2);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(await store.incr('test:incr:a', 0.05), 1, 'expired counter restarts');
});
