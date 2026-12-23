import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAction, createLobby, buildRoster, startBlocker, publicView, prunePlayers,
  makePlayerId, makeToken, MAX_COMBATANTS, ONLINE_MS, PLAYER_TTL_MS,
} from '../shared/lobby.js';

let clock = 1_000_000;
const now = () => (clock += 1000);

function fresh(name = 'Sam') {
  const playerId = makePlayerId();
  const token = makeToken();
  const lobby = createLobby({ code: 'ABC123', playerId, token, name, now: now() });
  return { lobby, playerId, token };
}

function join(lobby, name) {
  const playerId = makePlayerId();
  const token = makeToken();
  const result = applyAction(lobby, { type: 'join', playerId, token, name }, { now: now() });
  assert.equal(result.error, undefined, result.error);
  return { playerId, token };
}

function ready(lobby, playerId, token, value = true) {
  return applyAction(lobby, { type: 'ready', playerId, token, ready: value }, { now: now() });
}

test('a new lobby has one player, who leads it', () => {
  const { lobby, playerId } = fresh('Sam');
  assert.equal(lobby.players.length, 1);
  assert.equal(lobby.leaderId, playerId);
  assert.equal(lobby.status, 'lobby');
  assert.equal(buildRoster(lobby).length, 1);
});

test('joining adds a player with a fresh colour and a unique name', () => {
  const { lobby } = fresh('Sam');
  join(lobby, 'Sam');
  assert.equal(lobby.players.length, 2);
  assert.notEqual(lobby.players[0].color, lobby.players[1].color);
  assert.equal(lobby.players[1].name, 'Sam 2', 'a duplicate name gets a number');
});

test('the public view never carries a player token', () => {
  const { lobby } = fresh('Sam');
  join(lobby, 'Ada');
  const view = publicView(lobby, now());
  assert.equal(JSON.stringify(view).includes(lobby.players[0].token), false);
  assert.equal(view.players.length, 2);
  assert.equal(view.players[0].online, true);
});

test('a player who is not seen for a while shows as away', () => {
  const { lobby } = fresh('Sam');
  join(lobby, 'Ada');
  const view = publicView(lobby, now() + ONLINE_MS + 1);
  assert.equal(view.players[0].online, false);
});

test('only the leader can start, change the map, add bots or kick', () => {
  const { lobby, playerId, token } = fresh('Sam');
  const other = join(lobby, 'Ada');
  const asOther = (type, extra = {}) => applyAction(lobby, { type, playerId: other.playerId, token: other.token, ...extra }, { now: now() });

  assert.match(asOther('start').error, /only the leader/);
  assert.match(asOther('setmap', { mapId: 'cross' }).error, /only the leader/);
  assert.match(asOther('addbot', { source: 'x = 1' }).error, /only the leader/);
  assert.match(asOther('kick', { targetId: playerId }).error, /only the leader/);
  assert.equal(applyAction(lobby, { type: 'setmap', playerId, token, mapId: 'cross' }, { now: now() }).error, undefined);
  assert.equal(lobby.mapId, 'cross');
});

test('actions need the matching token', () => {
  const { lobby, playerId } = fresh('Sam');
  const result = applyAction(lobby, { type: 'ready', playerId, token: 'not-the-token', ready: true }, { now: now() });
  assert.match(result.error, /session does not match/);
});

test('a match needs two fighters and everyone ready', () => {
  const { lobby, playerId, token } = fresh('Sam');
  assert.match(startBlocker(lobby), /add a practice bot or invite/);
  assert.match(applyAction(lobby, { type: 'start', playerId, token }, { now: now() }).error, /at least two/);

  const other = join(lobby, 'Ada');
  applyAction(lobby, { type: 'save', playerId, token, source: 'pass' }, { now: now() });
  applyAction(lobby, { type: 'save', playerId: other.playerId, token: other.token, source: 'pass' }, { now: now() });
  ready(lobby, playerId, token);
  assert.match(startBlocker(lobby), /waiting on Ada/);
  assert.match(applyAction(lobby, { type: 'start', playerId, token }, { now: now() }).error, /waiting on Ada/);

  ready(lobby, other.playerId, other.token);
  assert.equal(startBlocker(lobby), null);
  const started = applyAction(lobby, { type: 'start', playerId, token }, { now: now(), seed: 4242 });
  assert.equal(started.error, undefined);
  assert.equal(lobby.status, 'running');
  assert.equal(lobby.match.seed, 4242);
  assert.equal(lobby.match.roster.length, 2);
  assert.equal(lobby.match.tickBudgetMs, 25);
});

test('you cannot ready up with no code, or with uncompiled C++', () => {
  const { lobby, playerId, token } = fresh('Sam');
  assert.match(ready(lobby, playerId, token).error, /write some code/);

  applyAction(lobby, { type: 'save', playerId, token, lang: 'cpp', source: 'int main(){}' }, { now: now() });
  assert.match(ready(lobby, playerId, token).error, /compile your C\+\+/);

  applyAction(lobby, { type: 'save', playerId, token, wasm: 'AGFzbQ==' }, { now: now() });
  assert.equal(ready(lobby, playerId, token).error, undefined);
  assert.equal(lobby.players[0].ready, true);
});

test('editing after ready un-readies you', () => {
  const { lobby, playerId, token } = fresh('Sam');
  applyAction(lobby, { type: 'save', playerId, token, source: 'pass' }, { now: now() });
  ready(lobby, playerId, token);
  assert.equal(lobby.players[0].ready, true);
  applyAction(lobby, { type: 'save', playerId, token, source: 'pass  # changed' }, { now: now() });
  assert.equal(lobby.players[0].ready, false, 'a change means you are not done');
});

test('an identical save does not disturb the ready flag or the version', () => {
  const { lobby, playerId, token } = fresh('Sam');
  applyAction(lobby, { type: 'save', playerId, token, source: 'pass' }, { now: now() });
  ready(lobby, playerId, token);
  const version = lobby.version;
  const result = applyAction(lobby, { type: 'save', playerId, token, source: 'pass' }, { now: now() });
  assert.equal(result.changed, false);
  assert.equal(lobby.players[0].ready, true);
  assert.equal(lobby.version, version);
});

test('the leader can fill the lobby with practice bots, up to the cap', () => {
  const { lobby, playerId, token } = fresh('Sam');
  for (let i = 0; i < MAX_COMBATANTS - 1; i += 1) {
    const result = applyAction(lobby, {
      type: 'addbot', playerId, token, name: `Bot ${i}`, lang: 'python', source: 'pass',
    }, { now: now() });
    assert.equal(result.error, undefined, result.error);
  }
  assert.equal(buildRoster(lobby).length, MAX_COMBATANTS);
  const full = applyAction(lobby, { type: 'addbot', playerId, token, name: 'One more', source: 'pass' }, { now: now() });
  assert.match(full.error, /full/);
  assert.match(applyAction(lobby, { type: 'join', playerId: makePlayerId(), token: makeToken(), name: 'Late' }, { now: now() }).error, /full/);
});

test('the roster is players in join order, then practice bots, each with a seat', () => {
  const { lobby, playerId, token } = fresh('Sam');
  const ada = join(lobby, 'Ada');
  applyAction(lobby, { type: 'addbot', playerId, token, name: 'Rookie', source: 'pass' }, { now: now() });
  const roster = buildRoster(lobby);
  assert.deepEqual(roster.map((r) => r.name), ['Sam', 'Ada', 'Rookie']);
  assert.deepEqual(roster.map((r) => r.seat), [1, 2, 3]);
  assert.equal(roster[1].playerId, ada.playerId);
  assert.equal(roster[2].playerId, null);
  assert.equal(new Set(roster.map((r) => r.color)).size, 3);
});

test('leaving hands the leader role to whoever is left', () => {
  const { lobby, playerId, token } = fresh('Sam');
  const ada = join(lobby, 'Ada');
  applyAction(lobby, { type: 'leave', playerId, token }, { now: now() });
  assert.equal(lobby.players.length, 1);
  assert.equal(lobby.leaderId, ada.playerId);
});

test('a reset puts everyone back in the lobby, un-ready', () => {
  const { lobby, playerId, token } = fresh('Sam');
  const ada = join(lobby, 'Ada');
  applyAction(lobby, { type: 'save', playerId, token, source: 'pass' }, { now: now() });
  applyAction(lobby, { type: 'save', playerId: ada.playerId, token: ada.token, source: 'pass' }, { now: now() });
  ready(lobby, playerId, token);
  ready(lobby, ada.playerId, ada.token);
  applyAction(lobby, { type: 'start', playerId, token }, { now: now(), seed: 7 });
  assert.equal(lobby.status, 'running');

  const reset = applyAction(lobby, { type: 'reset', playerId: ada.playerId, token: ada.token }, { now: now() });
  assert.equal(reset.error, undefined, 'any player can send everyone back');
  assert.equal(lobby.status, 'lobby');
  assert.equal(lobby.match, null);
  assert.equal(lobby.players.every((p) => !p.ready), true);
});

test('a player who is gone for good is pruned out', () => {
  const { lobby, playerId, token } = fresh('Sam');
  join(lobby, 'Ghost');
  const far = now() + PLAYER_TTL_MS + 1;
  applyAction(lobby, { type: 'heartbeat', playerId, token }, { now: far });
  const changed = prunePlayers(lobby, far);
  assert.equal(changed, true);
  assert.equal(lobby.players.length, 1);
  assert.equal(lobby.players[0].name, 'Sam');
});

test('nonsense is rejected instead of corrupting the lobby', () => {
  const { lobby, playerId, token } = fresh('Sam');
  assert.match(applyAction(lobby, { type: 'drop-tables' }, { now: now() }).error, /unknown action/);
  assert.match(applyAction(lobby, { type: 'save', playerId, token, source: 'x'.repeat(60001) }, { now: now() }).error, /too long/);
  assert.match(applyAction(lobby, { type: 'kick', playerId, token, targetId: playerId }, { now: now() }).error, /cannot kick yourself/);
});

test('the seed a start carries is what every client gets', () => {
  const { lobby, playerId, token } = fresh('Sam');
  const ada = join(lobby, 'Ada');
  applyAction(lobby, { type: 'save', playerId, token, source: 'a' }, { now: now() });
  applyAction(lobby, { type: 'save', playerId: ada.playerId, token: ada.token, source: 'b' }, { now: now() });
  ready(lobby, playerId, token);
  ready(lobby, ada.playerId, ada.token);
  applyAction(lobby, { type: 'start', playerId, token }, { now: now(), seed: 999 });

  const view = publicView(lobby, now());
  assert.equal(view.match.seed, 999);
  assert.equal(view.match.roster.length, 2);
  assert.deepEqual(view.match.roster.map((r) => r.source), ['a', 'b']);
  assert.equal(view.status, 'running');
});
