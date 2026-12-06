# ygg warhawk

Arcade air combat, rough draft but playable: waves of AI jets over a raymarched island range.
VTOL hover and jet modes, cannons, lock-on missiles, flares, barrel rolls, afterburner,
radar/HUD. Chrome/Edge only (WebGPU).

Lives at `~/Yggdrasil/Projects/ygg-games/warhawk`, public repo [mozabes/warhawk](https://github.com/mozabes/warhawk).

Runs on [ygg-engine](../../ygg-engine) (`file:../../ygg-engine`): clone it beside `ygg-games/`
and `npm run build` it first.

```bash
npm install
npm run dev        # http://localhost:5183
npm run typecheck
npm run build
```

## Controls

Gamepad is the primary input; everything, menus included, works from the pad.

| Action | Keyboard / mouse |
|---|---|
| Fly | W/S, A/D, mouse |
| Lift / descend (VTOL) | Space / Ctrl or C |
| Afterburner | Shift |
| Missile | Right mouse or R |
| Flares | X |
| VTOL ⇄ jet | F |
| Barrel roll | Q / E |

Resolution: auto by default; `[` / `]` adjust, `\` returns to auto, `?scale=0.5` pins it.

## Layout

`src/shaders/scene.wgsl` terrain, water, sky, aircraft SDFs; `src/terrain.ts` is its CPU twin
for collision (keep the two in sync). `src/aircraft.ts`, `src/ai.ts`, `src/combat.ts` sim;
`src/input.ts`, `src/menu.ts`, `src/settings.ts` input and options. See `../CLAUDE.md`.

Live: https://mozabes.github.io/warhawk/ (GitHub Pages, deployed by `.github/workflows/pages.yml`).
