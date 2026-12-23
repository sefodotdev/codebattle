# Code Battle

A browser arena where you do not play the game, you write the bot that plays it.

You write a Python class with one method. It runs 30 times a second, aiming, driving and firing on
its own. When every bot is in, you press run, the match plays out, and the last tank standing wins.

- **No server.** Static files plus [Pyodide](https://pyodide.org) (real CPython compiled to
  WebAssembly). It deploys to Vercel, GitHub Pages or any static host as-is.
- **Deterministic.** Fixed timestep, seeded randomness, no wall clock in the physics. The same seed
  and the same bots always produce the same match, down to the last hit.
- **Hard to cheat by accident.** Each bot gets a per-tick time budget. A bot that crashes or blows
  the budget gets a strike, then a second one and it is out of the match.

Live at <https://sefodotdev.github.io/codebattle/>.

## Run it

```bash
git clone https://github.com/sefodotdev/codebattle
cd codebattle
python3 -m http.server 8080      # or: npx serve .
```

Open <http://localhost:8080>. It has to be served over HTTP, not opened as a `file://` page, because
the arena uses ES modules and a Web Worker.

First load pulls the Python runtime from a CDN (~11 MB, cached after that). After that a match
simulates in a second or two.

## Deploy

Static site, no build step, no environment variables.

- **Vercel:** import the repo, framework preset "Other", leave build command and output directory
  empty. It serves the repo root.
- **GitHub Pages:** Settings -> Pages -> deploy from branch, root folder.
- **Anything else:** copy the files to any static host.

## Your first bot

```python
from battle import Bot, Action

class MyBot(Bot):
    name = "My Bot"

    def tick(self, world):
        enemy = world.nearest_enemy()
        if enemy is None:
            return Action()
        return Action(
            move_x=1.0,                     # drive forward
            move_y=0.0,
            turn=self.aim(world, enemy),    # swing the turret onto the enemy
            fire=enemy.distance_to(world.me) < 300,
        )
```

Paste that into a bot box on the page and press **Run match**. `tick` gets a `world` and returns one
`Action`. Nothing else is required.

The three bots that ship with the page are the rest of the documentation:

| file | level | what it teaches |
| --- | --- | --- |
| [`bots/rookie.py`](bots/rookie.py) | beginner | aim, drive, shoot. About twenty lines. |
| [`bots/gunner.py`](bots/gunner.py) | intermediate | hold a range, strafe, dodge incoming bullets, do not shoot through walls. |
| [`bots/phantom.py`](bots/phantom.py) | hard | lead a moving target, score positions against bullets and the safe zone, spend energy on purpose. |
| [`bots/cpp/sniper.cpp`](bots/cpp/sniper.cpp) | intermediate, C++ | the same ideas as Gunner in C++, compiled to wasm. |

Full reference: [`docs/API.md`](docs/API.md).

## The arena

| | |
| --- | --- |
| tick rate | 30 per second (fixed `dt = 1/30`) |
| tank | 100 hp, radius 14, top speed 130 units/s, turn rate 4 rad/s |
| bullet | 340 units/s, 8 damage, dies after 2.5 s or on the first wall |
| firing | costs 8 energy, 0.32 s cooldown, 100 energy that regenerates 6/s |
| shield | halves incoming damage, drains 22 energy/s, cuts out under 5 energy |
| safe zone | starts closing at 30 s, smallest at 100 s, 7 damage/s outside it |
| sudden death | from 110 s everyone loses hp, faster every second |
| hard stop | 120 s. Winner is the last tank alive, else most hp, else most damage, else a draw |
| strikes | a crash or an over-budget tick is one strike; the second strike disqualifies |

A match therefore always ends, and always ends the same way for the same inputs.

## Determinism and replays

The simulation is a pure function of `(seed, map, bot sources)`:

- one fixed timestep, no frame-rate dependence
- all randomness comes from a seeded generator; each bot also gets its own seeded `self.rng`
- tanks are stepped in a fixed order and bullets in spawn order
- the clock is read in exactly one place, the per-tick budget guard, which can only *remove* a bot
  from the match, never move one

The result screen prints the seed. Same seed plus same bot sources gives the same frames and the same
winner, which is what the determinism test asserts.

## Tests

```bash
npm test          # the engine, plus the compiled C++ bot playing a real match
npm run test:py   # the bot API, the runner, and all three Python sample bots in plain CPython
```

`npm test` runs a full headless match and checks that a winner comes out, that the same seed
reproduces it exactly, and that a different seed does not. `npm run test:py` loads every sample bot
and ticks it 300 times against a moving enemy and incoming fire, so a broken sample is caught without
a browser.

## Project layout

```
index.html          the page
assets/style.css    styling
js/sim.js           the simulation (no DOM, no network, importable by the tests)
js/rng.js           seeded random numbers
js/worker.js        Web Worker: Pyodide, bot loading, the match loop
js/main.js          the page: editors, playback, rendering, the run button
arena/battle.py     the bot API that runs inside Pyodide
arena/runner.py     loads bot source and calls one tick at a time
bots/*.py           the three sample bots
tests/              engine tests (node) and bot API tests (python)
docs/API.md         the full bot API reference
```

## Languages

**Python** runs in the tab through Pyodide. **C++** compiles to `wasm32-wasip1` with clang (compiled
to WebAssembly too) and runs in a small WASI host next to the Python bots.

Both sit behind the same seam: the engine hands a runtime a state and gets back five numbers. It
cannot tell which language a bot is in, and the sample lineup mixes them.

- Write C++ in a bot box, set the language to `c++`, press **Compile**. The toolchain is fetched on
  first use (about 104 MB, cached after that); after that a compile of the sample takes about a
  second.
- [`bots/cpp/sniper.cpp`](bots/cpp/sniper.cpp) ships precompiled, so a C++ bot can be dropped into a
  match without compiling anything.
- Build locally with `clang++ --target=wasm32-wasip1 -O2 sniper.cpp -o sniper.wasm`, or `zig c++`.

Details, the state struct and the export list: [docs/CPP.md](docs/CPP.md).

## Notes

- Bots run in your own browser tab. There is no sandbox beyond the browser itself, so run code you
  trust, the same way you would with any local script.
- The page needs a modern browser: ES modules, module Web Workers, `roundRect`.
- Pyodide is pinned to a version in `js/worker.js` and loaded from jsDelivr.

MIT licensed.
