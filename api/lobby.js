/**
 * The lobby endpoint. One function, one JSON contract.
 *
 *   GET  /api/lobby?code=ABC123&player=<id>&since=<version>
 *        -> { version, lobby }        (or { version, unchanged: true })
 *
 *   POST /api/lobby  { action: 'create' | 'join' | 'save' | ... , code, playerId, token, ... }
 *        -> { version, lobby }        (+ playerId, token for create/join)
 *
 * The lobby holds nothing but text: names, bot sources, ready flags. The match
 * itself never runs here. Every client gets the same roster and seed and plays
 * the fight out locally, which is why this endpoint can stay this small.
 *
 * Storage is Upstash Redis over its REST API (see _lib/store.js). Writes are
 * serialised per lobby with a short lock, so two players readying up at the
 * same moment cannot overwrite each other.
 */
import { createStore } from './_lib/store.js';
import {
  applyAction,
  createLobby,
  findPlayer,
  makeCode,
  makePlayerId,
  makeToken,
  normalizeCode,
  prunePlayers,
  publicView,
  LOBBY_TTL_S,
} from '../shared/lobby.js';

const LOCK_TTL_MS = 4000;
const LOCK_TRIES = 5;

// Per-IP fixed-window limits on the two actions that create work. The hour
// window is part of the counter key, so counts reset themselves; the TTL is
// only cleanup. Generous on purpose: this stops scripts, not game nights.
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMITS = { create: 5, join: 20 };

const lobbyKey = (code) => `lobby:${code}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function headerValue(req, name) {
  const value = (req.headers || {})[name];
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === 'string' ? text.trim() : '';
}

/** Best-effort client IP: first XFF hop, then the CDN headers, else 'unknown'. */
function clientIp(req) {
  const fwd = headerValue(req, 'x-forwarded-for');
  return (fwd && fwd.split(',')[0].trim())
    || headerValue(req, 'cf-connecting-ip')
    || headerValue(req, 'x-real-ip')
    || 'unknown';
}

/**
 * Returns null when the action is allowed, else { retryAfter } in seconds.
 * Counts attempts, including ones that will fail downstream — that is the
 * point of a limiter.
 */
async function rateLimit(store, req, action, now) {
  const max = RATE_LIMITS[action];
  if (!max) return null;
  const ip = clientIp(req).slice(0, 64);
  const window = Math.floor(now / RATE_WINDOW_MS);
  const key = `ratelimit:${action}:${ip}:${window}`;
  const count = await store.incr(key, Math.ceil(RATE_WINDOW_MS / 1000) + 60);
  if (count <= max) return null;
  const retryAfter = Math.max(1, Math.ceil(((window + 1) * RATE_WINDOW_MS - now) / 1000));
  return { retryAfter };
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store, max-age=0');
  res.end(JSON.stringify(body));
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch (_) {
      return null;
    }
  }
  return {};
}

/** Read, change, write one lobby, with a lock so concurrent writes serialise. */
async function mutate(store, code, now, change) {
  const key = lobbyKey(code);
  for (let attempt = 0; attempt < LOCK_TRIES; attempt += 1) {
    const token = makeToken();
    if (await store.lock(code, token, LOCK_TTL_MS)) {
      try {
        const lobby = await store.get(key);
        if (!lobby) return { missing: true };
        const result = change(lobby, now);
        if (result.error) return result;
        prunePlayers(result.lobby, now);
        if (!result.lobby.players.length) {
          await store.del(key);
          return { closed: true, lobby: result.lobby };
        }
        await store.set(key, result.lobby, LOBBY_TTL_S);
        return result;
      } finally {
        await store.unlock(code, token);
      }
    }
    await sleep(30 + Math.floor(Math.random() * 70));
  }
  return { error: 'the lobby is busy, try again in a moment', status: 503 };
}

export default async function handler(req, res) {
  const store = createStore();
  if (!store) {
    return send(res, 503, {
      error: 'This deploy has no lobby store, so multiplayer cannot run yet. Add an Upstash Redis store in Vercel (see the README) and redeploy.',
      code: 'no_store',
    });
  }

  try {
    if (req.method === 'GET') return await getLobby(store, req, res);
    if (req.method === 'POST') return await postLobby(store, req, res);
    res.setHeader('allow', 'GET, POST');
    return send(res, 405, { error: 'use GET or POST' });
  } catch (error) {
    return send(res, 500, { error: `the lobby server failed: ${error.message}` });
  }
}

async function getLobby(store, req, res) {
  const url = new URL(req.url, 'http://localhost');
  const params = url.searchParams;
  const now = Date.now();

  if (params.get('action') === 'health') {
    return send(res, 200, { ok: true, store: store.kind });
  }

  const code = normalizeCode(params.get('code'));
  if (!code) return send(res, 400, { error: 'which lobby? pass a code' });

  const lobby = await store.get(lobbyKey(code));
  if (!lobby) return send(res, 404, { error: 'no game with that code (it may have expired)', code: 'not_found' });

  const since = Number(params.get('since'));
  if (Number.isFinite(since) && since === lobby.version) {
    return send(res, 200, { version: lobby.version, unchanged: true });
  }

  const playerId = params.get('player');
  const player = playerId ? findPlayer(lobby, playerId) : null;
  if (playerId && !player) {
    return send(res, 404, { error: 'you are no longer in this lobby', code: 'not_member' });
  }

  return send(res, 200, { version: lobby.version, lobby: publicView(lobby, now) });
}

async function postLobby(store, req, res) {
  const body = readBody(req);
  if (!body) return send(res, 400, { error: 'the request body is not JSON' });
  const action = String(body.action || '');
  const now = Date.now();

  if (action === 'create' || action === 'join') {
    const limited = await rateLimit(store, req, action, now);
    if (limited) {
      res.setHeader('retry-after', String(limited.retryAfter));
      return send(res, 429, {
        error: `too many ${action} attempts from this address, try again later`,
        code: 'rate_limited',
        retryAfter: limited.retryAfter,
      });
    }
  }

  if (action === 'create') {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const code = makeCode();
      const playerId = makePlayerId();
      const token = makeToken();
      const lobby = createLobby({
        code,
        playerId,
        token,
        name: body.name,
        lang: body.lang,
        source: body.source,
        wasm: body.wasm,
        now,
        mapId: body.mapId,
      });
      if (await store.setIfAbsent(lobbyKey(code), lobby, LOBBY_TTL_S)) {
        return send(res, 200, {
          code,
          playerId,
          token,
          version: lobby.version,
          lobby: publicView(lobby, now),
        });
      }
    }
    return send(res, 503, { error: 'could not find a free game code, try again' });
  }

  const code = normalizeCode(body.code);
  if (!code) return send(res, 400, { error: 'which lobby? pass a code' });

  // A joining client has no identity yet: mint one here and hand it back.
  const joining = action === 'join';
  const playerId = body.playerId || (joining ? makePlayerId() : undefined);
  const token = body.token || (joining ? makeToken() : undefined);

  const actionInput = {
    type: action,
    playerId,
    token,
    name: body.name,
    lang: body.lang,
    source: body.source,
    wasm: body.wasm,
    ready: body.ready,
    mapId: body.mapId,
    botId: body.botId,
    targetId: body.targetId,
  };

  // Joining a lobby that does not exist is a 404, everything else is a change.
  if (action === 'join') {
    const existing = await store.get(lobbyKey(code));
    if (!existing) {
      return send(res, 404, { error: 'no game with that code (it may have expired)', code: 'not_found' });
    }
  }

  const seed = action === 'start' ? 1 + Math.floor(Math.random() * 999998) : undefined;
  const result = await mutate(store, code, now, (lobby) => applyAction(lobby, actionInput, { now, seed }));

  if (result.missing) {
    return send(res, 404, { error: 'no game with that code (it may have expired)', code: 'not_found' });
  }
  if (result.error) {
    return send(res, result.status || 400, { error: result.error });
  }
  if (result.closed) {
    return send(res, 200, { version: result.lobby.version, closed: true });
  }

  const payload = {
    version: result.lobby.version,
    lobby: publicView(result.lobby, now),
  };
  if (joining) {
    const player = findPlayer(result.lobby, playerId);
    if (!player) return send(res, 500, { error: 'the join did not stick, try again' });
    payload.playerId = player.id;
    payload.token = player.token;
  }
  return send(res, 200, payload);
}
