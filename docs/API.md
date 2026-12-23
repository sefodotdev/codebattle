# Bot API

A bot is one function. The arena calls it 30 times a second; it calls what it wants on `world` and
returns nothing.

```python
def tick(world):
    enemy = world.nearest_enemy()
    if enemy is None:
        return
    world.turn_toward(enemy)     # aim
    world.move_toward(enemy)     # drive
    world.fire()                 # shoot
```

That is the whole file: no imports, no class, nothing to delete. `setup(world)` is optional and runs
once before the match. A new bot opens with the comment block listing everything below, in the
editor, so you never have to leave the page to look something up.

### Doing things

Every one of these sets part of this tick's action. Call as many as you like, in any order.

| call | what it does |
| --- | --- |
| `world.turn_toward(enemy)` | point the turret at a tank, an `(x, y)` point, or an angle in radians |
| `world.aim(angle)` | point the turret at an absolute angle, radians |
| `world.move(x, y)` | drive in a direction, world space, -1..1 |
| `world.move_toward(enemy)` | drive at a tank or a point |
| `world.move_away_from(enemy)` | back away from it |
| `world.strafe(1)` | slide sideways relative to your turret; `-1` the other way |
| `world.stop()` | stop driving this tick |
| `world.fire()` | shoot this tick: 8 energy, 0.32 s cooldown |
| `world.shield()` | raise the shield this tick: halves damage, drains energy |

Memory between ticks is a variable at the top of the file (`strafe_direction = 1`), cleared by
`setup()` if you want it fresh each match.

### The older object style

Still supported, and everything below still applies: a class subclassing `battle.Bot` whose
`tick(self, world)` returns an `Action`.

```python
from battle import Bot, Action

class MyBot(Bot):
    name = "My Bot"
    def tick(self, world):
        return Action(fire=True)
```

Rules of thumb:

- `tick` must return within the tick budget (25 ms by default, selectable in the page). No sleeping,
  no file or network access.
- Return an `Action`, a 5-tuple `(move_x, move_y, turn, fire, shield)`, or `None` to do nothing.
- `self` persists between ticks, so per-match memory (targets, last positions, a plan) lives on the
  instance. Each match gets a fresh instance.
- Anything you `print()` is captured and shown with the result. It is the fastest way to debug.

---

## Action

```python
Action(move_x=0.0, move_y=0.0, turn=0.0, fire=False, shield=False)
```

| field | type | meaning |
| --- | --- | --- |
| `move_x`, `move_y` | float, -1..1 | Drive direction **in world space**. The pair is normalised, so `(1, 1)` is not faster than `(1, 0)`, it is diagonal at full speed. |
| `turn` | float, -1..1 | Turret rotation this tick. `1` is full rate clockwise, `-1` anticlockwise. Full rate is 4 rad/s. |
| `fire` | bool | Pull the trigger. Costs 8 energy, blocked by the 0.32 s cooldown. |
| `shield` | bool | Raise the shield: incoming damage is multiplied by 0.45, energy drains 22/s, and it cuts out below 5 energy. |

Movement and aiming are independent. You can drive one way and shoot another; that is the whole
game, and it is why `strafe()` exists.

---

## World

Rebuilt every tick. Everything below is a plain attribute.

| attribute | type | meaning |
| --- | --- | --- |
| `world.tick` | int | Ticks since the match started. |
| `world.time` | float | Seconds since the match started. |
| `world.me` | `Tank` | Your tank. |
| `world.tanks` | `list[Tank]` | Every tank, including you and the wrecks. |
| `world.enemies` | `list[Tank]` | The other tanks that are still alive. |
| `world.bullets` | `list[Bullet]` | Every bullet in the air, including your own. |
| `world.walls` | `list[Wall]` | Cover. Blocks bullets and tanks. |
| `world.arena_hw`, `world.arena_hh` | float | Half width and half height of the arena (500 x 350). |
| `world.zone_hw`, `world.zone_hh` | float | Half width and half height of the safe zone right now. |
| `world.rng` | `random.Random` | Your own seeded generator. Use it instead of `random` for reproducible bots. |

Methods:

| method | returns | notes |
| --- | --- | --- |
| `nearest_enemy(alive_only=True)` | `Tank` or `None` | Closest other tank. |
| `enemies_by_distance()` | `list[Tank]` | Alive enemies, nearest first. |
| `incoming_bullets(within=1.0, margin=8.0)` | `list[Bullet]` | Bullets that will pass within `margin` units of you within `within` seconds, soonest first. This is your dodge list. |
| `threat_level(within=0.6)` | float 0..1 | 0 when nothing is coming, 1 when a hit lands this tick. |
| `inside_zone(tank=None, margin=0.0)` | bool | Are you (or another tank) inside the safe zone. |
| `zone_margin(tank=None)` | float | Distance to the safe-zone edge; negative means already outside and taking damage. |
| `wall_between(a, b, samples=12)` | bool | Is a wall on the straight line between two tanks. |
| `clear_shot(target=None)` | bool | Shorthand for "no wall between me and that enemy". |

---

## Tank

| attribute | type | notes |
| --- | --- | --- |
| `id` | int | Stable within a match. |
| `x`, `y` | float | World position, origin at the centre of the arena. |
| `heading` | float | Turret angle in radians. 0 points along +x. |
| `hp`, `max_hp` | float | Health. |
| `energy` | float | 0..100. Spent on firing and shielding. |
| `cooldown` | float | Seconds until you may fire again. |
| `alive` | bool | Wrecks stay in `world.tanks` with `alive == False`. |
| `shield` | bool | Whether the shield was up last tick. |

Methods: `distance_to(other)`, `angle_to(other)`, `aim_error(other)` (radians between your turret and
the target), `is_facing(other, tolerance=0.15)`.

---

## Bullet

| attribute | type | notes |
| --- | --- | --- |
| `x`, `y` | float | Position. |
| `vx`, `vy` | float | Velocity in units per second. |
| `owner` | int | The id of the tank that fired it. |

Methods: `time_to_reach(tank)`, `miss_distance(tank)` (closest approach in units), `will_hit(tank,
margin=8.0)`.

---

## Wall

`x`, `y`, `w`, `h` plus `left`, `right`, `top`, `bottom`, `center`, `contains(x, y)`.

---

## Helpers on Bot

| helper | returns | notes |
| --- | --- | --- |
| `self.aim(world, target)` | float | Turn value that points the turret at a tank. |
| `self.turn_towards(world, angle)` | float | Turn value for an absolute angle. |
| `self.drive_towards(world, x, y, speed=1.0)` | `(float, float)` | Move vector towards a point. |
| `self.drive_away(world, x, y, speed=1.0)` | `(float, float)` | Move vector away from a point. |
| `self.strafe(world, direction, speed=1.0)` | `(float, float)` | Move sideways relative to your turret. `direction` is `1` or `-1`. |

Module-level helpers: `clamp(v, lo, hi)`, `normalize_angle(a)`, `angle_between(x1, y1, x2, y2)`,
`turn_for(heading, target_angle)`, `unit(x, y)`.

---

## Constants

Also available on the `battle` module (`battle.DT`, `battle.TANK_RADIUS`, ...). The engine pushes its
own values in at startup, so these always match the running simulation.

| name | value |
| --- | --- |
| `DT` | `1/30` s per tick |
| `TURN_RATE` | `4.0` rad/s |
| `SPEED` | `130` units/s |
| `TANK_RADIUS` | `14` |
| `BULLET_SPEED` | `340` units/s |
| `BULLET_RADIUS` | `3` |
| `BULLET_DAMAGE` | `8` |
| `FIRE_COST` | `8` |
| `FIRE_COOLDOWN` | `0.32` s |
| `ENERGY_MAX` | `100` |
| `ARENA_HW`, `ARENA_HH` | `500`, `350` |
| `MAX_TIME` | `120` s |

---

## Budget, strikes, disqualification

- Each tick is timed. Over the budget (25 ms by default) or raising an exception is **one strike**.
- Two strikes and the bot is **disqualified**: it is out of the match, the reason is on the
  scoreboard.
- A bot that hangs the runtime is detected from outside the worker and removed the same way. The match
  then re-runs without it, from the same seed.
- A tick that trips the budget does not count: that tick is treated as "do nothing".

## Determinism

- The simulation is fixed-timestep and seeded, so a match is a pure function of the seed and the bot
  sources.
- Use `self.rng` (or `rng` in the module namespace) for randomness. The plain `random` module is
  seeded once per match, but sharing it across bots makes one bot's draws depend on another's.
- Do not read the clock or the network. There is no clock to read inside the sandbox anyway.

## A worked example: keeping your distance

```python
import math
from battle import Bot, Action

class Kiter(Bot):
    name = "Kiter"
    RANGE = 240.0

    def tick(self, world):
        enemy = world.nearest_enemy()
        if enemy is None:
            return Action()

        me = world.me
        distance = enemy.distance_to(me)
        turn = self.aim(world, enemy)

        # hold the range: in when far, out when close, circle otherwise
        if distance > self.RANGE + 50:
            move_x, move_y = self.drive_towards(world, enemy.x, enemy.y, 1.0)
        elif distance < self.RANGE - 50:
            move_x, move_y = self.drive_away(world, enemy.x, enemy.y, 1.0)
        else:
            move_x, move_y = self.strafe(world, 1, 1.0)

        # break sideways if a bullet is on its way
        for bullet in world.incoming_bullets(within=0.8):
            move_x, move_y = self.strafe(world, -1, 1.0)
            break

        fire = abs(me.aim_error(enemy)) < 0.12 and world.clear_shot(enemy) and me.energy > 20
        return Action(move_x=move_x, move_y=move_y, turn=turn, fire=fire)
```

## Gotchas

- `move_x`/`move_y` are **world** space, not "forward/back". Drive forward with
  `math.cos(me.heading), math.sin(me.heading)`, or use `drive_towards`.
- Your turret is your body: you turn to aim, and you can drive in any direction while doing it.
- Walls stop bullets and tanks. Shooting through a wall wastes energy; check `clear_shot()`.
- Energy is a real budget: firing flat out drains 8 energy every 0.32 s, which is faster than the 6/s
  regeneration. Burst, do not spray.
- The safe zone shrinks from 30 s. A bot that ignores it dies to the zone, not to another tank.
- Your own bullets are in `world.bullets`; `incoming_bullets()` filters them out for you.
