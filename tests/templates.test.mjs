/**
 * What a new bot opens with.
 *
 * The template is the first thing a player sees and the only documentation
 * some of them will read, so it has to be right: no scaffolding, the whole API
 * listed, and it has to actually run. The Python one is ticked through the real
 * runner here; the C++ one is checked for the shape the wasm host requires.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMPLATES, templateFor, isTemplate, HEADERS, cursorInBody } from '../shared/templates.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('the python template has no scaffolding', () => {
  const source = TEMPLATES.python;
  assert.equal(source.includes('class '), false, 'no class in the player file');
  assert.equal(source.includes('import '), false, 'no imports in the player file');
  assert.match(source, /^#/, 'it opens with the comment block');
  assert.match(source, /\ndef tick\(world\):/, 'one function, and it is tick(world)');
  assert.equal(source.split('\ndef ').length, 2, 'exactly one function');
});

test('the comment block lists what a player can call', () => {
  for (const name of [
    'world.nearest_enemy()', 'world.incoming_bullets(', 'world.clear_shot(', 'world.threat_level()',
    'world.turn_toward(', 'world.move_toward(', 'world.move_away_from(', 'world.strafe(',
    'world.stop()', 'world.fire()', 'world.shield()', 'world.zone_margin()', 'world.aim(',
  ]) {
    assert.ok(TEMPLATES.python.includes(name), `python block should list ${name}`);
  }
  for (const name of [
    'nearest_enemy()', 'turn_toward(', 'move_toward(', 'move_away_from(', 'strafe(',
    'stop()', 'fire()', 'shield()', 'zone_margin()', 'arena_miss_distance(',
  ]) {
    assert.ok(TEMPLATES.cpp.includes(name), `c++ block should list ${name}`);
  }
});

test('the c++ template is a free function the wasm host can call', () => {
  const source = TEMPLATES.cpp;
  assert.match(source, /#include "bot\.h"/);
  assert.match(source, /export_name\("bot_tick"\)/);
  assert.match(source, /void bot_tick\(ArenaState\* s\)/);
  assert.equal(source.includes('class '), false);
  assert.equal(source.includes('int main'), false);
});

test('the python template loads and ticks through the real runner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'template-'));
  const file = join(dir, 'bot.py');
  writeFileSync(file, TEMPLATES.python);
  const script = `
import json, sys
sys.path.insert(0, 'arena')
from runner import Runner, configure
configure({})
runner = Runner()
runner.add_bot(1, "Template", open(${JSON.stringify(file)}).read())
runner.reset(1)
state = {
    "tick": 5, "time": 5 / 30.0, "dt": 1 / 30.0, "me": 1,
    "zone": [500.0, 350.0], "arena": [500.0, 350.0],
    "walls": [[-60.0, -290.0, 120.0, 60.0]],
    "tanks": [
        [1, 0.0, 0.0, 0.0, 100.0, 100.0, 100.0, 0.0, 1, 0],
        [2, 200.0, 120.0, 3.0, 100.0, 100.0, 80.0, 0.0, 1, 0],
    ],
    "bullets": [],
}
actions = []
for i in range(60):
    state["tick"] = i
    state["time"] = i / 30.0
    actions.append(runner.tick(1, state))
print(json.dumps(actions))
`;
  const out = execFileSync('python3', ['-c', script], { cwd: root, encoding: 'utf8' });
  const actions = JSON.parse(out.trim().split('\n').pop());
  assert.equal(actions.length, 60);
  for (const action of actions) {
    assert.equal(action.length, 5);
    for (const value of action) assert.ok(Number.isFinite(value), `not finite: ${action}`);
  }
  // a brand new bot does nothing until the player writes it
  for (const action of actions) {
    assert.deepEqual(action, [0, 0, 0, 0, 0]);
  }
});

test('the cursor opens inside the body, ready to type', () => {
  for (const lang of ['python', 'cpp']) {
    const source = TEMPLATES[lang];
    const at = cursorInBody(source, lang);
    const line = source.slice(at).split('\n')[0];
    assert.equal(line.trim(), '', `${lang}: the cursor should sit on an empty line inside the body`);
    const before = source.slice(0, at);
    assert.ok(
      lang === 'python' ? before.endsWith('def tick(world):\n    ') : before.endsWith('void bot_tick(ArenaState* s) {\n    '),
      `${lang}: the cursor should be the first thing in the body`,
    );
  }
});

test('switching language is only safe on untouched scaffolding', () => {
  assert.equal(isTemplate(TEMPLATES.python), true);
  assert.equal(isTemplate(TEMPLATES.cpp), true);
  assert.equal(isTemplate(''), true);
  assert.equal(isTemplate('def tick(world):\n    world.fire()\n'), false);
  assert.equal(templateFor('cpp'), TEMPLATES.cpp);
  assert.equal(templateFor('python'), TEMPLATES.python);
  assert.ok(HEADERS.python.length > 400);
});
