/**
 * The page: bot editors on the right, arena on the left.
 *
 * The match itself runs in js/worker.js. This file only sends it the bot
 * sources, draws the frames that come back, and stays responsive. C++ bots are
 * compiled here (the toolchain is fetched on first use) and sent as wasm bytes.
 */

import { MAPS, ARENA_HW, ARENA_HH } from './sim.js';
import { compileCpp } from './wasm-runtime.js';

const REPO_URL = 'https://github.com/sefodotdev/codebattle';
const COLORS = ['#5eead4', '#f472b6', '#fbbf24', '#a78bfa', '#60a5fa', '#fb923c', '#34d399', '#f87171'];
const STORAGE_KEY = 'codebattle.bots.v2';
const SAMPLES = [
  { id: 'rookie', name: 'Rookie', lang: 'python', file: 'bots/rookie.py' },
  { id: 'gunner', name: 'Gunner', lang: 'python', file: 'bots/gunner.py' },
  { id: 'phantom', name: 'Phantom', lang: 'python', file: 'bots/phantom.py' },
  { id: 'sniper', name: 'Sniper', lang: 'cpp', file: 'bots/cpp/sniper.cpp', wasm: 'bots/cpp/sniper.wasm' },
];
const FRAME_MS = 1000 / 30;
const WATCHDOG_IDLE_MS = 90000;
const WATCHDOG_RUN_MS = 6000;

// ------------------------------------------------------------------ dom
const $ = (id) => document.getElementById(id);
const canvas = $('arena');
const ctx = canvas.getContext('2d');
const W = canvas.width;
const H = canvas.height;
const PAD = 20;

const els = {
  run: $('run'),
  series: $('series'),
  seed: $('seed'),
  map: $('map'),
  speed: $('speed'),
  budget: $('budget'),
  status: $('status'),
  feed: $('feed'),
  overlay: $('overlay'),
  botList: $('bot-list'),
  botCount: $('bot-count'),
  addBot: $('add-bot'),
  loadSamples: $('load-samples'),
  docs: $('docs-link'),
  repo: $('repo-link'),
};

// ------------------------------------------------------------------ state
const state = {
  bots: [],
  nextId: 1,
  active: new Map(),
  result: null,
};

let worker = null;
let current = null;
let lastCall = null;
let watchdog = 0;
let phase = 'idle';

const playback = {
  frames: null,
  index: 0,
  acc: 0,
  last: 0,
  speed: 1,
  raf: 0,
  events: [],
  eventIndex: 0,
};

// ------------------------------------------------------------------ helpers
function setStatus(text, cls = '') {
  els.status.textContent = text;
  els.status.className = `status ${cls}`.trim();
}

function lerp(a, b, t) { return a + (b - a) * t; }

function lerpAngle(a, b, t) {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

function toScreen(x, y) { return [x + ARENA_HW + PAD, y + ARENA_HH + PAD]; }
function pickColor(index) { return COLORS[index % COLORS.length]; }

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

// ------------------------------------------------------------------ samples
async function fetchText(path) {
  // revalidate, so an edited sample bot is never served from a stale cache
  const response = await fetch(path, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.text();
}

async function loadSample(sample) {
  const source = await fetchText(sample.file);
  const bot = {
    id: 0,
    name: sample.name,
    color: pickColor(0),
    lang: sample.lang,
    source,
    wasm: '',
  };
  if (sample.wasm) {
    const response = await fetch(sample.wasm, { cache: 'no-cache' });
    if (response.ok) bot.wasm = bytesToBase64(new Uint8Array(await response.arrayBuffer()));
  }
  return bot;
}

async function loadSamples(replace = true) {
  const loaded = [];
  for (const sample of SAMPLES) {
    const bot = await loadSample(sample);
    bot.id = loaded.length + 1;
    bot.color = pickColor(loaded.length);
    loaded.push(bot);
  }
  if (replace) {
    state.bots = loaded;
    state.nextId = loaded.length + 1;
    renderBots();
  }
  save();
}

function addBot(bot) {
  const id = state.nextId++;
  state.bots.push({
    id,
    name: bot.name || `Bot ${id}`,
    color: bot.color || pickColor(state.bots.length),
    lang: bot.lang || 'python',
    source: bot.source || '',
    wasm: bot.wasm || '',
  });
  renderBots();
  save();
}

function removeBot(id) {
  state.bots = state.bots.filter((bot) => bot.id !== id);
  renderBots();
  save();
}

// ------------------------------------------------------------------ bot cards
function renderBots() {
  els.botList.innerHTML = '';
  for (const bot of state.bots) els.botList.appendChild(buildBotCard(bot));
  const cpp = state.bots.filter((bot) => bot.lang === 'cpp').length;
  els.botCount.textContent = `${state.bots.length} in the arena${cpp ? ` · ${cpp} C++` : ''}`;
}

function buildBotCard(bot) {
  const card = document.createElement('article');
  card.className = 'bot';
  card.dataset.id = String(bot.id);

  const head = document.createElement('div');
  head.className = 'bot-head';

  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.background = bot.color;
  swatch.style.color = bot.color;

  const name = document.createElement('input');
  name.className = 'bot-name';
  name.value = bot.name;
  name.setAttribute('aria-label', 'Bot name');
  name.addEventListener('input', () => { bot.name = name.value; save(); });

  const lang = document.createElement('select');
  lang.className = 'bot-lang';
  lang.innerHTML = '<option value="python">python</option><option value="cpp">c++</option>';
  lang.value = bot.lang || 'python';
  lang.title = 'Python runs in Pyodide, C++ is compiled to wasm';
  lang.addEventListener('change', () => {
    bot.lang = lang.value;
    bot.wasm = '';
    save();
    renderBots();
  });

  const remove = document.createElement('button');
  remove.className = 'icon';
  remove.title = 'Remove this bot';
  remove.textContent = '×';
  remove.addEventListener('click', () => removeBot(bot.id));

  head.append(swatch, name, lang, remove);

  const code = document.createElement('textarea');
  code.className = 'bot-code';
  code.spellcheck = false;
  code.value = bot.source;
  code.setAttribute('aria-label', `${bot.name} source`);
  code.placeholder = bot.lang === 'cpp'
    ? '#include "../bots/cpp/bot.h" paste bot.h here or use the sample'
    : '';
  code.addEventListener('input', () => {
    bot.source = code.value;
    if (bot.lang === 'cpp') bot.wasm = '';
    save();
  });
  code.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      const { selectionStart: start, selectionEnd: end, value } = code;
      code.value = `${value.slice(0, start)}    ${value.slice(end)}`;
      code.selectionStart = code.selectionEnd = start + 4;
      bot.source = code.value;
      save();
    }
  });

  const foot = document.createElement('div');
  foot.className = 'bot-foot';

  const picker = document.createElement('select');
  picker.innerHTML = '<option value="">load a sample…</option>' +
    SAMPLES.map((s) => `<option value="${s.id}">${s.name} (${s.lang})</option>`).join('');
  picker.addEventListener('change', async () => {
    const sample = SAMPLES.find((s) => s.id === picker.value);
    picker.value = '';
    if (!sample) return;
    try {
      const loaded = await loadSample(sample);
      bot.lang = loaded.lang;
      bot.source = loaded.source;
      bot.wasm = loaded.wasm;
      bot.name = loaded.name;
      save();
      renderBots();
    } catch (error) {
      setStatus(`could not load the sample: ${error.message}`, 'error');
    }
  });

  const info = document.createElement('span');
  info.className = 'bot-info';

  const updateInfo = () => {
    if (bot.lang === 'cpp') {
      const lines = bot.source.split('\n').length;
      info.textContent = bot.wasm
        ? `wasm ready · ${lines} lines`
        : `not compiled · ${lines} lines`;
      info.classList.toggle('warn', !bot.wasm);
    } else {
      info.textContent = `${bot.source.split('\n').length} lines`;
      info.classList.remove('warn');
    }
  };
  updateInfo();
  code.addEventListener('input', updateInfo);

  foot.append(picker, info);

  if (bot.lang === 'cpp') {
    const compile = document.createElement('button');
    compile.className = 'compile';
    compile.textContent = 'Compile';
    compile.title = 'Compile this C++ to wasm. The first compile downloads the toolchain.';
    compile.addEventListener('click', async () => {
      compile.disabled = true;
      try {
        const bytes = await compileBot(bot);
        setStatus(`${bot.name} compiled: ${bytes} bytes of wasm`);
        updateInfo();
      } catch (error) {
        setStatus(error.message, 'error');
      } finally {
        compile.disabled = false;
      }
    });
    foot.append(compile);
  }

  card.append(head, code, foot);
  return card;
}

async function compileBot(bot) {
  if (!bot.source.trim()) throw new Error('there is no C++ source to compile');
  const bytes = await compileCpp(bot.source, (text) => setStatus(`${bot.name}: ${text}`, 'working'));
  bot.wasm = bytesToBase64(bytes);
  save();
  return bytes.length;
}

function save() {
  clearTimeout(save.timer);
  save.timer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ bots: state.bots, nextId: state.nextId }));
    } catch (_) { /* storage full or blocked: the page still works */ }
  }, 300);
}

function restore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.bots) || !parsed.bots.length) return false;
    state.bots = parsed.bots.map((bot, index) => ({
      id: Number(bot.id) || index + 1,
      name: String(bot.name || `Bot ${index + 1}`),
      color: bot.color || pickColor(index),
      lang: bot.lang === 'cpp' ? 'cpp' : 'python',
      source: String(bot.source || ''),
      wasm: String(bot.wasm || ''),
    }));
    state.nextId = Number(parsed.nextId) || state.bots.length + 1;
    renderBots();
    return true;
  } catch (_) {
    return false;
  }
}

// ------------------------------------------------------------------ drawing
function drawGrid() {
  ctx.save();
  ctx.strokeStyle = 'rgba(31, 43, 56, 0.55)';
  ctx.lineWidth = 1;
  for (let x = -ARENA_HW; x <= ARENA_HW; x += 100) {
    const [sx] = toScreen(x, 0);
    ctx.beginPath();
    ctx.moveTo(sx, PAD);
    ctx.lineTo(sx, H - PAD);
    ctx.stroke();
  }
  for (let y = -ARENA_HH; y <= ARENA_HH; y += 100) {
    const [, sy] = toScreen(0, y);
    ctx.beginPath();
    ctx.moveTo(PAD, sy);
    ctx.lineTo(W - PAD, sy);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(94, 234, 212, 0.16)';
  ctx.strokeRect(PAD, PAD, W - PAD * 2, H - PAD * 2);
  ctx.restore();
}

function drawWalls() {
  const map = MAPS.find((m) => m.id === els.map.value) || MAPS[0];
  ctx.save();
  for (const wall of map.walls) {
    const [x, y] = toScreen(wall.x, wall.y);
    ctx.fillStyle = '#1b2735';
    ctx.strokeStyle = '#2c3d4f';
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, wall.w, wall.h, 4);
    else ctx.rect(x, y, wall.w, wall.h);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

function drawZone(zone) {
  const [hw, hh] = zone;
  const [x1, y1] = toScreen(-hw, -hh);
  const [x2, y2] = toScreen(hw, hh);
  ctx.save();
  ctx.fillStyle = 'rgba(248, 113, 113, 0.07)';
  ctx.fillRect(PAD, PAD, W - PAD * 2, y1 - PAD);
  ctx.fillRect(PAD, y2, W - PAD * 2, H - PAD - y2);
  ctx.fillRect(PAD, y1, x1 - PAD, y2 - y1);
  ctx.fillRect(x2, y1, W - PAD - x2, y2 - y1);

  ctx.strokeStyle = 'rgba(248, 113, 113, 0.55)';
  ctx.setLineDash([6, 6]);
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
  ctx.restore();
}

function drawBullet(bullet) {
  const [sx, sy] = toScreen(bullet[0], bullet[1]);
  ctx.save();
  ctx.fillStyle = 'rgba(255, 224, 138, 0.22)';
  ctx.beginPath();
  ctx.arc(sx, sy, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffe08a';
  ctx.beginPath();
  ctx.arc(sx, sy, 2.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawTank(id, x, y, heading, hp, alive, shield, energy) {
  const [sx, sy] = toScreen(x, y);
  const meta = state.active.get(id) || { color: '#8b98a9', name: '' };

  if (!alive) {
    ctx.save();
    ctx.translate(sx, sy);
    ctx.strokeStyle = 'rgba(139, 152, 169, 0.5)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-7, -7);
    ctx.lineTo(7, 7);
    ctx.moveTo(7, -7);
    ctx.lineTo(-7, 7);
    ctx.stroke();
    ctx.restore();
    return;
  }

  ctx.save();
  ctx.translate(sx, sy);
  if (shield) {
    ctx.beginPath();
    ctx.arc(0, 0, 20, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.8)';
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  ctx.rotate(heading);
  ctx.fillStyle = 'rgba(8, 12, 18, 0.9)';
  ctx.fillRect(4, -3.5, 20, 7);
  ctx.restore();

  ctx.save();
  ctx.translate(sx, sy);
  ctx.beginPath();
  ctx.arc(0, 0, 14, 0, Math.PI * 2);
  ctx.fillStyle = meta.color;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(8, 12, 18, 0.75)';
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(0, 0, 18, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * Math.max(0, Math.min(100, energy))) / 100);
  ctx.strokeStyle = 'rgba(230, 237, 243, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();

  const barW = 34;
  const ratio = Math.max(0, Math.min(1, hp / 100));
  ctx.save();
  ctx.fillStyle = 'rgba(8, 12, 18, 0.85)';
  ctx.fillRect(sx - barW / 2, sy - 26, barW, 4);
  ctx.fillStyle = ratio > 0.55 ? '#5eead4' : ratio > 0.25 ? '#fbbf24' : '#f87171';
  ctx.fillRect(sx - barW / 2, sy - 26, barW * ratio, 4);

  if (meta.name) {
    ctx.fillStyle = 'rgba(230, 237, 243, 0.62)';
    ctx.font = '11px ui-monospace, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(meta.name, sx, sy + 31);
  }
  ctx.restore();
}

function drawFrame(frame, next, alpha) {
  ctx.fillStyle = '#06090d';
  ctx.fillRect(0, 0, W, H);
  drawGrid();
  drawWalls();
  if (frame.zone) drawZone(frame.zone);

  const nextTanks = new Map();
  if (next) for (const tank of next.tanks) nextTanks.set(tank[0], tank);

  for (const bullet of frame.bullets) drawBullet(bullet);

  for (const tank of frame.tanks) {
    const ahead = nextTanks.get(tank[0]);
    const x = ahead ? lerp(tank[1], ahead[1], alpha) : tank[1];
    const y = ahead ? lerp(tank[2], ahead[2], alpha) : tank[2];
    const heading = ahead ? lerpAngle(tank[3], ahead[3], alpha) : tank[3];
    drawTank(tank[0], x, y, heading, tank[4], tank[5], tank[6], tank[7]);
  }
}

function drawIdle() {
  ctx.fillStyle = '#06090d';
  ctx.fillRect(0, 0, W, H);
  drawGrid();
  drawWalls();
  ctx.save();
  ctx.fillStyle = 'rgba(139, 152, 169, 0.65)';
  ctx.font = '15px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Press Run match', W / 2, H / 2 - 6);
  ctx.font = '13px ui-monospace, Menlo, monospace';
  ctx.fillText('your bots fight on their own from here', W / 2, H / 2 + 18);
  ctx.restore();
}

// ------------------------------------------------------------------ feed
function resetFeed(events) {
  els.feed.innerHTML = '';
  playback.events = events || [];
  playback.eventIndex = 0;
}

function pumpFeed(tick) {
  while (playback.eventIndex < playback.events.length && playback.events[playback.eventIndex].tick <= tick) {
    const event = playback.events[playback.eventIndex++];
    const item = document.createElement('li');
    item.className = event.kind;
    const seconds = (event.tick / 30).toFixed(1).padStart(5, '0');
    item.textContent = `${seconds}s  ${event.text}`;
    els.feed.appendChild(item);
    while (els.feed.children.length > 120) els.feed.removeChild(els.feed.firstChild);
  }
  els.feed.scrollTop = els.feed.scrollHeight;
}

// ------------------------------------------------------------------ playback
function startPlayback(frames, result) {
  stopPlayback();
  state.result = result;
  playback.frames = frames;
  playback.index = 0;
  playback.acc = 0;
  playback.last = performance.now();
  playback.speed = Number(els.speed.value) || 1;
  els.overlay.classList.add('hidden');
  resetFeed(result.events);
  setStatus(`playing · seed ${result.seed} · ${result.mapName}`, 'working');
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
  drawFrame(frame, next, Math.min(1, playback.acc / FRAME_MS));
  pumpFeed(frame.t);

  if (playback.index >= lastIndex) {
    finishPlayback();
    return;
  }
  playback.raf = requestAnimationFrame(playbackLoop);
}

function finishPlayback() {
  const result = state.result;
  playback.raf = 0;
  if (!result) return;
  const winner = result.standings.find((row) => row.id === result.winnerId);
  const meta = winner ? state.active.get(winner.id) : null;
  setStatus(`finished · ${result.reason} · seed ${result.seed}`);
  showResult(result, meta);
}

function showResult(result, meta) {
  const winnerName = meta ? meta.name : 'Nobody';
  const title = result.winnerId === null ? 'Draw' : `${winnerName} wins`;
  const rows = result.standings.map((row) => {
    const color = state.active.get(row.id)?.color || '#8b98a9';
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

  els.overlay.innerHTML = `
    <h2>${escapeHtml(title)}</h2>
    <p class="sub">${escapeHtml(result.reason)} · seed ${result.seed} · ${result.time.toFixed(1)}s ·
      ${result.ticks} ticks${result.computeMs ? ` · simulated in ${(result.computeMs / 1000).toFixed(1)}s` : ''}</p>
    <table>
      <thead><tr><th>bot</th><th>hp</th><th>damage</th><th>kills</th><th>status</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${failures}
    ${logs}
    <div class="row">
      <button id="again">Run again</button>
      <button id="same">Same seed</button>
      <button id="close">Close</button>
    </div>
  `;
  els.overlay.classList.remove('hidden');
  els.overlay.querySelector('#again').addEventListener('click', () => {
    els.seed.value = String(Math.floor(Math.random() * 999999) + 1);
    runCurrent();
  });
  els.overlay.querySelector('#same').addEventListener('click', () => runCurrent());
  els.overlay.querySelector('#close').addEventListener('click', () => els.overlay.classList.add('hidden'));
}

// ------------------------------------------------------------------ worker
function ensureWorker() {
  if (worker) return worker;
  worker = new Worker('js/worker.js', { type: 'module' });
  worker.onmessage = handleWorkerMessage;
  worker.onerror = (event) => {
    setStatus(`worker error: ${event.message || 'unknown'}`, 'error');
  };
  return worker;
}

function pet(delay) {
  clearTimeout(watchdog);
  watchdog = setTimeout(onWatchdog, delay);
}

function boot() {
  if (phase !== 'idle') return;
  phase = 'booting';
  setStatus('loading Python (first run downloads the runtime)…', 'working');
  ensureWorker().postMessage({ type: 'init' });
  pet(WATCHDOG_IDLE_MS);
}

function handleWorkerMessage(event) {
  const message = event.data || {};
  pet(phase === 'booting' ? WATCHDOG_IDLE_MS : WATCHDOG_RUN_MS);

  switch (message.type) {
    case 'status':
      if (phase === 'booting') setStatus(message.text, 'working');
      break;
    case 'ready':
      phase = 'idle';
      setStatus('ready · press Run match');
      break;
    case 'call':
      lastCall = { tick: message.tick, bot: message.bot };
      break;
    case 'progress':
      if (current) {
        const pct = Math.round((message.tick / message.total) * 100);
        setStatus(`simulating… ${pct}% (${message.tick} ticks)`, 'working');
      }
      break;
    case 'match':
      phase = 'idle';
      if (current) {
        const done = current;
        current = null;
        clearTimeout(watchdog);
        done.resolve(message);
      }
      break;
    case 'error':
      phase = 'idle';
      if (current) {
        const failed = current;
        current = null;
        clearTimeout(watchdog);
        failed.reject(new Error(message.message));
      } else {
        setStatus(message.message, 'error');
      }
      break;
    default:
      break;
  }
}

function onWatchdog() {
  if (!current) {
    phase = 'idle';
    setStatus('the runtime did not answer. Reload the page to try again.', 'error');
    return;
  }
  const config = current.config;
  const botId = lastCall ? lastCall.bot : null;
  const tick = lastCall ? lastCall.tick : 0;

  worker?.terminate();
  worker = null;

  if (botId === null || current.restarts >= 3) {
    const failed = current;
    current = null;
    phase = 'idle';
    failed.reject(new Error('the match stopped responding and could not be recovered'));
    return;
  }

  const bot = config.bots.find((b) => b.id === botId);
  const name = bot ? bot.name : `bot ${botId}`;
  config.preBan = [...(config.preBan || []), {
    id: botId,
    atTick: 0,
    reason: `hung at tick ${tick}, no answer within ${WATCHDOG_RUN_MS / 1000}s`,
  }];
  current.restarts += 1;
  setStatus(`${name} hung at tick ${tick}. Restarting without it.`, 'error');
  launch();
}

function launch() {
  ensureWorker();
  lastCall = null;
  phase = 'running';
  pet(WATCHDOG_IDLE_MS);
  worker.postMessage({ type: 'run', config: current.config });
}

function runMatch(config) {
  return new Promise((resolve, reject) => {
    current = { config, resolve, reject, restarts: 0 };
    launch();
  });
}

// ------------------------------------------------------------------ running
function collectBots() {
  return state.bots
    .filter((bot) => bot.source.trim().length > 0)
    .map((bot) => ({
      id: bot.id,
      name: bot.name.trim() || `Bot ${bot.id}`,
      color: bot.color,
      lang: bot.lang || 'python',
      source: bot.source,
      wasm: bot.wasm || '',
    }));
}

function buildConfig(bots, seed, headless) {
  return {
    seed,
    mapId: els.map.value,
    tickBudgetMs: Number(els.budget.value) || 25,
    bots,
    headless,
  };
}

async function prepareCpp(bots) {
  for (const bot of bots) {
    if (bot.lang === 'cpp' && !bot.wasm) {
      const model = state.bots.find((b) => b.id === bot.id);
      setStatus(`${bot.name}: compiling C++…`, 'working');
      const bytes = await compileBot(model);
      bot.wasm = model.wasm;
      setStatus(`${bot.name} compiled: ${bytes} bytes`);
    }
  }
}

async function runCurrent() {
  const bots = collectBots();
  if (bots.length < 2) {
    setStatus('you need at least two bots with code in them', 'error');
    return;
  }
  stopPlayback();
  els.overlay.classList.add('hidden');
  els.run.disabled = true;
  els.series.disabled = true;

  state.active = new Map(bots.map((bot) => [bot.id, { name: bot.name, color: bot.color }]));
  const seed = Number(els.seed.value) || 1;

  try {
    await prepareCpp(bots);
    renderBots();
    const message = await runMatch(buildConfig(bots, seed, false));
    if (!message.frames || !message.frames.length) {
      setStatus('the match produced no frames', 'error');
      return;
    }
    startPlayback(message.frames, message.result);
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    els.run.disabled = false;
    els.series.disabled = false;
  }
}

async function runSeries() {
  const bots = collectBots();
  if (bots.length < 2) {
    setStatus('you need at least two bots with code in them', 'error');
    return;
  }
  stopPlayback();
  els.overlay.classList.add('hidden');
  els.run.disabled = true;
  els.series.disabled = true;

  const base = Number(els.seed.value) || 1;
  const results = [];
  try {
    await prepareCpp(bots);
    for (let i = 0; i < 10; i++) {
      setStatus(`series · match ${i + 1} of 10`, 'working');
      const message = await runMatch(buildConfig(bots, base + i, true));
      results.push(message.result);
    }
    showSeries(results, bots);
    setStatus('series finished', '');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    els.run.disabled = false;
    els.series.disabled = false;
  }
}

function showSeries(results, bots) {
  const wins = new Map(bots.map((bot) => [bot.name, 0]));
  let draws = 0;
  for (const result of results) {
    if (result.winnerId === null) {
      draws += 1;
      continue;
    }
    const winner = result.standings.find((row) => row.id === result.winnerId);
    if (winner) wins.set(winner.name, (wins.get(winner.name) || 0) + 1);
  }
  const rows = [...wins.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => `<tr><td>${escapeHtml(name)}</td><td>${count}</td><td>${Math.round((count / results.length) * 100)}%</td></tr>`)
    .join('');
  const avg = results.reduce((sum, r) => sum + r.time, 0) / results.length;

  els.overlay.innerHTML = `
    <h2>10 matches</h2>
    <p class="sub">seeds ${results[0].seed}-${results[results.length - 1].seed} ·
      average match ${avg.toFixed(1)}s · ${draws} draw${draws === 1 ? '' : 's'}</p>
    <table>
      <thead><tr><th>bot</th><th>wins</th><th>share</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="row"><button id="close">Close</button></div>
  `;
  els.overlay.classList.remove('hidden');
  els.overlay.querySelector('#close').addEventListener('click', () => els.overlay.classList.add('hidden'));
}

// ------------------------------------------------------------------ init
function fillMaps() {
  els.map.innerHTML = MAPS.map((map) => `<option value="${map.id}">${map.name}</option>`).join('');
}

function wire() {
  els.run.addEventListener('click', runCurrent);
  els.series.addEventListener('click', runSeries);
  els.addBot.addEventListener('click', () => addBot({ name: `Bot ${state.nextId}` }));
  els.loadSamples.addEventListener('click', async () => {
    try {
      await loadSamples(true);
      setStatus('samples loaded');
    } catch (error) {
      setStatus(error.message, 'error');
    }
  });
  els.map.addEventListener('change', () => { if (!playback.frames) drawIdle(); });
  els.speed.addEventListener('change', () => {
    playback.speed = Number(els.speed.value) || 1;
  });
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      runCurrent();
    }
  });
  window.addEventListener('resize', () => { if (!playback.frames) drawIdle(); });
}

async function init() {
  els.repo.href = REPO_URL;
  els.docs.href = `${REPO_URL}/blob/main/docs/API.md`;
  fillMaps();
  wire();
  drawIdle();

  if (!restore()) {
    try {
      await loadSamples(true);
    } catch (error) {
      setStatus(`could not load the sample bots: ${error.message}`, 'error');
      return;
    }
  }

  if (typeof Worker === 'undefined') {
    setStatus('this browser cannot run the arena (no web worker support)', 'error');
    return;
  }
  setTimeout(boot, 150);
}

init();
