import { createEventBus, createLoop, initWebGPU } from 'ygg-engine';
import {
  type Aircraft, FLIGHT, aimDir, createAircraft, emptyInput, setMode, startBarrelRoll, stepFlight,
} from './aircraft.js';
import { type Pilot, createPilot, updatePilot } from './ai.js';
import { createChaseCamera } from './camera.js';
import { Combat, type CombatEvents, ProjKind, WEAPONS, findLockCandidate } from './combat.js';
import { type HudState, drawHud } from './hud.js';
import { type Device, createInput } from './input.js';
import {
  type Vec3, clamp, damp, dirFromAngles, dist, dot, madd, norm, rand, sub, wrapAngle,
} from './math.js';
import { createMenu } from './menu.js';
import { createRenderer, pushCraft, pushExplosion, pushProjectile } from './renderer.js';
import { loadSettings } from './settings.js';
import { TERRAIN, terrainHeight } from './terrain.js';

const canvas = document.getElementById('canvas') as HTMLCanvasElement;
const hudCanvas = document.getElementById('hud') as HTMLCanvasElement;
const overlay = document.getElementById('overlay') as HTMLDivElement;
const hud = hudCanvas.getContext('2d')!;

const MAX_DPR = 1.5;
function resize() {
  const dpr = Math.min(devicePixelRatio, MAX_DPR);
  const w = Math.floor(canvas.clientWidth * dpr), h = Math.floor(canvas.clientHeight * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h;
    hudCanvas.width = w; hudCanvas.height = h;
  }
}
resize();
window.addEventListener('resize', resize);

/** Aim-assist strength per setting level. */
const ASSIST = [0, 0.6, 1] as const;
const MOUSE_RAD_PER_PX = 0.0022;

async function main() {
  const settings = loadSettings();
  const events = createEventBus();
  const input = createInput(canvas);
  input.vibration = settings.vibration;

  // ─── Menu (built before GPU init so errors have somewhere to go) ──────────
  let paused = true;
  let started = false;
  const hooks = {
    resume: (_byMouse: boolean) => {},
    restart: () => {},
    settingsChanged: () => { input.vibration = settings.vibration; },
  };
  const menu = createMenu(overlay, settings, {
    resume: (m) => hooks.resume(m),
    restart: () => hooks.restart(),
    settingsChanged: () => hooks.settingsChanged(),
  });
  const fail = (err: unknown) => { console.error(err); menu.error(String((err as Error)?.message ?? err)); };

  let gpu;
  try { gpu = await initWebGPU(canvas); } catch (e) { fail(e); return; }
  gpu.device.lost.then((info) => fail(new Error(`GPU device lost (${info.reason}): ${info.message}`)));
  gpu.device.addEventListener('uncapturederror', (e) => console.error('[warhawk] GPU error:', (e as GPUUncapturedErrorEvent).error.message));
  let renderer;
  try { renderer = await createRenderer(gpu); } catch (e) { fail(e); return; }
  const loop = createLoop();
  const camera = createChaseCamera();
  const combat = new Combat(events);

  const SUN: Vec3 = norm([0.55, 0.42, 0.35]);
  const SPAWN: Vec3 = [0, TERRAIN.baseHeight + 1.6, -40];

  // ─── World state ───────────────────────────────────────────────────────
  let player = createAircraft(0, SPAWN, 0, 'hover');
  let pilots: Pilot[] = [];
  let wave = 0;
  let waveTimer = 3;
  let score = 0;
  let deaths = 0;
  let respawnIn = 0;
  let lockTarget: Aircraft | null = null;
  let lockTimer = 0;
  let damageFlash = 0;
  let boostLatched = false;
  let playTime = 0;
  let missileWarnPulse = 0;
  const stick: [number, number] = [0, 0];
  const messages: HudState['messages'] = [];
  let fps = 60;
  let frameAvg = 1 / 60;
  const headless = navigator.webdriver;
  let lastElapsed = 0;
  const qs = new URLSearchParams(location.search);
  let autoScale = !qs.has('scale');
  if (qs.has('scale')) renderer.renderScale = clamp(Number(qs.get('scale')) || 0.5, 0.05, 1);
  let scaleTimer = 0;

  const say = (text: string, color = 'rgba(150,230,255,0.95)', ttl = 2.5) => {
    messages.push({ text, ttl, color });
    if (messages.length > 4) messages.shift();
  };
  const isPlayer = (a: Aircraft) => a === player;

  camera.snap(player);

  // ─── Pause / resume ──────────────────────────────────────────────────────
  const requestLock = () => {
    try {
      const r = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      r?.catch?.(() => {});
    } catch { /* not allowed without a gesture; user can click the canvas */ }
  };
  const pause = () => {
    if (paused) return;
    paused = true;
    document.body.classList.remove('playing');
    if (input.locked) document.exitPointerLock();
    menu.show('pause');
  };
  hooks.resume = (byMouse) => {
    paused = false;
    if (!started) { started = true; }
    menu.hide();
    document.body.classList.add('playing');
    // pointer lock needs a user gesture: a mouse click on the menu counts,
    // a gamepad button doesn't (and isn't needed).
    if (byMouse) requestLock();
    else if (input.device === 'mouse') say('CLICK TO CAPTURE MOUSE', 'rgba(150,230,255,0.95)', 3);
  };
  hooks.restart = () => {
    wave = 0; waveTimer = 3; score = 0; deaths = 0;
    pilots = [];
    combat.projectiles = [];
    combat.explosions = [];
    messages.length = 0;
    respawn();
    hooks.resume(false);
  };

  canvas.addEventListener('click', () => { if (!paused && !input.locked) requestLock(); });
  document.addEventListener('pointerlockchange', () => {
    // Esc releases the lock (browser-owned) → open the pause menu
    if (!input.locked && !paused) pause();
  });
  window.addEventListener('keydown', (e) => { if (e.code === 'Escape' && !paused && !input.locked) pause(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });

  input.onDeviceChange((d: Device) => menu.setDevice(d));
  input.onGamepad((connected, name) => {
    menu.setGamepadStatus(connected ? name : null);
    if (connected) {
      say('CONTROLLER CONNECTED', 'rgba(140,255,170,0.95)');
      input.rumble(0.3, 0.3, 150);
    } else {
      say('CONTROLLER DISCONNECTED', 'rgba(255,190,80,0.95)');
      pause();
    }
  });
  // a pad that was connected before page load only shows up after a button press
  for (const g of navigator.getGamepads?.() ?? []) if (g?.connected) menu.setGamepadStatus(g.id);

  input.onKey('BracketLeft', () => { autoScale = false; renderer.renderScale = clamp(renderer.renderScale - 0.1, 0.25, 1); });
  input.onKey('BracketRight', () => { autoScale = false; renderer.renderScale = clamp(renderer.renderScale + 0.1, 0.25, 1); });
  input.onKey('Backslash', () => { autoScale = true; });

  // ─── Discrete events (bus) ─────────────────────────────────────────────
  events.on<CombatEvents['kill']>('combat:kill', ({ victim, killer }) => {
    if (isPlayer(victim)) {
      deaths++;
      respawnIn = 3.5;
      camera.shake(1.5);
      input.rumble(1, 1, 600);
      say('YOU WERE SHOT DOWN', 'rgba(255,90,70,0.95)');
    } else if (killer && isPlayer(killer)) {
      score++;
      input.rumble(0.45, 0.6, 220);
      say('HOSTILE DESTROYED  +1', 'rgba(255,200,90,0.95)');
    }
  });
  events.on<CombatEvents['hit']>('combat:hit', ({ victim, damage, byPlayer }) => {
    if (isPlayer(victim)) {
      damageFlash = Math.min(1, damageFlash + damage / 25);
      camera.shake(damage / 30);
      input.rumble(clamp(0.25 + damage / 25, 0, 1), 0.5, damage > 20 ? 350 : 120);
    } else if (byPlayer) {
      input.rumble(0, 0.25, 40); // hit confirmation
    }
  });
  events.on<CombatEvents['missileLaunched']>('missile:launched', ({ by, target }) => {
    if (target && isPlayer(target)) say('MISSILE LAUNCH DETECTED', 'rgba(255,90,70,0.95)', 2);
    if (isPlayer(by)) input.rumble(0.35, 0.25, 140);
  });
  events.on<{ mode: string }>('mode:changed', ({ mode }) => {
    say(mode === 'jet' ? 'JET MODE' : 'VTOL HOVER MODE', 'rgba(150,230,255,0.95)', 1.5);
    input.rumble(0.25, 0.1, 160);
  });

  function spawnWave() {
    wave++;
    const n = Math.min(2 + wave, 10);
    const skill = clamp(0.25 + wave * 0.1, 0, 1);
    pilots = [];
    const a0 = Math.random() * Math.PI * 2;
    for (let i = 0; i < n; i++) {
      const a = a0 + (i / n) * 1.2;
      const r = 2200 + rand(-200, 200);
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const y = Math.max(terrainHeight(x, z), 0) + rand(180, 320);
      const e = createAircraft(1, [x, y, z], Math.atan2(-x, -z), 'jet');
      pilots.push(createPilot(e, skill));
    }
    say(`WAVE ${wave} — ${n} HOSTILES INBOUND`, 'rgba(255,200,90,0.95)', 3.5);
  }

  function respawn() {
    player = createAircraft(0, SPAWN, rand(-Math.PI, Math.PI), 'hover');
    player.invuln = 3;
    lockTarget = null;
    lockTimer = 0;
    boostLatched = false;
    camera.snap(player);
    say('REARMED AT BASE', 'rgba(150,230,255,0.95)');
  }

  /** Hostile whose gun-lead point is closest to the aim line, within `cone` rad. */
  function assistTarget(cone: number, range: number) {
    const dir = aimDir(player);
    let best: { craft: Aircraft; angle: number; lead: Vec3 } | null = null;
    for (const p of pilots) {
      const c = p.craft;
      if (!c.alive) continue;
      const d = dist(c.pos, player.pos);
      if (d > range || d < 15) continue;
      const lead = madd(c.pos, sub(c.vel, player.vel), d / (WEAPONS.gunSpeed + 1));
      const to = norm(sub(lead, player.pos));
      const angle = Math.acos(clamp(dot(dir, to), -1, 1));
      if (angle < cone && (!best || angle < best.angle)) best = { craft: c, angle, lead };
    }
    return best;
  }

  // ─── Tick ──────────────────────────────────────────────────────────────
  loop.tick.add((rawDt, elapsed) => {
    resize();
    frameAvg = frameAvg * 0.95 + rawDt * 0.05;
    fps = 1 / frameAvg;

    // dynamic resolution
    scaleTimer += rawDt;
    if (autoScale && scaleTimer > 0.5) {
      scaleTimer = 0;
      if (frameAvg > 1 / 50) renderer.renderScale = clamp(renderer.renderScale * 0.9, 0.3, 1);
      else if (frameAvg < 1 / 58) renderer.renderScale = clamp(renderer.renderScale * 1.04, 0.3, 0.85);
    }

    input.update(rawDt);
    // a menu frame never also drives the game (Start/A would leak through)
    const menuWasOpen = menu.open;
    if (menu.open) {
      menu.handle(input.menu());
    }
    const ctl = input.poll();
    if (!paused && !menuWasOpen && ctl.pause) pause();
    const dt = paused || menuWasOpen ? 0 : rawDt;
    const pad = input.device === 'gamepad';
    const assist = pad ? ASSIST[settings.aimAssist] : 0;
    let boostActive = false;

    if (!paused && !menuWasOpen) {
      playTime += dt;
      // ── waves ──
      const alive = pilots.filter((p) => p.craft.alive).length;
      if (alive === 0) {
        waveTimer -= dt;
        if (waveTimer <= 0) { spawnWave(); waveTimer = 5; }
      }

      // ── player controls ──
      if (player.alive) {
        if (ctl.toggleMode) {
          setMode(player, player.mode === 'jet' ? 'hover' : 'jet');
          boostLatched = false;
          events.emit('mode:changed', { mode: player.mode });
        }
        const fi = emptyInput();
        const target = assistTarget(0.14 + 0.08 * assist, 1100);
        // reticle friction: slow the look/turn when a target is under the reticle
        const friction = target && assist > 0 ? 1 - 0.45 * assist * (1 - target.angle / (0.14 + 0.08 * assist)) : 1;

        if (player.mode === 'jet') {
          // mouse = virtual stick that slowly recenters
          stick[0] = clamp(stick[0] + ctl.mouseDX * MOUSE_RAD_PER_PX, -1, 1);
          stick[1] = clamp(stick[1] - ctl.mouseDY * MOUSE_RAD_PER_PX, -1, 1);
          const rc = damp(1.2, dt);
          stick[0] -= stick[0] * rc;
          stick[1] -= stick[1] * rc;
          const fs = settings.flightSensitivity;
          const inv = settings.invertFlight ? -1 : 1;
          fi.turn = clamp(stick[0] + ctl.moveX * fs * friction, -1, 1);
          fi.pitch = clamp(stick[1] + ctl.moveY * inv * fs * friction, -1, 1);
          fi.rudder = clamp(ctl.keyStrafe + ctl.lookX, -1, 1);
          fi.forward = clamp(ctl.keyForward + ctl.lookY, -1, 1);
          if (settings.toggleBoost) {
            if (ctl.boostPressed) boostLatched = !boostLatched;
            if (player.boostFuel <= 0.02) boostLatched = false;
            fi.boost = boostLatched;
          } else fi.boost = ctl.boost;
          fi.brake = ctl.brake;
          if (ctl.rollLeft) startBarrelRoll(player, -1);
          if (ctl.rollRight) startBarrelRoll(player, 1);
          // gentle nose magnetism toward the target's lead point
          if (target && assist > 0) {
            const want = norm(sub(target.lead, player.pos));
            const wh = Math.atan2(want[0], want[2]);
            const wp = Math.asin(clamp(want[1], -1, 1));
            const k = damp(0.9 * assist, dt) * (1 - target.angle / 0.3);
            player.heading += wrapAngle(wh - player.heading) * Math.max(0, k);
            player.pitch += (wp - player.pitch) * Math.max(0, k);
          }
        } else {
          stick[0] = 0; stick[1] = 0;
          const ls = settings.lookSensitivity;
          const inv = settings.invertLook ? -1 : 1;
          // mouse deltas are angles; stick values are rates (rad/s)
          const mouseYaw = dt > 0 ? (ctl.mouseDX * MOUSE_RAD_PER_PX) / dt : 0;
          const mousePitch = dt > 0 ? (-ctl.mouseDY * MOUSE_RAD_PER_PX) / dt : 0;
          fi.yawRate = mouseYaw + ctl.lookX * 2.4 * ls * friction;
          fi.pitchRate = mousePitch + ctl.lookY * 1.7 * ls * inv * friction;
          fi.forward = clamp(ctl.keyForward + ctl.moveY, -1, 1);
          fi.strafe = clamp(ctl.keyStrafe + ctl.moveX, -1, 1);
          fi.lift = ctl.lift;
          // magnetism: drag the reticle along with a moving target
          if (target && assist > 0) {
            const want = norm(sub(target.lead, player.pos));
            const k = damp(2.2 * assist, dt) * (1 - target.angle / 0.22);
            player.heading += wrapAngle(Math.atan2(want[0], want[2]) - player.heading) * Math.max(0, k);
            player.pitch += (Math.asin(clamp(want[1], -1, 1)) - player.pitch) * Math.max(0, k);
          }
        }
        boostActive = player.mode === 'jet' && fi.boost && player.boostFuel > 0.02;

        const res = stepFlight(player, fi, dt);
        if (res.crashed) combat.kill(player, null);

        // boundary
        const r = Math.hypot(player.pos[0], player.pos[2]);
        if (r > TERRAIN.combatRadius + 500) combat.damage(player, 12 * dt, null);

        // ── weapons ──
        player.gunCooldown -= dt;
        player.missileCooldown -= dt;
        player.flareCooldown -= dt;
        if (player.flareCooldown <= 0 && player.flares < 3) { player.flares++; player.flareCooldown = WEAPONS.flareReload; }
        const autoFire = settings.autoFire && target !== null && target.angle < 0.06 && dist(target.craft.pos, player.pos) < 800;
        if ((ctl.fire || autoFire) && player.gunCooldown <= 0) {
          // aim assist bends the rounds toward the lead point when close to on-target
          let dir: Vec3 | undefined;
          const bendCone = 0.025 + 0.05 * assist;
          if (target && target.angle < bendCone && (assist > 0 || autoFire)) dir = norm(sub(target.lead, player.pos));
          combat.fireGuns(player, false, dir);
          player.gunCooldown = 1 / WEAPONS.gunRate;
          input.rumble(0, 0.12, 50);
        }
        const cand = findLockCandidate(player, pilots.map((p) => p.craft), WEAPONS.lockCone * (1 + 0.5 * assist));
        if (cand && cand === lockTarget) {
          const before = lockTimer;
          lockTimer += dt;
          if (before < WEAPONS.lockTime && lockTimer >= WEAPONS.lockTime) input.rumble(0.2, 0.3, 90);
        } else { lockTarget = cand; lockTimer = 0; }
        if (ctl.missile && player.missileCooldown <= 0) {
          const locked = lockTarget && lockTimer >= WEAPONS.lockTime ? lockTarget : null;
          combat.fireMissile(player, locked, false);
          player.missileCooldown = WEAPONS.missileReload * 0.5;
          player.missiles++;
        }
        if (ctl.flares && player.flares > 0) {
          combat.dropFlares(player);
          player.flares--;
          if (player.flareCooldown <= 0) player.flareCooldown = WEAPONS.flareReload;
          input.rumble(0.15, 0.3, 120);
        }
        if (boostActive) input.rumble(0.05, 0.15, 60);
      } else {
        respawnIn -= dt;
        if (respawnIn <= 0) respawn();
      }

      // ── AI ──
      for (const p of pilots) {
        if (!p.craft.alive) continue;
        const fi = updatePilot(p, player, combat, dt);
        const res = stepFlight(p.craft, fi, dt);
        if (res.crashed) combat.kill(p.craft, null);
      }

      // ── projectiles / explosions ──
      combat.update(dt, [player, ...pilots.map((p) => p.craft)]);

      for (const m of messages) m.ttl -= dt;
      while (messages.length && messages[0].ttl <= 0) messages.shift();
      damageFlash = Math.max(0, damageFlash - dt * 1.5);
    }

    const incoming = combat.projectiles.some((m) => m.kind === ProjKind.EnemyMissile && m.target === player);
    if (incoming && !paused) {
      missileWarnPulse -= dt;
      if (missileWarnPulse <= 0) { missileWarnPulse = 0.45; input.rumble(0.2, 0, 80); }
    }

    if (player.alive) camera.update(player, Math.max(dt, paused ? 0 : 1e-4), boostActive ? 1 : 0);
    else camera.update({ ...player, vel: [0, 0, 0] }, dt, 0);

    // ─── Pack scene ──────────────────────────────────────────────────────
    const s = renderer.scene;
    s.craftCount = 0; s.projectileCount = 0; s.explosionCount = 0;
    const packCraft = (a: Aircraft) => {
      const b = a.basis;
      pushCraft(s, a.pos, b.right, b.up, b.fwd, a.nacelle * Math.PI * 0.5, a.thrust,
        Math.max(a.hitFlash * 0.6, a.invuln > 0 ? (Math.sin(elapsed * 20) > 0 ? 0.25 : 0) : 0), a.team);
    };
    if (player.alive) packCraft(player);
    for (const p of pilots) if (p.craft.alive) packCraft(p.craft);
    for (const pr of combat.projectiles) {
      const speed = Math.hypot(pr.vel[0], pr.vel[1], pr.vel[2]);
      const dir = speed > 0 ? ([pr.vel[0] / speed, pr.vel[1] / speed, pr.vel[2] / speed] as Vec3) : [0, 1, 0] as Vec3;
      const isMissile = pr.kind === ProjKind.PlayerMissile || pr.kind === ProjKind.EnemyMissile;
      const length = pr.kind === ProjKind.Flare ? 0 : isMissile ? 2.5 : Math.min(18, speed * 0.025);
      pushProjectile(s, pr.pos, dir, length, pr.kind);
    }
    for (const e of combat.explosions) {
      const grow = 0.35 + 0.65 * Math.sqrt(Math.min(e.age * 3, 1));
      pushExplosion(s, e.pos, e.radius * grow, e.age, e.seed);
    }

    lastElapsed = elapsed;
    // headless (puppeteer) can't present to the canvas; frames are pulled via __warhawk.capture()
    if (!headless) renderer.render(elapsed, camera.state, SUN, { damage: damageFlash, boost: boostActive ? 1 : 0 });

    // ─── HUD ─────────────────────────────────────────────────────────────
    let hint = '';
    if (started && playTime < 40 && player.alive) {
      hint = pad
        ? (player.mode === 'hover'
          ? 'Ⓨ jet mode · LS move · RS aim · Ⓐ/Ⓑ up/down · RT fire · RB missile · LB flares'
          : 'Ⓨ hover · LS fly · RS throttle/rudder · Ⓐ afterburner · Ⓧ roll · LT brake')
        : (player.mode === 'hover'
          ? 'F jet mode · WASD move · Space/Ctrl up/down · LMB fire · RMB missile · X flares'
          : 'F hover · mouse fly · W/S throttle · Shift afterburner · Q/E roll');
    }
    drawHud(hud, hudCanvas.width, hudCanvas.height, {
      player,
      enemies: pilots.map((p) => p.craft),
      projectiles: combat.projectiles,
      cam: camera.state,
      lockTarget,
      lockProgress: clamp(lockTimer / WEAPONS.lockTime, 0, 1),
      stick,
      showStick: player.mode === 'jet' && !pad,
      score, deaths, wave, respawnIn,
      messages,
      fps,
      renderScale: renderer.renderScale,
      renderSize: renderer.renderSize,
      incomingMissile: incoming,
      outOfBounds: Math.hypot(player.pos[0], player.pos[2]) > TERRAIN.combatRadius,
      device: input.device,
      hint,
    }, elapsed);
  });

  // debug handle
  (window as unknown as { __warhawk: unknown }).__warhawk = {
    get player() { return player; }, get pilots() { return pilots; }, renderer, combat, settings, menu,
    unpause: () => hooks.resume(false),
    aimDir: () => aimDir(player), dirFromAngles, FLIGHT,
    /** Render offscreen and composite the HUD; returns a PNG data URL. */
    async capture() {
      const { width, height, rgba } = await renderer.capture(lastElapsed, camera.state, SUN);
      const c = document.createElement('canvas');
      c.width = width; c.height = height;
      const g = c.getContext('2d')!;
      g.putImageData(new ImageData(rgba, width, height), 0, 0);
      g.drawImage(hudCanvas, 0, 0);
      return c.toDataURL('image/png');
    },
  };

  loop.start();
}

main().catch((e) => console.error(e));
