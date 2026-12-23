// Sniper - a C++ bot for Code Battle.
//
// Level: intermediate. Same three ideas as bots/gunner.py, in C++:
// hold a middle range, strafe, and step out of the way of incoming bullets.
//
// Build it (the page can do this for you, or by hand):
//   clang++ --target=wasm32-wasip1 -O2 sniper.cpp -o sniper.wasm
//
// The arena calls bot_tick() 30 times a second with a filled ArenaState.

#include "bot.h"

static const float PREFERRED_RANGE = 250.0f;
static const float FIRE_ENERGY = 22.0f;

// Remembered between ticks, the same way a Python bot uses self.
static float g_last_x = 0.0f;
static float g_last_y = 0.0f;
static bool g_have_last = false;

static void lead_target(const ArenaTank& me, const ArenaTank& enemy, float* out_x, float* out_y) {
    float px = enemy.x;
    float py = enemy.y;
    if (g_have_last) {
        // enemy velocity, in units per second
        float vx = (enemy.x - g_last_x) * 30.0f;
        float vy = (enemy.y - g_last_y) * 30.0f;
        float travel = arena_dist(me, enemy) / ARENA_BULLET_SPEED;
        px += vx * travel * 0.8f;
        py += vy * travel * 0.8f;
    }
    *out_x = px;
    *out_y = py;
}

extern "C" __attribute__((export_name("bot_tick")))
const float* bot_tick(const ArenaState* s) {
    const ArenaTank& me = s->self();
    const ArenaTank* enemy = s->nearest_enemy();
    if (!enemy) {
        return act(0.0f, 0.0f, 0.0f, false, false);
    }

    float distance = arena_dist(me, *enemy);

    // aim where the enemy is going, not where it is
    float aim_x, aim_y;
    lead_target(me, *enemy, &aim_x, &aim_y);
    g_last_x = enemy->x;
    g_last_y = enemy->y;
    g_have_last = true;

    float turn = arena_turn(me.heading, atan2f(aim_y - me.y, aim_x - me.x));

    // movement: close in, back off, or circle
    float move_x = 0.0f;
    float move_y = 0.0f;
    if (distance > PREFERRED_RANGE + 70.0f) {
        move_x = enemy->x - me.x;
        move_y = enemy->y - me.y;
    } else if (distance < PREFERRED_RANGE - 70.0f) {
        move_x = me.x - enemy->x;
        move_y = me.y - enemy->y;
    } else {
        move_x = -(enemy->y - me.y);
        move_y = (enemy->x - me.x);
    }

    // dodge: if a bullet is about to arrive, break across its path
    bool dodging = false;
    for (int i = 0; i < s->bullet_count; i++) {
        const ArenaBullet& bullet = s->bullets[i];
        if (bullet.owner == me.id) continue;
        float time = arena_time_to_reach(bullet, me);
        if (time > 0.0f && time < 0.75f && arena_miss_distance(bullet, me) < 24.0f) {
            // perpendicular to the bullet's flight, away from its line
            float vx = bullet.vx;
            float vy = bullet.vy;
            float side = ((me.x - bullet.x) * vy - (me.y - bullet.y) * vx) > 0.0f ? 1.0f : -1.0f;
            move_x = -vy * side;
            move_y = vx * side;
            dodging = true;
            break;
        }
    }

    // the safe zone always wins over everything else
    if (s->zone_margin() < 60.0f) {
        move_x = -me.x;
        move_y = -me.y;
    }

    float length = sqrtf(move_x * move_x + move_y * move_y);
    if (length > 0.001f) {
        move_x /= length;
        move_y /= length;
    }

    bool aimed = fabsf(arena_aim_error(me, *enemy)) < 0.12f;
    bool fire = aimed && distance < 430.0f && me.energy > FIRE_ENERGY && !dodging;

    return act(move_x, move_y, turn, fire, false);
}
