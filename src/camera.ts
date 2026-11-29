// Third-person chase camera. Jet: trails the flight path and leans a little
// with the bank. Hover: over-the-shoulder, orbits with the aim pitch.

import type { Aircraft } from './aircraft.js';
import {
  type Vec3, WORLD_UP, add, cross, damp, dirFromAngles, lerp, lerp3, madd, norm, rand, sub, v3,
} from './math.js';
import { TERRAIN, terrainHeight } from './terrain.js';
import type { CameraState } from './renderer.js';

export interface ChaseCamera {
  state: CameraState;
  update(a: Aircraft, dt: number, boost: number): void;
  shake(amount: number): void;
  snap(a: Aircraft): void;
}

const BASE_FOV = (72 * Math.PI) / 180;

export function createChaseCamera(): ChaseCamera {
  const state: CameraState = {
    pos: v3(0, 50, -30), right: v3(1, 0, 0), up: v3(0, 1, 0), fwd: v3(0, 0, 1),
    tanHalfFov: Math.tan(BASE_FOV / 2),
  };
  let up: Vec3 = [0, 1, 0];
  let shakeAmt = 0;
  let fov = BASE_FOV;
  let look: Vec3 = v3();

  function desired(a: Aircraft): { pos: Vec3; look: Vec3 } {
    const aim = dirFromAngles(a.heading, a.pitch);
    const hoverW = a.nacelle; // blend between rigs during the transition
    const jetPos = madd(madd(a.pos, aim, -19), WORLD_UP, 5);
    const jetLook = madd(a.pos, aim, 60);
    const hoverPos = madd(madd(madd(a.pos, aim, -19), WORLD_UP, 4.5), a.basis.right, 2.5);
    const hoverLook = madd(madd(a.pos, aim, 80), WORLD_UP, 2);
    return { pos: lerp3(jetPos, hoverPos, hoverW), look: lerp3(jetLook, hoverLook, hoverW) };
  }

  return {
    state,
    snap(a) {
      const d = desired(a);
      state.pos = d.pos;
      look = d.look;
    },
    shake(amount) { shakeAmt = Math.min(1.5, shakeAmt + amount); },
    update(a, dt, boost) {
      const d = desired(a);
      state.pos = lerp3(state.pos, d.pos, damp(a.mode === 'jet' ? 9 : 12, dt));
      look = lerp3(look, d.look, damp(14, dt));

      // keep the camera above ground and water
      const g = Math.max(terrainHeight(state.pos[0], state.pos[2]), TERRAIN.waterLevel) + 2.5;
      if (state.pos[1] < g) state.pos[1] = g;

      let shakeOff: Vec3 = v3();
      if (shakeAmt > 0) {
        shakeOff = [rand(-1, 1) * shakeAmt, rand(-1, 1) * shakeAmt, rand(-1, 1) * shakeAmt];
        shakeAmt = Math.max(0, shakeAmt - dt * 2.5);
      }

      const fwd = norm(sub(look, add(state.pos, shakeOff)));
      const wantUp = a.mode === 'jet' ? norm(lerp3(WORLD_UP, a.basis.up, 0.22)) : WORLD_UP;
      up = norm(lerp3(up, wantUp, damp(6, dt)));
      const right = norm(cross(up, fwd));
      state.fwd = fwd;
      state.right = right;
      state.up = cross(fwd, right);
      state.pos = add(state.pos, scaleShake(shakeOff, 0.3));

      const wantFov = BASE_FOV + boost * 0.18;
      fov = lerp(fov, wantFov, damp(4, dt));
      state.tanHalfFov = Math.tan(fov / 2);
    },
  };
}

const scaleShake = (v: Vec3, s: number): Vec3 => [v[0] * s, v[1] * s, v[2] * s];

/** World point → normalized screen coords (-1..1, y up) or null if behind. */
export function project(cam: CameraState, aspect: number, p: Vec3): [number, number, number] | null {
  const v = sub(p, cam.pos);
  const z = v[0] * cam.fwd[0] + v[1] * cam.fwd[1] + v[2] * cam.fwd[2];
  if (z <= 0.1) return null;
  const x = (v[0] * cam.right[0] + v[1] * cam.right[1] + v[2] * cam.right[2]) / (z * cam.tanHalfFov * aspect);
  const y = (v[0] * cam.up[0] + v[1] * cam.up[1] + v[2] * cam.up[2]) / (z * cam.tanHalfFov);
  return [x, y, z];
}
