// bot.h - the C++ side of Code Battle.
//
// Include this, write one function, compile to wasm32-wasip1, and the arena can
// run your bot. Everything you need is in ArenaState; everything you return is
// five floats.
//
//   #include "bot.h"
//
//   extern "C" __attribute__((export_name("bot_tick")))
//   void bot_tick(ArenaState* s) {
//       const ArenaTank* enemy = s->nearest_enemy();
//       if (!enemy) return;
//       s->turn_toward(*enemy);            // aim
//       s->move_toward(*enemy);            // drive
//       if (arena_dist(s->self(), *enemy) < 320.0f) s->fire();
//   }
//
// The engine fills a static ArenaState, clears the action, and calls
// bot_tick() once per tick (30 times a second). Call what you want and return
// nothing. The older style, returning act(...) from bot_tick, still works.

#pragma once

#include <cmath>
#include <cstdio>

#define ARENA_MAX_TANKS 8
#define ARENA_MAX_BULLETS 64
#define ARENA_MAX_WALLS 8

// Arena constants. These match the JavaScript engine exactly.
#define ARENA_DT 0.0333333f
#define ARENA_TURN_RATE 4.0f
#define ARENA_SPEED 130.0f
#define ARENA_TANK_RADIUS 14.0f
#define ARENA_BULLET_SPEED 340.0f
#define ARENA_BULLET_RADIUS 3.0f

struct ArenaWall {
    float x, y, w, h;
};

struct ArenaTank {
    float id;
    float x, y;
    float heading;
    float hp, max_hp;
    float energy;
    float cooldown;
    float alive;   // 1 or 0
    float shield;  // 1 or 0
};

struct ArenaBullet {
    float x, y;
    float vx, vy;
    float owner;  // tank id
};

// Forward declarations for the helpers used inside ArenaState.
inline float arena_dist(const ArenaTank& a, const ArenaTank& b);
inline float arena_angle(const ArenaTank& a, const ArenaTank& b);
inline float arena_turn(float heading, float target);

// The action you are building this tick. The arena clears it before every
// bot_tick() call, so setting a flag here means "this tick", not "from now on".
static float arena_action_storage[5] = {0.0f, 0.0f, 0.0f, 0.0f, 0.0f};

// The layout is fixed and 4-byte aligned, so JavaScript can write it directly.
struct ArenaState {
    int tick;
    float time;
    int me;  // index into tanks[]
    float zone_hw, zone_hh;
    float arena_hw, arena_hh;
    int wall_count;
    ArenaWall walls[ARENA_MAX_WALLS];
    int tank_count;
    ArenaTank tanks[ARENA_MAX_TANKS];
    int bullet_count;
    ArenaBullet bullets[ARENA_MAX_BULLETS];

    const ArenaTank& self() const { return tanks[me]; }

    const ArenaTank* nearest_enemy() const {
        const ArenaTank* best = nullptr;
        float best_distance = 1e30f;
        for (int i = 0; i < tank_count; i++) {
            const ArenaTank& other = tanks[i];
            if (i == me || other.alive < 0.5f) continue;
            float d = arena_dist(self(), other);
            if (d < best_distance) {
                best_distance = d;
                best = &other;
            }
        }
        return best;
    }

    int alive_enemies() const {
        int count = 0;
        for (int i = 0; i < tank_count; i++) {
            if (i != me && tanks[i].alive >= 0.5f) count++;
        }
        return count;
    }

    // Distance to the safe-zone edge; negative means already outside it.
    float zone_margin() const {
        float room_x = zone_hw - fabsf(self().x);
        float room_y = zone_hh - fabsf(self().y);
        return room_x < room_y ? room_x : room_y;
    }

    // ---- what you do about it -------------------------------------------
    // Call these inside bot_tick() and return nothing. Each one sets part of
    // this tick's action; the arena reads it when your function returns.

    void move(float x, float y) {
        arena_action_storage[0] = x < -1.0f ? -1.0f : (x > 1.0f ? 1.0f : x);
        arena_action_storage[1] = y < -1.0f ? -1.0f : (y > 1.0f ? 1.0f : y);
    }

    void move_toward(float x, float y, float speed = 1.0f) {
        float dx = x - self().x;
        float dy = y - self().y;
        float length = sqrtf(dx * dx + dy * dy);
        if (length < 1e-6f) { move(0.0f, 0.0f); return; }
        move(dx / length * speed, dy / length * speed);
    }

    void move_toward(const ArenaTank& target, float speed = 1.0f) {
        move_toward(target.x, target.y, speed);
    }

    void move_away_from(const ArenaTank& target, float speed = 1.0f) {
        move_toward(2.0f * self().x - target.x, 2.0f * self().y - target.y, speed);
    }

    void strafe(float direction = 1.0f, float speed = 1.0f) {
        float angle = self().heading + 1.57079633f * (direction >= 0.0f ? 1.0f : -1.0f);
        move(cosf(angle) * speed, sinf(angle) * speed);
    }

    void stop() { move(0.0f, 0.0f); }

    void turn_toward(const ArenaTank& target) {
        arena_action_storage[2] = arena_turn(self().heading, arena_angle(self(), target));
    }

    void turn_toward(float angle) {
        arena_action_storage[2] = arena_turn(self().heading, angle);
    }

    void aim(float angle) { turn_toward(angle); }

    void fire(bool on = true) { arena_action_storage[3] = on ? 1.0f : 0.0f; }

    void shield(bool on = true) { arena_action_storage[4] = on ? 1.0f : 0.0f; }
};

// ---------------------------------------------------------------- helpers

inline float clampf(float value, float low, float high) {
    return value < low ? low : (value > high ? high : value);
}

inline float arena_dist(const ArenaTank& a, const ArenaTank& b) {
    float dx = b.x - a.x;
    float dy = b.y - a.y;
    return sqrtf(dx * dx + dy * dy);
}

// Direction from a to b, in radians.
inline float arena_angle(const ArenaTank& a, const ArenaTank& b) {
    return atan2f(b.y - a.y, b.x - a.x);
}

// Radians between where a points and where b is.
inline float arena_aim_error(const ArenaTank& a, const ArenaTank& b) {
    float diff = arena_angle(a, b) - a.heading;
    while (diff > 3.14159265f) diff -= 6.28318531f;
    while (diff < -3.14159265f) diff += 6.28318531f;
    return diff;
}

// Turn value (-1..1) that swings a turret from `heading` to `target`.
inline float arena_turn(float heading, float target) {
    float diff = target - heading;
    while (diff > 3.14159265f) diff -= 6.28318531f;
    while (diff < -3.14159265f) diff += 6.28318531f;
    return clampf(diff / (ARENA_TURN_RATE * ARENA_DT), -1.0f, 1.0f);
}

// Seconds until a bullet is closest to a tank (0 if it is already past).
inline float arena_time_to_reach(const ArenaBullet& bullet, const ArenaTank& tank) {
    float rx = tank.x - bullet.x;
    float ry = tank.y - bullet.y;
    float vv = bullet.vx * bullet.vx + bullet.vy * bullet.vy;
    if (vv < 1e-6f) return 0.0f;
    float t = (rx * bullet.vx + ry * bullet.vy) / vv;
    return t > 0.0f ? t : 0.0f;
}

// Closest a bullet will ever get to a tank.
inline float arena_miss_distance(const ArenaBullet& bullet, const ArenaTank& tank) {
    float t = arena_time_to_reach(bullet, tank);
    float cx = bullet.x + bullet.vx * t;
    float cy = bullet.y + bullet.vy * t;
    float dx = tank.x - cx;
    float dy = tank.y - cy;
    return sqrtf(dx * dx + dy * dy);
}

// Print a line to the arena's log. It shows up with the match result.
inline void arena_log(const char* text) {
    fputs(text, stderr);
    fputc('\n', stderr);
}

// ---------------------------------------------------------------- plumbing
// These three are provided for you. Do not define them yourself.

extern "C" {
__attribute__((export_name("arena_state_ptr"))) ArenaState* arena_state_ptr();
__attribute__((export_name("arena_state_size"))) int arena_state_size();
__attribute__((export_name("arena_action"))) float* arena_action_ptr();
}

static ArenaState arena_state_storage;

extern "C" {

__attribute__((export_name("arena_state_ptr"))) ArenaState* arena_state_ptr() {
    return &arena_state_storage;
}

__attribute__((export_name("arena_state_size"))) int arena_state_size() {
    return (int)sizeof(ArenaState);
}

__attribute__((export_name("arena_action"))) float* arena_action_ptr() {
    return arena_action_storage;
}

}

// Fill the action buffer and hand back its pointer. This is what bot_tick
// returns.
inline const float* act(float move_x, float move_y, float turn, bool fire, bool shield) {
    arena_action_storage[0] = move_x;
    arena_action_storage[1] = move_y;
    arena_action_storage[2] = turn;
    arena_action_storage[3] = fire ? 1.0f : 0.0f;
    arena_action_storage[4] = shield ? 1.0f : 0.0f;
    return arena_action_storage;
}
