"""Loads bot source code and runs it, one tick at a time.

The engine (JavaScript) owns the simulation. This file only turns a plain
state object into `battle.World`, calls the bot, and hands back five numbers.
That is the whole contract, which is why a C++ bot can slot into the same
place with the same inputs and outputs.
"""

import io
import json
import math
import random
import sys
import traceback
import types
from contextlib import redirect_stdout

import battle as _battle


class BotError(Exception):
    """A bot did something the arena cannot accept."""


def configure(constants):
    """Push the engine's constants into the battle module so nothing drifts."""
    for key, value in constants.items():
        name = key.upper()
        if hasattr(_battle, name):
            setattr(_battle, name, float(value) if not isinstance(value, bool) else value)


def _as_state(state):
    """Accept a dict, JSON text, or a JavaScript object proxy."""
    if isinstance(state, dict):
        return state
    if isinstance(state, (str, bytes)):
        return json.loads(state)
    to_py = getattr(state, "to_py", None)
    if to_py is not None:
        return to_py()
    return dict(state)


def _action_list(result):
    if result is None:
        return [0.0, 0.0, 0.0, 0.0, 0.0]
    if isinstance(result, _battle.Action):
        return result.to_list()
    if isinstance(result, (list, tuple)):
        values = [float(v) for v in result][:5]
        while len(values) < 5:
            values.append(0.0)
        return values
    raise BotError(
        "tick() returned %s, expected an Action or a 5-number tuple" % type(result).__name__
    )


class FunctionBot:
    """A bot written the plain way: `def tick(world):` at module level.

    Nothing to subclass, nothing to instantiate. `tick` returns nothing; the
    methods it calls on `world` are the action.
    """

    name = "Bot"

    def __init__(self, tick_fn, setup_fn=None, name="Bot"):
        self._tick = tick_fn
        self._setup = setup_fn
        self.name = name
        self.rng = None

    def setup(self, world):
        if self._setup is not None:
            self._setup(world)

    def tick(self, world):
        return self._tick(world)


class Runner:
    """Holds every bot in a match. One instance per worker."""

    def __init__(self):
        self.sources = {}      # bot id -> source text
        self.names = {}        # bot id -> display name
        self.bots = {}         # bot id -> instance
        self.output = {}       # bot id -> list of printed lines
        self.last_error = {}   # bot id -> full traceback, for the UI
        self.seed = 1

    # -- loading -----------------------------------------------------------
    def add_bot(self, bot_id, name, source):
        """Compile a bot and instantiate it. Raises BotError if it will not load."""
        bot_id = int(bot_id)
        self.sources[bot_id] = source
        self.names[bot_id] = name
        self._instantiate(bot_id)

    def _compile(self, bot_id, source):
        try:
            return compile(source, "<bot %s>" % bot_id, "exec")
        except SyntaxError as exc:
            raise BotError(
                "SyntaxError on line %s: %s" % (exc.lineno, exc.msg or "invalid syntax")
            )

    def _instantiate(self, bot_id):
        source = self.sources.get(bot_id)
        if source is None:
            raise BotError("no source for bot %s" % bot_id)
        code = self._compile(bot_id, source)
        rng = random.Random(self.seed * 7919 + bot_id)
        namespace = {
            "__name__": "bot_%s" % bot_id,
            "__builtins__": __builtins__,
            "Bot": _battle.Bot,
            "Action": _battle.Action,
            "World": _battle.World,
            "Wall": _battle.Wall,
            "Tank": _battle.Tank,
            "Bullet": _battle.Bullet,
            "math": math,
            "random": random,
            "rng": rng,
        }
        try:
            exec(code, namespace)
        except Exception as exc:  # noqa: BLE001 - bot code can raise anything
            raise BotError(_describe(exc, "while loading"))

        tick_fn = namespace.get("tick")
        if callable(tick_fn):
            # the plain form: one function, no class
            setup_fn = namespace.get("setup")
            instance = FunctionBot(
                tick_fn,
                setup_fn if callable(setup_fn) else None,
                self.names.get(bot_id, "Bot %s" % bot_id),
            )
        else:
            bot_class = None
            for value in namespace.values():
                if isinstance(value, type) and issubclass(value, _battle.Bot) and value is not _battle.Bot:
                    bot_class = value
            if bot_class is None:
                raise BotError(
                    "no tick(world) function found - a bot is one function, def tick(world):"
                )
            try:
                instance = bot_class()
            except Exception as exc:  # noqa: BLE001
                raise BotError(_describe(exc, "in __init__"))
        instance.rng = rng
        if not getattr(instance, "name", None) or instance.name == _battle.Bot.name:
            instance.name = self.names.get(bot_id, "Bot %s" % bot_id)
        self.bots[bot_id] = instance
        self.output.setdefault(bot_id, [])

    def remove(self, bot_id):
        """Forget a bot entirely (used when its code will not load)."""
        bot_id = int(bot_id)
        self.sources.pop(bot_id, None)
        self.names.pop(bot_id, None)
        self.bots.pop(bot_id, None)
        self.output.pop(bot_id, None)

    def reset(self, seed=None):
        """Start a fresh match: rebuild every bot from its source."""
        if seed is not None:
            self.seed = int(seed) & 0xFFFFFFFF
        random.seed(self.seed)
        for bot_id in list(self.sources.keys()):
            self.output[bot_id] = []
            self._instantiate(bot_id)

    # -- running -----------------------------------------------------------
    def start(self, state):
        """Call setup() once on every bot with the opening state."""
        for bot_id in list(self.bots.keys()):
            self.start_bot(bot_id, state)

    def start_bot(self, bot_id, state):
        """Call setup() on one bot. Raises BotError if it blows up."""
        bot_id = int(bot_id)
        bot = self.bots.get(bot_id)
        if bot is None:
            raise BotError("bot %s is not loaded" % bot_id)
        world = _battle.World(_as_state(state), rng=bot.rng)
        try:
            bot.setup(world)
        except Exception as exc:  # noqa: BLE001
            self.last_error[bot_id] = traceback.format_exc(limit=4)
            raise BotError(_describe(exc, "in setup"))

    def tick(self, bot_id, state):
        """One tick for one bot. Returns [move_x, move_y, turn, fire, shield]."""
        bot_id = int(bot_id)
        bot = self.bots.get(bot_id)
        if bot is None:
            raise BotError("bot %s is not loaded" % bot_id)
        world = _battle.World(_as_state(state), rng=bot.rng)
        buffer = io.StringIO()
        try:
            with redirect_stdout(buffer):
                result = bot.tick(world)
        except Exception as exc:  # noqa: BLE001
            self.last_error[bot_id] = traceback.format_exc(limit=4)
            self._capture_output(bot_id, buffer)
            raise BotError(_describe(exc, "in tick"))
        self._capture_output(bot_id, buffer)
        if result is None:
            # the plain style: whatever the bot asked the world to do
            result = world.action
        return _action_list(result)

    def tick_json(self, bot_id, state_json):
        """Same as tick(), but takes and returns JSON text.

        The engine talks to every runtime in exactly this shape, which is what
        lets a compiled C++ bot sit in the same seat as a Python one.
        """
        return json.dumps(self.tick(bot_id, _as_state(state_json)))

    def _capture_output(self, bot_id, buffer):
        text = buffer.getvalue()
        if not text:
            return
        lines = self.output.setdefault(bot_id, [])
        for line in text.splitlines():
            if len(lines) >= 40:
                break
            lines.append(line[:300])

    def take_output(self, bot_id):
        """Drain and return everything the bot has printed."""
        lines = self.output.get(int(bot_id), [])
        self.output[int(bot_id)] = []
        return lines


def _describe(exc, where):
    """One readable line: what went wrong, and which line of the bot did it."""
    line = ""
    frames = traceback.extract_tb(exc.__traceback__)
    for frame in frames:
        if frame.filename.startswith("<bot"):
            line = " (line %s)" % frame.lineno
    message = str(exc) or exc.__class__.__name__
    return "%s%s: %s %s" % (type(exc).__name__, line, message, where)


# The worker imports these names directly.
__all__ = ["BotError", "Runner", "configure"]
