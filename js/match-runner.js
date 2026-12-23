/**
 * The match runner: owns the worker, the watchdog and the C++ compiler.
 *
 * Nothing here draws or touches the DOM. It takes a list of bots and a seed,
 * and resolves with the frames and the result. The watchdog is the one place a
 * clock is read: if the worker stops answering it is killed from outside and the
 * match restarts without the bot that hung, which can only ever remove a bot,
 * never move one.
 */
import { compileCpp } from './wasm-runtime.js';

const WATCHDOG_IDLE_MS = 90000;
const WATCHDOG_RUN_MS = 6000;

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export class MatchRunner {
  constructor() {
    this.worker = null;
    this.current = null;
    this.lastCall = null;
    this.watchdog = 0;
    this.onStatus = () => {};
  }

  workerInstance() {
    if (this.worker) return this.worker;
    this.worker = new Worker('js/worker.js', { type: 'module' });
    this.worker.onmessage = (event) => this.handle(event);
    this.worker.onerror = (event) => {
      this.onStatus(`runtime error: ${event.message || 'unknown'}`, 'error');
    };
    return this.worker;
  }

  /** Warm Pyodide up while the player is still writing code. */
  preload(onStatus = () => {}) {
    this.onStatus = onStatus;
    this.workerInstance().postMessage({ type: 'init' });
    this.pet(WATCHDOG_IDLE_MS);
  }

  pet(delay) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.onWatchdog(), delay);
  }

  handle(event) {
    const message = event.data || {};
    if (this.current) this.pet(WATCHDOG_RUN_MS);
    switch (message.type) {
      case 'status':
        // boot chatter must never overwrite the match's own status line
        if (!this.current) this.onStatus(message.text, 'working');
        break;
      case 'ready':
        if (!this.current) this.onStatus('runtime ready', '');
        break;
      case 'call':
        this.lastCall = { tick: message.tick, bot: message.bot };
        break;
      case 'progress':
        if (this.current && this.current.onProgress) {
          this.current.onProgress(message.tick, message.total);
        }
        break;
      case 'match': {
        const done = this.current;
        this.current = null;
        clearTimeout(this.watchdog);
        if (done) done.resolve(message);
        break;
      }
      case 'error': {
        const failed = this.current;
        this.current = null;
        clearTimeout(this.watchdog);
        if (failed) failed.reject(new Error(message.message));
        else this.onStatus(message.message, 'error');
        break;
      }
      default:
        break;
    }
  }

  onWatchdog() {
    if (!this.current) {
      this.onStatus('the runtime stopped answering', 'error');
      return;
    }
    const config = this.current.config;
    const botId = this.lastCall ? this.lastCall.bot : null;
    const tick = this.lastCall ? this.lastCall.tick : 0;

    this.worker?.terminate();
    this.worker = null;

    if (botId === null || this.current.restarts >= 3) {
      const failed = this.current;
      this.current = null;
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
    this.current.restarts += 1;
    this.onStatus(`${name} hung at tick ${tick}. Restarting without it.`, 'error');
    this.launch();
  }

  launch() {
    const worker = this.workerInstance();
    this.lastCall = null;
    this.pet(WATCHDOG_IDLE_MS);
    worker.postMessage({ type: 'run', config: this.current.config });
  }

  /**
   * @param {object} config {bots, seed, mapId, tickBudgetMs, headless, preBan}
   * @param {object} hooks  {onStatus, onProgress}
   * @returns {Promise<{frames: Array|null, result: object}>}
   */
  runMatch(config, hooks = {}) {
    if (hooks.onStatus) this.onStatus = hooks.onStatus;
    return new Promise((resolve, reject) => {
      this.current = { config, resolve, reject, restarts: 0, onProgress: hooks.onProgress };
      this.launch();
    });
  }

  /** Compile C++ to wasm, loading the toolchain on first use. */
  compile(source, onStatus = () => {}) {
    return compileCpp(source, onStatus);
  }

  dispose() {
    clearTimeout(this.watchdog);
    this.worker?.terminate();
    this.worker = null;
    this.current = null;
  }
}
