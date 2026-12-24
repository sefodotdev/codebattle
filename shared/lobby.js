/**
 * The lobby, as pure functions.
 *
 * This module is the single source of truth for the rules of a lobby: who is
 * in it, who is ready, who is the leader, and what a match looks like when it
 * starts. It runs in two places:
 *
 *   - on the server (api/lobby.js), behind a small key/value store
 *   - in the browser, for a local game with no server at all
 *
 * Both get the same code, so a practice match and a networked match behave
 * identically. No DOM, no fetch, no clock of its own: `now` always comes in.
 *
 * The match itself never runs here. The lobby only hands out the roster, the
 * seed and the map; every client simulates the fight locally from that.
 */

export const MAX_COMBATANTS = 8;
export const MAX_SOURCE = 60000;      // characters of bot source
export const MAX_WASM = 400000;       // base64 characters of compiled C++
export const ONLINE_MS = 75 * 1000;   // seen this recently = online
export const PLAYER_TTL_MS = 10 * 60 * 1000;
export const LOBBY_TTL_S = 3 * 60 * 60;
export const TICK_BUDGET_MS = 25;

export const COLORS = [
  '#5eead4', '#f472b6', '#fbbf24', '#a78bfa',
  '#60a5fa', '#fb923c', '#34d399', '#f87171',
];

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomBytes(count) {
  const bytes = new Uint8Array(count);
  const crypto = globalThis.crypto;
  if (crypto && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < count; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

/** A short, shoutable join code: no 0/O/1/I to misread. */
export function makeCode(length = 6) {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

/** A player's public id. Safe to show; actions need the token as well. */
export function makePlayerId() {
  return randomBytes(8).reduce((hex, byte) => hex + byte.toString(16).padStart(2, '0'), '');
}

/** The secret half of a session. Never leaves the player's own client. */
export function makeToken() {
  return randomBytes(24).reduce((hex, byte) => hex + byte.toString(16).padStart(2, '0'), '');
}

export function normalizeCode(input) {
  return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function cleanName(input, fallback = 'Player') {
  const name = String(input || '').replace(/\s+/g, ' ').trim().slice(0, 18);
  return name || fallback;
}

/** Two players called "Sam" become "Sam" and "Sam 2". */
function uniqueName(taken, name) {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${name} ${i}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${name} ${Math.floor(Math.random() * 1000)}`;
}

function pickColor(taken) {
  const used = new Set(taken);
  return COLORS.find((color) => !used.has(color)) || COLORS[taken.length % COLORS.length];
}

function newPlayer({ id, token, name, lang, source, wasm, now, color }) {
  return {
    id,
    token,
    name,
    lang: lang === 'cpp' ? 'cpp' : 'python',
    source: String(source || ''),
    wasm: String(wasm || ''),
    ready: false,
    joinedAt: now,
    lastSeen: now,
    color,
  };
}

/** Combatants in a fixed order: players in join order, then practice bots. */
export function buildRoster(lobby) {
  const entries = [
    ...lobby.players.map((p) => ({
      kind: 'player', playerId: p.id, name: p.name, lang: p.lang, source: p.source, wasm: p.wasm,
    })),
    ...lobby.bots.map((b) => ({
      kind: 'bot', playerId: null, name: b.name, lang: b.lang, source: b.source, wasm: b.wasm,
    })),
  ];
  return entries.map((entry, index) => ({
    ...entry,
    seat: index + 1,
    color: COLORS[index % COLORS.length],
  }));
}

export function createLobby({ code, playerId, token, name, lang, source, wasm, now = Date.now(), mapId = 'yard' }) {
  const player = newPlayer({
    id: playerId,
    token,
    name: cleanName(name),
    lang,
    source,
    wasm,
    now,
    color: COLORS[0],
  });
  return {
    code,
    version: 1,
    status: 'lobby',
    createdAt: now,
    updatedAt: now,
    leaderId: playerId,
    mapId,
    players: [player],
    bots: [],
    match: null,
    nextBotId: 1,
  };
}

export function findPlayer(lobby, playerId) {
  return lobby.players.find((p) => p.id === playerId) || null;
}

function touch(lobby, now) {
  lobby.updatedAt = now;
  lobby.version = (lobby.version || 0) + 1;
}

/** Drop players who have not been seen for a long time. */
export function prunePlayers(lobby, now = Date.now()) {
  const before = lobby.players.length;
  lobby.players = lobby.players.filter((p) => now - (p.lastSeen || 0) < PLAYER_TTL_MS);
  if (lobby.players.length !== before && !findPlayer(lobby, lobby.leaderId)) {
    lobby.leaderId = lobby.players[0] ? lobby.players[0].id : null;
  }
  return lobby.players.length !== before;
}

/** What a client may see: the token stays with its owner. */
export function publicView(lobby, now = Date.now()) {
  const players = lobby.players.map((p) => ({
    id: p.id,
    name: p.name,
    lang: p.lang,
    source: p.source,
    wasm: p.wasm,
    ready: !!p.ready,
    color: p.color,
    joinedAt: p.joinedAt,
    online: now - (p.lastSeen || 0) < ONLINE_MS,
    leader: p.id === lobby.leaderId,
  }));
  return {
    code: lobby.code,
    version: lobby.version,
    status: lobby.status,
    createdAt: lobby.createdAt,
    updatedAt: lobby.updatedAt,
    leaderId: lobby.leaderId,
    mapId: lobby.mapId,
    players,
    bots: lobby.bots.map((b) => ({
      id: b.id, name: b.name, lang: b.lang, source: b.source, wasm: b.wasm, color: b.color,
    })),
    match: lobby.match,
    combatants: players.length + lobby.bots.length,
    maxCombatants: MAX_COMBATANTS,
    now,
  };
}

function fail(error, status = 400) {
  return { error, status };
}

/**
 * Apply one action to a lobby.
 *
 * @param {object} lobby
 * @param {object} action  { type, playerId, token, ... }
 * @param {object} ctx     { now, seed }
 * @returns {{lobby?: object, error?: string, status?: number, changed?: boolean}}
 *
 * The caller owns persistence: it reads the lobby, calls this, writes it back
 * if there is no error. Nothing here touches storage or the network.
 */
export function applyAction(lobby, action = {}, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const type = String(action.type || '');
  const me = findPlayer(lobby, action.playerId);

  const auth = () => {
    if (!me) return fail('you are not in this lobby', 403);
    if (me.token !== action.token) return fail('that session does not match this player', 403);
    return null;
  };

  const leaderOnly = () => {
    const denied = auth();
    if (denied) return denied;
    if (lobby.leaderId !== me.id) return fail('only the leader can do that', 403);
    return null;
  };

  switch (type) {
    case 'join': {
      if (me) {
        me.lastSeen = now;
        if (action.name) me.name = cleanName(action.name, me.name);
        touch(lobby, now);
        return { lobby };
      }
      if (lobby.players.length + lobby.bots.length >= MAX_COMBATANTS) {
        return fail(`this lobby is full (${MAX_COMBATANTS} fighters)`, 409);
      }
      const player = newPlayer({
        id: action.playerId,
        token: action.token,
        name: uniqueName(lobby.players.map((p) => p.name), cleanName(action.name)),
        lang: action.lang,
        source: action.source,
        wasm: action.wasm,
        now,
        color: pickColor(lobby.players.map((p) => p.color)),
      });
      lobby.players.push(player);
      touch(lobby, now);
      return { lobby };
    }

    case 'heartbeat': {
      const denied = auth();
      if (denied) return denied;
      const stale = now - (me.lastSeen || 0) > 5000;
      me.lastSeen = now;
      if (stale) touch(lobby, now);
      return { lobby, changed: stale };
    }

    case 'save': {
      const denied = auth();
      if (denied) return denied;
      const source = String(action.source ?? me.source ?? '');
      const wasm = String(action.wasm ?? me.wasm ?? '');
      if (source.length > MAX_SOURCE) return fail('that bot is too long to save', 413);
      if (wasm.length > MAX_WASM) return fail('that compiled bot is too big to share', 413);
      const name = action.name === undefined ? me.name : cleanName(action.name, me.name);
      const lang = action.lang === 'cpp' ? 'cpp' : action.lang === 'python' ? 'python' : me.lang;
      const changed = name !== me.name || lang !== me.lang || source !== me.source || wasm !== me.wasm;
      if (!changed) {
        me.lastSeen = now;
        return { lobby, changed: false };
      }
      me.name = name;
      me.lang = lang;
      me.source = source;
      me.wasm = wasm;
      me.lastSeen = now;
      // editing is a statement that you are not finished
      me.ready = false;
      touch(lobby, now);
      return { lobby, changed: true };
    }

    case 'ready': {
      const denied = auth();
      if (denied) return denied;
      const want = action.ready === undefined ? !me.ready : !!action.ready;
      if (want) {
        if (lobby.status !== 'lobby') return fail('this match has already started', 409);
        if (!me.source.trim()) return fail('write some code before you ready up', 400);
        if (me.lang === 'cpp' && !me.wasm) return fail('compile your C++ before you ready up', 400);
      }
      if (me.ready !== want) {
        me.ready = want;
        touch(lobby, now);
      }
      me.lastSeen = now;
      return { lobby };
    }

    case 'setmap': {
      const denied = leaderOnly();
      if (denied) return denied;
      const mapId = String(action.mapId || 'yard');
      if (mapId !== lobby.mapId) {
        lobby.mapId = mapId;
        touch(lobby, now);
      }
      return { lobby };
    }

    case 'addbot': {
      const denied = leaderOnly();
      if (denied) return denied;
      if (lobby.status !== 'lobby') return fail('this match has already started', 409);
      if (lobby.players.length + lobby.bots.length >= MAX_COMBATANTS) {
        return fail(`this lobby is full (${MAX_COMBATANTS} fighters)`, 409);
      }
      const source = String(action.source || '');
      if (!source.trim()) return fail('that practice bot has no code', 400);
      if (source.length > MAX_SOURCE) return fail('that bot is too long', 413);
      lobby.bots.push({
        id: `bot-${lobby.nextBotId++}`,
        name: uniqueName(
          [...lobby.players.map((p) => p.name), ...lobby.bots.map((b) => b.name)],
          cleanName(action.name, 'Practice bot'),
        ),
        lang: action.lang === 'cpp' ? 'cpp' : 'python',
        source,
        wasm: String(action.wasm || ''),
        color: COLORS[(lobby.players.length + lobby.bots.length) % COLORS.length],
      });
      touch(lobby, now);
      return { lobby };
    }

    case 'removebot': {
      const denied = leaderOnly();
      if (denied) return denied;
      const before = lobby.bots.length;
      lobby.bots = lobby.bots.filter((b) => b.id !== action.botId);
      if (lobby.bots.length !== before) touch(lobby, now);
      return { lobby };
    }

    case 'kick': {
      const denied = leaderOnly();
      if (denied) return denied;
      if (action.playerId === me.id) return fail('you cannot kick yourself, leave instead', 400);
      const before = lobby.players.length;
      lobby.players = lobby.players.filter((p) => p.id !== action.targetId);
      if (lobby.players.length !== before) touch(lobby, now);
      return { lobby };
    }

    case 'start': {
      const denied = leaderOnly();
      if (denied) return denied;
      if (lobby.status === 'running') return fail('the match is already running', 409);
      const roster = buildRoster(lobby);
      if (roster.length < 2) return fail('a match needs at least two fighters', 400);
      const notReady = lobby.players.filter((p) => !p.ready);
      if (notReady.length) {
        return fail(`still waiting on ${notReady.map((p) => p.name).join(', ')}`, 409);
      }
      const seed = ctx.seed ?? (1 + Math.floor(Math.random() * 999998));
      lobby.status = 'running';
      lobby.match = {
        seed: seed >>> 0,
        mapId: lobby.mapId,
        startedAt: now,
        tickBudgetMs: TICK_BUDGET_MS,
        roster,
      };
      touch(lobby, now);
      return { lobby, changed: true };
    }

    case 'reset': {
      const denied = auth();
      if (denied) return denied;
      if (lobby.status !== 'running') return fail('there is no match to reset', 409);
      lobby.status = 'lobby';
      lobby.match = null;
      for (const player of lobby.players) player.ready = false;
      touch(lobby, now);
      return { lobby, changed: true };
    }

    case 'leave': {
      const denied = auth();
      if (denied) return denied;
      lobby.players = lobby.players.filter((p) => p.id !== me.id);
      if (lobby.leaderId === me.id) {
        lobby.leaderId = lobby.players[0] ? lobby.players[0].id : null;
      }
      if (lobby.status === 'running' && !lobby.players.length) {
        lobby.status = 'lobby';
        lobby.match = null;
      }
      touch(lobby, now);
      return { lobby, changed: true };
    }

    default:
      return fail(`unknown action "${type}"`, 400);
  }
}

/** Ready to go: everyone in, everyone ready, at least two fighters. */
export function startBlocker(lobby) {
  if (lobby.status === 'running') return 'the match is already running';
  if (lobby.players.length + lobby.bots.length < 2) return 'add a practice bot or invite someone';
  const notReady = lobby.players.filter((p) => !p.ready);
  if (notReady.length) return `waiting on ${notReady.map((p) => p.name).join(', ')}`;
  return null;
}

// ------------------------------------------------------- shared matches
// A #/match/<token> link carries everything needed to re-simulate a fight:
// seed, map, tick budget and the full roster (bot sources included). The JSON
// is UTF-8 encoded, deflated via CompressionStream when that is smaller, then
// base64url'd. The first character marks the mode: 'z' = deflate, 'u' =
// uncompressed. decodeMatchToken validates every field before a sim runs.
export const MATCH_TOKEN_MAX = 900000;

function bytesToBase64Url(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Everything a viewer needs to replay a match, as one URL-safe token. */
export async function encodeMatchToken(match) {
  const payload = {
    v: 1,
    seed: match.seed,
    map: match.mapId,
    t: match.tickBudgetMs,
    r: (match.roster || []).map((entry) => ({
      s: entry.seat,
      n: entry.name,
      l: entry.lang,
      c: entry.color,
      src: entry.source || '',
      w: entry.wasm || '',
    })),
  };
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  let mode = 'u';
  let out = plain;
  if (typeof CompressionStream !== 'undefined') {
    try {
      const packed = await deflate(plain);
      if (packed.length < plain.length) {
        out = packed;
        mode = 'z';
      }
    } catch (_) { /* keep the uncompressed form */ }
  }
  const token = mode + bytesToBase64Url(out);
  if (token.length > MATCH_TOKEN_MAX) {
    throw new Error('this match is too big to share as a link');
  }
  return token;
}

const badLink = () => new Error('that match link is not valid');

function decodeRosterEntry(entry) {
  if (!entry || typeof entry !== 'object') throw badLink();
  const seat = Number(entry.s);
  const name = String(entry.n || '');
  const lang = String(entry.l || '');
  const source = String(entry.src || '');
  const wasm = String(entry.w || '');
  const color = String(entry.c || '#8b98a9');
  if (!Number.isInteger(seat) || seat < 1 || seat > MAX_COMBATANTS) throw badLink();
  if (!name || name.length > 40) throw badLink();
  if (lang !== 'python' && lang !== 'cpp') throw badLink();
  if (!color || color.length > 32) throw badLink();
  if (source.length > MAX_SOURCE) throw badLink();
  if (wasm.length > MAX_WASM) throw badLink();
  return { kind: 'shared', playerId: null, name, lang, source, wasm, seat, color };
}

/** Inverse of encodeMatchToken. Throws on anything malformed. */
export async function decodeMatchToken(token) {
  const text = String(token || '').trim();
  if (text.length < 4 || text.length > MATCH_TOKEN_MAX + 1) throw badLink();
  const mode = text[0];
  if (mode !== 'u' && mode !== 'z') throw badLink();
  let bytes;
  try {
    bytes = base64UrlToBytes(text.slice(1));
  } catch (_) {
    throw badLink();
  }
  if (mode === 'z') {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('this browser cannot open compressed match links');
    }
    try {
      bytes = await inflate(bytes);
    } catch (_) {
      throw badLink();
    }
  }
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch (_) {
    throw badLink();
  }
  if (!payload || payload.v !== 1) throw badLink();
  const seed = Number(payload.seed);
  if (!Number.isInteger(seed) || seed < 1 || seed > 0xffffffff) throw badLink();
  const mapId = String(payload.map || '');
  if (!/^[a-z0-9-]{1,32}$/.test(mapId)) throw badLink();
  const tickBudgetMs = Number(payload.t);
  if (!Number.isFinite(tickBudgetMs) || tickBudgetMs <= 0 || tickBudgetMs > 1000) throw badLink();
  const list = payload.r;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_COMBATANTS) throw badLink();
  const roster = list.map(decodeRosterEntry);
  const seats = new Set(roster.map((entry) => entry.seat));
  if (seats.size !== roster.length) throw badLink();
  return {
    seed,
    mapId,
    tickBudgetMs,
    roster,
    bots: roster.map((entry) => ({
      id: entry.seat,
      name: entry.name,
      color: entry.color,
      lang: entry.lang,
      source: entry.source,
      wasm: entry.wasm,
    })),
  };
}
