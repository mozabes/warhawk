// Raw keyboard / mouse / gamepad capture → one semantic `Controls` snapshot per
// frame, plus menu navigation edges. Game code never looks at key codes or
// button indices.
//
// Gamepad layout (standard mapping):
//   LS  jet: fly (bank-turn / pitch)    hover: move
//   RS  jet: X rudder, Y throttle       hover: look / aim
//   RT  cannons (analog, >25%)          LT  jet: air brake
//   RB  missile                         LB  flares
//   A   jet: afterburner  hover: rise   B   hover: descend
//   X   barrel roll toward LS side      Y   hover ⇄ jet
//   Start  pause menu                   D-pad / LS  menu navigation

import { clamp } from './math.js';

export type Device = 'mouse' | 'gamepad';

export interface Controls {
  /** Mouse movement this frame in px (pointer-locked only). */
  mouseDX: number;
  mouseDY: number;
  /** Shaped analog sticks, -1..1, up = +Y. */
  moveX: number;
  moveY: number;
  lookX: number;
  lookY: number;
  /** Keyboard digital axes, -1..1 */
  keyForward: number;
  keyStrafe: number;
  lift: number;
  /** Gamepad-only analog throttle (RS Y in jet). */
  fireAmount: number;
  brake: number;
  fire: boolean;
  missile: boolean;    // edge
  flares: boolean;     // edge
  toggleMode: boolean; // edge
  rollLeft: boolean;   // edge
  rollRight: boolean;  // edge
  boost: boolean;      // held
  boostPressed: boolean; // edge
  pause: boolean;      // edge (Start / Esc handled via pointer lock)
}

export interface MenuNav {
  up: boolean;
  down: boolean;
  left: boolean;
  right: boolean;
  confirm: boolean;
  back: boolean;
  start: boolean;
}

export interface Input {
  readonly locked: boolean;
  /** Last device the player touched. */
  readonly device: Device;
  readonly gamepadConnected: boolean;
  readonly gamepadName: string;
  /** Call once per frame before poll()/menu(). */
  update(dt: number): void;
  poll(): Controls;
  menu(): MenuNav;
  onKey(code: string, fn: () => void): void;
  onDeviceChange(fn: (d: Device) => void): void;
  onGamepad(fn: (connected: boolean, name: string) => void): void;
  rumble(strong: number, weak: number, ms: number): void;
  vibration: boolean;
}

const STICK_DEAD = 0.14;
const TRIGGER_DEAD = 0.06;

/** Radial deadzone + response curve. Keeps diagonals round and fine aim precise. */
function shapeStick(x: number, y: number, curve: number): [number, number] {
  const m = Math.hypot(x, y);
  if (m < STICK_DEAD) return [0, 0];
  const n = Math.min(1, (m - STICK_DEAD) / (1 - STICK_DEAD));
  const s = Math.pow(n, curve) / m;
  return [x * s, y * s];
}

export function createInput(canvas: HTMLCanvasElement): Input {
  const keys = new Set<string>();
  const pressed = new Set<string>();
  const keyHandlers = new Map<string, () => void>();
  const deviceHandlers: ((d: Device) => void)[] = [];
  const padHandlers: ((c: boolean, n: string) => void)[] = [];
  let mdx = 0, mdy = 0;
  let lmb = false;
  let rmbEdge = false;
  let device: Device = 'mouse';

  // gamepad state, refreshed in update()
  let pad: Gamepad | null = null;
  let padIndex = -1;
  const down: boolean[] = [];
  const edgeNow: boolean[] = [];
  let axes = [0, 0, 0, 0];
  let lt = 0, rt = 0;
  // menu auto-repeat for held direction
  let navHeld = '';
  let navTimer = 0;
  let navEdge = '';

  const setDevice = (d: Device) => {
    if (device === d) return;
    device = d;
    for (const fn of deviceHandlers) fn(d);
  };

  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    keys.add(e.code);
    pressed.add(e.code);
    keyHandlers.get(e.code)?.();
    if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
    setDevice('mouse');
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));
  window.addEventListener('blur', () => { keys.clear(); lmb = false; });

  window.addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== canvas) return;
    mdx += e.movementX;
    mdy += e.movementY;
    if (Math.abs(e.movementX) + Math.abs(e.movementY) > 2) setDevice('mouse');
  });
  window.addEventListener('mousedown', (e) => {
    if (document.pointerLockElement !== canvas) return;
    if (e.button === 0) lmb = true;
    if (e.button === 2) rmbEdge = true;
    setDevice('mouse');
  });
  window.addEventListener('mouseup', (e) => { if (e.button === 0) lmb = false; });
  window.addEventListener('contextmenu', (e) => e.preventDefault());

  const announce = (connected: boolean, gp: Gamepad) => {
    for (const fn of padHandlers) fn(connected, gp.id);
  };
  window.addEventListener('gamepadconnected', (e) => {
    if (padIndex < 0) padIndex = e.gamepad.index;
    announce(true, e.gamepad);
  });
  window.addEventListener('gamepaddisconnected', (e) => {
    if (e.gamepad.index === padIndex) { padIndex = -1; pad = null; setDevice('mouse'); }
    announce(false, e.gamepad);
  });

  const k = (c: string) => keys.has(c);
  const p = (c: string) => pressed.has(c);
  const b = (i: number) => !!down[i];
  const e = (i: number) => !!edgeNow[i];

  const input: Input = {
    vibration: true,
    get locked() { return document.pointerLockElement === canvas; },
    get device() { return device; },
    get gamepadConnected() { return !!pad; },
    get gamepadName() { return pad?.id ?? ''; },
    onKey(code, fn) { keyHandlers.set(code, fn); },
    onDeviceChange(fn) { deviceHandlers.push(fn); },
    onGamepad(fn) { padHandlers.push(fn); },

    update(dt) {
      const pads = navigator.getGamepads?.() ?? [];
      pad = null;
      if (padIndex >= 0 && pads[padIndex]?.connected) pad = pads[padIndex];
      else {
        // pick the first pad that's actually being pressed (or any connected)
        for (const g of pads) {
          if (!g || !g.connected) continue;
          if (!pad) pad = g;
          if (g.buttons.some((x) => x.pressed)) { pad = g; break; }
        }
        if (pad) padIndex = pad.index;
      }
      if (!pad) {
        down.length = 0; edgeNow.length = 0; axes = [0, 0, 0, 0]; lt = rt = 0;
        navEdge = '';
        return;
      }
      let active = false;
      for (let i = 0; i < pad.buttons.length; i++) {
        const now = pad.buttons[i].pressed;
        edgeNow[i] = now && !down[i];
        down[i] = now;
        if (now) active = true;
      }
      axes = [pad.axes[0] ?? 0, pad.axes[1] ?? 0, pad.axes[2] ?? 0, pad.axes[3] ?? 0];
      lt = Math.max(0, ((pad.buttons[6]?.value ?? 0) - TRIGGER_DEAD) / (1 - TRIGGER_DEAD));
      rt = Math.max(0, ((pad.buttons[7]?.value ?? 0) - TRIGGER_DEAD) / (1 - TRIGGER_DEAD));
      if (axes.some((a) => Math.abs(a) > 0.35)) active = true;
      if (active) setDevice('gamepad');

      // menu direction with auto-repeat (D-pad or left stick)
      let dir = '';
      if (b(12) || axes[1] < -0.6) dir = 'up';
      else if (b(13) || axes[1] > 0.6) dir = 'down';
      else if (b(14) || axes[0] < -0.6) dir = 'left';
      else if (b(15) || axes[0] > 0.6) dir = 'right';
      navEdge = '';
      if (dir !== navHeld) { navHeld = dir; navTimer = 0.4; navEdge = dir; }
      else if (dir) { navTimer -= dt; if (navTimer <= 0) { navTimer = 0.12; navEdge = dir; } }
    },

    poll(): Controls {
      const [mx, my] = shapeStick(axes[0], -axes[1], 1.25);
      const [lx, ly] = shapeStick(axes[2], -axes[3], 1.7);
      const c: Controls = {
        mouseDX: mdx, mouseDY: mdy,
        moveX: mx, moveY: my, lookX: lx, lookY: ly,
        keyForward: (k('KeyW') ? 1 : 0) - (k('KeyS') ? 1 : 0),
        keyStrafe: (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0),
        lift: clamp((k('Space') ? 1 : 0) - (k('ControlLeft') || k('KeyC') ? 1 : 0) + (b(0) ? 1 : 0) - (b(1) ? 1 : 0), -1, 1),
        fireAmount: rt,
        brake: lt,
        fire: lmb || rt > 0.25,
        missile: rmbEdge || p('KeyR') || e(5),
        flares: p('KeyX') || e(4),
        toggleMode: p('KeyF') || e(3),
        rollLeft: p('KeyQ') || (e(2) && mx < -0.2),
        rollRight: p('KeyE') || (e(2) && mx >= -0.2),
        boost: k('ShiftLeft') || k('ShiftRight') || b(0),
        boostPressed: p('ShiftLeft') || p('ShiftRight') || e(0),
        pause: e(9),
      };
      mdx = 0; mdy = 0; rmbEdge = false;
      pressed.clear();
      return c;
    },

    menu(): MenuNav {
      const nav: MenuNav = {
        up: navEdge === 'up' || p('ArrowUp') || p('KeyW'),
        down: navEdge === 'down' || p('ArrowDown') || p('KeyS'),
        left: navEdge === 'left' || p('ArrowLeft') || p('KeyA'),
        right: navEdge === 'right' || p('ArrowRight') || p('KeyD'),
        confirm: e(0) || p('Enter') || p('Space'),
        back: e(1) || p('Backspace'),
        start: e(9),
      };
      pressed.clear();
      mdx = 0; mdy = 0; rmbEdge = false;
      return nav;
    },

    rumble(strong, weak, ms) {
      if (!input.vibration || !pad) return;
      const act = (pad as Gamepad & { vibrationActuator?: { playEffect?: (t: string, p: object) => Promise<unknown> } }).vibrationActuator;
      act?.playEffect?.('dual-rumble', {
        startDelay: 0, duration: ms,
        strongMagnitude: clamp(strong, 0, 1), weakMagnitude: clamp(weak, 0, 1),
      })?.catch(() => {});
    },
  };
  return input;
}
