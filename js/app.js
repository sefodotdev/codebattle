/**
 * The game: home -> lobby -> match.
 *
 * Home is the menu (create, join with a code, practice). The lobby is where
 * everyone writes their bot and readies up; it is a small server-side document
 * that every client polls. The match is local: the lobby hands out a seed and a
 * roster, and every browser simulates the same fight, so nobody streams frames
 * and everyone sees the same winner.
 */
import { MAPS, DT, SHRINK_START, SUDDEN_DEATH } from './sim.js';
import { Arena } from './render.js';
import { MatchRunner, bytesToBase64 } from './match-runner.js';
import { RemoteLobby, LocalLobby } from './lobby-client.js';
import {
  startBlocker,
  normalizeCode,
  MAX_COMBATANTS,
  encodeMatchToken,
  decodeMatchToken,
} from '../shared/lobby.js';
import { TEMPLATES, templateFor, isTemplate, TUTORIAL_STEPS, TUTORIAL_SEED } from '../shared/templates.js';
import { CodeEditor } from './editor.js';

const REPO_URL = 'https://github.com/sefodotdev/codebattle';
const SESSION_KEY = 'codebattle.sessions.v2';
const NAME_KEY = 'codebattle.name.v1';
const FRAME_MS = 1000 / 30;
const COUNTDOWN_SECONDS = 3;
// Warnings fire one phase-length before the sim constants kick in, so players
// hear "closes in 10s" while there is still time to react.
const ZONE_WARN_AT = SHRINK_START - 10;
const SUDDEN_WARN_AT = SUDDEN_DEATH - 20;
const REJOIN_KEY = 'codebattle.rejoin.v1';
const SOUND_FOR_KIND = { kill: 'kill', dq: 'kill', strike: 'warn', end: 'end', start: 'start' };

const SAMPLES = [
  { id: 'rookie', name: 'Rookie', lang: 'python', file: 'bots/rookie.py', blurb: '20 lines: aim, drive, shoot' },
  { id: 'gunner', name: 'Gunner', lang: 'python', file: 'bots/gunner.py', blurb: 'keeps range, dodges' },
  { id: 'phantom', name: 'Phantom', lang: 'python', file: 'bots/phantom.py', blurb: 'leads its shots' },
  { id: 'sniper', name: 'Sniper', lang: 'cpp', file: 'bots/cpp/sniper.cpp', wasm: 'bots/cpp/sniper.wasm', blurb: 'C++, compiled to wasm' },
];

const $ = (id) => document.getElementById(id);
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function getCode() {
  return app.editor ? app.editor.value : $('code').value;
}

function setCode(text, opts = {}) {
  if (app.editor) app.editor.setValue(text, opts);
  else {
    $('code').value = text;
    if (opts.focus) $('code').focus();
  }
}

const app = {
  screen: 'home',
  editor: null,
  session: null,
  snapshot: null,
  runner: new MatchRunner(),
  arena: null,
  meta: new Map(),
  matchKey: null,
  busy: false,
  dirty: false,
  sampleCache: new Map(),
};

const playback = {
  frames: null,
  index: 0,
  acc: 0,
  last: 0,
  speed: 1,
  raf: 0,
  events: [],
  eventIndex: 0,
  result: null,
  match: null,
  mapId: 'yard',
  warnZone: false,
  warnSudden: false,
  prevFrame: null,
  test: null,
  tutorial: null,
};

// --------------------------------------------------------------- audio
// Procedural WebAudio: no assets, just oscillators and filtered noise.
// Browsers only allow audio after a user gesture, so the first pointer/key
// anywhere builds the context; until then every play() is a silent no-op.
const sfx = {
  ctx: null,
  master: null,
  ready: false,
  lastPlay: {},

  ensure() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return true;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.35;
      this.master.connect(this.ctx.destination);
      this.ready = true;
      return true;
    } catch (_) {
      return false;
    }
  },

  gate(name, ms) {
    const now = performance.now();
    if (now - (this.lastPlay[name] || 0) < ms) return false;
    this.lastPlay[name] = now;
    return true;
  },

  tone({ f0, f1 = f0, dur = 0.1, type = 'square', gain = 0.15, when = 0 }) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g);
    g.connect(this.master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  },

  noise({ dur = 0.15, freq = 1200, gain = 0.2, when = 0 }) {
    const ctx = this.ctx;
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = freq;
    filter.Q.value = 0.8;
    const g = ctx.createGain();
    g.gain.value = gain;
    src.connect(filter);
    filter.connect(g);
    g.connect(this.master);
    src.start(t);
  },

  play(name) {
    if (!this.ready && !this.ensure()) return;
    switch (name) {
      case 'shoot':
        if (!this.gate('shoot', 70)) return;
        this.tone({ f0: 720, f1: 180, dur: 0.07, type: 'square', gain: 0.10 });
        break;
      case 'hit':
        if (!this.gate('hit', 45)) return;
        this.tone({ f0: 240, f1: 90, dur: 0.09, type: 'triangle', gain: 0.22 });
        break;
      case 'shield':
        if (!this.gate('shield', 80)) return;
        this.tone({ f0: 520, f1: 880, dur: 0.12, type: 'sine', gain: 0.12 });
        break;
      case 'kill':
        if (!this.gate('kill', 120)) return;
        this.tone({ f0: 320, f1: 50, dur: 0.32, type: 'sawtooth', gain: 0.22 });
        this.noise({ dur: 0.25, freq: 900, gain: 0.18 });
        break;
      case 'warn':
        if (!this.gate('warn', 250)) return;
        this.tone({ f0: 440, dur: 0.09, type: 'square', gain: 0.12 });
        this.tone({ f0: 440, dur: 0.09, type: 'square', gain: 0.12, when: 0.14 });
        break;
      case 'count':
        this.tone({ f0: 660, dur: 0.06, type: 'sine', gain: 0.15 });
        break;
      case 'start':
        this.tone({ f0: 523, dur: 0.08, type: 'triangle', gain: 0.15 });
        this.tone({ f0: 784, dur: 0.12, type: 'triangle', gain: 0.15, when: 0.09 });
        break;
      case 'end':
        this.tone({ f0: 523, dur: 0.1, type: 'triangle', gain: 0.16 });
        this.tone({ f0: 659, dur: 0.1, type: 'triangle', gain: 0.16, when: 0.1 });
        this.tone({ f0: 784, dur: 0.18, type: 'triangle', gain: 0.18, when: 0.2 });
        break;
      default:
        break;
    }
  },
};

// --------------------------------------------------------------- toasts
// Short-lived banners pinned to the top of the window (#toasts in index.html).
// They live outside the arena overlay, so they can never collide with the
// result screen; finishPlayback clears them anyway.
function toast(text, cls = '') {
  const box = $('toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${cls}`.trim();
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 400);
  }, 3000);
}

function clearToasts() {
  const box = $('toasts');
  if (box) box.innerHTML = '';
}

// Sound is derived from frame diffs, not sim events: a growing bullet list
// means someone fired, a dropping hp means a hit (the shield flag picks the
// sound). Tank rows are fixed-order, so index i is the same tank every tick.
function audioTick(prev, cur) {
  if (!sfx.ready || !prev) return;
  const added = cur.bullets.length - prev.bullets.length;
  for (let i = 0; i < Math.min(Math.max(added, 0), 3); i += 1) sfx.play('shoot');
  for (let i = 0; i < cur.tanks.length; i += 1) {
    const p = prev.tanks[i];
    const c = cur.tanks[i];
    if (!p || !c) continue;
    if (c[4] < p[4] - 0.001 && !(c[5] === 0 && p[5] === 1)) {
      sfx.play(c[6] ? 'shield' : 'hit');
    }
  }
}

let countdownToken = 0;

// ~3s "Starting in 3…2…1…" over the arena before playback begins. Invalidated
// by stopPlayback so leaving mid-count never starts a match late.
function countdown(seconds = COUNTDOWN_SECONDS) {
  return new Promise((resolve) => {
    const token = ++countdownToken;
    const overlay = $('overlay');
    overlay.innerHTML = `
      <div class="countdown">
        <div class="count-num">${seconds}</div>
        <div class="count-sub">get ready…</div>
      </div>`;
    overlay.classList.remove('hidden');
    const num = overlay.querySelector('.count-num');
    const sub = overlay.querySelector('.count-sub');
    let left = seconds;
    const done = () => {
      overlay.classList.add('hidden');
      resolve();
    };
    const tick = () => {
      if (token !== countdownToken) return resolve();
      sfx.play('count');
      left -= 1;
      if (left <= 0) return done();
      num.textContent = left;
      sub.textContent = left === 1 ? 'here we go' : 'get ready…';
      num.style.animation = 'none';
      void num.offsetWidth;
      num.style.animation = '';
      setTimeout(tick, 1000);
    };
    setTimeout(tick, 1000);
  });
}

// ---------------------------------------------------------------- screens
function showScreen(name) {
  app.screen = name;
  for (const id of ['home', 'lobby', 'match']) {
    $(`screen-${id}`).classList.toggle('active', id === name);
  }
  if (name === 'match') $('match-code').textContent = app.snapshot ? app.snapshot.code : '-----';
  if (name === 'home') maybeResumeTutorial();
  showTutorialCard();
}

function homeError(message) {
  $('home-error').textContent = message || '';
}

function netStatus(text, cls = '') {
  const el = $('net-status');
  el.textContent = text;
  el.className = `net ${cls}`.trim();
}

function setEditorStatus(text, cls = '') {
  const el = $('editor-status');
  el.textContent = text;
  el.className = `editor-status ${cls}`.trim();
}

function setMatchStatus(text, cls = '') {
  const el = $('match-status');
  el.textContent = text;
  el.className = `match-status ${cls}`.trim();
}

// --------------------------------------------------------------- storage
function loadSessions() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveSession(session, name) {
  try {
    const all = loadSessions();
    all[session.code] = { ...session, name, at: Date.now() };
    const codes = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0));
    for (const code of codes.slice(8)) delete all[code];
    localStorage.setItem(SESSION_KEY, JSON.stringify(all));
  } catch (_) { /* private mode: the game still works for this tab */ }
}

function dropSession(code) {
  try {
    const all = loadSessions();
    delete all[code];
    localStorage.setItem(SESSION_KEY, JSON.stringify(all));
  } catch (_) { /* ignore */ }
}

function rememberedName() {
  try {
    return localStorage.getItem(NAME_KEY) || '';
  } catch (_) {
    return '';
  }
}

function rememberName(name) {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch (_) { /* ignore */ }
}

function homeName() {
  return ($('home-name').value || '').replace(/\s+/g, ' ').trim().slice(0, 18);
}

// ---------------------------------------------------------------- samples
async function sampleSource(sample) {
  if (app.sampleCache.has(sample.id)) return app.sampleCache.get(sample.id);
  const response = await fetch(sample.file, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`could not load ${sample.file} (HTTP ${response.status})`);
  const text = await response.text();
  app.sampleCache.set(sample.id, text);
  return text;
}

async function sampleBot(sample) {
  const source = await sampleSource(sample);
  let wasm = '';
  if (sample.wasm) {
    const response = await fetch(sample.wasm, { cache: 'no-cache' });
    if (response.ok) wasm = bytesToBase64(new Uint8Array(await response.arrayBuffer()));
  }
  return { name: sample.name, lang: sample.lang, source, wasm };
}

// ------------------------------------------------------------- the lobby
// Rejoin: sessionStorage (not localStorage) so the slot dies with the browser
// session. One slot is enough — a player is in one lobby at a time.
function saveRejoin(session) {
  if (!session || session.local) return;
  try {
    sessionStorage.setItem(REJOIN_KEY, JSON.stringify({
      code: session.code, playerId: session.playerId, token: session.token, at: Date.now(),
    }));
  } catch (_) { /* private mode: rejoin just won't survive a reload */ }
}

function loadRejoin() {
  try {
    const raw = sessionStorage.getItem(REJOIN_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && parsed.code && parsed.playerId && parsed.token ? parsed : null;
  } catch (_) {
    return null;
  }
}

function clearRejoin() {
  try { sessionStorage.removeItem(REJOIN_KEY); } catch (_) { /* ignore */ }
}

// Runs once at startup, before the home join form is shown. Returns true when
// a lobby was resumed (attach already switched the screen).
async function tryRejoin() {
  const saved = loadRejoin();
  if (!saved) return false;
  try {
    const session = await RemoteLobby.resume({
      code: normalizeCode(saved.code), playerId: saved.playerId, token: saved.token,
    });
    saveRejoin(session);
    attach(session, { pushHash: true });
    toast('Reconnected to lobby', 'ok');
    return true;
  } catch (error) {
    clearRejoin();
    homeError(friendly(error));
    return false;
  }
}

function attach(session, { pushHash = true } = {}) {
  detach();
  app.session = session;
  saveRejoin(session);
  app.snapshot = session.snapshot;
  app.dirty = false;

  session.onUpdate((snapshot) => {
    app.snapshot = snapshot;
    onSnapshot(snapshot);
  });
  session.onError((error) => {
    if (error.fatal) {
      leaveToHome(error.message);
      return;
    }
    netStatus(error.message, 'error');
  });

  if (pushHash && !session.local) {
    const hash = `#/lobby/${session.code}`;
    if (location.hash !== hash) location.hash = hash;
  } else if (session.local && location.hash.startsWith('#/lobby/')) {
    location.hash = '#/';
  }

  showScreen('lobby');
  if (app.editor && !app.editor.settled) {
    app.editor.mount().then(() => {
      // a brand new bot opens with the cursor in the body
      const me = session.me();
      if (me && app.editor && app.editor.ready && !getCode()) {
        setCode(templateFor(me.lang), { cursor: 'body' });
      }
      renderLobby();
    });
  }
  $('lobby-code').textContent = session.code;
  netStatus(session.local ? 'practice (no server)' : 'connected', session.local ? '' : 'ok');
  renderLobby();
  if (!session.local) session.refresh().catch(() => {});
}

function detach() {
  if (!app.session) return;
  app.session.stop();
  app.session = null;
  app.snapshot = null;
}

function onSnapshot(snapshot) {
  if (!snapshot) return;
  if (snapshot.status === 'running' && snapshot.match) {
    const key = `${snapshot.code}:${snapshot.match.seed}`;
    if (app.matchKey !== key) startMatch(snapshot);
    return;
  }
  if (snapshot.status === 'lobby' && app.screen === 'match') {
    // someone reset the lobby: everyone goes back to the editor
    stopPlayback();
    app.matchKey = null;
    showScreen('lobby');
  }
  if (app.screen === 'lobby') renderLobby();
}

function renderLobby() {
  const snap = app.snapshot;
  if (!snap) return;
  const me = app.session ? app.session.me() : null;

  $('lobby-code').textContent = snap.code;
  $('roster-count').textContent = `${snap.combatants}/${MAX_COMBATANTS} fighters`;

  // ---- roster
  const roster = $('roster');
  roster.innerHTML = '';
  for (const player of snap.players) {
    const li = document.createElement('li');
    li.className = player.id === (me && me.id) ? 'me' : '';
    if (!player.online) li.classList.add('away');
    const chips = [];
    if (player.leader) chips.push('<span class="chip leader">leader</span>');
    if (player.id === (me && me.id)) chips.push('<span class="chip">you</span>');
    chips.push(player.ready
      ? '<span class="chip ready">ready</span>'
      : `<span class="chip ${player.online ? 'waiting' : 'away'}">${player.online ? 'writing' : 'away'}</span>`);
    li.innerHTML = `
      <span class="swatch" style="background:${player.color}"></span>
      <span class="who">${escapeHtml(player.name)}</span>
      <span class="lang">${player.lang === 'cpp' ? 'c++' : 'py'}</span>
      ${chips.join('')}`;
    if (me && me.leader && player.id !== me.id) {
      const kick = document.createElement('button');
      kick.className = 'icon';
      kick.title = `Remove ${player.name}`;
      kick.textContent = '×';
      kick.addEventListener('click', () => act('kick', { targetId: player.id }, 'could not remove that player'));
      li.appendChild(kick);
    }
    roster.appendChild(li);
  }
  for (const bot of snap.bots) {
    const li = document.createElement('li');
    li.innerHTML = `
      <span class="swatch" style="background:${bot.color}"></span>
      <span class="who">${escapeHtml(bot.name)}</span>
      <span class="lang">${bot.lang === 'cpp' ? 'c++' : 'py'}</span>
      <span class="chip">practice bot</span>`;
    if (me && me.leader) {
      const remove = document.createElement('button');
      remove.className = 'icon';
      remove.title = `Remove ${bot.name}`;
      remove.textContent = '×';
      remove.addEventListener('click', () => act('removebot', { botId: bot.id }, 'could not remove that bot'));
      li.appendChild(remove);
    }
    roster.appendChild(li);
  }

  // ---- leader controls
  const isLeader = !!me && me.leader;
  $('leader-panel').classList.toggle('hidden', !isLeader);
  if (isLeader) {
    if ($('map-select').value !== snap.mapId) $('map-select').value = snap.mapId;
    const blocker = startBlocker(snap);
    $('start').disabled = !!blocker || app.busy;
    $('start-hint').textContent = blocker || 'everyone is ready. Go.';
    $('add-bot').disabled = app.busy || snap.combatants >= MAX_COMBATANTS;
  } else {
    const leader = snap.players.find((p) => p.leader);
    $('lobby-hint').textContent = leader
      ? `${leader.name} starts the match once everyone is ready.`
      : 'waiting for the host…';
  }
  if (isLeader) $('lobby-hint').textContent = '';

  // ---- my editor
  syncEditor(me);
}

function syncEditor(me) {
  if (!me) return;
  const focused = app.editor ? app.editor.isFocused() : document.activeElement === $('code');
  if (!app.dirty && !focused && getCode() !== me.source) setCode(me.source);
  if (app.dirty && getCode() === me.source) app.dirty = false;

  const name = $('bot-name');
  if (document.activeElement !== name && name.value !== me.name) name.value = me.name;

  const lang = $('lang');
  if (document.activeElement !== lang && lang.value !== me.lang) lang.value = me.lang;
  if (app.editor && me.lang !== app.editor.lang) app.editor.setLanguage(me.lang);

  $('compile').classList.toggle('hidden', me.lang !== 'cpp');

  const ready = $('ready');
  ready.textContent = me.ready ? "Ready - waiting" : "I'm ready";
  ready.classList.toggle('primary', !me.ready);
  const canReady = !!me.source.trim() && (me.lang !== 'cpp' || !!me.wasm);
  ready.disabled = app.busy || (!me.ready && !canReady);
  ready.title = me.ready
    ? 'Click to cancel ready'
    : canReady
      ? 'Tell the lobby you are done'
      : me.lang === 'cpp' ? 'Compile your C++ first' : 'Write some code first';
}

async function act(type, payload, errorPrefix = 'that did not work') {
  if (!app.session) return null;
  app.busy = true;
  try {
    const result = await app.session.act(type, payload);
    return result;
  } catch (error) {
    setEditorStatus(`${errorPrefix}: ${error.message}`, 'bad');
    netStatus(error.message, 'error');
    return null;
  } finally {
    app.busy = false;
    if (app.screen === 'lobby') renderLobby();
  }
}

// ---------------------------------------------------------------- actions
async function createGame() {
  const name = homeName();
  if (!name) return homeError('put your name in first');
  homeError('');
  rememberName(name);
  setBusy($('create'), true);
  try {
    const session = await RemoteLobby.create({ name, lang: 'python', source: TEMPLATES.python });
    saveSession(session.session(), name);
    attach(session);
  } catch (error) {
    homeError(friendly(error));
  } finally {
    setBusy($('create'), false);
  }
}

async function joinGame(code) {
  const clean = normalizeCode(code || $('join-code').value);
  if (!clean) return homeError('that code does not look right');
  const name = homeName() || 'Player';
  rememberName(name);
  homeError('');
  setBusy($('join-form').querySelector('button'), true);
  try {
    const session = await RemoteLobby.join({ code: clean, name, lang: 'python', source: TEMPLATES.python });
    saveSession(session.session(), name);
    attach(session);
  } catch (error) {
    homeError(friendly(error));
  } finally {
    setBusy($('join-form').querySelector('button'), false);
  }
}

async function startPractice() {
  const name = homeName() || 'You';
  rememberName(name);
  homeError('');
  setBusy($('practice'), true);
  try {
    const session = await LocalLobby.create({ name, lang: 'python', source: TEMPLATES.python });
    attach(session);
    for (const id of ['gunner', 'phantom', 'sniper']) {
      const bot = SAMPLES.find((s) => s.id === id);
      const loaded = await sampleBot(bot);
      await session.act('addbot', loaded);
    }
    setEditorStatus('three sample bots are in. Write your bot, then start.', '');
  } catch (error) {
    homeError(friendly(error));
  } finally {
    setBusy($('practice'), false);
  }
}

function setBusy(button, busy) {
  if (button) button.disabled = busy;
}

function friendly(error) {
  const message = String((error && error.message) || error);
  if (error && error.code === 'not_found') return 'no game with that code (it may have expired)';
  if (error && error.code === 'no_store') {
    return 'This deploy has no lobby store yet. Add an Upstash Redis store in Vercel (the README has the clicks), or practice against the bots.';
  }
  if (error && (error.status === 404 || error.status === 405 || error.status === 501)) {
    return 'This build has no lobby server, so multiplayer cannot run here. Deploy it to Vercel with an Upstash store (see the README), or practice against the bots.';
  }
  return message;
}

function leaveToHome(message) {
  detach();
  clearRejoin();
  app.matchKey = null;
  stopPlayback();
  stopConfetti();
  if (location.hash && location.hash !== '#/') location.hash = '#/';
  showScreen('home');
  if (message) homeError(message);
}

async function leaveGame() {
  const session = app.session;
  if (!session) return leaveToHome('');
  if (!session.local) {
    try {
      await session.flush();
      await session.act('leave');
    } catch (_) { /* it is gone either way */ }
    dropSession(session.code);
  }
  leaveToHome('');
}

function copyText(text, button, doneText = 'Copied') {
  const done = () => {
    if (!button) return;
    const was = button.textContent;
    button.textContent = doneText;
    setTimeout(() => { button.textContent = was; }, 1400);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => window.prompt('Copy this', text));
  } else {
    window.prompt('Copy this', text);
  }
}

function copyInvite() {
  if (!app.session) return;
  const link = `${location.origin}${location.pathname}#/lobby/${app.session.code}`;
  copyText(link, $('copy-link'));
}

async function toggleReady() {
  const me = app.session && app.session.me();
  if (!me) return;
  app.busy = true;
  renderLobby();
  try {
    await app.session.flush();
    await app.session.act('ready', { ready: !me.ready });
    setEditorStatus(me.ready ? 'not ready any more' : 'you are ready. waiting for the others.', 'ok');
  } catch (error) {
    setEditorStatus(error.message, 'bad');
  } finally {
    app.busy = false;
    renderLobby();
  }
}

async function addPracticeBot() {
  const id = $('bot-pick').value;
  const sample = SAMPLES.find((s) => s.id === id);
  if (!sample) return;
  app.busy = true;
  renderLobby();
  try {
    const bot = await sampleBot(sample);
    await app.session.act('addbot', bot);
  } catch (error) {
    setEditorStatus(error.message, 'bad');
  } finally {
    app.busy = false;
    renderLobby();
  }
}

// ------------------------------------------------------------- the match
async function startMatch(snapshot) {
  const match = snapshot.match;
  app.matchKey = `${snapshot.code}:${match.seed}`;
  const key = app.matchKey;
  app.busy = false;
  showScreen('match');
  $('overlay').classList.add('hidden');
  $('feed').innerHTML = '';
  app.arena.mapId = match.mapId;
  app.meta = new Map(match.roster.map((entry) => [entry.seat, { name: entry.name, color: entry.color }]));
  app.arena.idle(match.mapId, ['the bots are warming up…', 'everyone runs the same fight']);

  const bots = match.roster.map((entry) => ({
    id: entry.seat,
    name: entry.name,
    color: entry.color,
    lang: entry.lang,
    source: entry.source,
    wasm: entry.wasm,
  }));

  setMatchStatus('simulating the match…');
  try {
    const message = await app.runner.runMatch({
      bots,
      seed: match.seed,
      mapId: match.mapId,
      tickBudgetMs: match.tickBudgetMs,
      headless: false,
    }, {
      onStatus: (text, cls) => setMatchStatus(text, cls),
      onProgress: (tick, total) => setMatchStatus(`simulating… ${Math.round((tick / total) * 100)}%`),
    });

    if (!message.frames || !message.frames.length) {
      setMatchStatus('the match produced no frames', 'error');
      return;
    }
    await countdown();
    if (app.matchKey !== key || app.screen !== 'match') return;
    // Everyone starts at the same wall-clock moment: skip whatever of the fight
    // already happened while this tab was simulating (capped, so a slow tab
    // still sees the opening). Computed after the countdown so all clients
    // line up on the same beat.
    const elapsed = Math.max(0, Date.now() - match.startedAt);
    const skip = Math.min(Math.floor((elapsed / 1000) * 30), 45, message.frames.length - 1);
    startPlayback(message.frames, message.result, match, skip);
  } catch (error) {
    setMatchStatus(error.message, 'error');
  }
}

function startPlayback(frames, result, match, startIndex = 0) {
  stopPlayback();
  playback.frames = frames;
  playback.result = result;
  playback.match = match;
  playback.mapId = match.mapId;
  playback.index = Math.max(0, Math.min(startIndex, frames.length - 1));
  playback.acc = 0;
  playback.last = performance.now();
  playback.speed = Number($('speed').value) || 1;
  playback.events = result.events || [];
  playback.eventIndex = 0;
  playback.warnZone = false;
  playback.warnSudden = false;
  playback.prevFrame = null;
  playback.test = null;
  playback.tutorial = null;
  stopConfetti();
  clearToasts();
  $('overlay').classList.add('hidden');
  $('feed').innerHTML = '';
  setMatchStatus(`seed ${result.seed} · ${result.mapName || match.mapId}`);
  sfx.play('start');
  playback.raf = requestAnimationFrame(playbackLoop);
}

function stopPlayback() {
  if (playback.raf) cancelAnimationFrame(playback.raf);
  playback.raf = 0;
  playback.frames = null;
  countdownToken += 1;
}

function playbackLoop(now) {
  if (!playback.frames) return;
  const elapsed = Math.min(200, now - playback.last);
  playback.last = now;
  playback.acc += elapsed * playback.speed;

  const lastIndex = playback.frames.length - 1;
  while (playback.acc >= FRAME_MS && playback.index < lastIndex) {
    playback.acc -= FRAME_MS;
    playback.index += 1;
  }

  const frame = playback.frames[playback.index];
  const next = playback.frames[Math.min(playback.index + 1, lastIndex)];
  app.arena.frame(frame, next, Math.min(1, playback.acc / FRAME_MS), app.meta);
  pumpFeed(frame.t);
  audioTick(playback.prevFrame, frame);
  playback.prevFrame = frame;
  const tSec = frame.t * DT;
  if (!playback.warnZone && tSec >= ZONE_WARN_AT) {
    playback.warnZone = true;
    toast('The zone closes in 10s', 'warn');
    sfx.play('warn');
  }
  if (!playback.warnSudden && tSec >= SUDDEN_WARN_AT) {
    playback.warnSudden = true;
    toast('Sudden death in 20s', 'warn');
    sfx.play('warn');
  }

  if (playback.index >= lastIndex) {
    finishPlayback();
    return;
  }
  playback.raf = requestAnimationFrame(playbackLoop);
}

function pumpFeed(tick) {
  const feed = $('feed');
  while (playback.eventIndex < playback.events.length && playback.events[playback.eventIndex].tick <= tick) {
    const event = playback.events[playback.eventIndex++];
    const item = document.createElement('li');
    item.className = event.kind;
    item.textContent = `${(event.tick / 30).toFixed(1).padStart(5, '0')}s  ${event.text}`;
    feed.appendChild(item);
    const snd = SOUND_FOR_KIND[event.kind];
    if (snd) sfx.play(snd);
  }
  feed.scrollTop = feed.scrollHeight;
}

function finishPlayback() {
  playback.raf = 0;
  const result = playback.result;
  if (!result) return;
  const winner = result.standings.find((row) => row.id === result.winnerId);
  setMatchStatus(`finished · ${result.reason} · seed ${result.seed}`);
  clearToasts();
  sfx.play('end');
  showResult(result, winner);
}

function framesHash(frames) {
  let h = 2166136261 >>> 0;
  const mix = (v) => {
    h ^= Math.round((Number.isFinite(v) ? v : 0) * 1000) | 0;
    h = Math.imul(h, 16777619) >>> 0;
  };
  for (const frame of frames) {
    mix(frame.t);
    mix(frame.zone[0]);
    mix(frame.zone[1]);
    for (const tank of frame.tanks) for (const v of tank) mix(v);
    for (const bullet of frame.bullets) for (const v of bullet) mix(v);
  }
  return (h >>> 0).toString(16);
}

// ------------------------------------------------- result celebration
// Confetti for the result overlay: DOM pieces with real gravity, spawned only
// for a winner (a draw gets none). Independent of the arena particle system —
// the overlay sits above the canvas.
const CONFETTI_COLORS = ['#5eead4', '#f472b6', '#fbbf24', '#93c5fd', '#a78bfa', '#f87171'];
let confettiRaf = 0;

function stopConfetti() {
  if (confettiRaf) cancelAnimationFrame(confettiRaf);
  confettiRaf = 0;
  document.querySelectorAll('#overlay .confetti').forEach((el) => el.remove());
}

function celebrate() {
  stopConfetti();
  const overlay = $('overlay');
  const layer = document.createElement('div');
  layer.className = 'confetti';
  overlay.appendChild(layer);
  const pieces = [];
  for (let i = 0; i < 50; i += 1) {
    const el = document.createElement('i');
    el.style.left = `${4 + Math.random() * 92}%`;
    el.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    layer.appendChild(el);
    pieces.push({
      el,
      y: -12 - Math.random() * 60,
      vy: 30 + Math.random() * 80,
      sway: Math.random() * Math.PI * 2,
      rot: Math.random() * 360,
      vr: (Math.random() - 0.5) * 320,
    });
  }
  const GRAVITY = 240;
  const deadline = performance.now() + 7000;
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const floor = overlay.clientHeight || 600;
    let alive = false;
    for (const p of pieces) {
      p.vy += GRAVITY * dt;
      p.y += p.vy * dt;
      p.sway += dt * 2.4;
      p.rot += p.vr * dt;
      p.el.style.transform = `translate(${Math.sin(p.sway) * 22}px, ${p.y}px) rotate(${p.rot}deg)`;
      if (p.y < floor + 30) alive = true;
    }
    if (alive && now < deadline && layer.isConnected) {
      confettiRaf = requestAnimationFrame(step);
    } else {
      layer.remove();
      confettiRaf = 0;
    }
  };
  confettiRaf = requestAnimationFrame(step);
}

function showResult(result, winner) {
  const overlay = $('overlay');
  stopConfetti();
  const winnerName = winner ? winner.name : 'Nobody';
  const isDraw = result.winnerId === null;
  const title = isDraw ? 'Draw' : `${winnerName} wins`;
  const rows = result.standings.map((row) => {
    const color = (app.meta.get(row.id) || {}).color || '#8b98a9';
    const status = row.status === 'alive' ? 'alive' : row.status;
    return `<tr>
      <td><span class="swatch" style="background:${color}"></span>${escapeHtml(row.name)}</td>
      <td>${Math.round(row.hp)}</td>
      <td>${Math.round(row.damage)}</td>
      <td>${row.kills}</td>
      <td>${status}${row.strikes ? ` (${row.strikes} strike${row.strikes > 1 ? 's' : ''})` : ''}</td>
    </tr>`;
  }).join('');

  const failures = (result.failures || [])
    .map((f) => `<p class="sub bad">${escapeHtml(f.name)}: ${escapeHtml(f.message)}</p>`)
    .join('');

  const logs = result.logs && Object.keys(result.logs).length
    ? `<pre class="logs">${Object.entries(result.logs)
      .map(([name, lines]) => `${escapeHtml(name)}:\n${lines.map(escapeHtml).join('\n')}`)
      .join('\n\n')}</pre>`
    : '';

  const hash = playback.frames ? framesHash(playback.frames) : '';

  // Extra actions depend on how this match was started: a Test run can hand
  // the bot back to the editor, a tutorial step offers the next one.
  let extra = `<div class="row result-actions">
      <button id="share-match" class="primary">Share this match</button>
    </div>`;
  if (playback.test) {
    extra += `<div class="row result-actions">
      <button id="copy-test-bot">Copy this bot to editor</button>
    </div>`;
  }
  if (playback.tutorial) {
    const last = playback.tutorial.step >= TUTORIAL_STEPS.length - 1;
    extra += `<div class="row result-actions">
      <button id="tut-next" class="primary">${last ? 'Enter the arena' : 'Next step'}</button>
      <button id="tut-skip">Skip tutorial</button>
    </div>`;
  }

  overlay.innerHTML = `
    <h2${isDraw ? '' : ' class="win"'}>${escapeHtml(title)}</h2>
    <p class="sub">${escapeHtml(result.reason)} · seed ${result.seed} · ${result.time.toFixed(1)}s ·
      ${result.ticks} ticks${hash ? ` · match ${hash}` : ''}</p>
    ${extra}
    <table>
      <thead><tr><th>bot</th><th>hp</th><th>damage</th><th>kills</th><th>status</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${failures}
    ${logs}
    <div class="row">
      <button id="back-to-lobby" class="primary">${app.session ? 'Back to lobby' : 'Back home'}</button>
      <button id="watch-again">Watch again</button>
    </div>
  `;
  overlay.classList.remove('hidden');
  if (!isDraw) celebrate();

  overlay.querySelector('#share-match').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    try {
      const token = await encodeMatchToken(playback.match);
      copyText(`${location.origin}${location.pathname}#/match/${token}`, button, 'Link copied');
    } catch (error) {
      button.textContent = error.message || 'Too big to share';
      setTimeout(() => { button.textContent = 'Share this match'; }, 2400);
    }
  });
  overlay.querySelector('#watch-again').addEventListener('click', () => {
    if (playback.frames && playback.match) {
      // startPlayback clears the test/tutorial markers; keep them so the
      // result screen offers the same extra actions after a re-watch.
      const test = playback.test;
      const tut = playback.tutorial;
      startPlayback(playback.frames, playback.result, playback.match, 0);
      playback.test = test;
      playback.tutorial = tut;
    }
  });
  overlay.querySelector('#back-to-lobby').addEventListener('click', async () => {
    const session = app.session;
    app.matchKey = null;
    stopPlayback();
    if (!session) {
      leaveToHome('');
      return;
    }
    if (app.snapshot && app.snapshot.status === 'running') {
      try {
        await session.act('reset');
      } catch (error) {
        netStatus(error.message, 'error');
      }
    }
    showScreen('lobby');
    renderLobby();
  });

  const copyBot = overlay.querySelector('#copy-test-bot');
  if (copyBot && playback.test) {
    copyBot.addEventListener('click', () => {
      const source = playback.test.source;
      setCode(source);
      app.dirty = true;
      copyBot.textContent = 'Copied to editor';
      copyBot.disabled = true;
      if (app.session) {
        app.session.act('save', { source }).then(() => {
          app.dirty = false;
          setEditorStatus('the tested bot is back in the editor', 'ok');
          toast('Bot copied to editor', 'ok');
          renderLobby();
        }).catch((error) => setEditorStatus(error.message, 'bad'));
      } else {
        setEditorStatus('the tested bot is back in the editor', 'ok');
        toast('Bot copied to editor', 'ok');
      }
    });
  }

  const tutNext = overlay.querySelector('#tut-next');
  if (tutNext && playback.tutorial) {
    tutNext.addEventListener('click', () => {
      const step = playback.tutorial.step;
      if (step >= TUTORIAL_STEPS.length - 1) {
        finishTutorial();
        return;
      }
      tutorialStep = step + 1;
      saveTutorial(tutorialStep);
      showTutorialCard();
      watchTutorialStep().catch((error) => setMatchStatus(error.message, 'error'));
    });
  }
  const tutSkip = overlay.querySelector('#tut-skip');
  if (tutSkip) tutSkip.addEventListener('click', skipTutorial);
}

// --------------------------------------------------------------- the test
function onCodeChange(text) {
  app.dirty = true;
  const me = app.session && app.session.me();
  if (!me) return;
  const patch = { source: text };
  if (me.lang === 'cpp' && me.wasm) {
    // editing C++ invalidates the compiled module
    patch.wasm = '';
  }
  app.session.save(patch);
}

// Simulate a local (non-lobby) fight and play it back with the full game-feel
// pipeline: countdown, particles, audio, toasts, result overlay. Used by Test
// mode and the tutorial; shared replays go through openSharedMatch instead.
// `roster` entries need {seat,name,color,lang,source,wasm} so the share-link
// codec and standings colors work the same as a lobby match.
async function watchLocalMatch({ roster, seed, mapId, tickBudgetMs = 25, idleLines = [], progressPrefix = 'simulating' }) {
  const key = `local:${seed}:${Math.random().toString(36).slice(2, 8)}`;
  app.matchKey = key;
  app.meta = new Map(roster.map((entry) => [entry.seat, { name: entry.name, color: entry.color }]));
  app.arena.mapId = mapId;
  app.arena.idle(mapId, idleLines.length ? idleLines : ['the bots are warming up…']);
  showScreen('match');
  $('match-code').textContent = app.snapshot ? app.snapshot.code : 'test';
  $('overlay').classList.add('hidden');
  $('feed').innerHTML = '';
  const match = { seed, mapId, tickBudgetMs, startedAt: Date.now(), roster };
  // Worker and sim key combatants by `id`; roster/share-link entries use `seat`.
  const bots = roster.map((entry) => ({
    id: entry.seat,
    name: entry.name,
    color: entry.color,
    lang: entry.lang,
    source: entry.source,
    wasm: entry.wasm,
  }));
  setMatchStatus(`${progressPrefix}…`);
  const message = await app.runner.runMatch({
    bots, seed, mapId, tickBudgetMs, headless: false,
  }, {
    onStatus: (text, cls) => setMatchStatus(text, cls),
    onProgress: (tick, total) => setMatchStatus(`${progressPrefix}… ${Math.round((tick / total) * 100)}%`),
  });
  if (!message.frames || !message.frames.length) {
    setMatchStatus('the match produced no frames', 'error');
    return null;
  }
  await countdown();
  if (app.matchKey !== key || app.screen !== 'match') return null;
  startPlayback(message.frames, message.result, match, 0);
  return message;
}

async function testBot() {
  const me = app.session && app.session.me();
  if (!me || !me.source.trim()) return setEditorStatus('write some code first', 'bad');
  if (me.lang === 'cpp' && !me.wasm) return setEditorStatus('compile your C++ first', 'bad');
  const opponent = SAMPLES.find((s) => s.id === $('test-opp').value) || SAMPLES[0];
  const mapId = $('test-map').value || 'yard';
  setEditorStatus(`setting up a fight against ${opponent.name}…`, 'working');
  try {
    const foe = await sampleBot(opponent);
    const you = {
      seat: 1, name: me.name || 'You', color: '#5eead4',
      lang: me.lang, source: me.source, wasm: me.wasm,
    };
    const them = {
      seat: 2, name: foe.name, color: '#f472b6',
      lang: foe.lang, source: foe.source, wasm: foe.wasm,
    };
    const message = await watchLocalMatch({
      roster: [you, them],
      seed: Math.floor(Math.random() * 0x7fffffff) || 1,
      mapId,
      idleLines: [`you vs ${foe.name}`, 'watch it fight — full game feel'],
      progressPrefix: 'simulating the practice match',
    });
    if (!message) return;
    playback.test = { source: me.source, name: me.name || 'You' };
    const failure = (message.result.failures || []).find((f) => f.id === 1);
    if (failure) {
      setEditorStatus(`your bot did not load: ${failure.message}`, 'bad');
      return;
    }
    const mine = message.result.standings.find((row) => row.id === 1);
    const strike = mine && mine.note ? ` · ${mine.note}` : '';
    setEditorStatus(`practice match done${strike}`, 'ok');
  } catch (error) {
    setEditorStatus(error.message, 'bad');
    if (app.screen === 'match') {
      showScreen('lobby');
      renderLobby();
    }
  }
}

// ------------------------------------------------------------- tutorial
// Three guided steps (shared/templates.js TUTORIAL_STEPS): each patches the
// bot and runs a watchable seed-42 fight vs Rookie. Progress lives in
// sessionStorage so a refresh resumes where the player left off.
const TUTORIAL_KEY = 'codebattle.tutorial.v1';
let tutorialStep = -1;
let tutorialRunning = false;

function loadTutorial() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(TUTORIAL_KEY) || 'null');
    return parsed && Number.isInteger(parsed.step) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function saveTutorial(step) {
  try {
    sessionStorage.setItem(TUTORIAL_KEY, JSON.stringify({ step }));
  } catch (_) { /* private mode: tutorial just restarts next time */ }
}

function clearTutorial() {
  try {
    sessionStorage.removeItem(TUTORIAL_KEY);
  } catch (_) { /* ignore */ }
}

function showTutorialCard() {
  const card = $('tutorial-card');
  if (app.screen !== 'home' || tutorialStep < 0 || tutorialStep >= TUTORIAL_STEPS.length) {
    card.classList.add('hidden');
    return;
  }
  const step = TUTORIAL_STEPS[tutorialStep];
  $('tutorial-title').textContent = step.title;
  $('tutorial-blurb').textContent = step.blurb;
  $('tutorial-watch').textContent = tutorialStep === 0 ? 'Watch it fight' : 'Watch the next step fight';
  card.classList.remove('hidden');
}

function maybeResumeTutorial() {
  if (app.session || tutorialStep >= 0) return;
  const saved = loadTutorial();
  if (saved && saved.step >= 0 && saved.step < TUTORIAL_STEPS.length) {
    tutorialStep = saved.step;
    showTutorialCard();
  }
}

function startTutorial() {
  const saved = loadTutorial();
  tutorialStep = saved && saved.step >= 0 && saved.step < TUTORIAL_STEPS.length ? saved.step : 0;
  saveTutorial(tutorialStep);
  if (app.session) detach();
  app.matchKey = null;
  showScreen('home');
  showTutorialCard();
  homeError('');
}

async function watchTutorialStep() {
  if (tutorialRunning || playback.raf) return;
  if (tutorialStep < 0 || tutorialStep >= TUTORIAL_STEPS.length) return;
  tutorialRunning = true;
  try {
    const step = TUTORIAL_STEPS[tutorialStep];
    const rookie = await sampleBot(SAMPLES[0]);
    const you = {
      seat: 1, name: 'You', color: '#5eead4', lang: 'python', source: step.source, wasm: '',
    };
    const them = {
      seat: 2, name: rookie.name, color: '#f472b6',
      lang: rookie.lang, source: rookie.source, wasm: rookie.wasm,
    };
    const message = await watchLocalMatch({
      roster: [you, them],
      seed: TUTORIAL_SEED,
      mapId: 'yard',
      idleLines: [step.title.toLowerCase(), 'seed 42 · the same fight every time'],
      progressPrefix: 'tutorial match',
    });
    if (message) playback.tutorial = { step: tutorialStep };
  } finally {
    tutorialRunning = false;
  }
}

function skipTutorial() {
  tutorialStep = -1;
  playback.tutorial = null;
  clearTutorial();
  showTutorialCard();
  if (app.screen === 'match') leaveToHome('');
}

async function finishTutorial() {
  tutorialStep = -1;
  playback.tutorial = null;
  clearTutorial();
  showTutorialCard();
  const source = TUTORIAL_STEPS[TUTORIAL_STEPS.length - 1].source;
  const name = homeName() || 'You';
  rememberName(name);
  homeError('');
  try {
    const session = await LocalLobby.create({ name, lang: 'python', source });
    for (const id of ['gunner', 'phantom', 'sniper']) {
      const bot = SAMPLES.find((s) => s.id === id);
      const loaded = await sampleBot(bot);
      await session.act('addbot', loaded);
    }
    attach(session);
    setCode(source);
    setEditorStatus('tutorial done — this is your bot. Edit it, then start the match.', 'ok');
  } catch (error) {
    homeError(friendly(error));
    showScreen('home');
  }
}

async function compileMine() {
  const me = app.session && app.session.me();
  if (!me) return;
  if (!me.source.trim()) return setEditorStatus('there is no C++ to compile', 'bad');
  $('compile').disabled = true;
  setEditorStatus('fetching the C++ toolchain…', 'working');
  try {
    const bytes = await app.runner.compile(me.source, (text) => setEditorStatus(text, 'working'));
    const wasm = bytesToBase64(bytes);
    await app.session.act('save', { wasm, source: me.source, lang: 'cpp' });
    setEditorStatus(`compiled: ${bytes.length} bytes of wasm. Now you can ready up.`, 'ok');
  } catch (error) {
    setEditorStatus(error.message, 'bad');
  } finally {
    $('compile').disabled = false;
    renderLobby();
  }
}

// ---------------------------------------------------------------- wiring
function fillSelects() {
  $('map-select').innerHTML = MAPS.map((map) => `<option value="${map.id}">${map.name}</option>`).join('');
  $('bot-pick').innerHTML = SAMPLES
    .map((s) => `<option value="${s.id}">${s.name} — ${s.blurb}</option>`)
    .join('');
  $('sample').innerHTML = '<option value="">load a sample…</option>'
    + '<option value="template">start over (blank template)</option>'
    + SAMPLES.map((s) => `<option value="${s.id}">${s.name} (${s.lang})</option>`).join('');
  $('test-opp').innerHTML = SAMPLES
    .filter((s) => s.lang === 'python')
    .map((s) => `<option value="${s.id}">${s.name}</option>`)
    .join('');
  $('test-map').innerHTML = MAPS.map((m) => `<option value="${m.id}">${m.name}</option>`).join('');
}

function wire() {
  $('create').addEventListener('click', createGame);
  $('join-form').addEventListener('submit', (event) => {
    event.preventDefault();
    joinGame();
  });
  $('practice').addEventListener('click', startPractice);
  $('tutorial').addEventListener('click', startTutorial);
  $('tutorial-watch').addEventListener('click', () => {
    watchTutorialStep().catch((error) => homeError(error.message));
  });
  $('tutorial-skip').addEventListener('click', skipTutorial);
  $('join-code').addEventListener('input', () => {
    $('join-code').value = $('join-code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
  $('home-name').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') createGame();
  });

  $('copy-link').addEventListener('click', copyInvite);
  $('leave').addEventListener('click', leaveGame);
  $('start').addEventListener('click', () => act('start', {}, 'could not start'));
  $('map-select').addEventListener('change', (event) => act('setmap', { mapId: event.target.value }, 'could not change the map'));
  $('add-bot').addEventListener('click', addPracticeBot);
  $('ready').addEventListener('click', toggleReady);
  $('test').addEventListener('click', testBot);
  $('compile').addEventListener('click', compileMine);

  const code = $('code');
  code.addEventListener('input', () => onCodeChange(code.value));
  code.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = code;
    code.value = `${value.slice(0, start)}    ${value.slice(end)}`;
    code.selectionStart = code.selectionEnd = start + 4;
    code.dispatchEvent(new Event('input'));
  });

  app.editor = new CodeEditor({
    host: $('code-host'),
    fallback: code,
    onChange: onCodeChange,
  });

  $('bot-name').addEventListener('input', () => {
    if (app.session) app.session.save({ name: $('bot-name').value });
  });
  $('bot-name').addEventListener('blur', () => {
    const me = app.session && app.session.me();
    if (me && !$('bot-name').value.trim()) $('bot-name').value = me.name;
  });

  $('lang').addEventListener('change', async () => {
    const me = app.session && app.session.me();
    if (!me) return;
    const lang = $('lang').value;
    if (app.editor) app.editor.setLanguage(lang);
    const current = getCode();
    const patch = { lang, wasm: '' };

    if (isTemplate(current)) {
      // untouched scaffolding: give them the other language's version
      patch.source = templateFor(lang);
      setCode(patch.source, { cursor: 'body', focus: true });
      app.dirty = false;
      setEditorStatus(lang === 'cpp'
        ? 'C++ template loaded. Press Compile when you are done; it builds to wasm in this browser.'
        : 'Python template loaded. It runs in the page, no build step.', '');
    } else {
      patch.source = current;
      setEditorStatus(`kept your code and switched to ${lang === 'cpp' ? 'C++' : 'Python'}. `
        + 'Load a sample if you want to start over in the other language.', '');
    }

    if (app.session.local) await app.session.act('save', patch);
    else {
      app.session.save(patch);
      await app.session.flush();
    }
    renderLobby();
  });

  $('sample').addEventListener('change', async (event) => {
    const choice = event.target.value;
    event.target.value = '';
    if (choice === 'template') {
      const lang = $('lang').value === 'cpp' ? 'cpp' : 'python';
      const source = templateFor(lang);
      setCode(source, { cursor: 'body', focus: true });
      app.dirty = false;
      if (app.session) await app.session.act('save', { source, lang, wasm: '' });
      setEditorStatus('blank template loaded. The comment block at the top lists everything you can call.', 'ok');
      renderLobby();
      return;
    }
    const sample = SAMPLES.find((s) => s.id === choice);
    if (!sample) return;
    try {
      const bot = await sampleBot(sample);
      setCode(bot.source);
      app.dirty = false;
      if (app.session) {
        await app.session.act('save', { source: bot.source, lang: bot.lang, wasm: bot.wasm });
      }
      setEditorStatus(`${sample.name} loaded. Read it, change it, make it yours.`, 'ok');
      renderLobby();
    } catch (error) {
      setEditorStatus(error.message, 'bad');
    }
  });

  $('speed').addEventListener('change', () => {
    playback.speed = Number($('speed').value) || 1;
  });

  window.addEventListener('hashchange', () => { route().catch(() => {}); });

  window.addEventListener('beforeunload', () => {
    if (app.session && !app.session.local) app.session.flushSoon(0);
  });

  // Browsers only allow audio after a user gesture: the first click or key
  // anywhere builds the AudioContext so the match sounds are ready.
  for (const ev of ['pointerdown', 'keydown']) {
    window.addEventListener(ev, () => sfx.ensure(), { once: false });
  }
}

function codeFromHash() {
  const match = location.hash.match(/^#\/lobby\/([A-Za-z0-9]+)/);
  return match ? normalizeCode(match[1]) : '';
}

function matchTokenFromHash() {
  const match = location.hash.match(/^#\/match\/(.+)$/);
  return match ? match[1] : null;
}

// A #/match/<token> link is a viewer-only replay: decode the roster, run the
// same deterministic sim, watch it. No lobby, no editor, no session.
async function openSharedMatch(token) {
  let decoded;
  try {
    decoded = await decodeMatchToken(token);
  } catch (error) {
    return showMatchError(error.message || 'that match link is not valid');
  }
  if (!MAPS.some((m) => m.id === decoded.mapId)) {
    return showMatchError('that match link names an unknown map');
  }
  detach();
  app.matchKey = `share:${decoded.seed}`;
  app.meta = new Map(decoded.roster.map((entry) => [entry.seat, { name: entry.name, color: entry.color }]));
  app.arena.mapId = decoded.mapId;
  app.arena.idle(decoded.mapId, ['replaying a shared match…', 'same seed, same bots, same fight']);
  showScreen('match');
  $('match-code').textContent = 'shared';
  $('overlay').classList.add('hidden');
  $('feed').innerHTML = '';
  setMatchStatus('replaying a shared match…');
  try {
    const message = await app.runner.runMatch({
      bots: decoded.bots,
      seed: decoded.seed,
      mapId: decoded.mapId,
      tickBudgetMs: decoded.tickBudgetMs,
      headless: false,
    }, {
      onStatus: (text, cls) => setMatchStatus(text, cls),
      onProgress: (tick, total) => setMatchStatus(`replaying… ${Math.round((tick / total) * 100)}%`),
    });
    if (!message.frames || !message.frames.length) {
      return showMatchError('the match produced no frames');
    }
    const match = {
      seed: decoded.seed,
      mapId: decoded.mapId,
      tickBudgetMs: decoded.tickBudgetMs,
      startedAt: Date.now(),
      roster: decoded.roster,
    };
    await countdown();
    if (app.matchKey !== `share:${decoded.seed}` || app.screen !== 'match') return;
    startPlayback(message.frames, message.result, match, 0);
  } catch (error) {
    showMatchError(error.message || 'the match could not be replayed');
  }
}

function showMatchError(message) {
  showScreen('match');
  $('match-code').textContent = 'shared';
  setMatchStatus('could not open this match', 'error');
  const overlay = $('overlay');
  overlay.innerHTML = `
    <h2>Bad match link</h2>
    <p class="sub">${escapeHtml(message)}</p>
    <div class="row"><button id="match-error-home" class="primary">Back home</button></div>
  `;
  overlay.classList.remove('hidden');
  overlay.querySelector('#match-error-home').addEventListener('click', () => leaveToHome(''));
}

async function route() {
  const shared = matchTokenFromHash();
  if (shared !== null) {
    await openSharedMatch(shared);
    return;
  }
  const code = codeFromHash();
  if (!code) {
    if (app.session) detach();
    showScreen('home');
    return;
  }
  if (app.session && app.session.code === code) {
    showScreen('lobby');
    renderLobby();
    return;
  }
  const sessions = loadSessions();
  const saved = sessions[code];
  if (saved && saved.playerId && saved.token) {
    showScreen('home');
    $('home-error').textContent = '';
    try {
      const session = await RemoteLobby.resume(saved);
      attach(session, { pushHash: false });
      toast('Reconnected to lobby', 'ok');
      return;
    } catch (error) {
      dropSession(code);
      homeError(friendly(error));
    }
  }
  showScreen('home');
  $('join-code').value = code;
  if (!$('home-name').value) $('home-name').value = rememberedName();
  $('home-name').focus();
  homeError('joining? put your name in and press Join.');
}

function init() {
  app.arena = new Arena($('arena'));
  app.arena.mapId = MAPS[0].id;
  app.arena.idle(MAPS[0].id, ['Write a bot. It fights on its own.', 'Create a game and invite your friends.']);
  fillSelects();
  wire();

  $('home-name').value = rememberedName();
  $('repo-link').href = REPO_URL;

  if (location.hash.startsWith('#/lobby/') || location.hash.startsWith('#/match/')) {
    route().catch((error) => homeError(error.message));
  } else {
    // Rejoin runs before the home join form is shown: a returning player lands
    // back in their lobby (or straight into a running match) with one fetch.
    tryRejoin().then((rejoined) => {
      if (rejoined) return;
      showScreen('home');
      $('home-name').value = rememberedName();
      $('home-name').focus();
    }).catch(() => {
      showScreen('home');
      $('home-name').focus();
    });
  }

  // Warm Pyodide up while the player is still typing their name.
  setTimeout(() => {
    try {
      app.runner.preload((text, cls) => {
        if (app.screen === 'lobby' && cls === 'working') setEditorStatus(text, 'working');
      });
    } catch (_) { /* no worker support: the match will say so */ }
  }, 600);
}

init();

// A handle for the browser test harness and for debugging a live page.
globalThis.codebattle = app;
