"""Phantom - leads its shots, reads the zone, and spends energy on purpose.

Level: hard. The ideas worth stealing here:
  1. remember where the enemy was last tick, so you can lead a moving target
  2. when you dodge, pick the direction that stays inside the safe zone
  3. energy is a budget: do not empty the magazine, and shield only when a
     hit is actually about to land

It beats Gunner most of the time, and Rookie almost always.
"""

import math

from battle import Bot, Action

PREFERRED_RANGE = 250.0
FIRE_ENERGY = 24.0          # stop shooting below this much energy
SHIELD_ENERGY = 55.0        # only shield when there is energy to spare
ZONE_COMFORT = 80.0         # start heading back to the middle inside this


class Phantom(Bot):
    name = "Phantom"

    def setup(self, world):
        self.last_seen = {}          # enemy id -> (x, y)
        self.velocity = {}           # enemy id -> (vx, vy) per second
        self.strafe_direction = 1

    def tick(self, world):
        me = world.me
        self._remember(world)

        enemy = self._best_target(world)
        if enemy is None:
            return self._survive_only(world)

        turn = self.turn_towards(world, self._intercept_angle(world, enemy))
        move_x, move_y = self._movement(world, enemy)
        fire = self._should_fire(world, enemy)
        shield = self._should_shield(world)

        return Action(move_x=move_x, move_y=move_y, turn=turn, fire=fire, shield=shield)

    # -- memory ------------------------------------------------------------
    def _remember(self, world):
        for tank in world.tanks:
            if tank.id == world.me.id or not tank.alive:
                continue
            previous = self.last_seen.get(tank.id)
            if previous is not None:
                vx = (tank.x - previous[0]) / world.tick if world.tick else 0.0
                vy = (tank.y - previous[1]) / world.tick if world.tick else 0.0
                old = self.velocity.get(tank.id, (0.0, 0.0))
                # smooth it, so one noisy frame does not throw the aim off
                self.velocity[tank.id] = (old[0] * 0.7 + vx * 0.3, old[1] * 0.7 + vy * 0.3)
            self.last_seen[tank.id] = (tank.x, tank.y)

    def _best_target(self, world):
        """Closest enemy we can actually shoot at."""
        candidates = [t for t in world.enemies if not world.wall_between(world.me, t)]
        if not candidates:
            candidates = world.enemies
        if not candidates:
            return None
        return min(candidates, key=lambda t: t.distance_to(world.me))

    # -- aiming ------------------------------------------------------------
    def _intercept_angle(self, world, target):
        """Aim where the target will be, not where it is."""
        me = world.me
        velocity = self.velocity.get(target.id, (0.0, 0.0))
        px, py = target.x, target.y
        for _ in range(3):
            distance = math.hypot(px - me.x, py - me.y)
            travel = distance / 340.0
            px = target.x + velocity[0] * travel
            py = target.y + velocity[1] * travel
        return math.atan2(py - me.y, px - me.x)

    # -- movement ----------------------------------------------------------
    def _movement(self, world, enemy):
        me = world.me
        distance = enemy.distance_to(me)
        options = []

        if distance > PREFERRED_RANGE + 70:
            options.append(self.drive_towards(world, enemy.x, enemy.y, 1.0))
        elif distance < PREFERRED_RANGE - 70:
            options.append(self.drive_away(world, enemy.x, enemy.y, 1.0))

        # circling is the default: it makes you a harder target than standing still
        options.append(self.strafe(world, self.strafe_direction, 1.0))
        options.append(self.strafe(world, -self.strafe_direction, 1.0))

        # score each option: stay in the zone, stay away from bullets
        best = options[0]
        best_score = -1e9
        for move_x, move_y in options:
            score = self._score_move(world, move_x, move_y)
            if score > best_score:
                best_score = score
                best = (move_x, move_y)
        return best

    def _score_move(self, world, move_x, move_y):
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
            score += min(bullet.miss_distance(_Point(nx, ny)), 120.0) * 0.8

        return score

    # -- decisions ---------------------------------------------------------
    def _should_fire(self, world, enemy):
        me = world.me
        if me.energy < FIRE_ENERGY:
            return False
        if not world.clear_shot(enemy):
            return False
        distance = enemy.distance_to(me)
        if distance > 460:
            return False
        # only pull the trigger when the barrel is actually on target
        return abs(me.aim_error(enemy)) < 0.1

    def _should_shield(self, world):
        me = world.me
        if me.energy < SHIELD_ENERGY:
            return False
        for bullet in world.incoming_bullets(within=0.35):
            if bullet.will_hit(me):
                return True
        return False

    def _survive_only(self, world):
        """Nobody left to shoot: get back inside the zone and wait."""
        me = world.me
        if world.zone_margin() < ZONE_COMFORT:
            move_x, move_y = self.drive_towards(world, 0, 0, 1.0)
        else:
            move_x, move_y = self.strafe(world, self.strafe_direction, 0.4)
        return Action(move_x=move_x, move_y=move_y)


class _Point:
    """A bare x/y pair, so miss_distance() can score a hypothetical position."""

    __slots__ = ("x", "y")

    def __init__(self, x, y):
        self.x = x
        self.y = y
