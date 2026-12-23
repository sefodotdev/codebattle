# C++ bots

C++ bots are first-class: same arena, same rules, same scoring. A C++ bot is a
`wasm32-wasip1` module that the page runs in a small WASI host, next to the Python bots.

```
your .cpp ──clang──▶ bot.wasm ──WASI host──▶ bot_tick(state) ──▶ 5 floats ──▶ engine
Python source ──Pyodide──▶ Bot.tick(world) ─────────────────────▶ 5 floats ──▶ engine
```

The engine only ever sees "give me five numbers for this state". That is why it does not care which
language a bot is in, and why adding a third language later means writing one adapter, not touching
the simulation.

## Write one

```cpp
#include "bot.h"

extern "C" __attribute__((export_name("bot_tick")))
const float* bot_tick(const ArenaState* s) {
    const ArenaTank& me = s->self();
    const ArenaTank* enemy = s->nearest_enemy();
    if (!enemy) return act(0, 0, 0, false, false);

    float turn = arena_turn(me.heading, arena_angle(me, *enemy));
    float distance = arena_dist(me, *enemy);
    return act(cosf(me.heading), sinf(me.heading), turn, distance < 320.0f, false);
}
```

`bots/cpp/bot.h` is the whole API: the state struct, geometry helpers, and `act()` which fills the
action buffer and returns its pointer.

[`bots/cpp/sniper.cpp`](../bots/cpp/sniper.cpp) is a full intermediate bot: leads a moving target,
holds a range, dodges bullets, respects the safe zone. It compiles to 13.7 KB of wasm.

## The interface

Your module exports:

| export | required | meaning |
| --- | --- | --- |
| `bot_tick(const ArenaState*)` | yes | Called once per tick, returns a pointer to 5 floats: `move_x, move_y, turn, fire, shield`. |
| `arena_state_ptr()` | yes | Provided by `bot.h`. Where the engine writes the state. |
| `arena_state_size()` | yes | Provided by `bot.h`. The engine checks it and refuses a mismatched build with a clear message. |
| `arena_action()` | yes | Provided by `bot.h`. Pointer to the action buffer. |
| `bot_init()` | no | Called once before the match. |
| `__wasm_call_ctors` | no | Called if present, so C++ globals with constructors are initialised. |

`ArenaState` holds `tick`, `time`, `me` (index into `tanks`), the zone and arena sizes, the walls, up
to 8 tanks, and up to 64 bullets. Every field is 4 bytes, so JavaScript writes the struct straight
into wasm memory.

Limits: 8 tanks, 64 bullets, 8 walls per map. There is no filesystem, no threads and no network.
`clock_time_get` and `random_get` are answered deterministically by the host, so a C++ bot that asks
for the time or a random number still produces the same match every time. Use `arena_log("...")`
(stderr) to print; the lines appear with the match result.

## Build it

**In the page.** Write C++ in a bot box, set its language to `c++`, press **Compile**. The first
compile downloads the toolchain (clang 22 compiled to WebAssembly, about 104 MB, cached by the
browser afterwards) and waits for that download. Once it is cached, compiling the sample bot takes
about a second in the page and produces a 13,711-byte module, byte-identical to the one committed
here.

**On your machine.** Any clang with a wasm32-wasip1 target works:

```bash
cd bots/cpp
clang++ --target=wasm32-wasip1 -O2 -std=c++17 sniper.cpp -o sniper.wasm
```

or with zig, which ships its own wasm sysroot:

```bash
zig c++ -target wasm32-wasi -O2 sniper.cpp -o sniper.wasm
```

Drop the resulting `.wasm` in with the "load a sample…" picker, or paste the source and press
Compile. If your local clang is older than the `bot.h` in this repo, the state-size check will stop
the match with a message rather than run a bot against a mismatched struct.

## Why the toolchain is a dependency, not a build step

The page is a static site. There is no server to compile anything, so the compiler itself has to be
WebAssembly and has to run in the tab. It is loaded lazily, only when someone presses Compile, so the
first paint stays small: the arena is a few dozen KB plus Pyodide for the Python side.
