"""Phantom - leads its shots, reads the zone, and spends energy on purpose.

Level: hard. The ideas worth stealing here:

  1. remember where the enemy was last tick, so you can lead a moving target
  2. when you dodge, pick the direction that stays inside the safe zone
  3. energy is a budget: do not empty the magazine, and shield only when a
     hit is actually about to land

The dicts below are this bot's memory. They live at module level, so they
survive between ticks and are cleared by setup() at the start of a match.
"""

import math

PREFERRED_RANGE = 250.0
FIRE_ENERGY = 34.0          # stop shooting below this much energy
SHIELD_ENERGY = 55.0        # only shield when there is energy to spare
ZONE_COMFORT = 80.0         # start heading back to the middle inside this

last_seen = {}              # enemy id -> (x, y)
velocity = {}               # enemy id -> (vx, vy) per second
strafe_direction = 1


def setup(world):
    """Runs once before the match, with the opening state."""
    last_seen.clear()
    velocity.clear()


def tick(world):
    global strafe_direction

    _remember(world)

    enemy = _best_target(world)
    if enemy is None:
        _survive_only(world)
        return

    # aim where it will be, not where it is
    world.turn_toward(_intercept_angle(world, enemy))

    # pick the move that keeps us in the zone and out of the bullets
    strafe_direction = _move(world, enemy)

    if _should_fire(world, enemy):
        world.fire()
    if _should_shield(world):
        world.shield()


# -- memory ----------------------------------------------------------------
def _remember(world):
    for tank in world.tanks:
        if tank.id == world.me.id or not tank.alive:
            continue
        previous = last_seen.get(tank.id)
        if previous is not None and world.tick:
            vx = (tank.x - previous[0]) / world.tick
            vy = (tank.y - previous[1]) / world.tick
            old = velocity.get(tank.id, (0.0, 0.0))
            # smooth it, so one noisy frame does not throw the aim off
            velocity[tank.id] = (old[0] * 0.7 + vx * 0.3, old[1] * 0.7 + vy * 0.3)
        last_seen[tank.id] = (tank.x, tank.y)


def _best_target(world):
    """Closest enemy we can actually shoot at."""
    candidates = [t for t in world.enemies if not world.wall_between(world.me, t)]
    if not candidates:
        candidates = world.enemies
    if not candidates:
        return None
    return min(candidates, key=lambda t: t.distance_to(world.me))


def _intercept_angle(world, target):
    """The angle to aim at so the bullet meets a moving target."""
    me = world.me
    vx, vy = velocity.get(target.id, (0.0, 0.0))
    px, py = target.x, target.y
    for _ in range(3):
        distance = math.hypot(px - me.x, py - me.y)
        travel = distance / 340.0
        px = target.x + vx * travel
        py = target.y + vy * travel
    return math.atan2(py - me.y, px - me.x)


# -- movement --------------------------------------------------------------
def _move(world, enemy):
    """Score a few candidate moves, take the best, return the circling side."""
    me = world.me
    distance = enemy.distance_to(me)
    options = []

    if distance > PREFERRED_RANGE + 70:
        options.append(("toward", _toward(me, enemy.x, enemy.y)))
    elif distance < PREFERRED_RANGE - 70:
        options.append(("away", _toward(me, me.x * 2 - enemy.x, me.y * 2 - enemy.y)))

    # circling is the default: it makes you a harder target than standing still
    options.append(("left", _side(me, 1)))
    options.append(("right", _side(me, -1)))

    best = options[0]
    best_score = -1e9
    for name, (move_x, move_y) in options:
        score = _score_move(world, move_x, move_y)
        if score > best_score:
            best_score = score
            best = (name, (move_x, move_y))

    name, (move_x, move_y) = best
    world.move(move_x * 0.85, move_y * 0.85)
    if name == "left":
        return 1
    if name == "right":
        return -1
    return strafe_direction


def _toward(me, x, y):
    length = math.hypot(x - me.x, y - me.y) or 1.0
    return ((x - me.x) / length, (y - me.y) / length)


def _side(tank, direction):
    angle = tank.heading + (math.pi / 2.0) * direction
    return (math.cos(angle), math.sin(angle))


def _score_move(world, move_x, move_y):
    """Higher is better: stay in the zone, away from walls, out of bullet paths."""
    me = world.me
    length = math.hypot(move_x, move_y) or 1.0
    step = 45.0
    nx = me.x + (move_x / length) * step
    ny = me.y + (move_y / length) * step

    score = 0.0

    # the safe zone is life: never walk out of it
    zone_room = min(world.zone_hw - abs(nx), world.zone_hh - abs(ny))
    score += min(zone_room, 200.0) * 0.6

    # walls are bad places to be pushed into
    for wall in world.walls:
        cx = min(max(nx, wall.left), wall.right)
        cy = min(max(ny, wall.top), wall.bottom)
        gap = math.hypot(nx - cx, ny - cy)
        if gap < 40:
            score -= (40 - gap) * 2.0

    # bullets: the further from their path, the better
    for bullet in world.incoming_bullets(within=1.0):
        score += min(bullet.miss_distance(_Point(nx, ny)), 120.0) * 0.55

    return score


# -- decisions -------------------------------------------------------------
def _should_fire(world, enemy):
    me = world.me
    if me.energy < FIRE_ENERGY:
        return False
    if not world.clear_shot(enemy):
        return False
    distance = enemy.distance_to(me)
    if distance > 430:
        return False
    # only pull the trigger when the barrel is actually on target
    return abs(me.aim_error(enemy)) < 0.1


def _should_shield(world):
    me = world.me
    if me.energy < SHIELD_ENERGY:
        return False
    for bullet in world.incoming_bullets(within=0.35):
        if bullet.will_hit(me):
            return True
    return False


def _survive_only(world):
    """Nobody left to shoot: get back inside the zone and wait."""
    if world.zone_margin() < ZONE_COMFORT:
        world.move_toward((0, 0))
    else:
        world.strafe(strafe_direction, 0.4)


class _Point:
    """A bare x/y pair, so miss_distance() can score a hypothetical position."""

    __slots__ = ("x", "y")

    def __init__(self, x, y):
        self.x = x
        self.y = y
