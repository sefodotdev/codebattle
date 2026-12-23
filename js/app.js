/**
 * The game: home -> lobby -> match.
 *
 * Home is the menu (create, join with a code, practice). The lobby is where
 * everyone writes their bot and readies up; it is a small server-side document
 * that every client polls. The match is local: the lobby hands out a seed and a
 * roster, and every browser simulates the same fight, so nobody streams frames
 * and everyone sees the same winner.
 */
import { MAPS } from './sim.js';
import { Arena } from './render.js';
import { MatchRunner, bytesToBase64 } from './match-runner.js';
import { RemoteLobby, LocalLobby } from './lobby-client.js';
import { startBlocker, normalizeCode, MAX_COMBATANTS } from '../shared/lobby.js';
import { TEMPLATES, templateFor, isTemplate } from '../shared/templates.js';
import { CodeEditor } from './editor.js';

const REPO_URL = 'https://github.com/sefodotdev/codebattle';
const SESSION_KEY = 'codebattle.sessions.v2';
const NAME_KEY = 'codebattle.name.v1';
const FRAME_MS = 1000 / 30;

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
};

// ---------------------------------------------------------------- screens
function showScreen(name) {
  app.screen = name;
  for (const id of ['home', 'lobby', 'match']) {
    $(`screen-${id}`).classList.toggle('active', id === name);
  }
  if (name === 'match') $('match-code').textContent = app.snapshot ? app.snapshot.code : '-----';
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
function attach(session, { pushHash = true } = {}) {
  detach();
  app.session = session;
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
  app.matchKey = null;
  stopPlayback();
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

function copyInvite() {
  if (!app.session) return;
  const link = `${location.origin}${location.pathname}#/lobby/${app.session.code}`;
  const done = () => {
    $('copy-link').textContent = 'Copied';
    setTimeout(() => { $('copy-link').textContent = 'Copy invite link'; }, 1400);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(link).then(done).catch(() => window.prompt('Copy this link', link));
  } else {
    window.prompt('Copy this link', link);
  }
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
    // Everyone starts at the same wall-clock moment: skip whatever of the fight
    // already happened while this tab was simulating (capped, so a slow tab
    // still sees the opening).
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
  $('overlay').classList.add('hidden');
  $('feed').innerHTML = '';
  setMatchStatus(`seed ${result.seed} · ${result.mapName || match.mapId}`);
  playback.raf = requestAnimationFrame(playbackLoop);
}

function stopPlayback() {
  if (playback.raf) cancelAnimationFrame(playback.raf);
  playback.raf = 0;
  playback.frames = null;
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
  }
  feed.scrollTop = feed.scrollHeight;
}

function finishPlayback() {
  playback.raf = 0;
  const result = playback.result;
  if (!result) return;
  const winner = result.standings.find((row) => row.id === result.winnerId);
  setMatchStatus(`finished · ${result.reason} · seed ${result.seed}`);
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

function showResult(result, winner) {
  const overlay = $('overlay');
  const winnerName = winner ? winner.name : 'Nobody';
  const title = result.winnerId === null ? 'Draw' : `${winnerName} wins`;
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

  overlay.innerHTML = `
    <h2>${escapeHtml(title)}</h2>
    <p class="sub">${escapeHtml(result.reason)} · seed ${result.seed} · ${result.time.toFixed(1)}s ·
      ${result.ticks} ticks${hash ? ` · match ${hash}` : ''}</p>
    <table>
      <thead><tr><th>bot</th><th>hp</th><th>damage</th><th>kills</th><th>status</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${failures}
    ${logs}
    <div class="row">
      <button id="back-to-lobby" class="primary">Back to lobby</button>
      <button id="watch-again">Watch again</button>
    </div>
  `;
  overlay.classList.remove('hidden');

  overlay.querySelector('#watch-again').addEventListener('click', () => {
    if (playback.frames && playback.match) startPlayback(playback.frames, playback.result, playback.match, 0);
  });
  overlay.querySelector('#back-to-lobby').addEventListener('click', async () => {
    const session = app.session;
    app.matchKey = null;
    stopPlayback();
    if (session && app.snapshot && app.snapshot.status === 'running') {
      try {
        await session.act('reset');
      } catch (error) {
        netStatus(error.message, 'error');
      }
    }
    showScreen('lobby');
    renderLobby();
  });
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

async function testBot() {
  const me = app.session && app.session.me();
  if (!me || !me.source.trim()) return setEditorStatus('write some code first', 'bad');
  if (me.lang === 'cpp' && !me.wasm) return setEditorStatus('compile your C++ first', 'bad');
  setEditorStatus('running a practice match…', 'working');
  try {
    const sample = await sampleBot(SAMPLES[0]);
    const bots = [
      { id: 1, name: me.name || 'You', color: '#5eead4', lang: me.lang, source: me.source, wasm: me.wasm },
      { id: 2, name: sample.name, color: '#f472b6', lang: sample.lang, source: sample.source, wasm: sample.wasm },
    ];
    const { result } = await app.runner.runMatch({
      bots,
      seed: 7,
      mapId: app.snapshot ? app.snapshot.mapId : 'yard',
      tickBudgetMs: 25,
      headless: true,
    }, { onStatus: (text) => setEditorStatus(text, 'working') });

    const mine = result.standings.find((row) => row.id === 1);
    const failure = (result.failures || []).find((f) => f.id === 1);
    if (failure) {
      setEditorStatus(`your bot did not load: ${failure.message}`, 'bad');
      return;
    }
    const verdict = result.winnerId === 1 ? 'you won' : result.winnerId === null ? 'a draw' : 'you lost';
    const strike = mine && mine.note ? ` · ${mine.note}` : '';
    setEditorStatus(`practice match: ${verdict} in ${result.time.toFixed(1)}s${strike}`, verdict === 'you lost' ? '' : 'ok');
  } catch (error) {
    setEditorStatus(error.message, 'bad');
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
}

function wire() {
  $('create').addEventListener('click', createGame);
  $('join-form').addEventListener('submit', (event) => {
    event.preventDefault();
    joinGame();
  });
  $('practice').addEventListener('click', startPractice);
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
}

function codeFromHash() {
  const match = location.hash.match(/^#\/lobby\/([A-Za-z0-9]+)/);
  return match ? normalizeCode(match[1]) : '';
}

async function route() {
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

  if (location.hash.startsWith('#/lobby/')) {
    route().catch((error) => homeError(error.message));
  } else {
    showScreen('home');
    $('home-name').focus();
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
