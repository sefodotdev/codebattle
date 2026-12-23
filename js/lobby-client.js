/**
 * Two clients with one shape.
 *
 * RemoteLobby talks to /api/lobby: create, join, poll, act. LocalLobby runs the
 * same lobby rules in this tab with no server at all, for practice against the
 * sample bots (and for a page served with no backend, like GitHub Pages).
 *
 * The UI only ever sees `snapshot`, `me()`, `act()` and `onUpdate()`, so it does
 * not know or care which one it has.
 */
import {
  applyAction,
  createLobby,
  makeCode,
  makePlayerId,
  makeToken,
  normalizeCode,
  publicView,
} from '../shared/lobby.js';

const POLL_MS = 1000;
const HEARTBEAT_MS = 15000;
const SAVE_DEBOUNCE_MS = 600;

class LobbyBase {
  constructor({ code, playerId, token }) {
    this.code = code;
    this.playerId = playerId;
    this.token = token;
    this.snapshot = null;
    this.version = 0;
    this.listeners = new Set();
    this.errorListeners = new Set();
    this.stopped = false;
    this.lastError = null;
    this.local = false;
  }

  onUpdate(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onError(fn) {
    this.errorListeners.add(fn);
    return () => this.errorListeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) {
      try {
        fn(this.snapshot, this);
      } catch (error) {
        console.error(error);
      }
    }
  }

  fail(error) {
    this.lastError = error;
    for (const fn of this.errorListeners) {
      try {
        fn(error, this);
      } catch (_) {
        /* a broken listener must not stop the game */
      }
    }
  }

  /** My own player record, from the last snapshot. */
  me() {
    if (!this.snapshot) return null;
    return this.snapshot.players.find((p) => p.id === this.playerId) || null;
  }

  isLeader() {
    return !!this.snapshot && this.snapshot.leaderId === this.playerId;
  }

  session() {
    return { code: this.code, playerId: this.playerId, token: this.token };
  }

  stop() {}
}

export class RemoteLobby extends LobbyBase {
  static async create({ name, lang, source }) {
    const body = await post({ action: 'create', name, lang, source });
    const lobby = new RemoteLobby({ code: body.code, playerId: body.playerId, token: body.token });
    lobby.snapshot = body.lobby;
    lobby.version = body.version;
    lobby.start();
    return lobby;
  }

  static async join({ code, name, playerId, token }) {
    const clean = normalizeCode(code);
    const body = await post({ action: 'join', code: clean, name, playerId, token });
    const lobby = new RemoteLobby({ code: clean, playerId: body.playerId, token: body.token });
    lobby.snapshot = body.lobby;
    lobby.version = body.version;
    lobby.start();
    return lobby;
  }

  static async resume(session) {
    const lobby = new RemoteLobby(session);
    await lobby.refresh({ force: true });
    lobby.start();
    return lobby;
  }

  start() {
    this.stopped = false;
    if (typeof document !== 'undefined') {
      this.onVisibility = () => {
        if (!document.hidden) this.poll();
      };
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    this.poll();
    // Presence keeps ticking even in a hidden tab: a player who tabs away to
    // read the docs is still in the game. Only the once-a-second poll stops.
    this.heartbeatTimer = setInterval(() => {
      this.act('heartbeat').catch(() => {});
    }, HEARTBEAT_MS);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.pollTimer);
    clearInterval(this.heartbeatTimer);
    if (this.onVisibility && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
  }

  async poll() {
    clearTimeout(this.pollTimer);
    if (this.stopped) return;
    if (typeof document !== 'undefined' && document.hidden) {
      // A hidden tab stops asking: the host does not need a phone in a pocket
      // hitting the lobby once a second.
      return;
    }
    let delay = POLL_MS;
    try {
      await this.refresh();
      this.backoff = 0;
    } catch (error) {
      this.backoff = Math.min(8000, (this.backoff || POLL_MS) * 2);
      delay = this.backoff;
      if (error.fatal) {
        this.fail(error);
        return;
      }
    }
    if (!this.stopped) this.pollTimer = setTimeout(() => this.poll(), delay);
  }

  async refresh({ force = false } = {}) {
    const params = new URLSearchParams({ code: this.code, player: this.playerId });
    if (!force) params.set('since', String(this.version));
    const response = await fetch(`/api/lobby?${params}`, { cache: 'no-store' });
    const body = await parse(response);
    if (body.closed) {
      const error = new Error('the host closed this game');
      error.fatal = true;
      throw error;
    }
    if (body.unchanged) return false;
    this.snapshot = body.lobby;
    this.version = body.version;
    this.emit();
    return true;
  }

  async act(type, payload = {}) {
    const body = await post({
      action: type,
      code: this.code,
      playerId: this.playerId,
      token: this.token,
      ...payload,
    });
    if (body.closed) {
      const error = new Error('the host closed this game');
      error.fatal = true;
      throw error;
    }
    if (body.lobby) {
      this.snapshot = body.lobby;
      this.version = body.version;
      this.emit();
    }
    return body;
  }

  /** Save the editor's contents, coalesced so typing does not hammer the API. */
  save(patch) {
    this.pending = { ...(this.pending || {}), ...patch };
    this.flushSoon(SAVE_DEBOUNCE_MS);
  }

  flushSoon(ms = SAVE_DEBOUNCE_MS) {
    clearTimeout(this.saveTimer);
    if (!this.pending) return;
    this.saveTimer = setTimeout(() => {
      const patch = this.pending;
      this.pending = null;
      if (!patch) return;
      this.act('save', patch).catch((error) => this.fail(error));
    }, ms);
  }

  /** Make sure nothing typed is still sitting in the debounce. */
  async flush() {
    clearTimeout(this.saveTimer);
    const patch = this.pending;
    this.pending = null;
    if (patch) await this.act('save', patch);
  }

  /** The tab is going away: tell the lobby, without waiting for an answer. */
  leaveBeacon() {
    const payload = JSON.stringify({
      action: 'leave', code: this.code, playerId: this.playerId, token: this.token,
    });
    try {
      navigator.sendBeacon('/api/lobby', new Blob([payload], { type: 'application/json' }));
    } catch (_) {
      /* best effort: the player times out instead */
    }
  }
}

export class LocalLobby extends LobbyBase {
  /** A game that lives only in this tab: you plus as many practice bots as you add. */
  static async create({ name, lang, source, mapId = 'yard' }) {
    const code = 'LOCAL';
    const lobby = new LocalLobby({ code, playerId: makePlayerId(), token: makeToken() });
    lobby.local = true;
    lobby.state = createLobby({
      code,
      playerId: lobby.playerId,
      token: lobby.token,
      name,
      lang,
      source,
      now: Date.now(),
      mapId,
    });
    lobby.snapshot = lobby.view();
    return lobby;
  }

  view() {
    return publicView(this.state, Date.now());
  }

  async act(type, payload = {}) {
    const result = applyAction(this.state, {
      type,
      playerId: this.playerId,
      token: this.token,
      ...payload,
    }, { now: Date.now() });
    if (result.error) {
      const error = new Error(result.error);
      throw error;
    }
    this.version = this.state.version;
    this.snapshot = this.view();
    this.emit();
    return { lobby: this.snapshot, version: this.version };
  }

  save(patch) {
    this.act('save', patch).catch((error) => this.fail(error));
  }

  flush() {
    return Promise.resolve();
  }

  refresh() {
    return Promise.resolve(false);
  }

  leaveBeacon() {}
}

async function parse(response) {
  let body = null;
  try {
    body = await response.json();
  } catch (_) {
    body = null;
  }
  if (!response.ok) {
    const error = new Error((body && body.error) || `the lobby server answered ${response.status}`);
    error.code = body && body.code;
    error.status = response.status;
    if (response.status === 404 && body && (body.code === 'not_found' || body.code === 'not_member')) {
      error.fatal = true;
    }
    throw error;
  }
  return body || {};
}

async function post(payload) {
  const response = await fetch('/api/lobby', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  return parse(response);
}

export { makeCode };
