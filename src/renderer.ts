import type { GPU } from 'ygg-engine';
import sceneSource from './shaders/scene.wgsl?raw';
import postSource from './shaders/post.wgsl?raw';
import type { Vec3 } from './math.js';

export const MAX_CRAFTS = 16;
export const MAX_PROJECTILES = 384;
export const MAX_EXPLOSIONS = 32;

const CRAFT_FLOATS = 16;
const PROJ_FLOATS = 8;
const EXPL_FLOATS = 8;

export interface CameraState {
  pos: Vec3;
  right: Vec3;
  up: Vec3;
  fwd: Vec3;
  tanHalfFov: number;
}

/**
 * CPU-side staging for one frame. Game code fills these arrays directly
 * (see `pushCraft` etc.) then calls `render()`.
 */
export interface SceneBuffers {
  crafts: Float32Array<ArrayBuffer>;
  projectiles: Float32Array<ArrayBuffer>;
  explosions: Float32Array<ArrayBuffer>;
  craftCount: number;
  projectileCount: number;
  explosionCount: number;
}

export interface Renderer {
  readonly scene: SceneBuffers;
  /** Fraction of canvas resolution the scene is raymarched at. */
  renderScale: number;
  render(time: number, cam: CameraState, sunDir: Vec3, post: { damage: number; boost: number }, target?: GPUTexture): void;
  readonly renderSize: [number, number];
  /** Headless/debug: render one frame offscreen at the canvas size and return RGBA pixels. */
  capture(time: number, cam: CameraState, sunDir: Vec3): Promise<{ width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> }>;
}

async function checkShader(module: GPUShaderModule, name: string) {
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  for (const m of info.messages) {
    const fn = m.type === 'error' ? console.error : console.warn;
    fn(`[warhawk] ${name}:${m.lineNum}:${m.linePos} ${m.message}`);
  }
  if (errors.length) {
    throw new Error(
      `${name} failed to compile:\n` + errors.map((e) => `  ${e.lineNum}:${e.linePos} ${e.message}`).join('\n'),
    );
  }
}

export async function createRenderer(gpu: GPU): Promise<Renderer> {
  const { device, context, format, canvas } = gpu;

  const sceneModule = device.createShaderModule({ code: sceneSource, label: 'scene.wgsl' });
  const postModule = device.createShaderModule({ code: postSource, label: 'post.wgsl' });
  await checkShader(sceneModule, 'scene.wgsl');
  await checkShader(postModule, 'post.wgsl');

  const HDR_FORMAT: GPUTextureFormat = 'rgba16float';

  // ─── Scene resources ─────────────────────────────────────────────────────
  const frameData = new Float32Array(28);
  const frameBuf = device.createBuffer({ size: frameData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

  const scene: SceneBuffers = {
    crafts: new Float32Array(MAX_CRAFTS * CRAFT_FLOATS),
    projectiles: new Float32Array(MAX_PROJECTILES * PROJ_FLOATS),
    explosions: new Float32Array(MAX_EXPLOSIONS * EXPL_FLOATS),
    craftCount: 0,
    projectileCount: 0,
    explosionCount: 0,
  };
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const craftBuf = device.createBuffer({ size: scene.crafts.byteLength, usage: storage });
  const projBuf = device.createBuffer({ size: scene.projectiles.byteLength, usage: storage });
  const explBuf = device.createBuffer({ size: scene.explosions.byteLength, usage: storage });

  const scenePipeline = await device.createRenderPipelineAsync({
    label: 'scene',
    layout: 'auto',
    vertex: { module: sceneModule, entryPoint: 'vs' },
    fragment: { module: sceneModule, entryPoint: 'fs', targets: [{ format: HDR_FORMAT }] },
    primitive: { topology: 'triangle-list' },
  });

  const sceneBindGroup = device.createBindGroup({
    layout: scenePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: frameBuf } },
      { binding: 1, resource: { buffer: craftBuf } },
      { binding: 2, resource: { buffer: projBuf } },
      { binding: 3, resource: { buffer: explBuf } },
    ],
  });

  // ─── Post resources ──────────────────────────────────────────────────────
  const postData = new Float32Array(4);
  const postBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });

  const postPipeline = await device.createRenderPipelineAsync({
    label: 'post',
    layout: 'auto',
    vertex: { module: postModule, entryPoint: 'vs' },
    fragment: { module: postModule, entryPoint: 'fs', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });

  let hdrTex: GPUTexture | null = null;
  let postBindGroup: GPUBindGroup | null = null;
  const renderSize: [number, number] = [0, 0];

  function ensureTarget(w: number, h: number) {
    if (hdrTex && renderSize[0] === w && renderSize[1] === h) return;
    hdrTex?.destroy();
    hdrTex = device.createTexture({
      size: [w, h],
      format: HDR_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    renderSize[0] = w;
    renderSize[1] = h;
    postBindGroup = device.createBindGroup({
      layout: postPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: hdrTex.createView() },
        { binding: 1, resource: sampler },
        { binding: 2, resource: { buffer: postBuf } },
      ],
    });
  }

  const renderer: Renderer = {
    scene,
    renderScale: 0.6,
    renderSize,

    render(time, cam, sunDir, post, target) {
      const w = Math.max(64, Math.round(canvas.width * renderer.renderScale));
      const h = Math.max(36, Math.round(canvas.height * renderer.renderScale));
      ensureTarget(w, h);

      const f = frameData;
      f[0] = w; f[1] = h; f[2] = time; f[3] = cam.tanHalfFov;
      f[4] = cam.pos[0]; f[5] = cam.pos[1]; f[6] = cam.pos[2]; f[7] = scene.craftCount;
      f[8] = cam.right[0]; f[9] = cam.right[1]; f[10] = cam.right[2]; f[11] = scene.projectileCount;
      f[12] = cam.up[0]; f[13] = cam.up[1]; f[14] = cam.up[2]; f[15] = scene.explosionCount;
      f[16] = cam.fwd[0]; f[17] = cam.fwd[1]; f[18] = cam.fwd[2]; f[19] = 0;
      f[20] = sunDir[0]; f[21] = sunDir[1]; f[22] = sunDir[2]; f[23] = 0;
      device.queue.writeBuffer(frameBuf, 0, f);

      if (scene.craftCount) device.queue.writeBuffer(craftBuf, 0, scene.crafts, 0, scene.craftCount * CRAFT_FLOATS);
      if (scene.projectileCount) device.queue.writeBuffer(projBuf, 0, scene.projectiles, 0, scene.projectileCount * PROJ_FLOATS);
      if (scene.explosionCount) device.queue.writeBuffer(explBuf, 0, scene.explosions, 0, scene.explosionCount * EXPL_FLOATS);

      postData[0] = canvas.width; postData[1] = canvas.height; postData[2] = post.damage; postData[3] = post.boost;
      device.queue.writeBuffer(postBuf, 0, postData);

      const enc = device.createCommandEncoder();
      const p1 = enc.beginRenderPass({
        colorAttachments: [{ view: hdrTex!.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      });
      p1.setPipeline(scenePipeline);
      p1.setBindGroup(0, sceneBindGroup);
      p1.draw(3);
      p1.end();

      const p2 = enc.beginRenderPass({
        colorAttachments: [{ view: (target ?? context.getCurrentTexture()).createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
      });
      p2.setPipeline(postPipeline);
      p2.setBindGroup(0, postBindGroup!);
      p2.draw(3);
      p2.end();

      device.queue.submit([enc.finish()]);
    },

    async capture(time, cam, sunDir) {
      const width = canvas.width, height = canvas.height;
      const tex = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
      renderer.render(time, cam, sunDir, { damage: 0, boost: 0 }, tex);
      const bpr = Math.ceil((width * 4) / 256) * 256;
      const buf = device.createBuffer({ size: bpr * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr }, [width, height]);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const src = new Uint8Array(buf.getMappedRange());
      const rgba = new Uint8ClampedArray(width * height * 4);
      const bgra = format === 'bgra8unorm';
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * bpr + x * 4, o = (y * width + x) * 4;
          rgba[o] = src[i + (bgra ? 2 : 0)]; rgba[o + 1] = src[i + 1]; rgba[o + 2] = src[i + (bgra ? 0 : 2)]; rgba[o + 3] = 255;
        }
      }
      buf.unmap(); buf.destroy(); tex.destroy();
      return { width, height, rgba };
    },
  };
  return renderer;
}

// ─── Packing helpers ───────────────────────────────────────────────────────

export function pushCraft(
  s: SceneBuffers, pos: Vec3, right: Vec3, up: Vec3, fwd: Vec3,
  nacelle: number, thrust: number, hitFlash: number, team: number,
) {
  if (s.craftCount >= MAX_CRAFTS) return;
  const o = s.craftCount++ * CRAFT_FLOATS, a = s.crafts;
  a[o] = pos[0]; a[o + 1] = pos[1]; a[o + 2] = pos[2]; a[o + 3] = nacelle;
  a[o + 4] = right[0]; a[o + 5] = right[1]; a[o + 6] = right[2]; a[o + 7] = thrust;
  a[o + 8] = up[0]; a[o + 9] = up[1]; a[o + 10] = up[2]; a[o + 11] = hitFlash;
  a[o + 12] = fwd[0]; a[o + 13] = fwd[1]; a[o + 14] = fwd[2]; a[o + 15] = team;
}

export function pushProjectile(s: SceneBuffers, head: Vec3, dir: Vec3, length: number, kind: number) {
  if (s.projectileCount >= MAX_PROJECTILES) return;
  const o = s.projectileCount++ * PROJ_FLOATS, a = s.projectiles;
  a[o] = head[0]; a[o + 1] = head[1]; a[o + 2] = head[2]; a[o + 3] = kind;
  a[o + 4] = dir[0]; a[o + 5] = dir[1]; a[o + 6] = dir[2]; a[o + 7] = length;
}

export function pushExplosion(s: SceneBuffers, pos: Vec3, radius: number, age: number, seed: number) {
  if (s.explosionCount >= MAX_EXPLOSIONS) return;
  const o = s.explosionCount++ * EXPL_FLOATS, a = s.explosions;
  a[o] = pos[0]; a[o + 1] = pos[1]; a[o + 2] = pos[2]; a[o + 3] = radius;
  a[o + 4] = age; a[o + 5] = seed; a[o + 6] = 0; a[o + 7] = 0;
}
