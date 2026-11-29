// Title / pause menu. Fully drivable by gamepad (D-pad or LS + A/B/Start),
// keyboard (arrows + Enter/Esc) or mouse (click / hover).

import type { Device, MenuNav } from './input.js';
import { type Settings, saveSettings } from './settings.js';

type Item =
  | { kind: 'action'; label: () => string; run: (byMouse: boolean) => void; visible?: () => boolean }
  | { kind: 'toggle'; label: string; key: keyof Settings; hint?: string }
  | { kind: 'choice'; label: string; key: keyof Settings; options: string[]; hint?: string }
  | { kind: 'slider'; label: string; key: keyof Settings; min: number; max: number; step: number };

export interface Menu {
  readonly open: boolean;
  show(mode: 'title' | 'pause'): void;
  hide(): void;
  handle(nav: MenuNav): void;
  setDevice(d: Device): void;
  setGamepadStatus(name: string | null): void;
  error(msg: string): void;
}

export interface MenuHooks {
  /** Player chose Fly / Resume. `byMouse` = confirm came from a mouse click. */
  resume(byMouse: boolean): void;
  restart(): void;
  settingsChanged(s: Settings): void;
}

const CONTROLS: Record<Device, [string, string][]> = {
  gamepad: [
    ['Left stick', 'Jet: fly (bank to turn, pitch) · Hover: move'],
    ['Right stick', 'Jet: rudder ↔ / throttle ↕ · Hover: look / aim'],
    ['RT', 'Cannons'],
    ['RB', 'Missile (hold reticle on a target to lock)'],
    ['LB', 'Flares'],
    ['Y', 'Switch hover ⇄ jet'],
    ['A', 'Jet: afterburner · Hover: rise'],
    ['B', 'Hover: descend'],
    ['LT', 'Jet: air brake'],
    ['X', 'Barrel roll (toward left-stick side)'],
    ['Start', 'Pause / options'],
  ],
  mouse: [
    ['Mouse', 'Jet: virtual stick · Hover: look / aim'],
    ['W / S', 'Jet: throttle · Hover: forward / back'],
    ['A / D', 'Jet: rudder · Hover: strafe'],
    ['Space / Ctrl', 'Hover: rise / descend'],
    ['Shift', 'Afterburner'],
    ['F', 'Switch hover ⇄ jet'],
    ['LMB / RMB', 'Cannons / missile'],
    ['X', 'Flares'],
    ['Q / E', 'Barrel roll'],
    ['Esc', 'Pause / options'],
    ['[ / ]', 'Render scale (\\ = auto)'],
  ],
};

export function createMenu(root: HTMLElement, settings: Settings, hooks: MenuHooks): Menu {
  let open = true;
  let mode: 'title' | 'pause' = 'title';
  let device: Device = 'mouse';
  let padName: string | null = null;
  let sel = 0;

  const items: Item[] = [
    { kind: 'action', label: () => (mode === 'title' ? 'FLY' : 'RESUME'), run: (m) => hooks.resume(m) },
    { kind: 'toggle', label: 'Invert flight stick (jet)', key: 'invertFlight', hint: 'On = push up to dive, like a real aircraft' },
    { kind: 'toggle', label: 'Invert look (hover)', key: 'invertLook' },
    { kind: 'slider', label: 'Look sensitivity', key: 'lookSensitivity', min: 0.4, max: 2.5, step: 0.1 },
    { kind: 'slider', label: 'Flight sensitivity', key: 'flightSensitivity', min: 0.5, max: 1.8, step: 0.1 },
    { kind: 'choice', label: 'Aim assist (gamepad)', key: 'aimAssist', options: ['Off', 'Low', 'High'], hint: 'Slows the reticle over targets and bends cannon fire toward them' },
    { kind: 'toggle', label: 'Toggle afterburner', key: 'toggleBoost', hint: 'Tap instead of hold' },
    { kind: 'toggle', label: 'Auto-fire cannons', key: 'autoFire', hint: 'Fires when a hostile is under the reticle' },
    { kind: 'toggle', label: 'Vibration', key: 'vibration' },
    { kind: 'action', label: () => 'RESTART', run: () => hooks.restart(), visible: () => mode === 'pause' },
  ];

  const visibleItems = () => items.filter((i) => i.kind !== 'action' || !i.visible || i.visible());

  function valueText(it: Item): string {
    if (it.kind === 'toggle') return settings[it.key] ? 'ON' : 'OFF';
    if (it.kind === 'choice') return it.options[settings[it.key] as number];
    if (it.kind === 'slider') return (settings[it.key] as number).toFixed(1) + '×';
    return '';
  }

  function change(it: Item, dir: number) {
    const s = settings as unknown as Record<string, number | boolean>;
    if (it.kind === 'toggle') s[it.key] = !s[it.key];
    else if (it.kind === 'choice') {
      const n = it.options.length;
      s[it.key] = (((s[it.key] as number) + dir) % n + n) % n;
    } else if (it.kind === 'slider') {
      const v = Math.round(((s[it.key] as number) + dir * it.step) * 10) / 10;
      s[it.key] = Math.min(it.max, Math.max(it.min, v));
    } else return;
    saveSettings(settings);
    hooks.settingsChanged(settings);
    render();
  }

  function activate(it: Item, byMouse: boolean) {
    if (it.kind === 'action') it.run(byMouse);
    else change(it, 1);
  }

  function render() {
    const vis = visibleItems();
    sel = Math.min(sel, vis.length - 1);
    const rows = vis.map((it, i) => {
      const label = it.kind === 'action' ? it.label() : it.label;
      const val = valueText(it);
      const arrows = it.kind === 'choice' || it.kind === 'slider' ? `◀ ${val} ▶` : val;
      return `<div class="mi${i === sel ? ' sel' : ''}${it.kind === 'action' ? ' act' : ''}" data-i="${i}">` +
        `<span>${label}</span><span class="v">${arrows}</span></div>`;
    }).join('');
    const cur = vis[sel];
    const hint = cur && 'hint' in cur && cur.hint ? cur.hint : '';
    const ctl = CONTROLS[device].map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join('');
    const padLine = padName
      ? `<div class="pad ok">🎮 ${escapeHtml(shortName(padName))} connected</div>`
      : `<div class="pad">🎮 No gamepad detected — press any button on a controller</div>`;
    const prompt = device === 'gamepad'
      ? 'Ⓐ select · ◀▶ change · Ⓑ / Start resume'
      : 'click or ↑↓ + Enter · ←→ change · Esc resume';
    root.innerHTML = `<div class="card">
      <h1>WARHAWK</h1>
      <div class="sub">ygg-games · raymarched air combat · ${mode === 'title' ? 'rough draft' : 'paused'}</div>
      ${padLine}
      <div class="cols">
        <div class="menu">${rows}<div class="hint">${hint}</div></div>
        <table class="ctl"><tr><th colspan="2">${device === 'gamepad' ? 'GAMEPAD' : 'KEYBOARD + MOUSE'}</th></tr>${ctl}</table>
      </div>
      <div class="go">${prompt}</div>
    </div>`;
    root.querySelectorAll<HTMLElement>('.mi').forEach((el) => {
      const i = Number(el.dataset.i);
      el.addEventListener('mouseenter', () => { if (sel !== i) { sel = i; render(); } });
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const it = visibleItems()[i];
        const v = (ev.target as HTMLElement).closest('.v');
        if (v && (it.kind === 'choice' || it.kind === 'slider')) {
          const r = v.getBoundingClientRect();
          change(it, ev.clientX < r.left + r.width / 2 ? -1 : 1);
        } else activate(it, true);
      });
    });
  }

  render();

  return {
    get open() { return open; },
    show(m) {
      mode = m;
      open = true;
      sel = 0;
      root.classList.remove('hidden');
      render();
    },
    hide() {
      open = false;
      root.classList.add('hidden');
    },
    handle(nav) {
      if (!open) return;
      const vis = visibleItems();
      if (nav.up) { sel = (sel - 1 + vis.length) % vis.length; render(); }
      if (nav.down) { sel = (sel + 1) % vis.length; render(); }
      const it = vis[sel];
      if (nav.left) change(it, -1);
      if (nav.right) change(it, 1);
      if (nav.confirm) activate(it, false);
      if ((nav.back || nav.start) && mode === 'pause') hooks.resume(false);
      else if (nav.start && mode === 'title') hooks.resume(false);
    },
    setDevice(d) { if (d !== device) { device = d; if (open) render(); } },
    setGamepadStatus(name) { padName = name; if (open) render(); },
    error(msg) {
      open = true;
      root.classList.remove('hidden');
      root.innerHTML = `<div class="card"><h1>WARHAWK</h1><div class="err">${escapeHtml(msg)}</div>` +
        `<div class="sub" style="margin-top:12px">Needs WebGPU (Chrome / Edge).</div></div>`;
    },
  };
}

function shortName(id: string) {
  return id.replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 48) || 'Gamepad';
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}
