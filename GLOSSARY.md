# Code Battle

Code Battle is a browser game where people write bots that fight deterministic tank matches. A lobby gathers the players, and every client simulates the same match from the same inputs.

## Lobby

**Lobby**:
The shared pre-match room identified by a short code where **Players** join, edit their **Bot** sources, mark themselves **Ready**, and the **Leader** starts the **Match**. The lobby stores people and code, never the fight itself.
_Avoid_: room, game server, match

**Player**:
A human member of a **Lobby** who owns a bot and can be online or **Away**. A player remains in the lobby until they leave or are pruned.
_Avoid_: user, account, fighter

**Leader**:
The **Player** who can choose the **Map**, add or remove **Practice bots**, kick players, and start the **Match**. Leadership passes to another player when the leader leaves.
_Avoid_: host, owner

**Ready**:
The state of a **Player** whose saved bot is complete enough to fight and who has signaled they are done. Editing the bot clears **Ready**.
_Avoid_: finished, done

**Away**:
The presence state of a **Player** who has not been seen recently but has not been removed from the **Lobby**. An away player keeps their place in a running **Match**.
_Avoid_: offline, spectator

**Practice bot**:
A non-player **Combatant** added by the **Leader**, usually a sample bot, that can fill a **Lobby** without a human owner.

**Combatant**:
One entry in a **Match** roster: either a **Player**'s bot or a **Practice bot**. The roster decides who fights and in what order.
_Avoid_: fighter

**Roster**:
The ordered list of **Combatants** for a **Match**: players in join order, followed by **Practice bots**.
_Avoid_: team, bracket

## Bots

**Bot**:
The user-written program that controls one **Tank** during a **Match**, written in Python or C++. Every client runs the same bot sources so all simulations agree.
_Avoid_: AI, agent

**Practice match**:
A headless **Match** used to test one **Bot** against a sample bot without entering a **Lobby**.
_Avoid_: test game

## Match

**Match**:
A deterministic fight simulated locally by every client from the same **Seed**, **Map**, and **Roster** bot sources. A **Match** always ends the same way for the same inputs.
_Avoid_: game, round, session

**Seed**:
The number chosen when a **Match** starts; with the **Map** and bot sources it determines the exact fight.

**Map**:
A named wall layout the **Leader** chooses for a **Match**.
_Avoid_: arena

**Arena**:
The bounded field where **Tanks** fight, containing **Walls**, bullets, and the **Safe zone**.
_Avoid_: map, field

**Tank**:
The in-match body controlled by a **Bot**, with health, energy, position, and weapon cooldown.
_Avoid_: player, bot, combatant

**Bullet**:
A projectile fired by a **Tank**; it can damage other tanks but not its owner.
_Avoid_: shot

**Wall**:
A rectangular obstacle that blocks **Tanks** and **Bullets**.
_Avoid_: cover

**Action**:
The per-**Tick** command a **Bot** gives the engine: movement, aim, fire, and shield.

**Tick**:
One fixed simulation step, one-thirtieth of a second, at which every **Bot** is asked for an **Action**.
_Avoid_: frame, step

**Tick budget**:
The maximum time a **Bot** may take to answer one **Tick** before the engine records a **Strike**.
_Avoid_: timeout

**Strike**:
One warning recorded against a **Bot** for crashing or exceeding the **Tick budget**; a second **Strike** disqualifies it.
_Avoid_: penalty, warning, error

**Disqualification**:
Removal of a **Tank** from a **Match** because its **Bot** earned a second **Strike** or could not be recovered. It is a status separate from being **Destroyed**.
_Avoid_: kick, ban

**Destroyed**:
A **Tank** whose health reaches zero during a **Match**; it remains in the **Standings** as a wreck.
_Avoid_: disqualified, killed

**Safe zone**:
The shrinking rectangular area of the **Arena**; **Tanks** outside it take damage.

**Sudden death**:
The late-**Match** phase where every living **Tank** loses health at an escalating rate.

**Hard stop**:
The time cap that ends a **Match** and resolves the winner from the remaining **Tanks**.
_Avoid_: timeout

**Match hash**:
A fingerprint of a **Match**'s frames used to prove that clients simulated the same fight.

**Standings**:
The final ranking of **Tanks** in a **Match**, used to choose the winner when more than one tank remains at the **Hard stop**.
_Avoid_: leaderboard, scoreboard
