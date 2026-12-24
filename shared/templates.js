/**
 * What a new bot looks like.
 *
 * LeetCode shape: the editor opens with the function signature written, the
 * cursor in the body, and everything the player can call listed underneath it.
 * No imports, no class, nothing to delete.
 *
 * The signature comes first so the cursor and the line you type on are visible
 * without scrolling; the reference sits below the function, one scroll away,
 * generated from one list so the Python and C++ versions cannot drift apart.
 */

const PYTHON_TOP = `# Your bot. Write the body of tick() and nothing else: no imports, no class.
# It runs 30 times a second. Call what you want on \`world\` and the arena does
# it. Everything you can call is listed under the function.
`;

const PYTHON_BODY = `
def tick(world):
    
    return
`;

const PYTHON_REFERENCE = `
# ---------------------------------------------------------------------------
# WHAT YOU CAN CALL   (full reference: docs/API.md)
#
# YOUR TANK
#   world.me                        x, y, heading, hp, energy, cooldown
#   world.time                      seconds since the match started
#   world.tick                      ticks since the match started
#
# WHAT YOU CAN SEE
#   world.nearest_enemy()           closest other tank, or None
#   world.enemies                   the other tanks still alive
#   world.enemies_by_distance()     alive enemies, nearest first
#   world.bullets                   every bullet in the air, yours included
#   world.walls                     cover: stops bullets and tanks
#   world.incoming_bullets(within=1.0)  bullets that will pass near you, soonest first
#   world.threat_level()            0 when nothing is coming, 1 when a hit lands now
#   world.clear_shot(enemy)         True when no wall is between you and it
#   world.wall_between(a, b)        True when a wall sits on that line
#   world.inside_zone()             are you inside the safe zone
#   world.zone_margin()             distance to the zone edge, negative if outside
#   world.rng                       your own seeded random generator
#
# WHAT YOU CAN DO
#   world.turn_toward(enemy)        point the turret at a tank, a point, or an angle
#   world.aim(angle)                point the turret at an absolute angle, radians
#   world.move(x, y)                drive in a direction, world space, -1..1
#   world.move_toward(enemy)        drive at a tank or an (x, y) point
#   world.move_away_from(enemy)     back away from it
#   world.strafe(1)                 slide sideways relative to your turret, -1 the other way
#   world.stop()                    stop driving this tick
#   world.fire()                    shoot this tick: 8 energy, 0.32 s cooldown
#   world.shield()                  raise the shield this tick: halves damage, drains energy
#
# ABOUT THE ENEMY
#   enemy.distance_to(world.me)     distance in world units
#   enemy.aim_error(world.me)       radians between its turret and you
#   me.aim_error(enemy)             radians between your turret and it
#   me.is_facing(enemy)             True when you are lined up within 0.15 rad
#   bullet.will_hit(world.me)       True when it is on course to hit you
#   bullet.time_to_reach(world.me)  seconds until it is closest to you
#
# print() shows up with the result. Over 25 ms in one tick, or an exception, is
# a strike; two strikes and you are out.
# ---------------------------------------------------------------------------
`;

const CPP_TOP = `// Your bot. Write the body of bot_tick() and nothing else: no class, no main.
// It is called 30 times a second. Call what you want on the state and the arena
// does it. Everything you can call is listed under the function.
`;

const CPP_BODY = `
extern "C" __attribute__((export_name("bot_tick")))
void bot_tick(ArenaState* s) {
    
}
`;

const CPP_REFERENCE = `
// ---------------------------------------------------------------------------
// WHAT YOU CAN CALL   (full reference: docs/CPP.md)
//
// YOUR TANK
//   s->self()                       x, y, heading, hp, energy, cooldown
//   s->time                         seconds since the match started
//   s->tick                         ticks since the match started
//
// WHAT YOU CAN SEE
//   s->nearest_enemy()              closest other tank, or nullptr
//   s->alive_enemies()              how many are still alive
//   s->tanks[], s->tank_count       every tank, wrecks included
//   s->bullets[], s->bullet_count   every bullet in the air, yours included
//   s->walls[], s->wall_count       cover: stops bullets and tanks
//   s->zone_margin()                distance to the zone edge, negative if outside
//   arena_dist(a, b)                distance between two tanks
//   arena_angle(a, b)               direction from a to b, radians
//   arena_aim_error(a, b)           radians between a's turret and b
//   arena_time_to_reach(bullet, tank)   seconds until a bullet is closest
//   arena_miss_distance(bullet, tank)   closest a bullet will ever get
//   arena_log("text")               print a line, it shows up with the result
//
// WHAT YOU CAN DO
//   s->turn_toward(enemy)           point the turret at a tank
//   s->aim(angle)                   point the turret at an absolute angle, radians
//   s->move(x, y)                   drive in a direction, world space, -1..1
//   s->move_toward(enemy)           drive at a tank, or s->move_toward(x, y)
//   s->move_away_from(enemy)        back away from it
//   s->strafe(1.0f)                 slide sideways relative to your turret, -1 the other way
//   s->stop()                       stop driving this tick
//   s->fire()                       shoot this tick: 8 energy, 0.32 s cooldown
//   s->shield()                     raise the shield this tick: halves damage, drains energy
//
// A variable at the top of the file survives between ticks, which is how a C++
// bot remembers things. Over 25 ms in one tick, or an exception, is a strike;
// two strikes and you are out.
// ---------------------------------------------------------------------------
`;

export const TEMPLATES = {
  python: `${PYTHON_TOP}${PYTHON_BODY}\n${PYTHON_REFERENCE}`,
  cpp: `#include "bot.h"\n\n${CPP_TOP}${CPP_BODY}\n${CPP_REFERENCE}`,
};

/** The starting code for a language, with a safe fallback. */
export function templateFor(lang) {
  return lang === 'cpp' ? TEMPLATES.cpp : TEMPLATES.python;
}

/** True when this source is untouched scaffolding, so it is safe to replace. */
export function isTemplate(source) {
  const text = String(source || '').trim();
  if (!text) return true;
  return Object.values(TEMPLATES).some((tpl) => tpl.trim() === text);
}

/**
 * Where the cursor goes when a new bot opens: the first line inside the body,
 * so the player types code and nothing else.
 */
export function cursorInBody(source, lang) {
  const signature = lang === 'cpp' ? 'void bot_tick(ArenaState* s) {' : 'def tick(world):';
  const text = String(source);
  const at = text.indexOf(signature);
  if (at < 0) return 0;
  const lineEnd = text.indexOf('\n', at);
  if (lineEnd < 0) return text.length;
  let index = lineEnd + 1;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1;
  return index;
}

/** The reference block alone, for docs and tests. */
export const HEADERS = { python: PYTHON_REFERENCE, cpp: CPP_REFERENCE };

/**
 * The guided tutorial (#/home "First time?"). Three complete Python bots,
 * one per step: each one is a real, runnable file — the player watches it
 * fight, then the last one is what they keep in the practice lobby.
 * Step sources are cumulative: shoot adds firing to drive, dodge adds
 * self-preservation on top.
 */
export const TUTORIAL_SEED = 42;
export const TUTORIAL_STEPS = [
  {
    id: 'drive',
    title: 'Step 1 of 3 — drive',
    blurb: 'This bot only moves: it finds the nearest enemy and drives straight at it. Watch it close the distance — it never shoots.',
    source: `"""Tutorial step 1: drive. Find the enemy, drive at it. No shooting yet."""


def tick(world):
    enemy = world.nearest_enemy()
    if enemy is None:
        world.stop()
        return

    world.turn_toward(enemy)
    world.move_toward(enemy)
`,
  },
  {
    id: 'shoot',
    title: 'Step 2 of 3 — shoot',
    blurb: 'Same drive, plus a gun: it turns its turret on the enemy and fires when it is close. Watch the shots land.',
    source: `"""Tutorial step 2: drive and shoot. Turn, close in, fire inside 320 units."""


def tick(world):
    enemy = world.nearest_enemy()
    if enemy is None:
        world.stop()
        return

    world.turn_toward(enemy)
    world.move_toward(enemy)

    if enemy.distance_to(world.me) < 320:
        world.fire()
`,
  },
  {
    id: 'dodge',
    title: 'Step 3 of 3 — dodge',
    blurb: 'The finished bot: it keeps range instead of charging, strafes to slip past bullets, and raises the shield when something is about to hit. This is the bot you keep.',
    source: `"""Tutorial step 3: the finished bot. Hold range, strafe, shield when hurt is coming."""


strafe_direction = 1


def tick(world):
    global strafe_direction

    enemy = world.nearest_enemy()
    if enemy is None:
        world.stop()
        return

    me = world.me
    distance = enemy.distance_to(me)

    world.turn_toward(enemy)

    # Something is about to land on us: brace for it.
    if world.threat_level() > 0.5:
        world.shield()

    # Too close: back off while circling. In range: strafe and shoot.
    if distance < 170:
        world.move_away_from(enemy)
    elif distance > 300:
        world.move_toward(enemy)
    else:
        world.strafe(strafe_direction)
        if world.tick % 180 == 0:
            strafe_direction *= -1

    if 140 < distance < 420 and world.clear_shot(enemy):
        world.fire()
`,
  },
];
