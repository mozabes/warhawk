// Player options, persisted per browser. Everything here is editable from the
// pause menu with a gamepad alone.

export interface Settings {
  /** Jet mode: push stick up = nose down (airplane style). */
  invertFlight: boolean;
  /** Hover mode: push right stick up = look down. */
  invertLook: boolean;
  /** Right-stick look speed multiplier. */
  lookSensitivity: number;
  /** Jet stick responsiveness multiplier. */
  flightSensitivity: number;
  /** 0 off, 1 low, 2 high. Gamepad only. */
  aimAssist: 0 | 1 | 2;
  vibration: boolean;
  /** Afterburner (jet) as a toggle instead of hold. */
  toggleBoost: boolean;
  /** Cannons keep firing without holding the trigger while a target is under the reticle. */
  autoFire: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  invertFlight: false,
  invertLook: false,
  lookSensitivity: 1,
  flightSensitivity: 1,
  aimAssist: 1,
  vibration: true,
  toggleBoost: false,
  autoFire: false,
};

const KEY = 'ygg-warhawk-settings-v1';

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch { /* storage unavailable */ }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(s: Settings) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* ignore */ }
}
