// Canvas2D HUD drawn over the raymarched frame. Pure function of game state.

import { type Aircraft, FLIGHT, aimDir } from './aircraft.js';
import { project } from './camera.js';
import { ProjKind, type Projectile, WEAPONS } from './combat.js';
import { type Vec3, clamp, dist, madd } from './math.js';
import type { CameraState } from './renderer.js';
import { TERRAIN, terrainHeight } from './terrain.js';

export interface HudState {
  player: Aircraft;
  enemies: Aircraft[];
  projectiles: Projectile[];
  cam: CameraState;
  lockTarget: Aircraft | null;
  lockProgress: number; // 0..1
  stick: [number, number];
  showStick: boolean;
  score: number;
  deaths: number;
  wave: number;
  respawnIn: number;
  messages: { text: string; ttl: number; color: string }[];
  fps: number;
  renderScale: number;
  renderSize: [number, number];
  incomingMissile: boolean;
  outOfBounds: boolean;
  device: 'mouse' | 'gamepad';
  /** Contextual control hint line (empty = hidden). */
  hint: string;
}

const C = {
  main: 'rgba(150, 230, 255, 0.92)',
  dim: 'rgba(150, 230, 255, 0.45)',
  warn: 'rgba(255, 190, 80, 0.95)',
  danger: 'rgba(255, 70, 60, 0.95)',
  enemy: 'rgba(255, 80, 60, 0.95)',
  lock: 'rgba(255, 60, 40, 1)',
};

export function drawHud(ctx: CanvasRenderingContext2D, w: number, h: number, s: HudState, time: number) {
  ctx.clearRect(0, 0, w, h);
  const dpr = w / ctx.canvas.clientWidth || 1;
  const u = Math.max(1, Math.min(w, h) / 900) * 1; // ui scale unit
  ctx.lineWidth = 1.5 * u;
  ctx.font = `${Math.round(13 * u)}px ui-monospace, monospace`;
  ctx.textBaseline = 'middle';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
  ctx.shadowBlur = 3 * u;
  const aspect = w / h;
  const toPx = (p: [number, number, number]) => [(p[0] * 0.5 + 0.5) * w, (0.5 - p[1] * 0.5) * h] as const;
  const p = s.player;

  // ── enemy markers ──
  for (const e of s.enemies) {
    if (!e.alive) continue;
    const pr = project(s.cam, aspect, e.pos);
    const d = dist(e.pos, p.pos);
    if (pr && Math.abs(pr[0]) < 0.98 && Math.abs(pr[1]) < 0.96) {
      const [x, y] = toPx(pr);
      const r = clamp(900 / pr[2], 7, 26) * u;
      ctx.strokeStyle = C.enemy;
      ctx.beginPath();
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath();
      ctx.stroke();
      ctx.fillStyle = C.enemy;
      ctx.textAlign = 'center';
      ctx.fillText(`${Math.round(d)}`, x, y + r + 10 * u);
      // health tick
      ctx.fillRect(x - r, y - r - 6 * u, (2 * r * e.health) / FLIGHT.maxHealth, 2 * u);
    } else {
      // edge arrow
      let ex = 0, ey = 0;
      if (pr) { ex = pr[0]; ey = pr[1]; } else {
        const v = [e.pos[0] - s.cam.pos[0], e.pos[1] - s.cam.pos[1], e.pos[2] - s.cam.pos[2]];
        ex = v[0] * s.cam.right[0] + v[1] * s.cam.right[1] + v[2] * s.cam.right[2];
        ey = v[0] * s.cam.up[0] + v[1] * s.cam.up[1] + v[2] * s.cam.up[2];
      }
      const ang = Math.atan2(ey, ex);
      const rx = w * 0.45, ry = h * 0.42;
      const x = w / 2 + Math.cos(ang) * rx, y = h / 2 - Math.sin(ang) * ry;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-ang);
      ctx.fillStyle = C.enemy;
      ctx.beginPath();
      ctx.moveTo(10 * u, 0); ctx.lineTo(-6 * u, -7 * u); ctx.lineTo(-6 * u, 7 * u); ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  // ── incoming missile markers ──
  for (const m of s.projectiles) {
    if (m.kind !== ProjKind.EnemyMissile || m.target !== p) continue;
    const pr = project(s.cam, aspect, m.pos);
    if (!pr) continue;
    const [x, y] = toPx(pr);
    ctx.strokeStyle = C.danger;
    ctx.beginPath(); ctx.arc(x, y, 8 * u, 0, Math.PI * 2); ctx.stroke();
  }

  if (p.alive) {
    // ── crosshair at gun convergence ──
    const aimPt = madd(p.pos, aimDir(p), 350);
    const pr = project(s.cam, aspect, aimPt);
    if (pr) {
      const [x, y] = toPx(pr);
      ctx.strokeStyle = C.main;
      const g = 5 * u, l = 11 * u;
      ctx.beginPath();
      ctx.moveTo(x - g - l, y); ctx.lineTo(x - g, y);
      ctx.moveTo(x + g, y); ctx.lineTo(x + g + l, y);
      ctx.moveTo(x, y - g - l); ctx.lineTo(x, y - g);
      ctx.moveTo(x, y + g); ctx.lineTo(x, y + g + l);
      ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, 1.5 * u, 0, Math.PI * 2); ctx.fillStyle = C.main; ctx.fill();
      // missile lock cone ring
      ctx.strokeStyle = C.dim;
      const coneR = (Math.tan(WEAPONS.lockCone) / s.cam.tanHalfFov) * h * 0.5;
      ctx.setLineDash([4 * u, 6 * u]);
      ctx.beginPath(); ctx.arc(x, y, coneR, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
    }

    // ── lock box ──
    if (s.lockTarget) {
      const lp = project(s.cam, aspect, s.lockTarget.pos);
      if (lp) {
        const [x, y] = toPx(lp);
        const locked = s.lockProgress >= 1;
        const r = (locked ? 18 : 40 - 22 * s.lockProgress) * u;
        ctx.strokeStyle = locked ? C.lock : C.warn;
        ctx.lineWidth = (locked ? 2.5 : 1.5) * u;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(locked ? 0 : (1 - s.lockProgress) * Math.PI * 0.5);
        ctx.strokeRect(-r, -r, 2 * r, 2 * r);
        ctx.restore();
        ctx.lineWidth = 1.5 * u;
        if (locked) {
          ctx.fillStyle = C.lock;
          ctx.textAlign = 'center';
          ctx.fillText('LOCK', x, y - r - 10 * u);
        }
      }
    }

    // ── virtual stick indicator (jet + mouse) ──
    if (s.showStick) {
      const cx = w / 2, cy = h / 2, R = 60 * u;
      ctx.strokeStyle = 'rgba(150,230,255,0.18)';
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = C.dim;
      ctx.beginPath(); ctx.arc(cx + s.stick[0] * R, cy - s.stick[1] * R, 3 * u, 0, Math.PI * 2); ctx.fill();
    }
  }

  // ── left gauges: speed / altitude / throttle ──
  ctx.textAlign = 'left';
  const gx = 28 * u, gy = h - 150 * u;
  const alt = p.pos[1] - Math.max(terrainHeight(p.pos[0], p.pos[2]), TERRAIN.waterLevel);
  ctx.fillStyle = C.main;
  ctx.font = `bold ${Math.round(15 * u)}px ui-monospace, monospace`;
  ctx.fillText(p.mode === 'jet' ? 'JET' : 'VTOL', gx, gy);
  if (p.nacelle > 0.02 && p.nacelle < 0.98) {
    ctx.fillStyle = C.warn;
    ctx.fillText('  TRANSITION', gx + 36 * u, gy);
  }
  ctx.font = `${Math.round(13 * u)}px ui-monospace, monospace`;
  ctx.fillStyle = C.main;
  ctx.fillText(`SPD ${String(Math.round(p.speed * 3.6)).padStart(4)} km/h`, gx, gy + 22 * u);
  ctx.fillText(`ALT ${String(Math.round(alt)).padStart(4)} m   MSL ${Math.round(p.pos[1])}`, gx, gy + 40 * u);
  bar(ctx, gx, gy + 58 * u, 140 * u, 6 * u, p.mode === 'jet' ? p.throttle : 0, C.main, 'THR');
  bar(ctx, gx, gy + 76 * u, 140 * u, 6 * u, p.boostFuel, C.warn, 'AB ');
  bar(ctx, gx, gy + 94 * u, 140 * u, 6 * u, p.health / FLIGHT.maxHealth, p.health < 35 ? C.danger : 'rgba(120,255,160,0.9)', 'HP ');

  // ── right: weapons ──
  ctx.textAlign = 'right';
  const rx = w - 28 * u;
  ctx.fillStyle = C.main;
  ctx.fillText('CANNON  ∞', rx, gy + 22 * u);
  const mReady = p.missileCooldown <= 0;
  ctx.fillStyle = mReady ? C.main : C.dim;
  ctx.fillText(`MISSILE ${mReady ? 'RDY' : p.missileCooldown.toFixed(1)}`, rx, gy + 40 * u);
  ctx.fillStyle = p.flares > 0 ? C.main : C.dim;
  ctx.fillText(`FLARES  ${p.flares}${p.flareCooldown > 0 && p.flares < 3 ? ` (+${p.flareCooldown.toFixed(0)}s)` : ''}`, rx, gy + 58 * u);

  // ── top: score ──
  ctx.textAlign = 'center';
  ctx.fillStyle = C.main;
  ctx.font = `bold ${Math.round(14 * u)}px ui-monospace, monospace`;
  const left = s.enemies.filter((e) => e.alive).length;
  ctx.fillText(`WAVE ${s.wave}   KILLS ${s.score}   DEATHS ${s.deaths}   HOSTILES ${left}`, w / 2, 24 * u);

  // ── radar ──
  drawRadar(ctx, w - 110 * u, 110 * u, 85 * u, s, u);

  // ── warnings / messages ──
  ctx.font = `bold ${Math.round(18 * u)}px ui-monospace, monospace`;
  let my = h * 0.3;
  if (s.incomingMissile && Math.floor(time * 6) % 2 === 0) {
    ctx.fillStyle = C.danger;
    ctx.fillText(`⚠ MISSILE INBOUND — FLARES [${s.device === 'gamepad' ? 'LB' : 'X'}] ⚠`, w / 2, my);
  }
  my += 28 * u;
  if (s.outOfBounds) {
    ctx.fillStyle = C.warn;
    ctx.fillText('LEAVING COMBAT AREA', w / 2, my);
    my += 28 * u;
  }
  if (p.alive && alt < 40 && p.mode === 'jet' && p.vel[1] < -10) {
    ctx.fillStyle = C.danger;
    ctx.fillText('PULL UP', w / 2, my);
    my += 28 * u;
  }
  for (const m of s.messages) {
    ctx.globalAlpha = clamp(m.ttl, 0, 1);
    ctx.fillStyle = m.color;
    ctx.fillText(m.text, w / 2, my);
    my += 26 * u;
  }
  ctx.globalAlpha = 1;
  if (!p.alive) {
    ctx.fillStyle = C.warn;
    ctx.font = `bold ${Math.round(24 * u)}px ui-monospace, monospace`;
    ctx.fillText(`SHOT DOWN — RESPAWN IN ${Math.ceil(s.respawnIn)}`, w / 2, h / 2);
  }

  // ── control hints ──
  if (s.hint) {
    ctx.font = `${Math.round(13 * u)}px ui-monospace, monospace`;
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(220,235,250,0.85)';
    ctx.fillText(s.hint, w / 2, h - 40 * u);
  }

  // ── debug line ──
  ctx.font = `${Math.round(11 * u)}px ui-monospace, monospace`;
  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(200,220,240,0.5)';
  ctx.fillText(`${s.fps.toFixed(0)} fps · scale ${(s.renderScale * 100).toFixed(0)}% (${s.renderSize[0]}×${s.renderSize[1]}) · dpr ${dpr.toFixed(2)}`, 12 * u, h - 14 * u);
}

function bar(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, v: number, color: string, label: string) {
  ctx.fillStyle = 'rgba(150,230,255,0.7)';
  ctx.textAlign = 'left';
  ctx.fillText(label, x, y + h / 2);
  const bx = x + 34 * (h / 6);
  ctx.strokeStyle = 'rgba(150,230,255,0.35)';
  ctx.strokeRect(bx, y, w, h);
  ctx.fillStyle = color;
  ctx.fillRect(bx, y, w * clamp(v, 0, 1), h);
}

function drawRadar(ctx: CanvasRenderingContext2D, cx: number, cy: number, R: number, s: HudState, u: number) {
  const range = 2200;
  const p = s.player;
  ctx.fillStyle = 'rgba(5, 15, 25, 0.45)';
  ctx.strokeStyle = 'rgba(150,230,255,0.4)';
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.arc(cx, cy, R * 0.5, 0, Math.PI * 2); ctx.stroke();

  const ch = Math.cos(p.heading), sh = Math.sin(p.heading);
  const toRadar = (q: Vec3): [number, number] => {
    const dx = q[0] - p.pos[0], dz = q[2] - p.pos[2];
    // heading-up: rotate so craft forward is screen up
    const rx = dx * ch - dz * sh;
    const rz = dx * sh + dz * ch;
    let x = (rx / range) * R, y = -(rz / range) * R;
    const l = Math.hypot(x, y);
    if (l > R - 3) { x *= (R - 3) / l; y *= (R - 3) / l; }
    return [cx + x, cy + y];
  };

  // combat area boundary + home base
  const base = toRadar([0, 0, 0]);
  ctx.fillStyle = 'rgba(120,200,255,0.8)';
  ctx.fillRect(base[0] - 3 * u, base[1] - 3 * u, 6 * u, 6 * u);

  for (const e of s.enemies) {
    if (!e.alive) continue;
    const [x, y] = toRadar(e.pos);
    ctx.fillStyle = C.enemy;
    ctx.beginPath(); ctx.arc(x, y, 3 * u, 0, Math.PI * 2); ctx.fill();
  }
  for (const m of s.projectiles) {
    if (m.kind !== ProjKind.EnemyMissile) continue;
    const [x, y] = toRadar(m.pos);
    ctx.fillStyle = '#fff';
    ctx.fillRect(x - 1.5 * u, y - 1.5 * u, 3 * u, 3 * u);
  }
  // player
  ctx.fillStyle = C.main;
  ctx.beginPath();
  ctx.moveTo(cx, cy - 6 * u); ctx.lineTo(cx + 4 * u, cy + 4 * u); ctx.lineTo(cx - 4 * u, cy + 4 * u); ctx.closePath();
  ctx.fill();
}
