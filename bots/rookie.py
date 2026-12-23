"""Rookie - the smallest bot that does something sensible.

Level: beginner. Everything here is on one screen and uses two ideas:
turn towards the enemy, drive forward, shoot when it is close.

Copy this file, rename the class, change a number, and you have your own bot.
"""

import math

from battle import Bot, Action


class Rookie(Bot):
    name = "Rookie"

    def tick(self, world):
        enemy = world.nearest_enemy()
        if enemy is None:
            return Action()

        # Point the turret at the enemy. aim() does the trigonometry for you.
        turn = self.aim(world, enemy)

        # Drive in the direction the turret already points.
        heading = world.me.heading
        move_x = math.cos(heading)
        move_y = math.sin(heading)

        # Shoot once the enemy is inside 320 units.
        distance = enemy.distance_to(world.me)
        return Action(
            move_x=move_x,
            move_y=move_y,
            turn=turn,
            fire=distance < 320,
        )
