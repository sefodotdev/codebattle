# Code Battle

A browser game where you do not play the match, you write the bot that plays it.

Start a game, send the invite link to your friends, and everyone writes a bot in the same lobby. Each
bot runs 30 times a second, aiming, driving, dodging and firing on its own. When everyone is ready the
leader presses start, the fight plays out on every screen at once, and the last tank standing wins.

- **A real lobby.** Create a game, get a five-letter code and a link, watch people join, see who is
  ready, and start when the room is set. The server holds the lobby and nothing else.
- **No frames are streamed.** The simulation is deterministic: the lobby hands every client the same
  seed and the same bot sources, and each browser plays out the identical fight. Everyone sees the
  same winner because everyone runs the same match, not because a server told them.
- **Python and C++.** Python runs in the page through [Pyodide](https://pyodide.org) (real CPython
  compiled to WebAssembly). C++ compiles to wasm32-wasip1 with clang, also in the page. Both sit
  behind one interface, so the engine cannot tell which language a bot is in.
- **Hard to cheat by accident.** Each bot gets a per-tick time budget. A bot that crashes or blows
  the budget gets a strike, then a second one and it is out of the match.

Live at <https://sefodotdev.github.io/codebattle/> — the page loads, and practice against the sample
bots works there, but the lobby needs a server, so **multiplayer runs on the Vercel deploy below**.

## Play it locally

```bash
git clone https://github.com/sefodotdev/codebattle
cd codebattle
npm run dev          # http://localhost:8080
```

That is the static site plus the real lobby endpoint in one process, with an in-memory store. Open a
second browser window to play against yourself, or open the invite link on your phone.

First load pulls the Python runtime from a CDN (~11 MB, cached after that). After that a match
simulates in a second or two.

## Deploy it (Vercel + one Redis store)

The site is static files; the lobby is one serverless function. Serverless functions do not share
memory, so the lobby needs a tiny Redis. Upstash's free tier is enough for a lot of game nights.

1. **Import the repo.** <https://vercel.com/new> → pick `sefodotdev/codebattle` → framework preset
   **Other**, build command **empty**, output directory **empty** → Deploy. It serves the repo root.
2. **Add the store.** In the project, open the **Storage** tab → **Create Database** → **Upstash for
   Redis** (marketplace) → free plan → **Connect** to this project. Vercel adds the environment
   variables for you (`KV_REST_API_URL` and `KV_REST_API_TOKEN`, or `UPSTASH_REDIS_REST_URL` and
   `UPSTASH_REDIS_REST_TOKEN`; both names are read).
3. **Redeploy** so the function sees them: **Deployments** → the top one → **⋯** → **Redeploy**.

Open the deployment URL and press **Create a game**. If you skipped step 2 the page says so plainly
and practice still works: the endpoint answers `503 no_store` instead of pretending.

Check it from a terminal any time:

```bash
curl https://your-app.vercel.app/api/lobby?action=health
# {"ok":true,"store":"redis"}
```

Environment variables the function reads, if you would rather set them yourself:

| variable | what it is |
| --- | --- |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Upstash REST credentials |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | the same, under the names the Vercel store integration uses |

Anything else static (GitHub Pages, Netlify, a folder on a laptop) serves the game and practice mode;
create and join will tell you there is no lobby server.

## How a game goes

1. Someone presses **Create a game**. They get a code like `K4P7QZ` and are the leader.
2. **Copy invite link** sends `…#/lobby/K4P7QZ`. Anyone who opens it puts a name in and lands in the
   lobby. The code alone works too: **Join** with it.
3. Everyone writes a bot in their own editor: pick Python or C++, load a sample to start from, press
   **Test** to run one quick match against Rookie, then **I'm ready**.
4. Editing after ready takes you back to not-ready, because a change means you are not done.
5. The leader can set the map, add practice bots, remove someone, and **Start match**. Start unlocks
   only when every player is ready and there are at least two fighters.
6. Every client simulates the same fight from the same seed and roster, and lands on the same result.
   The result screen prints the seed and a hash of the whole match, so two players can prove they
   watched the same thing.
7. **Back to lobby** resets the room for a rematch; everyone has to ready up again.

A player who closes the tab keeps their bot in the fight (they signed up) but shows as *away*. A
player who is gone for ten minutes is dropped from the lobby.

## Your first bot

```python
def tick(world):
    enemy = world.nearest_enemy()
    if enemy is None:
        return
    world.turn_toward(enemy)      # aim
    world.move_toward(enemy)      # drive
    if enemy.distance_to(world.me) < 300:
        world.fire()              # shoot when it is close
```

That is the whole file: one function, no imports, no class. A new bot opens with this skeleton and a
comment block above it listing every helper you can call, so you never leave the editor to look
something up. Change the body, press **Test**, then ready up. C++ works the same way: one
`bot_tick(ArenaState* s)` and the same calls on the state.

The sample bots are the rest of the documentation, and they ship in the game:

| file | level | what it teaches |
| --- | --- | --- |
| [`bots/rookie.py`](bots/rookie.py) | beginner | aim, drive, shoot. About twenty lines. |
| [`bots/gunner.py`](bots/gunner.py) | intermediate | hold a range, strafe, dodge incoming bullets, do not shoot through walls. |
| [`bots/phantom.py`](bots/phantom.py) | hard | lead a moving target, score positions against bullets and the safe zone. |
| [`bots/cpp/sniper.cpp`](bots/cpp/sniper.cpp) | intermediate, C++ | the same ideas as Gunner in C++, compiled to wasm. |

Full reference: [`docs/API.md`](docs/API.md). C++ details: [`docs/CPP.md`](docs/CPP.md).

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

A match always ends, and always ends the same way for the same inputs.

## Determinism, and why the lobby is small

The simulation is a pure function of `(seed, map, bot sources)`:

- one fixed timestep, no frame-rate dependence
- all randomness comes from a seeded generator; each bot also gets its own seeded `self.rng`
- tanks are stepped in a fixed order and bullets in spawn order
- the clock is read in exactly one place, the per-tick budget guard, which can only *remove* a bot
  from the match, never move one

So the lobby only has to agree on four things: who is fighting, in what order, on which map, with
which seed. It never simulates, never streams, and never sees a frame. That is why it is one small
function instead of a game server.

## API

One endpoint, `GET` to read and `POST` to change. It returns the whole lobby every time, and
`?since=<version>` gets you a three-byte answer when nothing changed.

```bash
curl -X POST https://your-app.vercel.app/api/lobby \
  -H 'content-type: application/json' \
  -d '{"action":"create","name":"Sam"}'
# {"code":"K4P7QZ","playerId":"…","token":"…","version":1,"lobby":{…}}

curl 'https://your-app.vercel.app/api/lobby?code=K4P7QZ&player=<playerId>&since=1'
# {"version":1,"unchanged":true}
```

Actions: `create`, `join`, `save`, `ready`, `setmap`, `addbot`, `removebot`, `kick`, `start`,
`reset`, `leave`, `heartbeat`. A player's `token` is the secret half of their session and is never
included in a lobby read. Rules live in [`shared/lobby.js`](shared/lobby.js), which is the same file
the browser uses for practice mode, so a local game and a networked game cannot drift apart.

## Tests

```bash
npm test          # 42 tests: engine, C++ bot, lobby rules, two clients over real HTTP
npm run test:py   # 17 tests: the bot API and all three Python samples in plain CPython
```

`npm test` includes a test that starts the dev server, has two clients create, join, write a
compiled C++ bot, ready up and start, then runs the match twice from the roster both of them got back
and asserts the two runs are identical. That is the promise the whole design rests on, checked
rather than assumed.

## Where it could go next

[`ROADMAP.md`](ROADMAP.md) lists what would make the game better later, split into what is worth doing
now, next, and someday, with a size tag on each so it is clear what is an evening and what is a project.

## Project layout

```
index.html            the page: home, lobby, match
assets/style.css      styling
js/app.js             screens, the lobby UI, playback, results
js/lobby-client.js    the networked lobby client and the local (practice) one
js/render.js          the canvas arena
js/match-runner.js    worker, watchdog, C++ compile
js/sim.js             the simulation (no DOM, no network, importable by the tests)
js/worker.js          Web Worker: Pyodide, bot loading, the match loop
js/wasm-runtime.js    the C++ side: wasm instantiation and the in-page compiler
js/wasi.js            a very small WASI host
shared/lobby.js       the lobby rules, used by the server and by practice mode
api/lobby.js          the serverless function (Vercel)
api/_lib/store.js     Upstash REST, with an in-memory fallback for local dev
server/dev.mjs        local dev server: static files plus that same function
arena/battle.py       the bot API that runs inside Pyodide
arena/runner.py       loads bot source and calls one tick at a time
bots/*.py             the sample bots
docs/                 the bot API and C++ references
tests/                engine, C++, lobby and HTTP tests
```

## Notes

- Bots run in your own browser tab. There is no sandbox beyond the browser itself, so treat code
  from other players the way you would treat any code you run: in this game, everyone's bot runs in
  everyone's tab. Play with people you would let share a document with you.
- The page needs a modern browser: ES modules, module Web Workers, `roundRect`.
- Pyodide is pinned in `js/worker.js` and loaded from jsDelivr. The C++ toolchain is fetched on the
  first compile (~100 MB, cached after that) and a compile takes a second or two.

MIT licensed.
