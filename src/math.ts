// Tiny allocation-light vector helpers. Vec3 is a plain tuple so it maps 1:1 to
// a Rust `[f32; 3]` / glam `Vec3` later.

export type Vec3 = [number, number, number];

export const v3 = (x = 0, y = 0, z = 0): Vec3 => [x, y, z];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const madd = (a: Vec3, b: Vec3, s: number): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const norm = (a: Vec3): Vec3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
export const copy3 = (out: Vec3, a: Vec3) => { out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; };

export const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** Frame-rate independent smoothing factor: fraction to move this frame at `rate` per second. */
export const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);
export const wrapAngle = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
export const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);

export const WORLD_UP: Vec3 = [0, 1, 0];

export interface Basis {
  right: Vec3;
  up: Vec3;
  fwd: Vec3;
}

/**
 * Heading/pitch/bank → orthonormal basis. +Z is forward at heading 0, heading
 * increases turning right (toward +X), positive pitch is nose up, positive
 * bank is right wing down.
 */
export function basisFromEuler(heading: number, pitch: number, bank: number): Basis {
  const cp = Math.cos(pitch);
  const fwd: Vec3 = [Math.sin(heading) * cp, Math.sin(pitch), Math.cos(heading) * cp];
  const r0 = norm(cross(WORLD_UP, fwd));
  const u0 = cross(fwd, r0);
  const cb = Math.cos(bank), sb = Math.sin(bank);
  const right: Vec3 = [r0[0] * cb - u0[0] * sb, r0[1] * cb - u0[1] * sb, r0[2] * cb - u0[2] * sb];
  const up: Vec3 = [u0[0] * cb + r0[0] * sb, u0[1] * cb + r0[1] * sb, u0[2] * cb + r0[2] * sb];
  return { right, up, fwd };
}

export function dirFromAngles(heading: number, pitch: number): Vec3 {
  const cp = Math.cos(pitch);
  return [Math.sin(heading) * cp, Math.sin(pitch), Math.cos(heading) * cp];
}

/** Rotate unit vector `from` toward unit vector `to` by at most `maxAngle` radians. */
export function rotateToward(from: Vec3, to: Vec3, maxAngle: number): Vec3 {
  const c = clamp(dot(from, to), -1, 1);
  const ang = Math.acos(c);
  if (ang <= maxAngle || ang < 1e-5) return norm(to);
  const t = maxAngle / ang;
  return norm(lerp3(from, to, t));
}
