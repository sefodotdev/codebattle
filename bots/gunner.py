"""Gunner - keeps its distance, strafes, and dodges bullets.

Level: intermediate. Three ideas on top of Rookie:
  1. hold a range instead of charging (too close is a knife fight, too far misses)
  2. sidestep incoming bullets instead of eating them
  3. do not shoot through walls

This is the level most people land on in an afternoon. It beats Rookie.
"""

import math

from battle import Bot, Action

PREFERRED_RANGE = 230.0


class Gunner(Bot):
    name = "Gunner"

    def setup(self, world):
        # Any per-match state goes here. `self` survives between ticks.
        self.strafe_direction = 1

    def tick(self, world):
        enemy = world.nearest_enemy()
        if enemy is None:
            return Action()

        me = world.me
        distance = enemy.distance_to(me)
        turn = self.aim(world, enemy)

        # --- movement -----------------------------------------------------
        # Drive straight at the enemy if far away, back off if too close,
        # and circle around it at the range we like.
        toward = self.drive_towards(world, enemy.x, enemy.y, 1.0)
        away = self.drive_away(world, enemy.x, enemy.y, 1.0)
        side = self.strafe(world, self.strafe_direction, 1.0)

        if distance > PREFERRED_RANGE + 60:
            move_x, move_y = toward
        elif distance < PREFERRED_RANGE - 60:
            move_x, move_y = away
        else:
            move_x, move_y = side

        # --- dodging ------------------------------------------------------
        # If a bullet is about to arrive, break sideways. Your turret is
        # independent of your tracks, so you can still shoot while dodging.
        incoming = world.incoming_bullets(within=0.9)
        dodging = False
        if incoming:
            dodging = True
            bullet = incoming[0]
            # step to whichever side takes us further from the bullet's path
            left = self.strafe(world, 1, 1.0)
            right = self.strafe(world, -1, 1.0)
            here = (me.x, me.y)
            left_bad = _distance_from_line(bullet, here[0] + left[0] * 40, here[1] + left[1] * 40)
            right_bad = _distance_from_line(bullet, here[0] + right[0] * 40, here[1] + right[1] * 40)
            if right_bad > left_bad:
                move_x, move_y = right
                self.strafe_direction = -1
            else:
                move_x, move_y = left
                self.strafe_direction = 1

        # --- shooting -----------------------------------------------------
        aimed = abs(me.aim_error(enemy)) < 0.13
        in_range = distance < 420
        clear = world.clear_shot(enemy)
        fire = aimed and in_range and clear

        return Action(move_x=move_x, move_y=move_y, turn=turn, fire=fire)


def _distance_from_line(bullet, x, y):
    """How far a point is from the bullet's flight line (bigger is safer)."""
    length = math.hypot(bullet.vx, bullet.vy)
    if length < 1e-6:
        return 0.0
    ux, uy = bullet.vx / length, bullet.vy / length
    # perpendicular distance from the point to the line through the bullet
    px = x - bullet.x
    py = y - bullet.y
    return abs(px * uy - py * ux)
