// Warhawk's control mapping over the engine's device layer (ygg-engine/input):
// one semantic `Controls` snapshot per frame, plus menu navigation edges. Game
// code never looks at key codes or button indices.
//
// Gamepad layout (standard mapping):
//   LS  jet: fly (bank-turn / pitch)    hover: move
//   RS  jet: X rudder, Y throttle       hover: look / aim
//   RT  cannons (analog, >25%)          LT  jet: air brake
//   RB  missile                         LB  flares
//   A   jet: afterburner  hover: rise   B   hover: descend
//   X   barrel roll toward LS side      Y   hover ⇄ jet
//   Start  pause menu                   D-pad / LS  menu navigation

import { PAD, createInput as createRawInput, shapeStick, type InputDevice } from 'ygg-engine/input';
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

export function createInput(canvas: HTMLCanvasElement): Input {
  const raw = createRawInput({ target: canvas, navDelay: 0.4, navRate: 0.12, navThreshold: 0.6, navKeys: false });
  const asDevice = (d: InputDevice): Device => (d === 'gamepad' ? 'gamepad' : 'mouse');
  const k = (...c: string[]) => raw.held(...c);
  const p = (...c: string[]) => raw.pressed(...c);
  const b = (i: number) => raw.button(i);
  const e = (i: number) => raw.buttonPressed(i);
  // Mouse buttons only count while the pointer is captured (the first click just captures it).
  const lmb = () => raw.locked && raw.mouseHeld(0);
  const takeRmb = () => raw.locked && raw.takeClick(2);
  // Presses not consumed this frame are dropped, as are clicks made while uncaptured.
  const endFrame = () => { raw.clearPresses(); };

  const input: Input = {
    get vibration() { return raw.vibration; },
    set vibration(v) { raw.vibration = v; },
    get locked() { return raw.locked; },
    get device() { return asDevice(raw.device); },
    get gamepadConnected() { return raw.gamepadConnected; },
    get gamepadName() { return raw.gamepadName; },
    onKey: (code, fn) => raw.onKey(code, fn),
    onDeviceChange: (fn) => raw.onDeviceChange((d) => fn(asDevice(d))),
    onGamepad: (fn) => raw.onGamepad(fn),
    update: (dt) => raw.update(dt),

    poll(): Controls {
      const [mdx, mdy] = raw.takeMouseDelta();
      const [mx, my] = shapeStick(...raw.stick('left'), { dead: STICK_DEAD, curve: 1.25 });
      const [lx, ly] = shapeStick(...raw.stick('right'), { dead: STICK_DEAD, curve: 1.7 });
      const lt = raw.trigger('left'), rt = raw.trigger('right');
      const c: Controls = {
        mouseDX: mdx, mouseDY: mdy,
        moveX: mx, moveY: my, lookX: lx, lookY: ly,
        keyForward: (k('KeyW') ? 1 : 0) - (k('KeyS') ? 1 : 0),
        keyStrafe: (k('KeyD') ? 1 : 0) - (k('KeyA') ? 1 : 0),
        lift: clamp((k('Space') ? 1 : 0) - (k('ControlLeft') || k('KeyC') ? 1 : 0) + (b(PAD.A) ? 1 : 0) - (b(PAD.B) ? 1 : 0), -1, 1),
        fireAmount: rt,
        brake: lt,
        fire: lmb() || rt > 0.25,
        missile: takeRmb() || p('KeyR') || e(PAD.RB),
        flares: p('KeyX') || e(PAD.LB),
        toggleMode: p('KeyF') || e(PAD.Y),
        rollLeft: p('KeyQ') || (e(PAD.X) && mx < -0.2),
        rollRight: p('KeyE') || (e(PAD.X) && mx >= -0.2),
        boost: k('ShiftLeft', 'ShiftRight') || b(PAD.A),
        boostPressed: p('ShiftLeft', 'ShiftRight') || e(PAD.A),
        pause: e(PAD.Start),
      };
      endFrame();
      return c;
    },

    menu(): MenuNav {
      const d = raw.nav();
      const nav: MenuNav = {
        up: d === 'up' || p('ArrowUp', 'KeyW'),
        down: d === 'down' || p('ArrowDown', 'KeyS'),
        left: d === 'left' || p('ArrowLeft', 'KeyA'),
        right: d === 'right' || p('ArrowRight', 'KeyD'),
        confirm: e(PAD.A) || p('Enter', 'Space'),
        back: e(PAD.B) || p('Backspace'),
        start: e(PAD.Start),
      };
      raw.takeMouseDelta();
      endFrame();
      return nav;
    },

    rumble: (strong, weak, ms) => raw.rumble(strong, weak, ms),
  };
  return input;
}
