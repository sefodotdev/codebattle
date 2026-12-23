/**
 * A very small WASI host.
 *
 * Enough of `wasi_snapshot_preview1` for a compiled bot: write to stderr, read
 * a clock, ask for randomness, exit. No filesystem, no network, no sockets.
 *
 * The clock and the random source are deliberately fake and deterministic: a
 * bot that calls time() or random() still produces the same match every time,
 * because it gets the same answers every time.
 */

export function createWasi(options = {}) {
  const { onStdout = () => {}, onStderr = () => {}, seed = 1 } = options;
  const decoder = new TextDecoder();
  const ref = { memory: null };

  let rngState = (seed >>> 0) || 1;
  function nextRandom() {
    // xorshift32: tiny, deterministic, good enough for a game
    rngState ^= rngState << 13;
    rngState >>>= 0;
    rngState ^= rngState >>> 17;
    rngState ^= rngState << 5;
    rngState >>>= 0;
    return rngState;
  }

  const view = () => new DataView(ref.memory.buffer);

  function fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
    const dv = view();
    let total = 0;
    let text = '';
    for (let i = 0; i < iovsLen; i += 1) {
      const base = iovsPtr + i * 8;
      const ptr = dv.getUint32(base, true);
      const len = dv.getUint32(base + 4, true);
      if (!len) continue;
      text += decoder.decode(new Uint8Array(ref.memory.buffer, ptr, len));
      total += len;
    }
    if (text) {
      if (fd === 2) onStderr(text);
      else onStdout(text);
    }
    dv.setUint32(nwrittenPtr, total, true);
    return 0;
  }

  function fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
    view().setUint32(nreadPtr, 0, true);
    return 0;
  }

  function fd_fdstat_get(fd, statPtr) {
    const dv = view();
    const bytes = new Uint8Array(24);
    bytes[0] = 2; // character device
    new DataView(bytes.buffer).setBigUint64(8, 0n, true);
    new DataView(bytes.buffer).setBigUint64(16, 0n, true);
    new Uint8Array(ref.memory.buffer, statPtr, 24).set(bytes);
    return 0;
  }

  function clock_time_get(clockId, precision, outPtr) {
    // A frozen clock: monotonic counts ticks since the match started (0 here),
    // realtime is a fixed instant. Deterministic on purpose.
    view().setBigUint64(outPtr, clockId === 0 ? 1767225600_000_000_000n : 0n, true);
    return 0;
  }

  function random_get(ptr, len) {
    const bytes = new Uint8Array(ref.memory.buffer, ptr, len);
    for (let i = 0; i < len; i += 4) {
      const value = nextRandom();
      bytes[i] = value & 0xff;
      if (i + 1 < len) bytes[i + 1] = (value >>> 8) & 0xff;
      if (i + 2 < len) bytes[i + 2] = (value >>> 16) & 0xff;
      if (i + 3 < len) bytes[i + 3] = (value >>> 24) & 0xff;
    }
    return 0;
  }

  function proc_exit(code) {
    throw new Error(`bot called exit(${code})`);
  }

  const ok = () => 0;
  const noent = () => 44;   // ENOENT
  const badf = () => 8;     // EBADF
  const nosys = () => 52;   // ENOSYS

  function args_sizes_get(countPtr, sizePtr) {
    const dv = view();
    dv.setUint32(countPtr, 0, true);
    dv.setUint32(sizePtr, 0, true);
    return 0;
  }

  const imports = {
    wasi_snapshot_preview1: {
      fd_write,
      fd_read,
      fd_close: ok,
      fd_seek: badf,
      fd_fdstat_get,
      fd_fdstat_set_flags: badf,
      fd_filestat_get: badf,
      fd_prestat_get: badf,
      fd_prestat_dir_name: badf,
      path_open: noent,
      environ_sizes_get: args_sizes_get,
      environ_get: ok,
      args_sizes_get,
      args_get: ok,
      clock_time_get,
      clock_res_get: ok,
      random_get,
      proc_exit,
      sched_yield: ok,
      poll_oneoff: nosys,
    },
  };

  return {
    imports,
    attach(instance) {
      ref.memory = instance.exports.memory;
    },
  };
}
