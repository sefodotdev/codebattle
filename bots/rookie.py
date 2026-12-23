"""Rookie - the smallest bot that does something sensible.

Level: beginner. A bot is one function: `tick(world)` runs 30 times a second,
and it calls what it wants to do. Three ideas, all on one screen:

  1. turn towards the enemy
  2. drive at it
  3. shoot when it is close

Change a number, change the order, and you have your own bot.
"""


def tick(world):
    enemy = world.nearest_enemy()
    if enemy is None:
        return                      # nobody left to fight

    world.turn_toward(enemy)        # point the turret at it
    world.move_toward(enemy)        # drive at it

    if enemy.distance_to(world.me) < 320:
        world.fire()                # close enough: shoot
