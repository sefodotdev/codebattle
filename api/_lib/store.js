/**
 * A tiny key/value store with two backings.
 *
 * - Redis (Upstash REST) when the deploy has it configured. That is the real
 *   one: serverless functions are separate processes, so the lobby has to live
 *   outside them.
 * - In memory when it does not. Only the local dev server uses that, and it
 *   says so out loud, because a serverless deploy with no store cannot hold a
 *   lobby between two requests.
 *
 * Values are JSON strings. Every write carries a TTL: a lobby that nobody has
 * touched for three hours disappears on its own.
 */

const ENV_PAIRS = [
  ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
  ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
  ['REDIS_REST_URL', 'REDIS_REST_TOKEN'],
];

class RedisStore {
  constructor(url, token) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.kind = 'redis';
  }

  async command(args) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(args.map(String)),
      cache: 'no-store',
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch (_) {
      throw new Error(`store answered with something that is not JSON (HTTP ${response.status})`);
    }
    if (!response.ok || payload.error) {
      throw new Error(`store error: ${payload.error || `HTTP ${response.status}`}`);
    }
    return payload.result;
  }

  async get(key) {
    const raw = await this.command(['GET', key]);
    return raw ? JSON.parse(raw) : null;
  }

  async set(key, value, ttlSeconds) {
    await this.command(['SET', key, JSON.stringify(value), 'EX', ttlSeconds]);
  }

  /** Returns true when this call created the key. */
  async setIfAbsent(key, value, ttlSeconds) {
    const result = await this.command(['SET', key, JSON.stringify(value), 'NX', 'EX', ttlSeconds]);
    return result === 'OK';
  }

  async del(key) {
    await this.command(['DEL', key]);
  }

  /** INCR with a TTL armed on the first increment. Returns the new count. */
  async incr(key, ttlSeconds) {
    const count = await this.command(['INCR', key]);
    if (count === 1) await this.command(['EXPIRE', key, ttlSeconds]);
    return count;
  }

  async lock(name, token, ttlMs) {
    const result = await this.command(['SET', `lock:${name}`, token, 'NX', 'PX', Math.max(1000, ttlMs)]);
    return result === 'OK';
  }

  async unlock(name, token) {
    const script = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
    try {
      await this.command(['EVAL', script, '1', `lock:${name}`, token]);
    } catch (_) {
      /* the lock expires on its own; a failed unlock only costs a second */
    }
  }
}

class MemoryStore {
  constructor() {
    this.map = new Map();
    this.kind = 'memory';
    this.locks = new Set();
  }

  async get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return null;
    }
    return JSON.parse(entry.value);
  }

  async set(key, value, ttlSeconds) {
    this.map.set(key, { value: JSON.stringify(value), expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async setIfAbsent(key, value, ttlSeconds) {
    if (await this.get(key)) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async del(key) {
    this.map.delete(key);
  }

  async incr(key, ttlSeconds) {
    const now = Date.now();
    const entry = this.map.get(key);
    if (!entry || (entry.expiresAt && entry.expiresAt < now)) {
      this.map.set(key, { value: JSON.stringify(1), expiresAt: now + ttlSeconds * 1000 });
      return 1;
    }
    const count = (JSON.parse(entry.value) || 0) + 1;
    entry.value = JSON.stringify(count);
    return count;
  }

  async lock(name, token) {
    if (this.locks.has(name)) return false;
    this.locks.add(name);
    setTimeout(() => this.locks.delete(name), 5000).unref?.();
    return true;
  }

  async unlock(name) {
    this.locks.delete(name);
  }
}

/**
 * @param {object} [env] defaults to process.env
 * @returns {RedisStore|MemoryStore|null} null when a deploy has no store at all
 */
let memory = null;

export function createStore(env = (typeof process !== 'undefined' ? process.env : {})) {
  for (const [urlKey, tokenKey] of ENV_PAIRS) {
    if (env[urlKey] && env[tokenKey]) return new RedisStore(env[urlKey], env[tokenKey]);
  }
  // A serverless function cannot keep a lobby in its own memory between two
  // requests, so outside local dev a missing store is a configuration error,
  // not a reason to silently lose lobbies.
  const local = env.LOBBY_LOCAL_STORE === '1' || env.NODE_ENV === 'development' || env.VERCEL_ENV === undefined;
  if (!local) return null;
  // One map for the whole process: the dev server is a single process, which
  // is exactly what makes an in-memory store work there and nowhere else.
  if (!memory) memory = new MemoryStore();
  return memory;
}
