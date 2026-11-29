// Aircraft state + the two-mode flight model (VTOL hover ⇄ jet) shared by the
// player and the AI. AI and player both drive it through `FlightInput`.

import {
  type Vec3, type Basis, basisFromEuler, clamp, damp, dirFromAngles, lerp, lerp3, len, madd, v3,
} from './math.js';
import { TERRAIN, terrainHeight } from './terrain.js';

export type FlightMode = 'jet' | 'hover';
export type Team = 0 | 1;

export interface FlightInput {
  /** Jet: bank-to-turn command. Hover: unused (heading driven via yawRate). */
  turn: number;
  /** Jet: pitch rate command. */
  pitch: number;
  /** Direct rate inputs (rad/s), used for mouse-look in hover and AI fine control. */
  yawRate: number;
  pitchRate: number;
  rudder: number;
  /** Jet: throttle setting change. Hover: forward/back. */
  forward: number;
  strafe: number;
  lift: number;
  boost: boolean;
  /** 0..1 air brake (analog trigger). */
  brake: number;
}

export const emptyInput = (): FlightInput => ({
  turn: 0, pitch: 0, yawRate: 0, pitchRate: 0, rudder: 0, forward: 0, strafe: 0, lift: 0, boost: false, brake: 0,
});

export interface Aircraft {
  id: number;
  team: Team;
  pos: Vec3;
  vel: Vec3;
  heading: number;
  /** Aim / flight-path pitch. */
  pitch: number;
  bank: number;
  /** Render-only extra body pitch (hover tilt). */
  bodyPitch: number;
  mode: FlightMode;
  /** 0 = jet nacelles, 1 = hover nacelles. Animated toward mode target. */
  nacelle: number;
  throttle: number;   // jet throttle setting 0..1
  speed: number;      // jet airspeed
  thrust: number;     // visual
  boostFuel: number;  // 0..1
  health: number;
  alive: boolean;
  hitFlash: number;
  /** Barrel roll: remaining angle (signed). */
  rollRemaining: number;
  rollOffset: number;
  // weapons
  gunCooldown: number;
  gunSide: number;
  missileCooldown: number;
  missiles: number;
  flares: number;
  flareCooldown: number;
  invuln: number;
  basis: Basis;
}

export const FLIGHT = {
  jetMinSpeed: 55,
  jetMaxSpeed: 165,
  jetBoostSpeed: 250,
  jetTurnRate: 1.15,
  jetPitchRate: 1.25,
  maxBank: 1.25,
  maxPitch: 1.35,
  hoverSpeed: 48,
  hoverStrafe: 40,
  hoverClimb: 28,
  hoverYawRate: 1.8,
  hoverMaxPitch: 1.0,
  ceiling: 1100,
  nacelleRate: 1.4,
  maxHealth: 100,
} as const;

let nextId = 1;

export function createAircraft(team: Team, pos: Vec3, heading: number, mode: FlightMode): Aircraft {
  return {
    id: nextId++,
    team,
    pos: [...pos] as Vec3,
    vel: mode === 'jet' ? dirFromAngles(heading, 0).map((x) => x * 110) as Vec3 : v3(),
    heading, pitch: 0, bank: 0, bodyPitch: 0,
    mode,
    nacelle: mode === 'hover' ? 1 : 0,
    throttle: 0.6,
    speed: mode === 'jet' ? 110 : 0,
    thrust: 0.5,
    boostFuel: 1,
    health: FLIGHT.maxHealth,
    alive: true,
    hitFlash: 0,
    rollRemaining: 0,
    rollOffset: 0,
    gunCooldown: 0,
    gunSide: 1,
    missileCooldown: 0,
    missiles: 4,
    flares: 3,
    flareCooldown: 0,
    invuln: 0,
    basis: basisFromEuler(heading, 0, 0),
  };
}

export function setMode(a: Aircraft, mode: FlightMode) {
  if (a.mode === mode) return;
  a.mode = mode;
  if (mode === 'jet') {
    // punch out of hover with a kick of forward speed
    a.speed = Math.max(len(a.vel), FLIGHT.jetMinSpeed + 15);
    a.throttle = Math.max(a.throttle, 0.45);
    a.pitch = clamp(a.pitch, -0.4, 0.4);
  }
}

export interface FlightResult {
  crashed: boolean;
  landed: boolean;
}

export function stepFlight(a: Aircraft, inp: FlightInput, dt: number): FlightResult {
  const res: FlightResult = { crashed: false, landed: false };
  a.nacelle += clamp((a.mode === 'hover' ? 1 : 0) - a.nacelle, -FLIGHT.nacelleRate * dt, FLIGHT.nacelleRate * dt);
  a.hitFlash = Math.max(0, a.hitFlash - dt * 4);
  a.invuln = Math.max(0, a.invuln - dt);

  // barrel roll animation (jet only, also a sideways juke)
  let juke = 0;
  if (a.rollRemaining !== 0) {
    const rate = 7.5 * dt;
    const step = Math.sign(a.rollRemaining) * Math.min(Math.abs(a.rollRemaining), rate);
    a.rollRemaining -= step;
    a.rollOffset += step;
    juke = Math.sign(step) * 70;
    if (Math.abs(a.rollRemaining) < 1e-4) { a.rollRemaining = 0; a.rollOffset = 0; }
  }

  if (a.mode === 'jet') {
    const targetBank = clamp(inp.turn, -1, 1) * FLIGHT.maxBank;
    a.bank = lerp(a.bank, targetBank, damp(5, dt));
    a.heading += (Math.sin(a.bank) * FLIGHT.jetTurnRate + inp.rudder * 0.35) * dt + inp.yawRate * dt;
    a.pitch = clamp(a.pitch + (inp.pitch * FLIGHT.jetPitchRate + inp.pitchRate) * dt, -FLIGHT.maxPitch, FLIGHT.maxPitch);
    a.throttle = clamp(a.throttle + inp.forward * 0.7 * dt, 0, 1);

    let target = lerp(FLIGHT.jetMinSpeed, FLIGHT.jetMaxSpeed, a.throttle);
    const boosting = inp.boost && a.boostFuel > 0.02;
    if (boosting) { target = FLIGHT.jetBoostSpeed; a.boostFuel = Math.max(0, a.boostFuel - dt * 0.22); }
    else a.boostFuel = Math.min(1, a.boostFuel + dt * 0.08);
    target = lerp(target, FLIGHT.jetMinSpeed, clamp(inp.brake, 0, 1));
    a.speed += (target - a.speed) * damp(boosting ? 1.6 : 0.8, dt);
    a.speed -= Math.sin(a.pitch) * 14 * dt; // trade altitude for speed
    a.speed = clamp(a.speed, FLIGHT.jetMinSpeed * 0.8, FLIGHT.jetBoostSpeed * 1.1);
    a.thrust = boosting ? 1.5 : 0.35 + a.throttle * 0.65;

    const fwd = dirFromAngles(a.heading, a.pitch);
    const want = madd(fwd.map((x) => x * a.speed) as Vec3, a.basis.right, juke);
    a.vel = lerp3(a.vel, want, damp(3.5, dt));
    a.bodyPitch = 0;
  } else {
    a.heading += (inp.turn * FLIGHT.hoverYawRate + inp.yawRate) * dt;
    a.pitch = clamp(a.pitch + (inp.pitch * 1.2 + inp.pitchRate) * dt, -FLIGHT.hoverMaxPitch, FLIGHT.hoverMaxPitch);
    const sh = Math.sin(a.heading), ch = Math.cos(a.heading);
    const fwdFlat: Vec3 = [sh, 0, ch];
    const rightFlat: Vec3 = [ch, 0, -sh];
    let want = v3();
    want = madd(want, fwdFlat, inp.forward * FLIGHT.hoverSpeed);
    want = madd(want, rightFlat, inp.strafe * FLIGHT.hoverStrafe);
    want[1] = inp.lift * FLIGHT.hoverClimb;
    a.vel = lerp3(a.vel, want, damp(2.2, dt));
    // visual tilt into the motion, aim pitch partially reflected in the body
    const vf = a.vel[0] * sh + a.vel[2] * ch;
    const vr = a.vel[0] * ch - a.vel[2] * sh;
    a.bank = lerp(a.bank, clamp(vr / FLIGHT.hoverStrafe, -1, 1) * 0.35, damp(4, dt));
    a.bodyPitch = lerp(a.bodyPitch, -clamp(vf / FLIGHT.hoverSpeed, -1, 1) * 0.18 + a.pitch * 0.4, damp(4, dt));
    a.speed = len(a.vel);
    a.thrust = 0.55 + Math.abs(inp.lift) * 0.35 + 0.2 * a.speed / FLIGHT.hoverSpeed;
    a.boostFuel = Math.min(1, a.boostFuel + dt * 0.1);
  }

  a.pos = madd(a.pos, a.vel, dt);

  // ceiling
  if (a.pos[1] > FLIGHT.ceiling) {
    a.pos[1] = FLIGHT.ceiling;
    if (a.vel[1] > 0) a.vel[1] = 0;
    if (a.mode === 'jet' && a.pitch > 0) a.pitch *= 1 - damp(3, dt);
  }

  // ground / water contact
  const th = terrainHeight(a.pos[0], a.pos[2]);
  const ground = Math.max(th, TERRAIN.waterLevel);
  const clearance = 1.6;
  if (a.pos[1] < ground + clearance) {
    const onWater = th < TERRAIN.waterLevel;
    const vy = a.vel[1];
    if (a.mode === 'hover' && vy > -14 && !onWater) {
      a.pos[1] = ground + clearance;
      if (a.vel[1] < 0) a.vel[1] = 0;
      res.landed = true;
    } else if (a.mode === 'hover' && onWater && vy > -14) {
      a.pos[1] = ground + clearance; // skim the water
      if (a.vel[1] < 0) a.vel[1] = 0;
    } else {
      res.crashed = true;
    }
  }

  const visualPitch = a.mode === 'jet' ? a.pitch : a.bodyPitch;
  a.basis = basisFromEuler(a.heading, visualPitch, a.bank + a.rollOffset);
  return res;
}

/** Direction the guns point. Jet: the nose. Hover: the aim pitch/heading. */
export function aimDir(a: Aircraft): Vec3 {
  return dirFromAngles(a.heading, a.pitch);
}

export function startBarrelRoll(a: Aircraft, dir: -1 | 1) {
  if (a.mode !== 'jet' || a.rollRemaining !== 0) return;
  a.rollRemaining = dir * Math.PI * 2;
}
