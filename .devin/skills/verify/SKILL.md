---
name: verify
description: Prove a Code Battle change works end to end — the node/python test suites, then the real app in headless Chromium via playwright-cli, through the lobby and a full match. Use before calling UI, lobby, simulation, or bot-runtime work done, or when asked to test or verify the app.
---

# Verify Code Battle

Two layers, cheapest first. Do not claim browser-visible behaviour is verified until layer 2 has actually run it.

## 1. Test suites

- `npm test` — node:test over `js/`, `shared/`, `api/`; includes a real two-client lobby match over HTTP (`tests/lobby-http.test.mjs`), so a green run already proves the API contract and sim determinism headlessly.
- `npm run test:py` — python unittest over `arena/`.

Both must pass. If they fail, fix before touching the browser.

## 2. Browser end-to-end

Tooling: `playwright-cli` (global install; headless Chromium already in `~/.cache/ms-playwright`). It is a daemon — pass `-s=<name>` on every command to pick a session. Core loop: `open <url>` → `snapshot` (element refs like `e12`) → `click`/`fill`/`select` → `eval "<js>"` → `close`. `playwright-cli list` shows live sessions, `close-all` cleans up, `console` shows page errors, `run-code "async page => ..."` runs arbitrary Playwright (use it for `waitForSelector` waits). Full command reference: `/usr/lib/node_modules/@playwright/cli/skills/playwright-cli/SKILL.md` — read it if a command's shape is unclear.

If `playwright-cli` is missing, skip layer 2 and say so; do not report a pass.

### App facts the checks rely on

- Screens are `#screen-home`, `#screen-lobby`, `#screen-match`; the visible one has class `active`.
- `npm run dev` serves the site plus the real lobby API (in-memory store). For verification use a scratch port so you never collide with a dev server the user left running: `node server/dev.mjs 4817` in the background, then `curl -s localhost:4817/api/lobby?action=health` must return `{"ok":true,...}`. Kill it during cleanup.
- Home: `#home-name`, `#create`, `#join-code` inside `#join-form`, `#practice`.
- Lobby: `#lobby-code` (the share code), `#roster`, leader-only `#map-select`/`#bot-pick`/`#add-bot`/`#start`, editor `#bot-name`/`#lang`/`#sample`/`#test`/`#ready`, status lines `#editor-status` and `#net-status`.
- Match: canvas `#arena`, progress in `#match-status`, result in `#overlay` once its `hidden` class is gone. The result line contains `match <hex>` — a hash of every simulated frame.
- `globalThis.codebattle` is the app handle: `codebattle.screen`, `codebattle.session` (`act`, `save`, `flush`, `me`), `codebattle.snapshot`, `codebattle.runner`. Assert on it via `eval` instead of fragile selectors.
- The editor is Monaco from a CDN; offline it falls back to the `#code` textarea. Never depend on Monaco selectors. To set bot source deterministically use `eval` with `codebattle.session.act('save', {source: ..., lang: 'python'})`, or pick a bot through the `#sample` select, which exercises the real load path.

### Practice smoke — one player, no invite needed

1. `open http://localhost:4817`, `fill` `#home-name` with a name, click `#practice`.
2. `#screen-lobby` becomes active; the roster shows you plus 3 practice bots (`find "practice bot"`).
3. Load a bot (`select #sample "gunner"`, or save source via `eval`), click `#ready` → it reads "Ready - waiting", then click `#start`.
4. Wait for the result: `run-code "async page => { await page.waitForSelector('#overlay:not(.hidden)', { timeout: 300000 }) }"`. `#match-status` shows `simulating… N%` meanwhile. First match is slow — Pyodide downloads from cdn.jsdelivr.net into the worker and the whole fight is then simulated locally.
5. Assert the overlay names a winner or a draw, has standings rows, and shows `match <hex>`. Finish with `console` — the page should be clean of errors.

### Multiplayer determinism — the product's core promise

Two sessions, `-s=cb-a` and `-s=cb-b`, against the same dev server. Each client simulates the match independently; identical inputs must produce identical fights.

1. A: open the site, name, `#create`. Read the code: `eval "document.getElementById('lobby-code').textContent"`.
2. B: `goto http://localhost:4817/#/lobby/<CODE>` — the route prefills the join form — fill `#home-name`, submit `#join-form`.
3. Both click `#ready`. A is leader and sees `#start`; B sees the waiting hint. A starts.
4. Wait for both overlays (same `waitForSelector` as above, once per session). Compare the `match <hex>` in each overlay — they must be identical.

### Network caveat

Python bots run on Pyodide fetched from cdn.jsdelivr.net inside `js/worker.js`; C++ compiles through @yowasp/clang from jsdelivr/unpkg. Without network access matches cannot run — report that as a blocker, not a pass. `network-state-set offline` can force this on purpose when testing the fallback paths.

## Cleanup

`playwright-cli close-all`, then kill the dev server. Leave no browser sessions or node processes behind.
