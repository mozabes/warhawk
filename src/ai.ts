// Enemy pilot brain: patrol → attack → evade, with terrain avoidance. Drives
// the same flight model as the player through FlightInput.

import { type Aircraft, type FlightInput, aimDir, emptyInput } from './aircraft.js';
import { type Combat, WEAPONS } from './combat.js';
import {
  type Vec3, clamp, dot, len, madd, norm, rand, scale, sub, wrapAngle,
} from './math.js';
import { TERRAIN, terrainHeight } from './terrain.js';

type State = 'patrol' | 'attack' | 'evade';

export interface Pilot {
  craft: Aircraft;
  state: State;
  timer: number;
  waypoint: Vec3;
  evadeDir: number;
  lockTimer: number;
  skill: number; // 0..1
}

export function createPilot(craft: Aircraft, skill: number): Pilot {
  craft.missileCooldown = rand(8, 18);
  return { craft, state: 'patrol', timer: rand(1, 4), waypoint: randomWaypoint(), evadeDir: 1, lockTimer: 0, skill };
}

function randomWaypoint(): Vec3 {
  const a = Math.random() * Math.PI * 2;
  const r = rand(300, TERRAIN.combatRadius * 0.8);
  const x = Math.cos(a) * r, z = Math.sin(a) * r;
  return [x, Math.max(terrainHeight(x, z), 0) + rand(120, 320), z];
}

export function updatePilot(p: Pilot, player: Aircraft, combat: Combat, dt: number): FlightInput {
  const c = p.craft;
  const inp = emptyInput();
  p.timer -= dt;

  const toP = sub(player.pos, c.pos);
  const dP = len(toP);
  const fwd = aimDir(c);
  const playerAlive = player.alive;

  // ── state transitions ──
  if (p.state === 'patrol' && playerAlive && (dP < 1600 || p.timer < -20)) p.state = 'attack';
  if (p.state === 'attack') {
    if (!playerAlive) { p.state = 'patrol'; p.timer = rand(2, 5); }
    const playerBehind = dot(aimDir(player), norm(sub(c.pos, player.pos))) > 0.9 && dP < 500;
    if ((playerBehind && Math.random() < dt * 0.8) || (c.health < 35 && Math.random() < dt * 0.3)) {
      p.state = 'evade';
      p.timer = rand(1.8, 3.2);
      p.evadeDir = Math.random() < 0.5 ? -1 : 1;
    }
  }
  if (p.state === 'evade' && p.timer <= 0) p.state = playerAlive ? 'attack' : 'patrol';

  // ── desired direction ──
  let want: Vec3;
  let throttle = 0.7;
  if (p.state === 'attack') {
    const tof = dP / WEAPONS.gunSpeed;
    const lead = madd(player.pos, player.vel, tof * (0.6 + 0.4 * p.skill));
    want = norm(sub(lead, c.pos));
    const inFront = dot(fwd, norm(toP)) > 0.5;
    throttle = dP < 350 && inFront ? 0.25 : dP > 900 ? 1.0 : 0.75;
    // don't ram: peel off when very close
    if (dP < 90) want = norm(madd(want, c.basis.up, 1.5));
  } else if (p.state === 'evade') {
    const side = scale(c.basis.right, p.evadeDir);
    want = norm([fwd[0] * 0.3 + side[0], 0.35, fwd[2] * 0.3 + side[2]]);
    throttle = 1.0;
    inp.boost = true;
  } else {
    if (len(sub(p.waypoint, c.pos)) < 250) p.waypoint = randomWaypoint();
    want = norm(sub(p.waypoint, c.pos));
    throttle = 0.5;
  }

  // ── terrain avoidance: probe ahead along velocity ──
  const minAlt = 95;
  let danger = 0;
  for (const t of [0.5, 1.0, 1.8, 3.0]) {
    const q = madd(c.pos, c.vel, t);
    const g = Math.max(terrainHeight(q[0], q[2]), TERRAIN.waterLevel);
    danger = Math.max(danger, clamp((g + minAlt - q[1]) / minAlt, 0, 2));
  }
  if (danger > 0) {
    want = norm([want[0], Math.max(want[1], 0.25 + danger * 0.5), want[2]]);
    if (danger > 0.8) inp.brake = 1; // tighter pull-up radius
  }
  // stay inside the arena
  const r = Math.hypot(c.pos[0], c.pos[2]);
  if (r > TERRAIN.combatRadius) want = norm([-c.pos[0], want[1] + 0.1, -c.pos[2]]);

  // ── steer ──
  const wantHeading = Math.atan2(want[0], want[2]);
  const wantPitch = Math.asin(clamp(want[1], -1, 1));
  const dh = wrapAngle(wantHeading - c.heading);
  inp.turn = clamp(dh * 2.2, -1, 1);
  inp.pitch = clamp((wantPitch - c.pitch) * 3.0, -1, 1);
  inp.forward = clamp((throttle - c.throttle) * 4, -1, 1);

  // ── weapons ──
  c.gunCooldown -= dt;
  c.missileCooldown -= dt;
  if (p.state === 'attack' && playerAlive) {
    const aimErr = Math.acos(clamp(dot(fwd, norm(sub(madd(player.pos, player.vel, dP / WEAPONS.gunSpeed), c.pos))), -1, 1));
    if (aimErr < 0.07 + 0.05 * (1 - p.skill) && dP < 750 && c.gunCooldown <= 0) {
      combat.fireGuns(c, true);
      c.gunCooldown = 1 / WEAPONS.enemyGunRate;
    }
    if (aimErr < 0.35 && dP > 250 && dP < 1300) p.lockTimer += dt; else p.lockTimer = Math.max(0, p.lockTimer - dt);
    if (p.lockTimer > 3.5 && c.missileCooldown <= 0) {
      combat.fireMissile(c, player, true);
      c.missileCooldown = rand(14, 22) - p.skill * 5;
      p.lockTimer = 0;
    }
  }

  return inp;
}
