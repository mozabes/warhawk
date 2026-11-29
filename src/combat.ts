// Projectiles (cannon rounds, missiles, flares), explosions, hit detection.

import type { EventBus } from 'ygg-engine/events';
import { type Aircraft, aimDir } from './aircraft.js';
import {
  type Vec3, add, clamp, dist, dot, len, madd, norm, rand, rotateToward, scale, sub,
} from './math.js';
import { TERRAIN, terrainHeight } from './terrain.js';

export enum ProjKind {
  PlayerBullet = 0,
  EnemyBullet = 1,
  PlayerMissile = 2,
  EnemyMissile = 3,
  Flare = 4,
}

export interface Projectile {
  kind: ProjKind;
  pos: Vec3;
  prev: Vec3;
  vel: Vec3;
  life: number;
  owner: Aircraft;
  target: Aircraft | Projectile | null;
  damage: number;
  alive: boolean;
}

export interface Explosion {
  pos: Vec3;
  radius: number;
  age: number;
  duration: number;
  seed: number;
}

export const WEAPONS = {
  gunRate: 11,
  gunSpeed: 650,
  gunLife: 1.6,
  gunDamage: 5,
  gunSpread: 0.006,
  enemyGunRate: 6,
  enemyGunDamage: 2.2,
  enemyGunSpread: 0.03,
  missileSpeed: 310,
  missileTurn: 2.6,
  missileLife: 6,
  missileDamage: 70,
  missileReload: 5,
  enemyMissileSpeed: 235,
  enemyMissileTurn: 1.7,
  enemyMissileDamage: 35,
  lockCone: 0.2,      // radians
  lockRange: 1500,
  lockTime: 0.8,
  hitRadius: 6.5,
  flareReload: 9,
} as const;

export interface CombatEvents {
  kill: { victim: Aircraft; killer: Aircraft | null };
  hit: { victim: Aircraft; damage: number; byPlayer: boolean };
  missileLaunched: { by: Aircraft; target: Aircraft | null };
}

export class Combat {
  projectiles: Projectile[] = [];
  explosions: Explosion[] = [];

  constructor(private events: EventBus) {}

  /** `dirOverride` lets aim assist bend the shot toward a lead point. */
  fireGuns(a: Aircraft, enemy: boolean, dirOverride?: Vec3) {
    const dir = dirOverride ?? aimDir(a);
    const spread = enemy ? WEAPONS.enemyGunSpread : WEAPONS.gunSpread;
    const d = norm([dir[0] + rand(-spread, spread), dir[1] + rand(-spread, spread), dir[2] + rand(-spread, spread)]);
    a.gunSide = -a.gunSide;
    const muzzle = madd(madd(a.pos, a.basis.right, a.gunSide * 1.6), a.basis.fwd, 4);
    const vel = add(scale(d, WEAPONS.gunSpeed), a.vel);
    this.projectiles.push({
      kind: enemy ? ProjKind.EnemyBullet : ProjKind.PlayerBullet,
      pos: muzzle, prev: muzzle, vel, life: WEAPONS.gunLife, owner: a, target: null,
      damage: enemy ? WEAPONS.enemyGunDamage : WEAPONS.gunDamage, alive: true,
    });
  }

  fireMissile(a: Aircraft, target: Aircraft | null, enemy: boolean) {
    const dir = aimDir(a);
    const side = (a.missiles % 2 === 0 ? 1 : -1);
    const pos = madd(madd(a.pos, a.basis.right, side * 2.2), a.basis.up, -0.6);
    const speed = enemy ? WEAPONS.enemyMissileSpeed : WEAPONS.missileSpeed;
    this.projectiles.push({
      kind: enemy ? ProjKind.EnemyMissile : ProjKind.PlayerMissile,
      pos, prev: pos, vel: add(a.vel, scale(dir, Math.max(40, speed * 0.25))),
      life: WEAPONS.missileLife, owner: a, target,
      damage: enemy ? WEAPONS.enemyMissileDamage : WEAPONS.missileDamage, alive: true,
    });
    this.events.emit<CombatEvents['missileLaunched']>('missile:launched', { by: a, target });
  }

  dropFlares(a: Aircraft) {
    const flares: Projectile[] = [];
    for (let i = 0; i < 6; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      const v = add(scale(a.vel, 0.5), [
        a.basis.right[0] * side * rand(15, 30) + rand(-8, 8),
        rand(-5, 12),
        a.basis.right[2] * side * rand(15, 30) + rand(-8, 8),
      ]);
      const f: Projectile = {
        kind: ProjKind.Flare, pos: [...a.pos] as Vec3, prev: [...a.pos] as Vec3, vel: v,
        life: rand(2.5, 3.5), owner: a, target: null, damage: 0, alive: true,
      };
      flares.push(f);
      this.projectiles.push(f);
    }
    // decoy every missile tracking this aircraft
    for (const m of this.projectiles) {
      if ((m.kind === ProjKind.EnemyMissile || m.kind === ProjKind.PlayerMissile) && m.target === a && Math.random() < 0.85) {
        m.target = flares[Math.floor(Math.random() * flares.length)];
      }
    }
  }

  explode(pos: Vec3, radius: number, duration: number) {
    this.explosions.push({ pos: [...pos] as Vec3, radius, age: 0, duration, seed: Math.random() });
  }

  damage(victim: Aircraft, amount: number, by: Aircraft | null) {
    if (!victim.alive || victim.invuln > 0) return;
    victim.health -= amount;
    victim.hitFlash = 1;
    this.events.emit<CombatEvents['hit']>('combat:hit', { victim, damage: amount, byPlayer: by?.team === 0 });
    if (victim.health <= 0) this.kill(victim, by);
  }

  kill(victim: Aircraft, by: Aircraft | null) {
    if (!victim.alive) return;
    victim.alive = false;
    victim.health = 0;
    this.explode(victim.pos, 20, 1.8);
    this.explode(madd(victim.pos, victim.vel, 0.15), 12, 1.2);
    this.events.emit<CombatEvents['kill']>('combat:kill', { victim, killer: by });
  }

  update(dt: number, aircraft: Aircraft[]) {
    for (const p of this.projectiles) {
      if (!p.alive) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.alive = false;
        if (p.kind === ProjKind.PlayerMissile || p.kind === ProjKind.EnemyMissile) this.explode(p.pos, 6, 0.7);
        continue;
      }
      p.prev = [...p.pos] as Vec3;

      if (p.kind === ProjKind.Flare) {
        p.vel[1] -= 18 * dt;
        p.vel = scale(p.vel, 1 - 0.8 * dt);
      } else if (p.kind === ProjKind.PlayerMissile || p.kind === ProjKind.EnemyMissile) {
        this.steerMissile(p, dt);
        if (!p.alive) continue;
      }
      p.pos = madd(p.pos, p.vel, dt);

      // terrain / water impact
      const th = Math.max(terrainHeight(p.pos[0], p.pos[2]), TERRAIN.waterLevel);
      if (p.pos[1] < th) {
        p.alive = false;
        if (p.kind !== ProjKind.Flare) {
          const big = p.kind === ProjKind.PlayerMissile || p.kind === ProjKind.EnemyMissile;
          this.explode([p.pos[0], th + 0.5, p.pos[2]], big ? 9 : 2.2, big ? 1.0 : 0.35);
        }
        continue;
      }

      if (p.kind === ProjKind.Flare) continue;
      const enemyShot = p.kind === ProjKind.EnemyBullet || p.kind === ProjKind.EnemyMissile;
      const isMissile = p.kind === ProjKind.PlayerMissile || p.kind === ProjKind.EnemyMissile;
      const radius = isMissile ? 9 : WEAPONS.hitRadius;
      for (const a of aircraft) {
        if (!a.alive || a === p.owner) continue;
        if ((a.team === 1) !== !enemyShot) continue; // only hit the other team
        if (segmentSphere(p.prev, p.pos, a.pos, radius)) {
          p.alive = false;
          this.damage(a, p.damage, p.owner);
          this.explode(p.pos, isMissile ? 10 : 1.6, isMissile ? 1.0 : 0.25);
          break;
        }
      }
    }
    this.projectiles = this.projectiles.filter((p) => p.alive);

    for (const e of this.explosions) e.age += dt / e.duration;
    this.explosions = this.explosions.filter((e) => e.age < 1);
  }

  private steerMissile(p: Projectile, dt: number) {
    const enemy = p.kind === ProjKind.EnemyMissile;
    const maxSpeed = enemy ? WEAPONS.enemyMissileSpeed : WEAPONS.missileSpeed;
    const turn = enemy ? WEAPONS.enemyMissileTurn : WEAPONS.missileTurn;
    let speed = len(p.vel);
    speed = Math.min(maxSpeed, speed + 260 * dt);
    let dir = norm(p.vel);
    const t = p.target;
    if (t && ('alive' in t) && t.alive) {
      const tVel = t.vel;
      const d = dist(t.pos, p.pos);
      const lead = clamp(d / Math.max(speed, 1), 0, 2.5);
      const aimPt = madd(t.pos, tVel, lead * 0.8);
      const want = norm(sub(aimPt, p.pos));
      // missiles only see what's in front of them
      if (dot(want, dir) > 0.1) dir = rotateToward(dir, want, turn * dt);
      else p.target = null;
      if (d < 7) {
        p.alive = false;
        if ('team' in t) this.damage(t, p.damage, p.owner);
        this.explode(p.pos, 10, 1.0);
      }
    }
    p.vel = scale(dir, speed);
  }
}

export function segmentSphere(a: Vec3, b: Vec3, c: Vec3, r: number): boolean {
  const ab = sub(b, a);
  const ac = sub(c, a);
  const l2 = dot(ab, ab);
  const t = l2 > 0 ? clamp(dot(ac, ab) / l2, 0, 1) : 0;
  const q = madd(a, ab, t);
  return dist(q, c) < r;
}

/** Pick the hostile closest to the aim line inside the lock cone. */
export function findLockCandidate(shooter: Aircraft, candidates: Aircraft[], cone: number = WEAPONS.lockCone): Aircraft | null {
  const dir = aimDir(shooter);
  let best: Aircraft | null = null;
  let bestAng = cone;
  for (const c of candidates) {
    if (!c.alive || c.team === shooter.team) continue;
    const to = sub(c.pos, shooter.pos);
    const d = len(to);
    if (d > WEAPONS.lockRange || d < 20) continue;
    const ang = Math.acos(clamp(dot(dir, scale(to, 1 / d)), -1, 1));
    if (ang < bestAng) { bestAng = ang; best = c; }
  }
  return best;
}
