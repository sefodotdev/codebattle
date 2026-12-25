# Roadmap

Things that would make this game better, roughly in the order they are worth doing. Nothing here
has a date. Each item says what it is and why it is worth the work.

**Size tags:** `small` is an evening, `medium` is a few sessions, `project` is the kind of thing that
needs a design decision and then a week of evenings.

The engine, both runtimes and the lobby are done and tested. Everything below builds on that, and
nothing below is required for the game to work today.

---

## Now

The things that make it worth sharing with strangers, or that get expensive if left alone.

**Accounts and login** — `medium`
Anyone can open the game and write a bot today, and nothing records whose bot it is. That is fine
in a lobby with friends, and it blocks everything else worth building: a history needs an owner, a
rating has to belong to a bot that belongs to someone, and a reveal has to show code to named people.
Email or GitHub sign-in, a session cookie, and a bot record tied to a user. Do this first, because it
blocks the public ladder, the submission history and the code reveal.

**Public ladder with ELO** — `project`
Bots keep fighting when nobody is online: a scheduled runner plays everyone's saved bot against
everyone else's on a rotating seed and updates a rating. Turns the game from something you do with
friends at 9pm into something your bot does while you sleep.

**Shareable replays** — `small`
A replay is already just a seed and a set of bot sources, because the simulation is deterministic.
A URL that carries both replays the exact match, frame for frame. This is the thing people will
argue about, so it should exist before the arguing starts.

**A match link anyone can open** — `small`
The lobby link is the invite; this is the result. Open it and watch, no account, no lobby, no
editing. Also the base for replays, spectator mode and embeds, so it is worth doing first.

**Onboarding: blank editor to a working bot in one match** — `small`
Right now a new player lands in a lobby with a comment block and no idea what to do with it. A
guided first match (three steps: make it drive at the enemy, make it shoot, make it dodge) would
teach the loop in one sitting instead of in one lost game.

**Rate limits and a lobby cost ceiling** — `small`
One endpoint and one Redis key per lobby is cheap until a scripted client opens a thousand lobbies.
Per-IP limits on create and join, a cap on lobbies per hour, and an alarm on Redis command count.
Cheap now, embarrassing to add after a bill.

**Hardening around running other people's code in a stranger's tab** — `project`
This is the real risk if the game gets popular: every player's bot runs in every player's browser.
The honest options are running the simulation server-side for public lobbies, a WASM sandbox with a
memory and instruction ceiling for Python too, or a review step before a bot enters the ladder.
Any of them is a real design decision, and none of them is optional once strangers are in a lobby.

**A CLI to run bots headless** — `small`
`codebattle run rookie.py gunner.py --seed 12` against the same engine the browser uses, so people
can test and iterate without opening a page. Also the runner the ladder and tournaments will need.

---

## Next

Depth and competition, once there are people to compete.

**Spectator mode** — `medium`
Watch a lobby you are not in, with the same playback everyone else sees. The simulation is local and
deterministic, so a spectator is just a client that got the seed and the roster.

**Tournaments and brackets** — `project`
Seeded single elimination over an evening: create a bracket, bots enter, matches run in order, the
winner is announced. Needs the ladder's runner plus scheduling and a bracket view.

**Per-map leaderboards** — `small`
Ratings per map instead of one global number, because a bot that wins on Cross may be useless on
Pillars. Cheap once the ladder exists and it makes the maps matter.

**Sensors with a range and a cone** — `project`
Right now a bot sees the whole arena, so information is free. A view cone and a sensor range would
make scouting, memory and prediction the actual skill, and would give `wall_between` and the
positioning helpers a reason to exist. Breaks the API, so it is a v2 of the bot interface.

**Chassis and weapon loadouts** — `project`
Pick a slow tank with a heavy gun or a fast one with a peashooter, alongside the code. Adds a build
dimension so two players writing the same strategy can still be different.

**More maps, and a rotation** — `small` each
Three maps is enough to notice the repetition. A new map is a list of rectangles, so each one is an
evening; the rotation is the part that keeps matches varied.

**Team modes, 2v2** — `project`
Two bots a side, shared vision or not. The engine already handles eight tanks and the roster is
generic; the work is in the lobby, the result screen and the scoring.

**Submission history per player** — `medium`
Every bot a player submits is kept: the source, when it went in, the language, what it did in its
matches and the rating it holds. The profile becomes the list, Codeforces style, so a player can see
their own progress and anyone can see what a rating was earned with. The rating follows the bot and
not the person, so copying the top bot gets you its rating and no higher, which makes copying
neutral instead of a shortcut to winning. Needs accounts first, and the code reveal and the
saved-bot diff both read from it.

**Code reveal on a delay** — `medium`
After a round, a match or a season, show the submitted bots to the other players. The delay is the
whole design. Reveal straight after every round and the winner's idea lasts one round before
everyone copies it, and the meta collapses to one bot. Reveal later and you keep the learning loop:
people study the winning bot and the meta keeps moving instead of freezing. Codeforces does this,
solutions unlock after the contest, and Robocode and Halite publish bots after a tournament. The
delay should be a setting rather than a constant, so a round, a match and a season can each have
their own. Needs the submission history, since there is nothing to reveal until the code is stored.

**Saved bots with version history and a diff** — `medium`
Keep every version of a bot and show what changed between two of them, next to what changed in the
win rate. This is what makes iterating feel like progress instead of guessing.

**Paste guard** — `small`
Blocked by accounts and saved bots: until a bot can be saved and reloaded, pasting is the normal
way to keep one between lobbies. Once saved bots exist, the paste problem mostly disappears on its
own: returning players load their bot rather than pasting it, so the guard only needs to catch a
freshly pasted, newly generated bot.
Almost all generated code arrives by paste, so the paste is the event worth watching: either block
pastes over about 50 characters in the editor, or let them through and put a small "pasted" tag on
the player card. The tag is probably the better default, because blocking is hostile to honest
players who keep their own snippets around, and a tag keeps the choice visible without stopping
anyone. Independent of the reveal, but the two are meant to be read together: AI-written code cannot
be detected reliably at this size, so a paste guard plus a reveal on a delay is the answer to "can
we make this AI proof", not a detector. Cheap, and worth pulling forward the day strangers join a
public lobby.

**Abuse reporting** — `small`
A report button on a lobby or a replay, and somewhere for reports to land. Needed the day a public
ladder exists, and much cheaper than retrofitting moderation.

---

## Someday

Worth doing if the game earns the audience.

**Embeddable result card** — `medium`
A small image or HTML card for a finished match: winner, seed, hash, standings. Post it on X and it
links back to the replay. Free distribution, but only once replays exist.

**More languages** — `project` each
Rust and Go compile to wasm32-wasip1, so they slot into the same seam C++ already uses. JavaScript
would need QuickJS in the worker instead of Pyodide. The engine does not care; each language is its
own toolchain and its own set of docs.

**A bot gallery** — `project`
Browse what other people wrote, fork it into your own editor, see its record. Turns the game into
something you can read as well as play, and gives beginners a ladder of examples above the samples.

**Per-lobby balance knobs** — `small`
HP, damage, arena size, tick budget and match length as lobby settings, for playing with a house
rule. The constants are already in one place; this is mostly making sure every client agrees on
them, which the start payload already does.

**Mobile editor improvements** — `medium`
Phones currently get the plain textarea, which works but has no highlighting and no bracket help.
A touch-first editor with a symbol bar (the helpers as buttons) would make writing a bot on a phone
plausible rather than painful. Only worth it if people actually play there.

**Sound and hit feedback** — `small`
A shot, a hit, a kill, a shield ping. Silent matches are hard to follow when four tanks are fighting;
audio would carry most of the information the feed currently spells out.
