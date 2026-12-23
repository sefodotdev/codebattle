"""The bot API. Everything a Python bot is allowed to touch lives here.

A bot is one function. Read this file top to bottom once and you know the whole
game. The short version:

    def tick(world):
        enemy = world.nearest_enemy()
        if enemy is None:
            return
        world.turn_toward(enemy)     # aim
        world.move_toward(enemy)     # drive
        world.fire()                 # shoot

`tick` runs 30 times a second. Call what you want and return nothing: the
methods on `world` fill in this tick's action, and the arena reads it when your
function returns. `setup(world)` is optional and runs once before the match.

The older object style still works (a class subclassing `Bot` whose
`tick(self, world)` returns an `Action`); everything below is shared by both.
"""

import math

# ---------------------------------------------------------------- constants
# The engine overwrites these at startup with its own values, so the helpers
# below can never drift from the simulation.
DT = 1.0 / 30.0          # seconds per tick
TURN_RATE = 4.0          # radians per second at turn = 1
SPEED = 130.0            # units per second at move magnitude 1
TANK_RADIUS = 14.0
BULLET_RADIUS = 3.0
BULLET_SPEED = 340.0
BULLET_DAMAGE = 8.0
FIRE_COST = 8.0
FIRE_COOLDOWN = 0.32
ENERGY_MAX = 100.0
ARENA_HW = 500.0
ARENA_HH = 350.0
MAX_TIME = 120.0

TWO_PI = math.pi * 2.0


def clamp(value, low, high):
    """Keep a number inside a range."""
    return low if value < low else high if value > high else value


def normalize_angle(angle):
    """Wrap an angle into -pi..pi."""
    while angle > math.pi:
        angle -= TWO_PI
    while angle < -math.pi:
        angle += TWO_PI
    return angle


def angle_between(x1, y1, x2, y2):
    """Direction from one point to another, in radians."""
    return math.atan2(y2 - y1, x2 - x1)


def turn_for(heading, target_angle):
    """How much turn (-1..1) is needed to swing from heading to target_angle."""
    diff = normalize_angle(target_angle - heading)
    return clamp(diff / (TURN_RATE * DT), -1.0, 1.0)


def unit(x, y):
    """Turn any vector into a unit vector (0, 0 stays 0, 0)."""
    length = math.hypot(x, y)
    if length < 1e-9:
        return (0.0, 0.0)
    return (x / length, y / length)


def point_of(target):
    """Accept a tank, a point object, or an (x, y) pair, and return (x, y)."""
    if hasattr(target, "x") and hasattr(target, "y"):
        return (float(target.x), float(target.y))
    x, y = target
    return (float(x), float(y))


# ------------------------------------------------------------------ action
class Action:
    """What a bot does on one tick. Every field has a safe default."""

    __slots__ = ("move_x", "move_y", "turn", "fire", "shield")

    def __init__(self, move_x=0.0, move_y=0.0, turn=0.0, fire=False, shield=False):
        self.move_x = move_x      # -1..1, drive direction in world space
        self.move_y = move_y      # -1..1, the engine normalises the pair
        self.turn = turn          # -1..1, rotate the turret clockwise/anticlockwise
        self.fire = fire          # True to shoot (costs energy, has a cooldown)
        self.shield = shield      # True to raise the shield (drains energy, halves damage)

    def to_list(self):
        return [
            float(self.move_x),
            float(self.move_y),
            float(self.turn),
            1.0 if self.fire else 0.0,
            1.0 if self.shield else 0.0,
        ]

    def __repr__(self):
        return "Action(move=(%.2f, %.2f), turn=%.2f, fire=%s, shield=%s)" % (
            self.move_x, self.move_y, self.turn, self.fire, self.shield,
        )


# ----------------------------------------------------------------- objects
class Wall:
    """A solid rectangle. Bullets stop, tanks cannot drive through."""

    __slots__ = ("x", "y", "w", "h")

    def __init__(self, x, y, w, h):
        self.x = x
        self.y = y
        self.w = w
        self.h = h

    @property
    def left(self):
        return self.x

    @property
    def right(self):
        return self.x + self.w

    @property
    def top(self):
        return self.y

    @property
    def bottom(self):
        return self.y + self.h

    @property
    def center(self):
        return (self.x + self.w / 2.0, self.y + self.h / 2.0)

    def contains(self, x, y):
        return self.x <= x <= self.x + self.w and self.y <= y <= self.y + self.h

    def __repr__(self):
        return "Wall(x=%g, y=%g, w=%g, h=%g)" % (self.x, self.y, self.w, self.h)


class Tank:
    """A tank on the field, including yours."""

    __slots__ = ("id", "x", "y", "heading", "hp", "max_hp", "energy", "cooldown", "alive", "shield")

    def __init__(self, row):
        (self.id, self.x, self.y, self.heading, self.hp, self.max_hp,
         self.energy, self.cooldown, alive, shield) = row
        self.alive = bool(alive)
        self.shield = bool(shield)

    def distance_to(self, other):
        return math.hypot(other.x - self.x, other.y - self.y)

    def angle_to(self, other):
        return angle_between(self.x, self.y, other.x, other.y)

    def aim_error(self, other):
        """Radians between where you point and where the other tank is."""
        return normalize_angle(self.angle_to(other) - self.heading)

    def is_facing(self, other, tolerance=0.15):
        return abs(self.aim_error(other)) <= tolerance

    def __repr__(self):
        return "Tank(id=%s, x=%.0f, y=%.0f, hp=%.0f)" % (self.id, self.x, self.y, self.hp)


class Bullet:
    """A bullet in flight. All bullets are dangerous, including your own."""

    __slots__ = ("x", "y", "vx", "vy", "owner")

    def __init__(self, row):
        self.x, self.y, self.vx, self.vy, self.owner = row

    def time_to_reach(self, tank):
        """Seconds until this bullet is closest to `tank` (0 if it is already past)."""
        rx = tank.x - self.x
        ry = tank.y - self.y
        vv = self.vx * self.vx + self.vy * self.vy
        if vv < 1e-9:
            return 0.0
        t = (rx * self.vx + ry * self.vy) / vv
        return max(0.0, t)

    def miss_distance(self, tank):
        """Closest the bullet will ever get to the tank, in world units."""
        t = self.time_to_reach(tank)
        cx = self.x + self.vx * t
        cy = self.y + self.vy * t
        return math.hypot(tank.x - cx, tank.y - cy)

    def will_hit(self, tank, margin=8.0):
        """True if the bullet is on course to hit the tank."""
        return self.miss_distance(tank) <= TANK_RADIUS + BULLET_RADIUS + margin

    def __repr__(self):
        return "Bullet(x=%.0f, y=%.0f, owner=%s)" % (self.x, self.y, self.owner)


class World:
    """Everything a bot can see on a given tick. Rebuilt every tick."""

    def __init__(self, state, rng=None):
        self.tick = state["tick"]
        self.time = state["time"]
        self.arena_hw = state["arena"][0]
        self.arena_hh = state["arena"][1]
        self.zone_hw = state["zone"][0]
        self.zone_hh = state["zone"][1]
        self.walls = [Wall(*row) for row in state["walls"]]
        self.tanks = [Tank(row) for row in state["tanks"]]
        self.bullets = [Bullet(row) for row in state["bullets"]]
        self.rng = rng

        me_id = state["me"]
        self.me = None
        for tank in self.tanks:
            if tank.id == me_id:
                self.me = tank
                break
        if self.me is None:
            raise ValueError("the world does not contain this bot's tank")
        self.enemies = [t for t in self.tanks if t.id != me_id and t.alive]

        # What you have asked for this tick. Call the methods below and the
        # arena does it; you never build an Action by hand.
        self.action = Action()

    # -- convenience -------------------------------------------------------
    def nearest_enemy(self, alive_only=True):
        """The closest other tank, or None if nobody is left."""
        pool = [t for t in self.tanks if t.id != self.me.id and (t.alive or not alive_only)]
        if not pool:
            return None
        return min(pool, key=lambda t: t.distance_to(self.me))

    def enemies_by_distance(self):
        return sorted(self.enemies, key=lambda t: t.distance_to(self.me))

    def incoming_bullets(self, within=1.0, margin=8.0):
        """Bullets that will come near you within `within` seconds, soonest first."""
        threats = []
        for b in self.bullets:
            if b.owner == self.me.id:
                continue
            t = b.time_to_reach(self.me)
            if t <= within and b.miss_distance(self.me) <= TANK_RADIUS + BULLET_RADIUS + margin:
                threats.append(b)
        threats.sort(key=lambda b: b.time_to_reach(self.me))
        return threats

    def threat_level(self, within=0.6):
        """0 when nothing is coming, 1 when something is about to hit you."""
        bullets = self.incoming_bullets(within=within)
        if not bullets:
            return 0.0
        soonest = bullets[0].time_to_reach(self.me)
        return clamp(1.0 - soonest / within, 0.0, 1.0)

    def inside_zone(self, tank=None, margin=0.0):
        """True while the tank is inside the shrinking safe zone."""
        t = tank or self.me
        return abs(t.x) <= self.zone_hw - margin and abs(t.y) <= self.zone_hh - margin

    def zone_margin(self, tank=None):
        """Distance to the safe-zone wall. Negative means you are already outside."""
        t = tank or self.me
        return min(self.zone_hw - abs(t.x), self.zone_hh - abs(t.y))

    def wall_between(self, a, b, samples=12):
        """True if a wall sits on the straight line between two points."""
        for i in range(1, samples):
            p = i / float(samples)
            x = a.x + (b.x - a.x) * p
            y = a.y + (b.y - a.y) * p
            for w in self.walls:
                if w.contains(x, y):
                    return True
        return False

    def clear_shot(self, target=None):
        """True when nothing solid is between you and the target."""
        target = target or self.nearest_enemy()
        if target is None:
            return False
        return not self.wall_between(self.me, target)

    # -- what you do about it ---------------------------------------------
    # Every one of these sets part of this tick's action. Call as many as you
    # like, in any order, and return nothing: the arena reads what you set.

    def move(self, x=0.0, y=0.0):
        """Drive in this direction. World space, -1..1; the pair is normalised."""
        self.action.move_x = clamp(x, -1.0, 1.0)
        self.action.move_y = clamp(y, -1.0, 1.0)
        return self.action

    def move_toward(self, target, speed=1.0):
        """Drive at a tank, a (x, y) pair, or anything with .x and .y."""
        tx, ty = point_of(target)
        ux, uy = unit(tx - self.me.x, ty - self.me.y)
        return self.move(ux * speed, uy * speed)

    def move_away_from(self, target, speed=1.0):
        """Back away from a tank or a point."""
        tx, ty = point_of(target)
        ux, uy = unit(self.me.x - tx, self.me.y - ty)
        return self.move(ux * speed, uy * speed)

    def strafe(self, direction=1, speed=1.0):
        """Slide sideways relative to where your turret points. 1 or -1."""
        angle = self.me.heading + (math.pi / 2.0) * (1 if direction >= 0 else -1)
        return self.move(math.cos(angle) * speed, math.sin(angle) * speed)

    def stop(self):
        """Stop driving this tick. Your turret keeps its heading."""
        return self.move(0.0, 0.0)

    def turn_toward(self, target):
        """Point the turret at a tank, a point, or an angle in radians."""
        if isinstance(target, (int, float)):
            return self.aim(target)
        tx, ty = point_of(target)
        return self.aim(angle_between(self.me.x, self.me.y, tx, ty))

    def aim(self, angle):
        """Point the turret at an absolute angle in radians (0 is +x)."""
        self.action.turn = turn_for(self.me.heading, angle)
        return self.action

    def fire(self, on=True):
        """Shoot this tick, if the cooldown and the energy allow it."""
        self.action.fire = bool(on)
        return self.action

    def shield(self, on=True):
        """Raise the shield this tick: halves damage, drains energy."""
        self.action.shield = bool(on)
        return self.action

    def __repr__(self):
        return "World(tick=%d, time=%.1fs, enemies=%d, bullets=%d)" % (
            self.tick, self.time, len(self.enemies), len(self.bullets),
        )


# --------------------------------------------------------------------- bot
class Bot:
    """Subclass this. Give it a `tick` method and you have a competitor."""

    name = "Unnamed bot"

    #: the runner fills this in before the first tick
    rng = None

    def setup(self, world):
        """Called once before the match with the opening state. Optional."""

    def tick(self, world):
        """Called every tick. Return an Action, a 5-tuple, or None to do nothing."""
        raise NotImplementedError("your bot needs a tick(self, world) method")

    # -- aiming helpers ----------------------------------------------------
    def aim(self, world, target):
        """Turn value (-1..1) that points your turret at `target`."""
        return turn_for(world.me.heading, world.me.angle_to(target))

    def turn_towards(self, world, angle):
        """Turn value (-1..1) that points your turret at an absolute angle."""
        return turn_for(world.me.heading, angle)

    def drive_towards(self, world, x, y, speed=1.0):
        """Move vector that drives towards a point, capped at `speed`."""
        ux, uy = unit(x - world.me.x, y - world.me.y)
        return (ux * speed, uy * speed)

    def drive_away(self, world, x, y, speed=1.0):
        ux, uy = unit(world.me.x - x, world.me.y - y)
        return (ux * speed, uy * speed)

    def strafe(self, world, direction, speed=1.0):
        """Move sideways relative to where your turret points. direction: 1 or -1."""
        angle = world.me.heading + (math.pi / 2.0) * (1 if direction >= 0 else -1)
        return (math.cos(angle) * speed, math.sin(angle) * speed)
