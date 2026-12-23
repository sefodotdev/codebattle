"""Gunner - keeps its distance, strafes, and dodges bullets.

Level: intermediate. Three ideas on top of Rookie:

  1. hold a range instead of charging (too close is a knife fight, too far misses)
  2. sidestep incoming bullets instead of eating them
  3. do not shoot through walls

A variable at the top of the file survives between ticks, so the bot can
remember which way it was circling. That is the whole trick to a bot that has
memory: module level, not inside tick().
"""

import math

PREFERRED_RANGE = 230.0

# Remembered between ticks: which way we are circling.
strafe_direction = 1


def tick(world):
    global strafe_direction

    enemy = world.nearest_enemy()
    if enemy is None:
        world.stop()
        return

    me = world.me
    distance = enemy.distance_to(me)

    # Your turret is your aim, not your steering: you can drive one way and
    # shoot another. Always aim first.
    world.turn_toward(enemy)

    # --- movement ---------------------------------------------------------
    # Drive straight at it if far away, back off if too close, and circle
    # around it at the range we like.
    if distance > PREFERRED_RANGE + 60:
        world.move_toward(enemy)
    elif distance < PREFERRED_RANGE - 60:
        world.move_away_from(enemy)
    else:
        world.strafe(strafe_direction)

    # --- dodging ----------------------------------------------------------
    # If a bullet is about to arrive, break sideways, to whichever side takes
    # us further from its path. We keep that direction next tick so the bot
    # does not dither left-right-left.
    incoming = world.incoming_bullets(within=0.9)
    if incoming:
        bullet = incoming[0]
        left = _offset(me, 1)
        right = _offset(me, -1)
        if _distance_from_line(bullet, *right) > _distance_from_line(bullet, *left):
            strafe_direction = -1
        else:
            strafe_direction = 1
        world.strafe(strafe_direction)

    # --- shooting ---------------------------------------------------------
    aimed = abs(me.aim_error(enemy)) < 0.13
    if aimed and distance < 420 and world.clear_shot(enemy):
        world.fire()


def _offset(tank, direction):
    """A point 40 units to the side of the tank's heading."""
    angle = tank.heading + (math.pi / 2.0) * direction
    return (tank.x + math.cos(angle) * 40, tank.y + math.sin(angle) * 40)


def _distance_from_line(bullet, x, y):
    """How far a point is from the bullet's flight line (bigger is safer)."""
    length = math.hypot(bullet.vx, bullet.vy)
    if length < 1e-6:
        return 0.0
    ux, uy = bullet.vx / length, bullet.vy / length
    return abs((x - bullet.x) * uy - (y - bullet.y) * ux)
