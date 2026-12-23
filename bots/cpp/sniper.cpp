// Sniper - a C++ bot for Code Battle.
//
// Level: intermediate. Same three ideas as bots/gunner.py, in C++: hold a
// middle range, strafe, and step out of the way of incoming bullets.
//
// A C++ bot is one function: bot_tick() takes the state, calls what it wants,
// and returns nothing. No class, no main, no plumbing.
//
// Build it (the page can do this for you, or by hand):
//   clang++ --target=wasm32-wasip1 -O2 sniper.cpp -o sniper.wasm

#include "bot.h"

static const float PREFERRED_RANGE = 250.0f;
static const float FIRE_ENERGY = 22.0f;

// Remembered between ticks, the same way a Python bot uses a module variable.
static float g_last_x = 0.0f;
static float g_last_y = 0.0f;
static bool g_have_last = false;

extern "C" __attribute__((export_name("bot_tick")))
void bot_tick(ArenaState* s) {
    const ArenaTank& me = s->self();
    const ArenaTank* enemy = s->nearest_enemy();
    if (!enemy) {
        s->stop();
        return;
    }

    float distance = arena_dist(me, *enemy);

    // aim where the enemy is going, not where it is
    float aim_x = enemy->x;
    float aim_y = enemy->y;
    if (g_have_last) {
        float vx = (enemy->x - g_last_x) * 30.0f;
        float vy = (enemy->y - g_last_y) * 30.0f;
        float travel = distance / ARENA_BULLET_SPEED;
        aim_x += vx * travel * 0.8f;
        aim_y += vy * travel * 0.8f;
    }
    g_last_x = enemy->x;
    g_last_y = enemy->y;
    g_have_last = true;

    s->turn_toward(atan2f(aim_y - me.y, aim_x - me.x));

    // movement: close in, back off, or circle
    if (distance > PREFERRED_RANGE + 70.0f) {
        s->move_toward(*enemy);
    } else if (distance < PREFERRED_RANGE - 70.0f) {
        s->move_away_from(*enemy);
    } else {
        s->strafe(1.0f);
    }

    // dodge: if a bullet is about to arrive, break across its path
    bool dodging = false;
    for (int i = 0; i < s->bullet_count; i++) {
        const ArenaBullet& bullet = s->bullets[i];
        if (bullet.owner == me.id) continue;
        float time = arena_time_to_reach(bullet, me);
        if (time > 0.0f && time < 0.75f && arena_miss_distance(bullet, me) < 24.0f) {
            // perpendicular to the bullet's flight, away from its line
            float side = ((me.x - bullet.x) * bullet.vy - (me.y - bullet.y) * bullet.vx) > 0.0f
                             ? 1.0f
                             : -1.0f;
            s->move(-bullet.vy * side, bullet.vx * side);
            dodging = true;
            break;
        }
    }

    // the safe zone always wins over everything else
    if (s->zone_margin() < 60.0f) {
        s->move_toward(0.0f, 0.0f);
    }

    bool aimed = fabsf(arena_aim_error(me, *enemy)) < 0.12f;
    if (aimed && distance < 430.0f && me.energy > FIRE_ENERGY && !dodging) {
        s->fire();
    }
}
