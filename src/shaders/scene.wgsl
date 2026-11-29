// ─────────────────────────────────────────────────────────────────────────────
// Warhawk scene: heightfield terrain + water + sky, SDF aircraft (bounded
// per-entity marches), analytic glows for projectiles / exhaust, volumetric-ish
// explosions. Everything is raymarched or analytic — no meshes.
//
// Terrain functions are mirrored on the CPU in src/terrain.ts. Keep in sync.
// ─────────────────────────────────────────────────────────────────────────────

struct Frame {
  resolution: vec2f,
  time: f32,
  tanHalfFov: f32,
  camPos: vec4f,   // w = craft count
  camRight: vec4f, // w = projectile count
  camUp: vec4f,    // w = explosion count
  camFwd: vec4f,   // w = unused
  sunDir: vec4f,   // w = unused
};

// pos.w = nacelle angle (0 jet, pi/2 hover)   right.w = thrust 0..1.5
// up.w  = hit flash 0..1                       fwd.w   = team (0 player, 1 enemy)
struct Craft {
  pos: vec4f,
  right: vec4f,
  up: vec4f,
  fwd: vec4f,
};

// pos.w = kind (0 player bullet, 1 enemy bullet, 2 player missile,
//               3 enemy missile, 4 flare)       dir.w = streak length
struct Projectile {
  pos: vec4f,
  dir: vec4f,
};

// pos.w = radius   params.x = age 0..1   params.y = seed
struct Explosion {
  pos: vec4f,
  params: vec4f,
};

@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var<storage, read> crafts: array<Craft>;
@group(0) @binding(2) var<storage, read> projs: array<Projectile>;
@group(0) @binding(3) var<storage, read> expls: array<Explosion>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) id: u32) -> VsOut {
  var out: VsOut;
  let x = f32(i32(id & 1u)) * 4.0 - 1.0;
  let y = f32(i32(id >> 1u)) * 4.0 - 1.0;
  out.pos = vec4f(x, y, 0.0, 1.0);
  out.uv = vec2f(x, -y) * 0.5 + 0.5;
  return out;
}

// ─── Constants (mirror src/terrain.ts) ─────────────────────────────────────

const T_SCALE: f32 = 0.0022;
const T_HEIGHT: f32 = 300.0;
const T_OFFSET: f32 = 55.0;
const BASE_H: f32 = 30.0;
const BASE_IN: f32 = 180.0;
const BASE_OUT: f32 = 420.0;
const RING_START: f32 = 1800.0;
const RING_END: f32 = 3600.0;
const RING_H: f32 = 260.0;
const T_OCT: i32 = 5;
const T_MAX_H: f32 = 900.0;
const WATER: f32 = 0.0;

const MAX_T: f32 = 7000.0;
const FOG_DENSITY: f32 = 0.00016;
const CRAFT_R: f32 = 7.0;

// ─── Noise ─────────────────────────────────────────────────────────────────

fn hash2(p: vec2i) -> f32 {
  var h: u32 = u32(p.x) * 374761393u + u32(p.y) * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h & 0xffffffu) / 16777216.0;
}

// value noise with analytic derivatives: (n, dn/dx, dn/dy), n in [-1, 1]
fn noised(x: vec2f) -> vec3f {
  let pf = floor(x);
  let p = vec2i(pf);
  let w = x - pf;
  let u = w * w * w * (w * (w * 6.0 - 15.0) + 10.0);
  let du = 30.0 * w * w * (w * (w - 2.0) + 1.0);
  let a = hash2(p);
  let b = hash2(p + vec2i(1, 0));
  let c = hash2(p + vec2i(0, 1));
  let d = hash2(p + vec2i(1, 1));
  let k1 = b - a;
  let k2 = c - a;
  let k4 = a - b - c + d;
  return vec3f(
    -1.0 + 2.0 * (a + k1 * u.x + k2 * u.y + k4 * u.x * u.y),
    2.0 * du * vec2f(k1 + k4 * u.y, k2 + k4 * u.x)
  );
}

fn terrainRaw(xz: vec2f, oct: i32) -> f32 {
  var p = xz * T_SCALE;
  var a = 0.0;
  var b = 1.0;
  var d = vec2f(0.0);
  for (var i = 0; i < oct; i++) {
    let n = noised(p);
    d += n.yz;
    a += b * n.x / (1.0 + dot(d, d));
    b *= 0.5;
    p = vec2f(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) * 2.0;
  }
  return a;
}

fn terrainH(xz: vec2f, oct: i32) -> f32 {
  var h = terrainRaw(xz, oct) * T_HEIGHT + T_OFFSET;
  let r = length(xz);
  h += smoothstep(RING_START, RING_END, r) * RING_H;
  let k = smoothstep(BASE_IN, BASE_OUT, r);
  return mix(BASE_H, h, k);
}

fn fbm2(p0: vec2f, oct: i32) -> f32 {
  var p = p0;
  var a = 0.0;
  var b = 0.5;
  for (var i = 0; i < oct; i++) {
    a += b * noised(p).x;
    b *= 0.5;
    p = vec2f(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) * 2.03;
  }
  return a;
}

// ─── Sky ───────────────────────────────────────────────────────────────────

fn skyColor(ro: vec3f, rd: vec3f, withClouds: bool) -> vec3f {
  let sun = F.sunDir.xyz;
  let y = max(rd.y, 0.0);
  var col = mix(vec3f(0.66, 0.74, 0.84), vec3f(0.18, 0.36, 0.70), pow(y, 0.45));
  // below horizon: haze
  col = mix(col, vec3f(0.55, 0.62, 0.70), smoothstep(0.0, -0.2, rd.y));
  let s = max(dot(rd, sun), 0.0);
  col += vec3f(1.0, 0.75, 0.45) * pow(s, 6.0) * 0.35;
  col += vec3f(1.0, 0.9, 0.75) * pow(s, 64.0) * 0.6;
  if (withClouds) {
    col += vec3f(1.0, 0.95, 0.85) * smoothstep(0.9993, 0.9997, s) * 30.0;
  }

  if (withClouds && rd.y > 0.01) {
    let tc = (1400.0 - ro.y) / rd.y;
    if (tc > 0.0) {
      let cp = (ro.xz + rd.xz * tc) * 0.00045 + vec2f(F.time * 0.004, F.time * 0.0015);
      let n = fbm2(cp, 5);
      let cov = smoothstep(-0.05, 0.45, n);
      let lit = 0.75 + 0.25 * smoothstep(0.0, 0.5, fbm2(cp + sun.xz * 0.02, 3));
      let cloud = mix(vec3f(0.62, 0.66, 0.74), vec3f(1.0, 0.97, 0.92), lit);
      let fade = exp(-tc * 0.00012);
      col = mix(col, cloud, cov * fade * 0.85);
    }
  }
  return col;
}

fn applyFog(col: vec3f, ro: vec3f, rd: vec3f, t: f32) -> vec3f {
  // height-attenuated exponential fog toward the horizon sky colour
  let hfac = exp(-max(ro.y, 0.0) * 0.0006);
  let amt = 1.0 - exp(-t * FOG_DENSITY * (0.6 + 0.8 * hfac));
  let s = max(dot(rd, F.sunDir.xyz), 0.0);
  let fogCol = mix(vec3f(0.58, 0.66, 0.76), vec3f(1.0, 0.85, 0.65), pow(s, 8.0) * 0.6);
  return mix(col, fogCol, clamp(amt, 0.0, 1.0));
}

// ─── Terrain march / shading ───────────────────────────────────────────────

fn marchTerrain(ro: vec3f, rd: vec3f, tmax: f32) -> f32 {
  var t = 0.5;
  var lastT = t;
  for (var i = 0; i < 220; i++) {
    let p = ro + rd * t;
    if (t > tmax || (p.y > T_MAX_H && rd.y >= 0.0)) {
      return -1.0;
    }
    let d = p.y - terrainH(p.xz, T_OCT);
    if (d < 0.0015 * t) {
      if (d < 0.0 && i > 0) {
        // bisection refine between lastT (above) and t (below)
        var a = lastT;
        var b = t;
        for (var k = 0; k < 5; k++) {
          let m = 0.5 * (a + b);
          let pm = ro + rd * m;
          if (pm.y - terrainH(pm.xz, T_OCT) > 0.0) { a = m; } else { b = m; }
        }
        return 0.5 * (a + b);
      }
      return t;
    }
    lastT = t;
    t += max(d * 0.42, 0.3 + t * 0.0012);
  }
  return -1.0;
}

fn terrainNormal(p: vec3f, t: f32) -> vec3f {
  var oct = 10;
  if (t > 500.0) { oct = 8; }
  if (t > 1800.0) { oct = 6; }
  let e = max(0.08, 0.0012 * t);
  let hx0 = terrainH(p.xz - vec2f(e, 0.0), oct);
  let hx1 = terrainH(p.xz + vec2f(e, 0.0), oct);
  let hz0 = terrainH(p.xz - vec2f(0.0, e), oct);
  let hz1 = terrainH(p.xz + vec2f(0.0, e), oct);
  return normalize(vec3f(hx0 - hx1, 2.0 * e, hz0 - hz1));
}

fn terrainShadow(ro: vec3f, rd: vec3f) -> f32 {
  var res = 1.0;
  var t = 2.0;
  for (var i = 0; i < 40; i++) {
    let p = ro + rd * t;
    if (p.y > T_MAX_H) { break; }
    let h = p.y - terrainH(p.xz, 4);
    res = min(res, 10.0 * h / t);
    if (res < 0.001) { break; }
    t += clamp(h * 0.6, 2.0, 120.0);
  }
  return clamp(res, 0.0, 1.0);
}

// cheap blob shadows from aircraft onto terrain / water
fn craftShadow(p: vec3f) -> f32 {
  var s = 1.0;
  let n = u32(F.camPos.w);
  let sun = F.sunDir.xyz;
  for (var i = 0u; i < n; i++) {
    let c = crafts[i].pos.xyz - p;
    let tc = dot(c, sun);
    if (tc > 0.0) {
      let d2 = dot(c, c) - tc * tc;
      s *= mix(0.35, 1.0, smoothstep(4.0, 30.0, d2));
    }
  }
  return s;
}

fn padMarkings(xz: vec2f) -> f32 {
  let r = length(xz);
  var m = 0.0;
  // ring + inner circle
  m = max(m, 1.0 - smoothstep(0.6, 1.0, abs(r - 55.0)));
  m = max(m, 1.0 - smoothstep(0.4, 0.8, abs(r - 18.0)));
  // "H" glyph
  let q = abs(xz);
  let hBars = step(q.x, 9.0) * step(7.0, q.x) * step(q.y, 10.0);
  let hMid = step(q.x, 8.0) * step(q.y, 1.0);
  m = max(m, max(hBars, hMid));
  // runway-ish dashed lines leading out
  let dash = step(fract(xz.y * 0.05), 0.5) * step(abs(xz.x), 1.0) * step(60.0, abs(xz.y)) * step(abs(xz.y), 160.0);
  m = max(m, dash);
  return m;
}

fn shadeTerrain(p: vec3f, n: vec3f, rd: vec3f, t: f32) -> vec3f {
  let sun = F.sunDir.xyz;
  let r = length(p.xz);
  let var1 = noised(p.xz * 0.013).x;
  let var2 = noised(p.xz * 0.11).x;

  let rock = mix(vec3f(0.30, 0.27, 0.24), vec3f(0.42, 0.37, 0.32), 0.5 + 0.5 * var2);
  let grass = mix(vec3f(0.13, 0.20, 0.06), vec3f(0.30, 0.30, 0.10), 0.5 + 0.5 * var1);
  let sand = vec3f(0.62, 0.56, 0.42);
  let snow = vec3f(0.92, 0.94, 0.98);

  var albedo = rock;
  albedo = mix(albedo, grass, smoothstep(0.72, 0.86, n.y + var2 * 0.04));
  albedo = mix(albedo, sand, smoothstep(7.0, 2.0, p.y) * smoothstep(0.6, 0.8, n.y));
  let snowLine = 330.0 + var1 * 60.0;
  albedo = mix(albedo, snow, smoothstep(snowLine, snowLine + 30.0, p.y) * smoothstep(0.55, 0.75, n.y));

  // the home base: concrete pad with markings on the plateau
  if (r < 200.0) {
    let concrete = vec3f(0.2, 0.2, 0.21) * (0.92 + 0.08 * var2);
    let pad = 1.0 - smoothstep(150.0, 175.0, r);
    albedo = mix(albedo, concrete, pad);
    let mark = padMarkings(p.xz);
    albedo = mix(albedo, vec3f(0.6, 0.5, 0.15), mark * pad);
  }

  let dif = max(dot(n, sun), 0.0);
  var sh = 1.0;
  if (dif > 0.0) {
    sh = terrainShadow(p + n * 0.5, sun) * craftShadow(p);
  }
  let sky = 0.5 + 0.5 * n.y;
  let bounce = max(dot(n, normalize(vec3f(-sun.x, 0.0, -sun.z))), 0.0);

  var light = vec3f(1.0, 0.92, 0.80) * 2.6 * dif * sh;
  light += vec3f(0.36, 0.46, 0.62) * 0.55 * sky;
  light += vec3f(0.30, 0.22, 0.15) * 0.18 * bounce;
  return albedo * light;
}

fn shadeWater(ro: vec3f, rd: vec3f, t: f32) -> vec3f {
  let p = ro + rd * t;
  let sun = F.sunDir.xyz;
  let w1 = noised(p.xz * 0.06 + vec2f(F.time * 0.25, F.time * 0.15)).yz;
  let w2 = noised(p.xz * 0.19 - vec2f(F.time * 0.35, -F.time * 0.2)).yz;
  let fade = exp(-t * 0.0012);
  let wv = (w1 + w2 * 0.5) * 0.12 * fade;
  let n = normalize(vec3f(-wv.x, 1.0, -wv.y));

  let depth = max(WATER - terrainH(p.xz, 4), 0.0);
  let shallow = vec3f(0.10, 0.28, 0.27);
  let deep = vec3f(0.015, 0.06, 0.10);
  var base = mix(shallow, deep, 1.0 - exp(-depth * 0.06));

  let sh = terrainShadow(p + vec3f(0.0, 0.5, 0.0), sun) * craftShadow(p);
  base *= 0.35 + 0.65 * sh;

  let refl = reflect(rd, n);
  let fres = 0.02 + 0.98 * pow(1.0 - max(dot(-rd, n), 0.0), 5.0);
  var col = mix(base, skyColor(p, refl, false), fres);
  let h = normalize(sun - rd);
  col += vec3f(1.0, 0.9, 0.7) * pow(max(dot(n, h), 0.0), 400.0) * 6.0 * sh;

  // shoreline foam
  let foam = smoothstep(2.0, 0.0, depth) * (0.6 + 0.4 * noised(p.xz * 0.4 + F.time).x);
  col = mix(col, vec3f(0.8, 0.85, 0.85), clamp(foam, 0.0, 1.0) * 0.6);
  return col;
}

// ─── Aircraft SDF ──────────────────────────────────────────────────────────

fn sdEllipsoid(p: vec3f, r: vec3f) -> f32 {
  let k0 = length(p / r);
  let k1 = length(p / (r * r));
  return k0 * (k0 - 1.0) / k1;
}

fn sdBox(p: vec3f, b: vec3f) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0);
}

fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

// nacelle axis in craft-local space: forward in jet mode, straight up in hover
// (so the exhaust end points down)
fn nacelleAxis(a: f32) -> vec3f {
  return vec3f(0.0, sin(a), cos(a));
}

// materials: 1 hull, 2 canopy, 3 engine metal, 4 team accent
fn craftSDF(q: vec3f, nac: f32) -> vec2f {
  let m = vec3f(abs(q.x), q.y, q.z);

  // fuselage: long body with a blended dorsal spine and a pointed nose
  var d = sdEllipsoid(q - vec3f(0.0, 0.0, 0.2), vec3f(0.85, 0.72, 5.2));
  let spine = sdEllipsoid(q - vec3f(0.0, 0.35, -1.2), vec3f(0.6, 0.55, 3.2));
  d = smin(d, spine, 0.4);
  var mat = 1.0;

  // swept, tapered main wing
  var w = m - vec3f(2.4, -0.1, -0.7);
  w.z += w.x * 0.5;
  let chord = 1.25 - 0.35 * clamp(w.x / 2.3, -1.0, 1.0);
  let wing = sdBox(w, vec3f(2.3, 0.07, chord)) * 0.7 - 0.03;
  if (wing < d && m.x > 3.6) { mat = 4.0; }
  d = smin(d, wing, 0.25);

  // tail: canted twin fins + stabilisers
  var f = m - vec3f(0.55, 0.9, -4.0);
  let ca = 0.94; // cos 20°
  let sa = 0.34;
  f = vec3f(ca * f.x - sa * f.y, sa * f.x + ca * f.y, f.z);
  f.z += f.y * 0.6;
  let fin = sdBox(f, vec3f(0.05, 0.8, 0.65)) * 0.7 - 0.02;
  if (fin < d) { d = fin; mat = 4.0; }

  var s = m - vec3f(1.3, 0.05, -4.2);
  s.z += s.x * 0.45;
  let stab = sdBox(s, vec3f(1.0, 0.05, 0.5)) * 0.75 - 0.02;
  if (stab < d) { d = stab; mat = 1.0; }

  // canopy
  let can = sdEllipsoid(q - vec3f(0.0, 0.55, 1.8), vec3f(0.46, 0.42, 1.3));
  if (can < d) { d = can; mat = 2.0; }

  // tilting VTOL nacelles at the wing tips
  let pn = m - vec3f(4.4, 0.0, -0.6);
  let ax = nacelleAxis(nac);
  let s1 = clamp(dot(pn, ax), -1.6, 1.6);
  let nacD = length(pn - ax * s1) - 0.52;
  if (nacD < d) { d = nacD; mat = 3.0; }

  return vec2f(d, mat);
}

struct CraftHit {
  t: f32,
  idx: u32,
  mat: f32,
  nLocal: vec3f,
};

fn toLocal(v: vec3f, c: Craft) -> vec3f {
  return vec3f(dot(v, c.right.xyz), dot(v, c.up.xyz), dot(v, c.fwd.xyz));
}

fn craftNormal(q: vec3f, nac: f32) -> vec3f {
  let e = vec2f(0.004, -0.004);
  return normalize(
    e.xyy * craftSDF(q + e.xyy, nac).x +
    e.yyx * craftSDF(q + e.yyx, nac).x +
    e.yxy * craftSDF(q + e.yxy, nac).x +
    e.xxx * craftSDF(q + e.xxx, nac).x
  );
}

fn traceCrafts(ro: vec3f, rd: vec3f, tmax: f32) -> CraftHit {
  var hit: CraftHit;
  hit.t = tmax;
  hit.idx = 0xffffffffu;
  hit.mat = 0.0;
  hit.nLocal = vec3f(0.0, 1.0, 0.0);

  let n = u32(F.camPos.w);
  for (var i = 0u; i < n; i++) {
    let c = crafts[i];
    let oc = ro - c.pos.xyz;
    let b = dot(oc, rd);
    let cc = dot(oc, oc) - CRAFT_R * CRAFT_R;
    let h = b * b - cc;
    if (h < 0.0) { continue; }
    let sq = sqrt(h);
    let t0 = max(-b - sq, 0.0);
    let t1 = -b + sq;
    if (t0 > hit.t || t1 < 0.0) { continue; }

    let rol = toLocal(oc, c);
    let rdl = toLocal(rd, c);
    var t = t0;
    let tEnd = min(t1, hit.t);
    let eps = max(0.003, t0 * 0.0008);
    for (var k = 0; k < 64; k++) {
      if (t > tEnd) { break; }
      let q = rol + rdl * t;
      let r = craftSDF(q, c.pos.w);
      if (r.x < eps) {
        hit.t = t;
        hit.idx = i;
        hit.mat = r.y;
        hit.nLocal = craftNormal(q, c.pos.w);
        break;
      }
      t += r.x;
    }
  }
  return hit;
}

fn teamColor(team: f32) -> vec3f {
  return select(vec3f(0.15, 0.42, 0.95), vec3f(0.90, 0.14, 0.08), team > 0.5);
}

fn shadeCraft(p: vec3f, rd: vec3f, hit: CraftHit) -> vec3f {
  let c = crafts[hit.idx];
  let nl = hit.nLocal;
  let n = normalize(c.right.xyz * nl.x + c.up.xyz * nl.y + c.fwd.xyz * nl.z);
  let sun = F.sunDir.xyz;
  let team = c.fwd.w;

  var albedo = select(vec3f(0.38, 0.40, 0.43), vec3f(0.32, 0.30, 0.28), team > 0.5);
  var spec = 0.25;
  var gloss = 32.0;
  if (hit.mat > 1.5 && hit.mat < 2.5) { albedo = vec3f(0.02, 0.03, 0.05); spec = 1.0; gloss = 128.0; }
  if (hit.mat > 2.5 && hit.mat < 3.5) { albedo = vec3f(0.12, 0.12, 0.13); spec = 0.5; gloss = 64.0; }
  if (hit.mat > 3.5) { albedo = teamColor(team); }

  let dif = max(dot(n, sun), 0.0);
  var sh = 1.0;
  if (dif > 0.0) { sh = terrainShadow(p + n * 0.3, sun); }
  let h = normalize(sun - rd);
  let sp = pow(max(dot(n, h), 0.0), gloss) * spec;
  let fres = pow(1.0 - max(dot(n, -rd), 0.0), 4.0);

  var col = albedo * (vec3f(1.0, 0.92, 0.8) * 2.4 * dif * sh + vec3f(0.36, 0.46, 0.62) * (0.45 + 0.25 * n.y));
  col += vec3f(1.0, 0.95, 0.85) * sp * 3.0 * sh;
  col += skyColor(p, reflect(rd, n), false) * fres * 0.35;
  col = mix(col, vec3f(4.0, 3.6, 3.0), c.up.w);
  return col;
}

// ─── Analytic effects ──────────────────────────────────────────────────────

fn pixelAngle() -> f32 {
  return 2.0 * F.tanHalfFov / F.resolution.y;
}

// glow from a point light along the view ray, occluded by sceneT
fn pointGlow(ro: vec3f, rd: vec3f, c: vec3f, sceneT: f32, radius: f32) -> f32 {
  let oc = c - ro;
  let tc = dot(oc, rd);
  if (tc < 0.0 || tc > sceneT) { return 0.0; }
  let d2 = max(dot(oc, oc) - tc * tc, 0.0);
  let r = max(radius, tc * pixelAngle() * 1.2);
  let rr = r * r;
  let k = radius * radius / rr; // energy conservation when pixel-limited
  return (exp(-d2 / rr) + 0.08 * rr / (d2 + rr)) * k * exp(-tc * FOG_DENSITY);
}

// glow from a segment [a, b]; returns (intensity, s along segment 0=a..1=b)
fn segGlow(ro: vec3f, rd: vec3f, a: vec3f, b: vec3f, sceneT: f32, radius: f32) -> vec2f {
  let ba = b - a;
  let oa = ro - a;
  let baba = dot(ba, ba);
  let bard = dot(ba, rd);
  let baoa = dot(ba, oa);
  let rdoa = dot(rd, oa);
  let den = baba - bard * bard;
  var s = 0.0;
  if (den > 1e-6) { s = clamp((baoa - bard * rdoa) / den, 0.0, 1.0); }
  let t = bard * s - rdoa;
  if (t < 0.0 || t > sceneT) { return vec2f(0.0); }
  let dv = oa + rd * t - ba * s;
  let d2 = dot(dv, dv);
  let r = max(radius, t * pixelAngle() * 1.0);
  let rr = r * r;
  let k = radius / r;
  return vec2f((exp(-d2 / rr) + 0.05 * rr / (d2 + rr)) * k * exp(-t * FOG_DENSITY), s);
}

fn addEffects(col0: vec3f, ro: vec3f, rd: vec3f, sceneT: f32) -> vec3f {
  var col = col0;

  // explosions (fireball + smoke), drawn before glows so tracers sit on top
  let ne = u32(F.camUp.w);
  for (var i = 0u; i < ne; i++) {
    let e = expls[i];
    let R = e.pos.w;
    let age = e.params.x;
    let oc = ro - e.pos.xyz;
    let b = dot(oc, rd);
    let cc = dot(oc, oc) - R * R;
    let h = b * b - cc;
    if (h <= 0.0) { continue; }
    let sq = sqrt(h);
    let t0 = max(-b - sq, 0.0);
    let t1 = min(-b + sq, sceneT);
    if (t1 <= t0) { continue; }
    let chord = (t1 - t0) / (2.0 * R);
    let closest = sqrt(max(dot(oc, oc) - b * b, 0.0)) / R;
    let pe = ro + rd * t0;
    let nz = noised((pe.xz + pe.y) * (3.0 / R) + vec2f(e.params.y * 17.0, F.time * 2.0)).x;
    let core = pow(clamp(1.0 - closest + nz * 0.25, 0.0, 1.0), 1.5) * chord;
    let fog = exp(-t0 * FOG_DENSITY);
    let smoke = clamp(core * 1.6, 0.0, 1.0) * smoothstep(0.15, 0.6, age) * (1.0 - age);
    col = mix(col, vec3f(0.06, 0.055, 0.05), smoke * 0.85 * fog);
    let fireT = 1.0 - smoothstep(0.0, 0.7, age);
    let fire = mix(vec3f(8.0, 5.0, 2.5), vec3f(3.0, 0.8, 0.12), smoothstep(0.0, 0.35, age));
    col += fire * core * fireT * fog;
  }

  // projectiles
  let np = u32(F.camRight.w);
  for (var i = 0u; i < np; i++) {
    let pr = projs[i];
    let kind = pr.pos.w;
    let head = pr.pos.xyz;
    if (kind > 3.5) {
      // flare: hot white point, flickering
      let fl = 0.8 + 0.2 * sin(F.time * 60.0 + f32(i));
      col += vec3f(6.0, 5.0, 3.5) * pointGlow(ro, rd, head, sceneT, 1.2) * fl;
      continue;
    }
    let tail = head - pr.dir.xyz * pr.dir.w;
    var radius = 0.25;
    var c = vec3f(5.0, 3.2, 0.9);
    if (kind > 0.5 && kind < 1.5) { c = vec3f(6.0, 0.9, 0.6); }
    if (kind > 1.5) { radius = 0.55; c = vec3f(5.0, 5.0, 5.5); }
    let g = segGlow(ro, rd, tail, head, sceneT, radius);
    // brighter at the head
    col += c * g.x * (0.25 + 0.75 * g.y);
    if (kind > 1.5) {
      col += vec3f(6.0, 3.5, 1.5) * pointGlow(ro, rd, tail, sceneT, 1.0);
    }
  }

  // exhaust + far-distance markers on crafts
  let nc = u32(F.camPos.w);
  for (var i = 0u; i < nc; i++) {
    let cr = crafts[i];
    let thrust = cr.right.w;
    let ax = nacelleAxis(cr.pos.w);
    for (var sgn = -1.0; sgn < 1.5; sgn += 2.0) {
      let localEx = vec3f(4.4 * sgn, 0.0, -0.6) - ax * 1.9;
      let wp = cr.pos.xyz + cr.right.xyz * localEx.x + cr.up.xyz * localEx.y + cr.fwd.xyz * localEx.z;
      let hot = select(vec3f(1.2, 2.2, 5.0), vec3f(5.0, 2.0, 0.8), cr.fwd.w > 0.5);
      col += hot * pointGlow(ro, rd, wp, sceneT + 3.0, 0.25 + 0.25 * thrust) * thrust * 0.6;
    }
  }
  return col;
}

// ─── Fragment ──────────────────────────────────────────────────────────────

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let aspect = F.resolution.x / F.resolution.y;
  let sx = (uv.x * 2.0 - 1.0) * F.tanHalfFov * aspect;
  let sy = (1.0 - uv.y * 2.0) * F.tanHalfFov;
  let ro = F.camPos.xyz;
  let rd = normalize(F.camFwd.xyz + F.camRight.xyz * sx + F.camUp.xyz * sy);

  // water plane bounds the terrain march
  var tWater = MAX_T;
  if (rd.y < 0.0 && ro.y > WATER) { tWater = (WATER - ro.y) / rd.y; }

  let tTerrain = marchTerrain(ro, rd, min(tWater, MAX_T));
  var sceneT = MAX_T;
  var surf = 0; // 0 sky, 1 terrain, 2 water, 3 craft
  if (tTerrain > 0.0) { sceneT = tTerrain; surf = 1; }
  else if (tWater < MAX_T) { sceneT = tWater; surf = 2; }

  let ch = traceCrafts(ro, rd, sceneT);
  if (ch.idx != 0xffffffffu) { sceneT = ch.t; surf = 3; }

  var col: vec3f;
  if (surf == 0) {
    col = skyColor(ro, rd, true);
  } else {
    let p = ro + rd * sceneT;
    if (surf == 1) {
      col = shadeTerrain(p, terrainNormal(p, sceneT), rd, sceneT);
    } else if (surf == 2) {
      col = shadeWater(ro, rd, sceneT);
    } else {
      col = shadeCraft(p, rd, ch);
    }
    col = applyFog(col, ro, rd, sceneT);
  }

  col = addEffects(col, ro, rd, sceneT);
  return vec4f(col, 1.0);
}
