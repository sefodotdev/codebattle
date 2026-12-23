"""Python-side tests: the bot API, the runner, and the three sample bots.

These run in plain CPython (`npm run test:py`), no browser needed, so a broken
sample bot or a broken API is caught before anything is deployed.
"""

import math
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "arena"))

import battle  # noqa: E402
import runner as runner_module  # noqa: E402
from runner import BotError, Runner, configure  # noqa: E402

BOTS = {
    "Rookie": os.path.join(ROOT, "bots", "rookie.py"),
    "Gunner": os.path.join(ROOT, "bots", "gunner.py"),
    "Phantom": os.path.join(ROOT, "bots", "phantom.py"),
}


def read(path):
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def make_state(tick=0, me_id=1, bullets=None):
    """A two-tank world: me at the origin, an enemy circling nearby."""
    time = tick / 30.0
    angle = time * 1.5
    enemy_x = math.cos(angle) * 220.0
    enemy_y = math.sin(angle) * 160.0
    tanks = [
        [me_id, 0.0, 0.0, 0.0, 100.0, 100.0, 100.0, 0.0, 1, 0],
        [2 if me_id == 1 else 1, enemy_x, enemy_y, angle + math.pi, 100.0, 100.0, 80.0, 0.2, 1, 0],
    ]
    return {
        "tick": tick,
        "time": time,
        "dt": 1.0 / 30.0,
        "me": me_id,
        "zone": [500.0, 350.0],
        "arena": [500.0, 350.0],
        "walls": [[-60.0, -290.0, 120.0, 60.0]],
        "tanks": tanks,
        "bullets": bullets or [],
    }


class BattleApiTest(unittest.TestCase):
    def test_constants_are_pushed_in(self):
        configure({"turn_rate": 3.5, "speed": 90})
        self.assertEqual(battle.TURN_RATE, 3.5)
        self.assertEqual(battle.SPEED, 90)
        configure({"turn_rate": 4.0, "speed": 130})

    def test_turn_for_points_the_right_way(self):
        # pointing along +x, a target at +y needs a positive turn
        self.assertGreater(battle.turn_for(0.0, math.pi / 2), 0)
        self.assertLess(battle.turn_for(0.0, -math.pi / 2), 0)
        self.assertEqual(battle.turn_for(0.5, 0.5), 0.0)

    def test_world_helpers(self):
        state = make_state(tick=10)
        world = battle.World(state)
        self.assertIsNotNone(world.me)
        self.assertEqual(len(world.enemies), 1)
        self.assertAlmostEqual(world.nearest_enemy().distance_to(world.me), math.hypot(*[state["tanks"][1][1], state["tanks"][1][2]]), places=3)
        self.assertTrue(world.inside_zone())
        self.assertGreater(world.zone_margin(), 0)

    def test_bullet_geometry(self):
        bullet = battle.Bullet([0.0, 0.0, 340.0, 0.0, 99])
        target = battle.Tank([2, 100.0, 0.0, 0.0, 100.0, 100.0, 100.0, 0.0, 1, 0])
        self.assertTrue(bullet.will_hit(target))
        self.assertLess(bullet.miss_distance(target), 1.0)
        missed = battle.Tank([2, 100.0, 200.0, 0.0, 100.0, 100.0, 100.0, 0.0, 1, 0])
        self.assertFalse(bullet.will_hit(missed))


class RunnerTest(unittest.TestCase):
    def test_a_minimal_bot_runs(self):
        runner = Runner()
        runner.add_bot(1, "Mini", "from battle import Bot, Action\nclass Mini(Bot):\n    def tick(self, w):\n        return Action(move_x=1)\n")
        runner.reset(seed=5)
        runner.start(make_state())
        out = runner.tick(1, make_state(tick=1))
        self.assertEqual(len(out), 5)
        self.assertEqual(out[0], 1.0)

    def test_returning_none_is_a_no_op(self):
        runner = Runner()
        runner.add_bot(1, "Lazy", "from battle import Bot\nclass Lazy(Bot):\n    def tick(self, w):\n        return None\n")
        runner.reset()
        self.assertEqual(runner.tick(1, make_state()), [0.0, 0.0, 0.0, 0.0, 0.0])

    def test_a_tuple_works_too(self):
        runner = Runner()
        runner.add_bot(1, "Tuple", "from battle import Bot\nclass T(Bot):\n    def tick(self, w):\n        return (0.5, 0.5, 0.1, 1, 0)\n")
        runner.reset()
        out = runner.tick(1, make_state())
        self.assertEqual(out, [0.5, 0.5, 0.1, 1.0, 0.0])

    def test_syntax_error_is_reported_cleanly(self):
        runner = Runner()
        with self.assertRaises(BotError) as caught:
            runner.add_bot(1, "Broken", "def nope(:\n    pass\n")
        self.assertIn("SyntaxError", str(caught.exception))

    def test_a_bot_with_no_tick_is_reported(self):
        runner = Runner()
        with self.assertRaises(BotError) as caught:
            runner.add_bot(1, "Empty", "x = 1\n")
        self.assertIn("def tick(world)", str(caught.exception))

    def test_a_crash_points_at_the_line(self):
        source = (
            "from battle import Bot, Action\n"
            "class Crash(Bot):\n"
            "    def tick(self, w):\n"
            "        return 1 / 0\n"
        )
        runner = Runner()
        runner.add_bot(1, "Crash", source)
        runner.reset()
        with self.assertRaises(BotError) as caught:
            runner.tick(1, make_state())
        message = str(caught.exception)
        self.assertIn("ZeroDivisionError", message)
        self.assertIn("line 4", message)

    def test_state_may_arrive_as_json_text(self):
        source = "from battle import Bot, Action\nclass Quiet(Bot):\n    def tick(self, w):\n        return Action(move_x=w.me.hp / 100.0)\n"
        runner = Runner()
        runner.add_bot(1, "Quiet", source)
        runner.reset()
        import json
        out = runner.tick_json(1, json.dumps(make_state()))
        self.assertEqual(json.loads(out)[0], 1.0)
        # setup() has to accept the same shapes
        runner.start_bot(1, json.dumps(make_state()))

    def test_print_is_captured(self):
        source = "from battle import Bot\nclass Chatty(Bot):\n    def tick(self, w):\n        print('hello', w.tick)\n"
        runner = Runner()
        runner.add_bot(1, "Chatty", source)
        runner.reset()
        runner.tick(1, make_state(tick=3))
        self.assertEqual(runner.take_output(1), ["hello 3"])

    def test_reset_gives_the_same_random_sequence(self):
        source = (
            "from battle import Bot\n"
            "class Dice(Bot):\n"
            "    def tick(self, w):\n"
            "        return (self.rng.random(), 0, 0, 0, 0)\n"
        )
        runner = Runner()
        runner.add_bot(1, "Dice", source)
        runner.reset(seed=99)
        first = [runner.tick(1, make_state()) [0] for _ in range(5)]
        runner.reset(seed=99)
        second = [runner.tick(1, make_state())[0] for _ in range(5)]
        self.assertEqual(first, second)


class PlainFunctionBotTest(unittest.TestCase):
    """A bot is one function now: def tick(world), no class, no imports."""

    def test_a_function_bot_runs_and_its_calls_become_the_action(self):
        source = (
            "def tick(world):\n"
            "    enemy = world.nearest_enemy()\n"
            "    if enemy is None:\n"
            "        return\n"
            "    world.turn_toward(enemy)\n"
            "    world.move_toward(enemy)\n"
            "    world.fire()\n"
        )
        runner = Runner()
        runner.add_bot(1, "One", source)
        runner.reset(1)
        action = runner.tick(1, make_state(5))
        self.assertEqual(len(action), 5)
        self.assertEqual(action[3], 1.0, "fire() should pull the trigger")
        self.assertNotEqual(action[2], 0.0, "turn_toward() should turn the turret")
        self.assertGreater(math.hypot(action[0], action[1]), 0.9, "move_toward() should drive")

    def test_the_world_methods_fill_in_one_action(self):
        world = battle.World(make_state(0))
        world.move(1.0, 0.0)
        world.aim(1.5)
        world.fire()
        world.shield()
        self.assertEqual(world.action.move_x, 1.0)
        self.assertAlmostEqual(world.action.turn, 1.0)
        self.assertTrue(world.action.fire)
        self.assertTrue(world.action.shield)
        world.stop()
        self.assertEqual((world.action.move_x, world.action.move_y), (0.0, 0.0))

    def test_strafe_and_away_use_the_turret_heading(self):
        world = battle.World(make_state(0))
        world.strafe(1)
        self.assertAlmostEqual(world.action.move_x, 0.0, places=6)
        self.assertAlmostEqual(world.action.move_y, 1.0, places=6)
        world.move_away_from((100.0, 0.0))
        self.assertLess(world.action.move_x, -0.9)

    def test_setup_runs_once_before_the_match(self):
        source = (
            "calls = []\n"
            "def setup(world):\n"
            "    calls.append('setup')\n"
            "def tick(world):\n"
            "    world.stop()\n"
        )
        runner = Runner()
        runner.add_bot(1, "Setup", source)
        runner.reset(3)
        runner.start_bot(1, make_state(0))
        runner.tick(1, make_state(0))

    def test_returning_an_action_still_works(self):
        source = (
            "from battle import Action\n"
            "def tick(world):\n"
            "    return Action(move_x=0.5, fire=True)\n"
        )
        runner = Runner()
        runner.add_bot(1, "Old", source)
        runner.reset(1)
        action = runner.tick(1, make_state(0))
        self.assertEqual(action[0], 0.5)
        self.assertEqual(action[3], 1.0)

    def test_the_class_style_still_works(self):
        source = (
            "from battle import Bot, Action\n"
            "class Old(Bot):\n"
            "    def tick(self, world):\n"
            "        return Action(move_y=0.25)\n"
        )
        runner = Runner()
        runner.add_bot(1, "Classy", source)
        runner.reset(1)
        action = runner.tick(1, make_state(0))
        self.assertEqual(action[1], 0.25)


class SampleBotsTest(unittest.TestCase):
    """The samples are documentation, so they must actually run."""

    def run_bot(self, name, ticks=300):
        source = read(BOTS[name])
        runner = Runner()
        runner.add_bot(1, name, source)
        runner.reset(seed=42)
        runner.start(make_state())
        bullets = []
        actions = []
        for tick in range(ticks):
            if tick % 9 == 0:
                # a bullet flying at us from the enemy's position
                enemy = make_state(tick)["tanks"][1]
                dx = -enemy[1]
                dy = -enemy[2]
                length = math.hypot(dx, dy) or 1.0
                bullets.append([enemy[1], enemy[2], dx / length * 340, dy / length * 340, 2])
            bullets = [b for b in bullets if abs(b[0]) < 600 and abs(b[1]) < 450]
            for b in bullets:
                b[0] += b[2] / 30.0
                b[1] += b[3] / 30.0
            state = make_state(tick, bullets=bullets)
            action = runner.tick(1, state)
            self.assertEqual(len(action), 5)
            for i, value in enumerate(action):
                self.assertTrue(math.isfinite(value), "%s produced %r at tick %d" % (name, action, tick))
                if i < 3:
                    self.assertGreaterEqual(value, -1.0)
                    self.assertLessEqual(value, 1.0)
            actions.append(action)
        return actions

    def test_rookie_runs(self):
        actions = self.run_bot("Rookie")
        self.assertTrue(any(a[3] for a in actions), "Rookie never fired")

    def test_gunner_runs(self):
        actions = self.run_bot("Gunner")
        self.assertTrue(any(a[3] for a in actions), "Gunner never fired")
        self.assertTrue(any(a[4] == 0 for a in actions))

    def test_phantom_runs(self):
        actions = self.run_bot("Phantom")
        self.assertTrue(any(a[3] for a in actions), "Phantom never fired")

    def test_bots_are_deterministic(self):
        first = self.run_bot("Phantom", ticks=120)
        second = self.run_bot("Phantom", ticks=120)
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
