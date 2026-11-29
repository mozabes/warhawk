// CPU twin of the WGSL terrain in shaders/scene.wgsl. The integer hash, noise
// and fbm must stay bit-for-bit equivalent in structure so collision matches
// what's on screen. If you change one, change the other.

export const TERRAIN = {
  scale: 0.0022,
  height: 300,
  offset: 55,
  baseHeight: 30,
  baseInner: 180,
  baseOuter: 420,
  ringStart: 1800,
  ringEnd: 3600,
  ringHeight: 260,
  /** Octaves used for the visible surface position (shader march) and collision. */
  octaves: 5,
  waterLevel: 0,
  combatRadius: 3000,
} as const;

function hash2(x: number, y: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h & 0xffffff) / 16777216;
}

// returns [n, dn/dx, dn/dy], n in [-1, 1]
function noised(x: number, y: number, out: [number, number, number]) {
  const fx = Math.floor(x), fy = Math.floor(y);
  const ix = fx | 0, iy = fy | 0;
  const wx = x - fx, wy = y - fy;
  const ux = wx * wx * wx * (wx * (wx * 6 - 15) + 10);
  const uy = wy * wy * wy * (wy * (wy * 6 - 15) + 10);
  const dux = 30 * wx * wx * (wx * (wx - 2) + 1);
  const duy = 30 * wy * wy * (wy * (wy - 2) + 1);
  const a = hash2(ix, iy);
  const b = hash2(ix + 1, iy);
  const c = hash2(ix, iy + 1);
  const d = hash2(ix + 1, iy + 1);
  const k1 = b - a, k2 = c - a, k4 = a - b - c + d;
  out[0] = -1 + 2 * (a + k1 * ux + k2 * uy + k4 * ux * uy);
  out[1] = 2 * dux * (k1 + k4 * uy);
  out[2] = 2 * duy * (k2 + k4 * ux);
}

const tmp: [number, number, number] = [0, 0, 0];

function terrainRaw(x: number, z: number, octaves: number): number {
  let px = x * TERRAIN.scale, py = z * TERRAIN.scale;
  let a = 0, b = 1, dx = 0, dy = 0;
  for (let i = 0; i < octaves; i++) {
    noised(px, py, tmp);
    dx += tmp[1];
    dy += tmp[2];
    a += (b * tmp[0]) / (1 + dx * dx + dy * dy);
    b *= 0.5;
    const nx = (0.8 * px - 0.6 * py) * 2;
    const ny = (0.6 * px + 0.8 * py) * 2;
    px = nx; py = ny;
  }
  return a;
}

const smoothstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
  return t * t * (3 - 2 * t);
};

export function terrainHeight(x: number, z: number, octaves: number = TERRAIN.octaves): number {
  let h = terrainRaw(x, z, octaves) * TERRAIN.height + TERRAIN.offset;
  const r = Math.hypot(x, z);
  h += smoothstep(TERRAIN.ringStart, TERRAIN.ringEnd, r) * TERRAIN.ringHeight;
  const k = smoothstep(TERRAIN.baseInner, TERRAIN.baseOuter, r);
  return TERRAIN.baseHeight + (h - TERRAIN.baseHeight) * k;
}

/** Height of whatever is solid at (x, z): terrain or the water surface. */
export function groundHeight(x: number, z: number): number {
  return Math.max(terrainHeight(x, z), TERRAIN.waterLevel);
}
