// Smoke and fire: an object gives off smoke, heat and flame into a box above
// it, simulated on the GPU (smoke-sim.ts) as the timeline plays and drawn as
// a lit, ray-marched volume over the finished picture (quick view, high
// quality and path tracing alike), cut off where the scene's objects are in
// front. Fires light the scene with a flickering lamp.
//
// The settings live on the emitting object (ObjectData.smoke); the grid is
// worked out again whenever they, the emitter or the colliders change.

import {
  Box3,
  BoxGeometry,
  BackSide,
  Color,
  CustomBlending,
  DepthTexture,
  GLSL3,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NearestFilter,
  OneFactor,
  OneMinusSrcAlphaFactor,
  PointLight,
  Quaternion,
  Scene,
  ShaderMaterial,
  UnsignedIntType,
  Vector2,
  Vector3,
  WebGLRenderTarget,
  type Camera,
  type Object3D,
  type WebGLRenderer
} from 'three'
import { editor } from '../engine/editor'
import * as M from '../motion/motion'
import { MAX_DURATION } from '../motion/model'
import type { SceneLayer } from './scene-layer'
import { SmokeSim, type SimParams } from './smoke-sim'
import { voxelize } from './smoke-voxel'
import { activeScene, allScenes, sceneEdit } from './state'
import type { ObjectData, SmokeData } from './types'

export class SmokeInputError extends Error {}
const bad = (msg: string): never => {
  throw new SmokeInputError(msg)
}

export const SMOKE_PRESETS = ['smoke', 'steam', 'fire', 'candle', 'campfire', 'explosion'] as const
export type SmokePreset = (typeof SMOKE_PRESETS)[number]

type Settings = Omit<SmokeData, 'preset' | 'domain' | 'start' | 'seed'>

const BASE: Settings = {
  resolution: 80, source: 'volume', emit: 0,
  density: 1, heat: 0.6, fuel: 0,
  buoyancy: 260, weight: 20, vorticity: 0.35, turbulence: 120, scale: 40,
  wind: [0, 0, 0], drag: 0, push: [0, 60, 0],
  fade: 0.08, cool: 0.6, burn: 0, soot: 0, expansion: 0, flicker: 0.2,
  color: '#cfd3d8', thickness: 1, glow: 0, tint: '#ffffff',
  colliders: true, floor: true, substeps: 2, iterations: 40
}

const PRESETS: Record<SmokePreset, Partial<Settings> & { box: [number, number] }> = {
  // box: the simulation box's width and height in emitter widths.
  smoke: { box: [3, 6] },
  steam: { box: [3, 5], density: 0.7, heat: 0.8, buoyancy: 320, fade: 0.9, cool: 0.9, color: '#ffffff', thickness: 0.6, turbulence: 160, scale: 30, vorticity: 0.4 },
  fire: { box: [2.6, 4.5], density: 0, heat: 1, fuel: 1.2, buoyancy: 420, burn: 5, soot: 0.25, fade: 0.35, cool: 1.6, flicker: 0.6, color: '#3a3632', thickness: 0.8, glow: 1, vorticity: 0.5, turbulence: 180, scale: 24, push: [0, 80, 0] },
  candle: { box: [2.4, 5], source: 'top', density: 0, heat: 0.8, fuel: 1, buoyancy: 350, burn: 7, soot: 0.02, fade: 0.6, cool: 2, flicker: 0.3, color: '#3a3632', thickness: 0.5, glow: 1, vorticity: 0.2, turbulence: 40, scale: 20, push: [0, 40, 0] },
  campfire: { box: [3, 6], density: 0.2, heat: 1, fuel: 1.2, buoyancy: 380, burn: 4, soot: 0.6, fade: 0.15, cool: 1.2, flicker: 0.6, color: '#4a4643', thickness: 0.9, glow: 1, vorticity: 0.5, turbulence: 170, scale: 26, push: [0, 70, 0] },
  explosion: { box: [6, 6], emit: 0.3, density: 1.5, heat: 2, fuel: 1.5, expansion: 60, buoyancy: 300, burn: 3, soot: 0.8, fade: 0.2, cool: 0.8, vorticity: 0.7, turbulence: 250, scale: 30, flicker: 0.3, color: '#55514d', glow: 1.2, push: [0, 0, 0], floor: false }
}

type XYZ = { x?: number; y?: number; z?: number } | number[]

export interface SmokeRequest {
  object: string
  preset?: SmokePreset
  /** Cells along the box's longest side (24..192). */
  resolution?: number
  /** The simulation box in canvas pixels; it sits on the emitter's bottom, centred on it. */
  size?: { width?: number; height?: number; depth?: number }
  density?: number
  heat?: number
  fuel?: number
  buoyancy?: number
  weight?: number
  vorticity?: number
  turbulence?: number
  scale?: number
  /** Canvas pixels per second (y down); a number blows to the right. */
  wind?: number | XYZ
  push?: number | XYZ
  fade?: number
  cool?: number
  burn?: number
  soot?: number
  expansion?: number
  flicker?: number
  color?: string
  thickness?: number
  glow?: number
  tint?: string
  colliders?: boolean
  floor?: boolean
  start?: number
  /** Seconds the object gives off smoke; 0 to the end. */
  emit?: number
  /** volume: all of the object; top: only its top (a wick, a chimney). */
  source?: 'volume' | 'top'
  substeps?: number
  iterations?: number
  seed?: number
  clear?: boolean
  layer?: string
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
function num(v: unknown, name: string, lo: number, hi: number): number | undefined {
  if (v === undefined || v === null) return undefined
  if (!isNum(v)) bad(`${name} must be a number.`)
  return Math.max(lo, Math.min(hi, v as number))
}
/** A canvas-terms vector (y down) as scene terms (y up). */
function vec(v: unknown, name: string): [number, number, number] | undefined {
  if (v === undefined || v === null) return undefined
  if (isNum(v)) return [v, 0, 0]
  if (Array.isArray(v)) {
    if (v.length < 2 || v.length > 3 || !v.every(isNum)) bad(`${name} must be a number, [x, y] or [x, y, z].`)
    return [v[0], -v[1], v[2] ?? 0]
  }
  if (typeof v === 'object') {
    const o = v as { x?: unknown; y?: unknown; z?: unknown }
    for (const k of ['x', 'y', 'z'] as const) if (o[k] !== undefined && !isNum(o[k])) bad(`${name}.${k} must be a number.`)
    return [(o.x as number) ?? 0, -((o.y as number) ?? 0), (o.z as number) ?? 0]
  }
  return bad(`${name} must be a number, [x, y] or [x, y, z].`)
}
function colour(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) bad(`${name} must be a colour like #cfd3d8.`)
  return (v as string).toLowerCase()
}

function sceneFor(layerId: string | undefined, id: string): SceneLayer {
  if (layerId) return allScenes().find((x) => x.layer.id === layerId) ?? bad(`There is no 3D layer "${layerId}".`)
  return allScenes().find((x) => x.hasNode(id)) ?? activeScene() ?? bad('There is no 3D layer.')
}

export const isFire = (s: SmokeData): boolean => s.fuel > 0 && s.glow > 0

// ── The call ──────────────────────────────────────────────────────────────

export async function smokeCall(req: SmokeRequest): Promise<Record<string, unknown>> {
  const id = String(req.object ?? '')
  if (!id) bad('object is required: the 3D object the smoke or fire comes off.')
  const scene = sceneFor(req.layer, id)
  const o = scene.getObject(id) ?? bad(scene.getGroup(id) ? 'Smoke comes off one object, not a group.' : `There is no 3D object "${id}" on this layer.`)
  if (req.preset !== undefined && !SMOKE_PRESETS.includes(req.preset)) bad(`preset must be one of ${SMOKE_PRESETS.join(', ')}.`)

  if (req.clear) {
    if (!o.smoke) return { cleared: false, object: id }
    editor.bundle('Clear smoke', () => sceneEdit(scene, 'Clear smoke', () => scene.updateObject(id, { smoke: undefined })))
    scene.render()
    return { cleared: true, object: id }
  }
  const preset: SmokePreset = req.preset ?? (o.smoke && SMOKE_PRESETS.includes(o.smoke.preset as SmokePreset) ? (o.smoke.preset as SmokePreset) : 'smoke')
  const { box: shape, ...presetSettings } = PRESETS[preset]
  // Settings already on the object stay unless the preset changes.
  const kept: Partial<Settings> = o.smoke && o.smoke.preset === preset && !req.preset ? o.smoke : {}
  const s: Settings = { ...BASE, ...presetSettings, ...kept }
  s.resolution = Math.round(num(req.resolution, 'resolution', 24, 192) ?? s.resolution)
  s.density = num(req.density, 'density', 0, 4) ?? s.density
  s.heat = num(req.heat, 'heat', 0, 4) ?? s.heat
  s.fuel = num(req.fuel, 'fuel', 0, 4) ?? s.fuel
  s.buoyancy = num(req.buoyancy, 'buoyancy', -2000, 4000) ?? s.buoyancy
  s.weight = num(req.weight, 'weight', -2000, 2000) ?? s.weight
  s.vorticity = num(req.vorticity, 'vorticity', 0, 2) ?? s.vorticity
  s.turbulence = num(req.turbulence, 'turbulence', 0, 4000) ?? s.turbulence
  s.scale = num(req.scale, 'scale', 2, 2000) ?? s.scale
  s.wind = vec(req.wind, 'wind') ?? s.wind
  s.push = vec(req.push, 'push') ?? s.push
  s.fade = num(req.fade, 'fade', 0, 20) ?? s.fade
  s.cool = num(req.cool, 'cool', 0, 20) ?? s.cool
  s.burn = num(req.burn, 'burn', 0, 50) ?? s.burn
  s.soot = num(req.soot, 'soot', 0, 4) ?? s.soot
  s.expansion = num(req.expansion, 'expansion', 0, 100) ?? s.expansion
  s.flicker = num(req.flicker, 'flicker', 0, 1) ?? s.flicker
  s.color = colour(req.color, 'color') ?? s.color
  s.thickness = num(req.thickness, 'thickness', 0, 8) ?? s.thickness
  s.glow = num(req.glow, 'glow', 0, 8) ?? s.glow
  s.tint = colour(req.tint, 'tint') ?? s.tint
  if (req.colliders !== undefined && typeof req.colliders !== 'boolean') bad('colliders must be true or false.')
  if (req.floor !== undefined && typeof req.floor !== 'boolean') bad('floor must be true or false.')
  s.colliders = req.colliders ?? s.colliders
  s.floor = req.floor ?? s.floor
  s.substeps = Math.round(num(req.substeps, 'substeps', 1, 8) ?? s.substeps)
  s.iterations = Math.round(num(req.iterations, 'iterations', 4, 200) ?? s.iterations)
  s.emit = num(req.emit, 'emit', 0, MAX_DURATION) ?? s.emit
  if (req.source !== undefined && req.source !== 'volume' && req.source !== 'top') bad('source must be volume or top.')
  s.source = req.source ?? s.source
  // Wind carries the air only if it is asked for.
  if (req.wind !== undefined && req.wind !== null) s.drag = Math.hypot(...s.wind) > 0 ? 0.8 : 0
  const start = num(req.start, 'start', 0, MAX_DURATION) ?? o.smoke?.start ?? 0
  const seed = Math.round(num(req.seed, 'seed', 0, 2 ** 31) ?? o.smoke?.seed ?? 1)

  // The box: on the emitter's bottom, centred on it, sized from it (or as asked).
  const drawn = scene.objectMesh(id) ?? bad(`"${o.name}" isn't built yet.`)
  drawn.mesh.updateWorldMatrix(true, false)
  const eb = new Box3().setFromObject(drawn.mesh, true)
  const es = eb.getSize(new Vector3()), ec = eb.getCenter(new Vector3())
  const across = Math.max(es.x, es.z, 30)
  const wind = Math.hypot(s.wind[0], s.wind[2])
  const W = num(req.size?.width, 'size.width', 20, 4000) ?? Math.min(4000, across * shape[0] + wind * 0.8)
  const H = num(req.size?.height, 'size.height', 20, 4000) ?? Math.min(4000, Math.max(es.y * 1.2 + across * shape[1], 160))
  const D = num(req.size?.depth, 'size.depth', 20, 4000) ?? Math.min(4000, Math.max(es.z, across) * shape[0])
  const explode = preset === 'explosion' && !req.size?.height
  // Downwind, the box reaches further.
  const lean = wind > 0 ? (s.wind[0] / wind) * W * 0.2 : 0
  const domain = { x: ec.x + lean, y: explode ? ec.y : eb.min.y - 2 + H / 2, z: ec.z, w: W, h: H, d: D }

  const smoke: SmokeData = { ...s, preset, domain, start, seed }
  const fps = M.doc().fps
  return editor.bundle(`Smoke: ${preset}`, () => {
    M.batch('Smoke timeline', () => {
      // Room for the smoke to rise.
      const end = start + Math.max(3, s.emit)
      if (end > M.doc().duration + 1e-6) M.setDoc({ duration: Math.min(MAX_DURATION, Math.ceil(end * 100) / 100) })
    })
    sceneEdit(scene, `Smoke: ${preset}`, () => scene.updateObject(id, { smoke }))
    // Run it to the end once: the answer says what it did, and the checkpoints are ready for scrubbing.
    const stats = scene.smokeStats(id)
    scene.render()
    const toDoc = (x: number, y: number, z: number): { x: number; y: number } => {
      const p = scene.worldToDocPoint(new Vector3(x, y, z))
      return { x: Math.round(p.x), y: Math.round(p.y) }
    }
    const c = toDoc(domain.x, domain.y, domain.z)
    const end = M.doc().duration
    return {
      object: id,
      preset,
      kind: isFire(smoke) ? 'fire' : 'smoke',
      box: { x: c.x, y: c.y, width: Math.round(W), height: Math.round(H), depth: Math.round(D) },
      ...(stats
        ? {
            grid: stats.n,
            cell_px: +stats.cell.toFixed(2),
            colliders: stats.colliders,
            emitter_cells: stats.emitCells,
            frames: stats.frames,
            sim_ms: Math.round(stats.ms),
            ms_per_frame: +(stats.ms / Math.max(1, stats.frames)).toFixed(2),
            ...(stats.plume
              ? (() => {
                  const top = toDoc(stats.plume.min.x, stats.plume.max.y, stats.plume.min.z)
                  const bottom = toDoc(stats.plume.max.x, stats.plume.min.y, stats.plume.min.z)
                  return { plume: { left: Math.min(top.x, bottom.x), right: Math.max(top.x, bottom.x), top: Math.min(top.y, bottom.y), bottom: Math.max(top.y, bottom.y), smoke_cells: stats.smokeCells, flame_cells: stats.flameCells } }
                })()
              : { plume: null })
          }
        : { note: 'No GPU to simulate on: the settings are saved and run when the scene is drawn.' }),
      start,
      end,
      fps,
      layer: scene.layer.id
    }
  })
}

// ── Drawing ───────────────────────────────────────────────────────────────

const VOLUME_VERTEX = /* glsl */ `
out vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`

const VOLUME_FRAGMENT = /* glsl */ `
precision highp float;
precision highp sampler3D;
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor
uniform sampler3D uVol;
uniform sampler2D uDepth;
uniform int uHasDepth;
uniform vec2 uRes;
uniform mat4 uInvProj, uCamWorld, uModelInv;
uniform float uStepPx, uSigma, uGlow, uCell;
uniform vec3 uSmoke, uLight, uAmbient, uTint;
in vec3 vWorld;
vec2 slab(vec3 ro, vec3 rd) {
  vec3 inv = 1.0 / rd;
  vec3 t0 = (-0.5 - ro) * inv, t1 = (0.5 - ro) * inv;
  vec3 lo = min(t0, t1), hi = max(t0, t1);
  return vec2(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}
// Flame colour by heat: deep red, orange, yellow, near white.
vec3 ramp(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 a = vec3(0.35, 0.02, 0.0), b = vec3(1.0, 0.25, 0.02), c = vec3(1.0, 0.6, 0.15), d = vec3(1.0, 0.9, 0.65);
  return t < 0.33 ? mix(a, b, t / 0.33) : t < 0.66 ? mix(b, c, (t - 0.33) / 0.33) : mix(c, d, (t - 0.66) / 0.34);
}
float hash2(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  vec3 ro = cameraPosition;
  vec3 rdW = vWorld - ro;
  vec3 roL = (uModelInv * vec4(ro, 1.0)).xyz;
  vec3 rdL = (uModelInv * vec4(vWorld, 1.0)).xyz - roL;
  vec2 t = slab(roL, rdL);
  float t0 = max(t.x, 0.0), t1 = t.y;
  if (uHasDepth == 1) {
    vec2 uv = gl_FragCoord.xy / uRes;
    float d = texture(uDepth, uv).r;
    if (d < 1.0) {
      vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
      v /= v.w;
      vec3 wp = (uCamWorld * v).xyz;
      // A cell short of the surface: the grid's blur doesn't paint what's inside the object onto it.
      t1 = min(t1, dot(wp - ro, rdW) / dot(rdW, rdW) - uCell / length(rdW));
    }
  }
  if (t1 <= t0) discard;
  float len = length(rdW);
  int steps = int(clamp(ceil((t1 - t0) * len / uStepPx), 1.0, 384.0));
  float ds = (t1 - t0) / float(steps), stepPx = ds * len;
  float j = hash2(gl_FragCoord.xy);
  vec3 C = vec3(0.0);
  float T = 1.0;
  for (int i = 0; i < 384; i++) {
    if (i >= steps) break;
    vec4 v = texture(uVol, roL + (t0 + (float(i) + j) * ds) * rdL + 0.5);
    float a = 1.0 - exp(-uSigma * max(v.r, 0.0) * stepPx);
    vec3 lit = uSmoke * (uLight * v.a + uAmbient);
    float flame = max(v.b, 0.0), heat = max(v.g, 0.0);
    vec3 em = uTint * ramp(heat * 0.8 + flame * 0.45) * (flame * 3.0 + max(heat - 0.4, 0.0) * 0.4) * uGlow;
    C += T * (lit * a + em * stepPx * 0.05);
    T *= 1.0 - a;
    if (T < 0.004) break;
  }
  gl_FragColor = vec4(C, 1.0 - T);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`

const UNIT_BOX = new BoxGeometry(1, 1, 1)

interface Run {
  id: string
  key: string
  data: SmokeData
  sim: SmokeSim | null
  n: [number, number, number]
  cell: number
  /** The grid's lowest corner, scene pixels. */
  min: Vector3
  /** Where the flame light sits, scene pixels. */
  lamp: Vector3
  colliders: number
  emitCells: number
  frames: number
  box: Mesh<BoxGeometry, ShaderMaterial>
  light: PointLight | null
}

export interface SmokeStats {
  n: [number, number, number]
  cell: number
  frames: number
  ms: number
  colliders: number
  emitCells: number
  smokeCells: number
  flameCells: number
  /** Where the smoke or flame is on the last frame, scene pixels. */
  plume: { min: Vector3; max: Vector3 } | null
}

export interface SmokeFrame {
  r: WebGLRenderer
  objects: ObjectData[]
  meshOf: (id: string) => Mesh | null
  root: Object3D
  /** Where the lights go. */
  scene: Scene
  time: number
  /** Meshes may be posed: keep the grid as it is. */
  posing: boolean
  /** The light reference distance (scene-layer's baseDistance). */
  ref: number
}

const rounded = (m: Matrix4): string => m.elements.map((e) => e.toFixed(3)).join(',')

/** One scene's smoke: simulations, their volumes and their flame lights. */
export class SmokeStage {
  private runs = new Map<string, Run>()
  private overlay = new Scene()
  private depth: WebGLRenderTarget | null = null
  private depthMat = new MeshBasicMaterial({ colorWrite: false })
  private shown: Run[] = []

  /** Whether any object gives off smoke. */
  any(objects: ObjectData[]): boolean {
    return objects.some((o) => !!o.smoke)
  }

  /** The flame lights, for renders that move or trace lights themselves. */
  lights(): PointLight[] {
    const out: PointLight[] = []
    for (const r of this.runs.values()) if (r.light) out.push(r.light)
    return out
  }

  /** Brings every simulation to `time`. Returns whether there is smoke to draw. */
  prepare(f: SmokeFrame): boolean {
    const seen = new Set<string>()
    const rootInv = f.root.matrixWorld.clone().invert()
    const fps = M.doc().fps
    const frames = Math.max(1, Math.round(M.doc().duration * fps))
    this.shown = []
    for (const o of f.objects) {
      if (!o.smoke) continue
      seen.add(o.id)
      const s = o.smoke
      const mesh = f.meshOf(o.id)
      if (!mesh) continue
      let run = this.runs.get(o.id)
      if (!run || !f.posing) {
        const rel = (m: Mesh): string => `${m.geometry.uuid}|${rounded(rootInv.clone().multiply(m.matrixWorld))}`
        const others = s.colliders ? f.objects.filter((x) => x.id !== o.id && x.visible !== false).map((x) => f.meshOf(x.id)).filter((m): m is Mesh => !!m && m.visible) : []
        const key = [JSON.stringify(s), rel(mesh), ...others.map(rel), fps, frames].join('#')
        if (!run || run.key !== key) {
          this.drop(o.id)
          run = this.build(o, s, key, mesh, others, rootInv, frames, f)
          this.runs.set(o.id, run)
        }
      }
      if (!run.sim) run.sim = this.makeSim(run, f, o, rootInv)
      const frame = Math.max(0, Math.min(run.frames, Math.round((f.time - s.start) * fps)))
      run.sim?.stepTo(frame)
      // The flame light flickers with the fire, and dies down after it stops.
      if (run.light) {
        const t = f.time - s.start
        const emitEnd = s.emit > 0 ? s.emit : Infinity
        const on = t <= 0 ? 0 : Math.min(1, t / 0.3) * (t < emitEnd ? 1 : Math.exp(-(t - emitEnd) * 2.5))
        const flick = 0.85 + 0.1 * Math.sin(t * 13.1 + s.seed) + 0.05 * Math.sin(t * 29.7 + s.seed * 2)
        run.light.intensity = s.glow * 0.5 * on * flick * 2.3 * f.ref * f.ref
        run.light.position.copy(run.lamp).applyMatrix4(f.root.matrixWorld)
        run.light.updateMatrixWorld(true)
        if (run.light.parent !== f.scene) f.scene.add(run.light)
      }
      if (run.sim && run.sim.atFrame > 0) this.shown.push(run)
    }
    for (const id of [...this.runs.keys()]) if (!seen.has(id)) this.drop(id)
    return this.shown.length > 0
  }

  private build(o: ObjectData, s: SmokeData, key: string, mesh: Mesh, others: Mesh[], rootInv: Matrix4, frames: number, f: SmokeFrame): Run {
    const { w, h, d } = s.domain
    const cell = Math.max(w, h, d) / Math.max(8, s.resolution)
    const n: [number, number, number] = [Math.max(8, Math.ceil(w / cell)), Math.max(8, Math.ceil(h / cell)), Math.max(8, Math.ceil(d / cell))]
    const min = new Vector3(s.domain.x - (n[0] * cell) / 2, s.domain.y - (n[1] * cell) / 2, s.domain.z - (n[2] * cell) / 2)
    const mat = new ShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: VOLUME_VERTEX,
      fragmentShader: VOLUME_FRAGMENT,
      uniforms: {
        uVol: { value: null }, uDepth: { value: null }, uHasDepth: { value: 0 }, uRes: { value: new Vector2(1, 1) },
        uInvProj: { value: new Matrix4() }, uCamWorld: { value: new Matrix4() }, uModelInv: { value: new Matrix4() },
        uStepPx: { value: cell * 0.6 }, uCell: { value: cell }, uSigma: { value: 0.035 * s.thickness }, uGlow: { value: s.glow },
        uSmoke: { value: new Color(s.color) }, uLight: { value: new Color(1, 1, 1) }, uAmbient: { value: new Color(0.3, 0.3, 0.3) }, uTint: { value: new Color(s.tint) }
      },
      side: BackSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
      blendSrcAlpha: OneFactor,
      blendDstAlpha: OneMinusSrcAlphaFactor
    })
    const box = new Mesh(UNIT_BOX, mat)
    box.matrixAutoUpdate = false
    box.frustumCulled = false
    this.overlay.add(box)
    // The emitter's top, a little above: where the flames start.
    const eb = new Box3().setFromObject(mesh, true).applyMatrix4(rootInv)
    const lamp = new Vector3((eb.min.x + eb.max.x) / 2, eb.max.y + h * 0.12, (eb.min.z + eb.max.z) / 2)
    let light: PointLight | null = null
    if (isFire(s)) {
      light = new PointLight(new Color('#ff9a4a'), 0, 0, 2)
      light.castShadow = false
      light.uuid = `sxpaint-smoke-${o.id}`
      f.scene.add(light)
    }
    void others
    return { id: o.id, key, data: s, sim: null, n, cell, min, lamp, colliders: others.length, emitCells: 0, frames, box, light }
  }

  /** The masks and the GPU grid. Null without a renderer. */
  private makeSim(run: Run, f: SmokeFrame, o: ObjectData, rootInv: Matrix4): SmokeSim | null {
    const s = run.data
    const [nx, ny, nz] = run.n
    const cells = nx * ny * nz
    // Scene pixels (root frame) to cells.
    const toCells = new Matrix4().makeScale(1 / run.cell, 1 / run.cell, 1 / run.cell).multiply(new Matrix4().makeTranslation(-run.min.x, -run.min.y, -run.min.z)).multiply(rootInv)
    const emit = new Uint8Array(cells)
    const solid = new Uint8Array(cells)
    const mesh = f.meshOf(o.id)
    if (mesh) run.emitCells = voxelize(mesh.geometry, toCells.clone().multiply(mesh.matrixWorld), run.n, emit)
    if (s.source === 'top') {
      // Only the top two cells of each column the object covers.
      let kept = 0
      for (let z = 0; z < nz; z++) {
        for (let x = 0; x < nx; x++) {
          let found = 0
          for (let y = ny - 1; y >= 0; y--) {
            const k = (z * ny + y) * nx + x
            if (!emit[k]) continue
            if (found < 2) {
              found++
              kept++
            } else emit[k] = 0
          }
        }
      }
      run.emitCells = kept
    }
    if (s.colliders) {
      let count = 0
      for (const x of f.objects) {
        if (x.id === o.id || x.visible === false) continue
        const m = f.meshOf(x.id)
        if (!m || !m.visible) continue
        if (voxelize(m.geometry, toCells.clone().multiply(m.matrixWorld), run.n, solid) > 0) count++
      }
      run.colliders = count
      for (let i = 0; i < cells; i++) if (emit[i]) solid[i] = 0
    }
    const fps = M.doc().fps
    const c = run.cell
    const params: SimParams = {
      n: run.n, fps, substeps: s.substeps, iterations: s.iterations,
      emitFrom: 0, emitTo: s.emit > 0 ? Math.max(1, Math.round(s.emit * fps)) : Infinity,
      density: s.density, heat: s.heat, fuel: s.fuel,
      buoyancy: s.buoyancy / c, weight: s.weight / c, vorticity: s.vorticity * 6,
      turbulence: s.turbulence / c, frequency: c / s.scale,
      wind: [s.wind[0] / c, s.wind[1] / c, s.wind[2] / c], drag: s.drag, push: [s.push[0] / c, s.push[1] / c, s.push[2] / c],
      fade: s.fade, cool: s.cool, burn: s.burn, soot: s.soot, expansion: s.expansion, flicker: s.flicker,
      floor: s.floor, seed: s.seed
    }
    return new SmokeSim(f.r, params, run.frames, emit, solid)
  }

  /** Runs the object's smoke to its last frame and says where it got to. */
  stats(id: string, f: SmokeFrame): SmokeStats | null {
    const end = { ...f, time: M.doc().duration }
    this.prepare(end)
    const run = this.runs.get(id)
    if (!run?.sim) return null
    const { cells, n } = run.sim.read()
    const [nx, ny] = n
    let smokeCells = 0, flameCells = 0
    const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity)
    for (let i = 0; i < cells.length / 4; i++) {
      const smoke = cells[i * 4], flame = cells[i * 4 + 2]
      const any = smoke > 0.03 || flame > 0.05
      if (smoke > 0.03) smokeCells++
      if (flame > 0.05) flameCells++
      if (!any) continue
      const x = i % nx, y = Math.floor(i / nx) % ny, z = Math.floor(i / (nx * ny))
      lo.min(new Vector3(x, y, z))
      hi.max(new Vector3(x + 1, y + 1, z + 1))
    }
    const toScene = (v: Vector3): Vector3 => v.clone().multiplyScalar(run.cell).add(run.min)
    return {
      n, cell: run.cell, frames: run.frames, ms: run.sim.stepMs, colliders: run.colliders, emitCells: run.emitCells,
      smokeCells, flameCells,
      plume: Number.isFinite(lo.x) ? { min: toScene(lo), max: toScene(hi) } : null
    }
  }

  /**
   * Draws the smoke over the picture in the renderer's canvas: a depth pass of
   * the scene first, so objects in front hide it.
   */
  draw(o: { r: WebGLRenderer; scene: Scene; camera: Camera; root: Object3D; hide: Object3D[]; key: { dir: Vector3; color: Color; intensity: number }; ambient: number }): void {
    if (!this.shown.length) return
    const r = o.r
    const size = r.getDrawingBufferSize(new Vector2())
    if (!this.depth || this.depth.width !== size.x || this.depth.height !== size.y) {
      this.depth?.depthTexture?.dispose()
      this.depth?.dispose()
      const dt = new DepthTexture(size.x, size.y, UnsignedIntType)
      dt.minFilter = NearestFilter
      dt.magFilter = NearestFilter
      this.depth = new WebGLRenderTarget(size.x, size.y, { depthBuffer: true, depthTexture: dt })
    }
    const before = r.getRenderTarget()
    const autoClear = r.autoClear
    const clear = r.getClearColor(new Color()), clearAlpha = r.getClearAlpha()
    const override = o.scene.overrideMaterial, background = o.scene.background
    const hidden = o.hide.map((h) => [h, h.visible] as const)
    try {
      // Depth of the scene's objects.
      for (const [h] of hidden) h.visible = false
      o.scene.overrideMaterial = this.depthMat
      o.scene.background = null
      r.setRenderTarget(this.depth)
      r.setClearColor(0x000000, 0)
      r.autoClear = false
      r.clear(true, true, false)
      r.render(o.scene, o.camera)
      o.scene.overrideMaterial = override
      o.scene.background = background
      for (const [h, v] of hidden) h.visible = v
      // The smoke on top.
      const q = new Quaternion()
      o.root.matrixWorld.decompose(new Vector3(), q, new Vector3())
      const gridLight = o.key.dir.clone().applyQuaternion(q.invert()).normalize()
      o.camera.updateMatrixWorld()
      for (const run of this.runs.values()) run.box.visible = false
      for (const run of this.shown) {
        const s = run.data
        const sim = run.sim!
        const ext = new Vector3(run.n[0] * run.cell, run.n[1] * run.cell, run.n[2] * run.cell)
        const centre = run.min.clone().addScaledVector(ext, 0.5)
        run.box.matrix.copy(o.root.matrixWorld).multiply(new Matrix4().compose(centre, new Quaternion(), ext))
        run.box.updateMatrixWorld(true)
        run.box.visible = true
        const u = run.box.material.uniforms
        u.uVol.value = sim.volumeTexture(gridLight, 0.035 * s.thickness * run.cell)
        u.uDepth.value = this.depth.depthTexture
        u.uHasDepth.value = 1
        u.uRes.value.copy(size)
        u.uInvProj.value.copy((o.camera as Camera & { projectionMatrixInverse: Matrix4 }).projectionMatrixInverse)
        u.uCamWorld.value.copy(o.camera.matrixWorld)
        u.uModelInv.value.copy(run.box.matrixWorld).invert()
        ;(u.uLight.value as Color).copy(o.key.color).multiplyScalar(Math.max(0, o.key.intensity) * 0.45)
        ;(u.uAmbient.value as Color).setScalar(o.ambient)
      }
      r.setRenderTarget(null)
      r.render(this.overlay, o.camera)
    } finally {
      o.scene.overrideMaterial = override
      o.scene.background = background
      for (const [h, v] of hidden) h.visible = v
      r.setRenderTarget(before)
      r.autoClear = autoClear
      r.setClearColor(clear, clearAlpha)
    }
  }

  private drop(id: string): void {
    const run = this.runs.get(id)
    if (!run) return
    run.sim?.dispose()
    run.box.removeFromParent()
    run.box.material.dispose()
    run.light?.removeFromParent()
    run.light?.dispose()
    this.runs.delete(id)
  }

  /** Forgets every simulation (they lived on the graphics card, and it was reset); the next draw runs them again. */
  reset(): void {
    for (const id of [...this.runs.keys()]) this.drop(id)
  }

  dispose(): void {
    this.reset()
    this.depth?.depthTexture?.dispose()
    this.depth?.dispose()
    this.depthMat.dispose()
  }
}
