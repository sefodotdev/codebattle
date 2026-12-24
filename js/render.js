/**
 * The arena, drawn on a 2D canvas. No game logic here: it takes a frame from
 * the simulation and paints it, so the page and the replay draw the same thing.
 */
import { MAPS, ARENA_HW, ARENA_HH } from './sim.js';

const PAD = 20;

function lerp(a, b, t) { return a + (b - a) * t; }

function lerpAngle(a, b, t) {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

export class Arena {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = canvas.width;
    this.H = canvas.height;
    this.particles = [];
    this.prevHp = new Map();
    this.shake = 0;
    this.lastFrameAt = 0;
  }

  get map() {
    return MAPS.find((m) => m.id === this.mapId) || MAPS[0];
  }

  screen(x, y) {
    return [x + ARENA_HW + PAD, y + ARENA_HH + PAD];
  }

  clear(mapId) {
    this.mapId = mapId;
    const { ctx, W, H } = this;
    ctx.fillStyle = '#06090d';
    ctx.fillRect(0, 0, W, H);
    this.grid();
    this.walls();
  }

  grid() {
    const { ctx, W, H } = this;
    ctx.save();
    ctx.strokeStyle = 'rgba(31, 43, 56, 0.55)';
    ctx.lineWidth = 1;
    for (let x = -ARENA_HW; x <= ARENA_HW; x += 100) {
      const [sx] = this.screen(x, 0);
      ctx.beginPath();
      ctx.moveTo(sx, PAD);
      ctx.lineTo(sx, H - PAD);
      ctx.stroke();
    }
    for (let y = -ARENA_HH; y <= ARENA_HH; y += 100) {
      const [, sy] = this.screen(0, y);
      ctx.beginPath();
      ctx.moveTo(PAD, sy);
      ctx.lineTo(W - PAD, sy);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(94, 234, 212, 0.16)';
    ctx.strokeRect(PAD, PAD, W - PAD * 2, H - PAD * 2);
    ctx.restore();
  }

  walls() {
    const { ctx } = this;
    ctx.save();
    for (const wall of this.map.walls) {
      const [x, y] = this.screen(wall.x, wall.y);
      ctx.fillStyle = '#1b2735';
      ctx.strokeStyle = '#2c3d4f';
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, wall.w, wall.h, 4);
      else ctx.rect(x, y, wall.w, wall.h);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  zone(zone) {
    const { ctx, W, H } = this;
    const [hw, hh] = zone;
    const [x1, y1] = this.screen(-hw, -hh);
    const [x2, y2] = this.screen(hw, hh);
    ctx.save();
    ctx.fillStyle = 'rgba(248, 113, 113, 0.07)';
    ctx.fillRect(PAD, PAD, W - PAD * 2, y1 - PAD);
    ctx.fillRect(PAD, y2, W - PAD * 2, H - PAD - y2);
    ctx.fillRect(PAD, y1, x1 - PAD, y2 - y1);
    ctx.fillRect(x2, y1, W - PAD - x2, y2 - y1);
    ctx.strokeStyle = 'rgba(248, 113, 113, 0.55)';
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    ctx.restore();
  }

  bullet(bullet) {
    const { ctx } = this;
    const [sx, sy] = this.screen(bullet[0], bullet[1]);
    ctx.save();
    ctx.fillStyle = 'rgba(255, 224, 138, 0.22)';
    ctx.beginPath();
    ctx.arc(sx, sy, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffe08a';
    ctx.beginPath();
    ctx.arc(sx, sy, 2.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  tank(meta, x, y, heading, hp, alive, shield, energy) {
    const { ctx } = this;
    const [sx, sy] = this.screen(x, y);
    const color = (meta && meta.color) || '#8b98a9';

    if (!alive) {
      ctx.save();
      ctx.translate(sx, sy);
      ctx.strokeStyle = 'rgba(139, 152, 169, 0.5)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-7, -7);
      ctx.lineTo(7, 7);
      ctx.moveTo(7, -7);
      ctx.lineTo(-7, 7);
      ctx.stroke();
      ctx.restore();
      return;
    }

    ctx.save();
    ctx.translate(sx, sy);
    if (shield) {
      ctx.beginPath();
      ctx.arc(0, 0, 20, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.8)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    ctx.rotate(heading);
    ctx.fillStyle = 'rgba(8, 12, 18, 0.9)';
    ctx.fillRect(4, -3.5, 20, 7);
    ctx.restore();

    ctx.save();
    ctx.translate(sx, sy);
    ctx.beginPath();
    ctx.arc(0, 0, 14, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(8, 12, 18, 0.75)';
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, 18, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * Math.max(0, Math.min(100, energy))) / 100);
    ctx.strokeStyle = 'rgba(230, 237, 243, 0.28)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();

    const barW = 34;
    const ratio = Math.max(0, Math.min(1, hp / 100));
    ctx.save();
    ctx.fillStyle = 'rgba(8, 12, 18, 0.85)';
    ctx.fillRect(sx - barW / 2, sy - 26, barW, 4);
    ctx.fillStyle = ratio > 0.55 ? '#5eead4' : ratio > 0.25 ? '#fbbf24' : '#f87171';
    ctx.fillRect(sx - barW / 2, sy - 26, barW * ratio, 4);

    if (meta && meta.name) {
      ctx.fillStyle = 'rgba(230, 237, 243, 0.62)';
      ctx.font = '11px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(meta.name, sx, sy + 31);
    }
    ctx.restore();
  }

  /**
   * A bullet hit, from the renderer's side: sim events carry no hit
   * coordinates, but a bullet does 4-8 hp while the zone and sudden death
   * chip ~0.2, so an hp drop over 1 between frames is a bullet impact.
   */
  detectHits(frame, meta) {
    for (const tank of frame.tanks) {
      const hp = tank[4];
      const prev = this.prevHp.get(tank[0]);
      this.prevHp.set(tank[0], hp);
      if (prev !== undefined && prev - hp > 1) {
        const info = meta && typeof meta.get === 'function' ? meta.get(tank[0]) : null;
        this.impact(tank[1], tank[2], (info && info.color) || '#f87171');
      }
    }
  }

  /** Spawn a burst + a little screen shake at a world position. */
  impact(x, y, color = '#ffe08a') {
    const [sx, sy] = this.screen(x, y);
    for (let i = 0; i < 8; i += 1) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 40 + Math.random() * 120;
      this.particles.push({
        x: sx,
        y: sy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 40,
        life: 0.5,
        maxLife: 0.5,
        color,
      });
    }
    if (this.particles.length > 60) this.particles.splice(0, this.particles.length - 60);
    this.shake = Math.min(6, this.shake + 3.5);
  }

  stepFx(dt) {
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += 300 * dt;
      p.life -= dt;
    }
    this.particles = this.particles.filter((p) => p.life > 0);
    this.shake *= Math.exp(-dt / 0.08);
    if (this.shake < 0.05) this.shake = 0;
  }

  drawParticles() {
    const { ctx } = this;
    ctx.save();
    for (const p of this.particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
    }
    ctx.restore();
  }

  /** @param {Map<number,{name:string,color:string}>} meta by seat id */
  frame(frame, next, alpha, meta) {
    const { ctx } = this;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = this.lastFrameAt ? Math.min(0.05, (now - this.lastFrameAt) / 1000) : 1 / 60;
    this.lastFrameAt = now;
    this.stepFx(dt);
    this.clear(this.mapId);
    this.detectHits(frame, meta);

    ctx.save();
    if (this.shake > 0.3) {
      ctx.translate((Math.random() * 2 - 1) * this.shake, (Math.random() * 2 - 1) * this.shake);
    }
    if (frame.zone) this.zone(frame.zone);

    const ahead = new Map();
    if (next) for (const tank of next.tanks) ahead.set(tank[0], tank);

    for (const bullet of frame.bullets) this.bullet(bullet);

    for (const tank of frame.tanks) {
      const later = ahead.get(tank[0]);
      const x = later ? lerp(tank[1], later[1], alpha) : tank[1];
      const y = later ? lerp(tank[2], later[2], alpha) : tank[2];
      const heading = later ? lerpAngle(tank[3], later[3], alpha) : tank[3];
      this.tank(meta.get(tank[0]), x, y, heading, tank[4], tank[5], tank[6], tank[7]);
    }
    this.drawParticles();
    ctx.restore();
  }

  idle(mapId, lines) {
    this.particles = [];
    this.prevHp = new Map();
    this.shake = 0;
    this.lastFrameAt = 0;
    this.clear(mapId);
    const { ctx, W, H } = this;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(139, 152, 169, 0.7)';
    ctx.font = '15px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(lines[0] || '', W / 2, H / 2 - 6);
    ctx.font = '13px ui-monospace, Menlo, monospace';
    ctx.fillText(lines[1] || '', W / 2, H / 2 + 18);
    ctx.restore();
  }
}
