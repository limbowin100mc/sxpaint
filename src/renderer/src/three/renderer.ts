// One WebGL renderer shared by every 3D layer. Layers render into it and copy
// the result into their own 2D canvas, so the compositor sees plain pixels.

import {
  type Matrix4,
  BackSide, BufferAttribute, CanvasTexture, Color, CubeCamera, DataTexture, DoubleSide, FloatType, HalfFloatType, LinearFilter, Mesh, NoToneMapping,
  RGBAFormat, ShaderMaterial, Vector3, WebGLCubeRenderTarget, WebGLRenderTarget, DataUtils, MeshBasicMaterial, MeshPhysicalMaterial,
  MeshStandardMaterial, NeutralToneMapping, PCFShadowMap, EquirectangularReflectionMapping, PlaneGeometry, PMREMGenerator, RepeatWrapping, Scene,
  ShaderChunk, ShaderLib, SphereGeometry, SRGBColorSpace, WebGLRenderer, type Material, type PerspectiveCamera, type Texture
} from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js'
import type { EnvKind } from './lighting'
import { isStudio, studioTexture } from './studio-light'
import { craftNumbers, CRAFT_EVAL, CRAFT_GLSL, CRAFT_VARYINGS, CRAFT_VERTEX } from './craft'
import { glassScale, resolveMaterial, type PhysicalParams } from './materials'
import { setCraft, setShine } from './path-shine'
import { heightToNormals } from './procedural'
import type { EvalContext, NodeGraph } from './nodes'
import { compileLive, farPictures, liveFragment, liveProblem, stackGraph, type FarPictures, type LiveOutputs, type LiveShader } from './node-shader'
import { extras, forgetLive, free as freeMaterial, isBroken, LiveSet, placeNumbers, retire, takeBake, textureCanvas, type GraphInputs, type LiveOn, type LivePictures, type MaterialWork } from './node-bake'
import { fieldsFor, fieldSteps, runGraph, type GraphJob, type GraphPixels } from './node-worker'
import type { Finish, GradientData, MaterialData, PatternData, SurfaceData, SurfaceKind } from './types'
import { getMesh, meshTexture } from './mesh-store'
import { pictureCanvas } from './pictures'
import { scatterColor, type SssFog } from './sss'
import { withLess } from './resources'
import { breathe, compiled, ContextLostError, countReset, hop, pause } from './slices'

let renderer: WebGLRenderer | null = null
const envMaps = new Map<EnvKind, Texture>()
let maxSize = 8192
let lost = false

export function getRenderer(): WebGLRenderer | null {
  if (renderer) return lost ? null : renderer
  try {
    const canvas = document.createElement('canvas')
    canvas.addEventListener('webglcontextlost', (e) => {
      // Without this the browser never gives the card back.
      e.preventDefault()
      lost = true
      countReset()
      for (const fn of lostFns) fn()
    })
    canvas.addEventListener('webglcontextrestored', () => {
      // three.js sets itself up again in its own listener, which comes after this one.
      void hop().then(() => {
        lost = false
        envMaps.clear()
        for (const [path, maps] of hdris) hdris.set(path, { ...maps, env: prefilter(renderer!, maps.map) })
        for (const fn of backFns) fn()
      })
    })
    renderer = new WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
      premultipliedAlpha: true,
      powerPreference: 'high-performance'
    })
    renderer.setPixelRatio(1)
    renderer.setClearColor(0x000000, 0)
    renderer.outputColorSpace = SRGBColorSpace
    renderer.toneMapping = NeutralToneMapping
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = PCFShadowMap
    // Area lights need their lookup tables before any material compiles.
    RectAreaLightUniformsLib.init()
    const gl = renderer.getContext()
    const dims = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array
    maxSize = Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number, dims[0], dims[1], 8192)
    return renderer
  } catch (err) {
    console.error('[3d] WebGL is unavailable', err)
    renderer = null
    return null
  }
}

// ── A graphics card that was reset ─────────────────────────────────────────
// The driver restarts (a crash, an update, a draw that took too long) and every
// texture and buffer on the card is gone. Pictures with their pixels in main
// memory go up again by themselves; whatever was drawn on the card must be drawn again.

const lostFns = new Set<() => void>()
const backFns = new Set<() => void>()

/** `lost`: drop what lived on the card (freeing it is allowed). `back`: the card is usable again, draw it anew. Returns the unsubscribe. */
export function onContext(when: 'lost' | 'back', fn: () => void): () => void {
  const set = when === 'lost' ? lostFns : backFns
  set.add(fn)
  return () => set.delete(fn)
}

/** Whether the graphics card is away after a reset. */
export const contextLost = (): boolean => lost

/** Waits for the card to come back. False when it hasn't within `ms`. */
export async function contextBack(ms = 15_000): Promise<boolean> {
  // The context is gone a moment before the page is told.
  const away = (): boolean => lost || !!renderer?.getContext().isContextLost()
  const until = performance.now() + ms
  while (away() && performance.now() < until) await pause(50)
  return !away()
}

/** Runs a render; if the card was reset during it, once more with half the slices and memory. A second reset is reported. */
export async function retryAfterReset<T>(render: () => Promise<T>): Promise<T> {
  try {
    if (lost && !(await contextBack())) throw new ContextLostError()
    return await render()
  } catch (err) {
    if (!(err instanceof ContextLostError) || !(await contextBack())) throw err
    return withLess(0.5, render)
  }
}

/** Largest render target edge supported, so huge canvases render downscaled. */
export function maxRenderSize(): number {
  return maxSize
}

// ── Environments ───────────────────────────────────────────────────────────

interface Panel {
  at: [number, number, number]
  size: [number, number]
  color: string
  power: number
}

interface StudioSpec {
  /** Backdrop from below, at eye level and above: [color, brightness]. */
  dome: [[string, number], [string, number], [string, number]]
  panels: Panel[]
}

// Laid out for a key light from the upper left; the scene turns it to follow the light direction.
const STUDIOS: Record<Exclude<EnvKind, 'room'>, StudioSpec> = {
  softbox: {
    dome: [['#8e939f', 0.16], ['#aab0bd', 0.34], ['#dfe3ea', 0.62]],
    panels: [
      { at: [-4.6, 5, 4.6], size: [6.5, 6.5], color: '#ffffff', power: 8.5 },
      { at: [6.2, 1.4, 3], size: [4, 7], color: '#e2eaff', power: 2.2 },
      { at: [0, 8.5, -1], size: [9, 4], color: '#ffffff', power: 3.8 },
      { at: [-6.5, 2.5, -5], size: [3, 8], color: '#ffffff', power: 4.6 },
      { at: [6.8, 3, -5.5], size: [3, 7], color: '#ffffff', power: 3.2 },
      { at: [0, -7.5, 2], size: [12, 8], color: '#ffffff', power: 0.45 }
    ]
  },
  candy: {
    dome: [['#5b3fa8', 0.2], ['#c79bff', 0.36], ['#ffdff0', 0.6]],
    panels: [
      { at: [-4.6, 5, 4.6], size: [6.5, 6.5], color: '#fff6ea', power: 7.5 },
      { at: [6.2, 1.2, 3], size: [4, 7], color: '#ff7fc8', power: 3 },
      { at: [0, 8.5, -1], size: [9, 4], color: '#fff0fa', power: 3 },
      { at: [-6.5, 2.5, -5], size: [3, 8], color: '#6fe0ff', power: 6 },
      { at: [6.8, 3, -5.5], size: [3, 7], color: '#ffe08a', power: 3.4 },
      { at: [0, -7.5, 2], size: [12, 8], color: '#c9a8ff', power: 0.6 }
    ]
  },
  sunset: {
    dome: [['#3a2748', 0.14], ['#ffb070', 0.62], ['#6a78c8', 0.36]],
    panels: [
      { at: [-6.5, 2, 4], size: [4.5, 4.5], color: '#ffb866', power: 11 },
      { at: [6.2, 2.5, 2.5], size: [4, 7], color: '#9fbcff', power: 1.5 },
      { at: [6, 2.5, -6], size: [3, 7], color: '#ff9d4d', power: 5 },
      { at: [0, 8.5, -1], size: [9, 4], color: '#c8cfff', power: 1.4 }
    ]
  },
  night: {
    dome: [['#05060f', 0.2], ['#2a3f8a', 0.24], ['#1b2450', 0.3]],
    panels: [
      { at: [-4.2, 6, 3.2], size: [3.4, 3.4], color: '#cfe0ff', power: 9 },
      { at: [5.5, 3, -6], size: [3, 8], color: '#6f8cff', power: 5 },
      { at: [-6.5, 1.5, -4.5], size: [2.5, 7], color: '#8fb0ff', power: 2.4 }
    ]
  },
  stage: {
    dome: [['#05060a', 0.3], ['#0c0e16', 0.3], ['#1a1d2a', 0.3]],
    panels: [
      { at: [-3.4, 5.2, 5], size: [4.2, 4.2], color: '#ffffff', power: 7.5 },
      { at: [-5.5, 4, -4.2], size: [1.8, 9], color: '#ffffff', power: 9 },
      { at: [5.5, 4, -4.2], size: [1.8, 9], color: '#dfe6ff', power: 7 }
    ]
  }
}

function studioScene(spec: StudioSpec): Scene {
  const scene = new Scene()
  const sphere = new SphereGeometry(40, 48, 24)
  const pos = sphere.getAttribute('position')
  const colors = new Float32Array(pos.count * 3)
  const stops = spec.dome.map(([c, k]) => new Color(c).multiplyScalar(k))
  const c = new Color()
  for (let i = 0; i < pos.count; i++) {
    const t = pos.getY(i) / 40
    if (t < 0) c.copy(stops[1]).lerp(stops[0], Math.min(1, -t * 1.4))
    else c.copy(stops[1]).lerp(stops[2], Math.min(1, t * 1.4))
    colors[i * 3] = c.r
    colors[i * 3 + 1] = c.g
    colors[i * 3 + 2] = c.b
  }
  sphere.setAttribute('color', new BufferAttribute(colors, 3))
  scene.add(new Mesh(sphere, new MeshBasicMaterial({ vertexColors: true, side: BackSide, toneMapped: false })))
  for (const p of spec.panels) {
    const mat = new MeshBasicMaterial({ color: new Color(p.color).multiplyScalar(p.power), side: DoubleSide, toneMapped: false })
    const panel = new Mesh(new PlaneGeometry(p.size[0], p.size[1]), mat)
    panel.position.set(p.at[0], p.at[1], p.at[2])
    panel.lookAt(0, 0, 0)
    scene.add(panel)
  }
  return scene
}

/** Reflections for a scene. `room` is the original studio room. */
export function getEnvironment(kind: EnvKind = 'room'): Texture | null {
  const r = getRenderer()
  if (!r) return null
  let map = envMaps.get(kind)
  if (!map) {
    const pmrem = new PMREMGenerator(r)
    const scene = kind === 'room' ? new RoomEnvironment() : studioScene(STUDIOS[kind])
    map = pmrem.fromScene(scene, kind === 'room' ? 0.04 : 0.035).texture
    pmrem.dispose()
    scene.traverse((o) => {
      const m = o as Mesh
      if (m.isMesh) {
        m.geometry.dispose()
        ;(m.material as Material).dispose()
      }
    })
    envMaps.set(kind, map)
  }
  return map
}

const panoramas = new Map<EnvKind, Texture>()
const panoramaJobs = new Map<EnvKind, Promise<Texture>>()

/**
 * The same surroundings as a panorama (an equirectangular picture with its
 * pixels on the CPU), which is what the path tracer lights scenes with.
 */
export async function getEnvironmentPanorama(kind: EnvKind = 'room'): Promise<Texture | null> {
  const r = getRenderer()
  if (!r) return null
  const done = panoramas.get(kind)
  if (done) return done
  let job = panoramaJobs.get(kind)
  if (!job) panoramaJobs.set(kind, (job = drawPanorama(r, kind).finally(() => panoramaJobs.delete(kind))))
  return job
}

async function drawPanorama(r: WebGLRenderer, kind: EnvKind): Promise<Texture> {
  const cubeTarget = new WebGLCubeRenderTarget(512, { type: HalfFloatType, generateMipmaps: false })
  const camera = new CubeCamera(0.05, 100, cubeTarget)
  const scene = kind === 'room' ? new RoomEnvironment() : studioScene(STUDIOS[kind])
  const target = r.getRenderTarget()
  const toneMapping = r.toneMapping
  // Its shaders first, in the background: compiled as they are drawn with, they held up the window.
  r.toneMapping = NoToneMapping
  r.setRenderTarget(cubeTarget)
  r.compile(scene, camera.children[0] as PerspectiveCamera)
  r.setRenderTarget(target)
  r.toneMapping = toneMapping
  const programs: { isReady(): boolean }[] = []
  scene.traverse((o) => {
    const p = (o as Mesh).isMesh && (r.properties.get((o as Mesh).material) as { currentProgram?: { isReady(): boolean } }).currentProgram
    if (p) programs.push(p)
  })
  await compiled(r, () => programs.map((p) => p.isReady()).every(Boolean), () => true)
  r.toneMapping = NoToneMapping
  camera.update(r, scene)
  r.toneMapping = toneMapping
  await breathe()
  const W = 1024, H = 512
  const flat = new WebGLRenderTarget(W, H, { type: FloatType, format: RGBAFormat, depthBuffer: false, generateMipmaps: false })
  const unwrap = new ShaderMaterial({
    uniforms: { tCube: { value: cubeTarget.texture } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // The path tracer's own panorama layout: u turns around the vertical axis, v runs from the bottom up.
    fragmentShader: `
      uniform samplerCube tCube;
      varying vec2 vUv;
      void main() {
        float theta = (vUv.x - 0.5) * 6.28318530718;
        float phi = (1.0 - vUv.y) * 3.14159265359;
        vec3 dir = vec3(sin(phi) * cos(theta), cos(phi), sin(phi) * sin(theta));
        gl_FragColor = vec4(textureCube(tCube, dir).rgb, 1.0);
      }`,
    depthTest: false,
    depthWrite: false
  })
  const quad = new FullScreenQuad(unwrap)
  const before = r.getRenderTarget()
  r.setRenderTarget(flat)
  quad.render(r)
  const px = new Float32Array(W * H * 4)
  r.readRenderTargetPixels(flat, 0, 0, W, H, px)
  r.setRenderTarget(before)
  quad.dispose()
  unwrap.dispose()
  flat.dispose()
  cubeTarget.dispose()
  scene.traverse((o) => {
    const m = o as Mesh
    if (m.isMesh) {
      m.geometry.dispose()
      ;(m.material as Material).dispose()
    }
  })
  const map = new DataTexture(px, W, H, RGBAFormat, FloatType)
  map.mapping = EquirectangularReflectionMapping
  map.magFilter = map.minFilter = LinearFilter
  map.needsUpdate = true
  panoramas.set(kind, map)
  return map
}

const irradiances = new WeakMap<Texture, Map<string, number>>()

/**
 * Light a surface facing `normal` receives from a panorama (the cosine-weighted
 * sum of its radiance), as luminance. Cached per picture and direction.
 */
export function panoramaIrradiance(map: Texture, normal: Vector3): number {
  const key = `${normal.x.toFixed(3)},${normal.y.toFixed(3)},${normal.z.toFixed(3)}`
  let byDir = irradiances.get(map)
  const hit = byDir?.get(key)
  if (hit !== undefined) return hit
  const img = map.image as { data?: ArrayLike<number>; width: number; height: number }
  const data = img?.data
  if (!data) return 0
  const W = img.width, H = img.height
  const ch = data.length / (W * H)
  const half = map.type === HalfFloatType
  const value = (i: number): number => (half ? DataUtils.fromHalfFloat(data[i] as number) : (data[i] as number))
  // A coarse grid is plenty for a smooth integral.
  const step = Math.max(1, Math.floor(W / 256))
  let sum = 0
  for (let y = 0; y < H; y += step) {
    const v = (y + 0.5) / H
    const phi = (1 - (map.flipY ? 1 - v : v)) * Math.PI
    const sinPhi = Math.sin(phi), cosPhi = Math.cos(phi)
    const dOmega = ((2 * Math.PI) / W) * (Math.PI / H) * sinPhi * step * step
    for (let x = 0; x < W; x += step) {
      const theta = ((x + 0.5) / W - 0.5) * Math.PI * 2
      const dx = sinPhi * Math.cos(theta), dy = cosPhi, dz = sinPhi * Math.sin(theta)
      const c = dx * normal.x + dy * normal.y + dz * normal.z
      if (c <= 0) continue
      const i = (y * W + x) * ch
      const lum = 0.2126 * value(i) + 0.7152 * value(i + 1) + 0.0722 * value(i + 2)
      sum += lum * c * dOmega
    }
  }
  if (!byDir) irradiances.set(map, (byDir = new Map()))
  byDir.set(key, sum)
  return sum
}

// ── Paint: gradients and patterns ──────────────────────────────────────────

const PAINT_PX = 512

function fillGradient(ctx: CanvasRenderingContext2D, g: GradientData, S: number): void {
  let fill: CanvasGradient
  if (g.kind === 'radial') {
    const cx = (g.cx ?? 0.5) * S, cy = (g.cy ?? 0.5) * S
    fill = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(0.01, g.r ?? 0.75) * S)
  } else {
    // Like CSS: the line runs through the middle and reaches the corners.
    const a = ((g.angle ?? 90) * Math.PI) / 180
    const dx = Math.cos(a), dy = Math.sin(a)
    const half = ((Math.abs(dx) + Math.abs(dy)) * S) / 2
    fill = ctx.createLinearGradient(S / 2 - dx * half, S / 2 - dy * half, S / 2 + dx * half, S / 2 + dy * half)
  }
  for (const stop of g.stops) fill.addColorStop(Math.max(0, Math.min(1, stop.at)), stop.color)
  ctx.fillStyle = fill
  ctx.fillRect(0, 0, S, S)
}

function drawPattern(ctx: CanvasRenderingContext2D, p: PatternData, S: number): void {
  const n = Math.max(1, Math.min(64, p.scale ?? 6))
  const cell = S / n
  const ratio = Math.max(0.02, Math.min(0.98, p.ratio ?? 0.5))
  ctx.save()
  ctx.translate(S / 2, S / 2)
  ctx.rotate(((p.angle ?? 0) * Math.PI) / 180)
  ctx.fillStyle = p.color
  ctx.strokeStyle = p.color
  const span = Math.ceil(n * 0.75) + 1
  for (let i = -span; i <= span; i++) {
    if (p.kind === 'stripes') {
      ctx.fillRect(i * cell, -S, cell * ratio, S * 2)
      continue
    }
    if (p.kind === 'zigzag') {
      ctx.lineWidth = cell * ratio * 0.6
      ctx.lineJoin = 'miter'
      ctx.beginPath()
      for (let j = -span * 2; j <= span * 2; j++) {
        const x = j * cell * 0.5, y = i * cell + (j % 2 === 0 ? -cell * 0.22 : cell * 0.22)
        if (j === -span * 2) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
      continue
    }
    if (p.kind === 'grid') {
      const w = cell * ratio * 0.3
      ctx.fillRect(i * cell - w / 2, -S, w, S * 2)
      ctx.fillRect(-S, i * cell - w / 2, S * 2, w)
      continue
    }
    for (let j = -span; j <= span; j++) {
      if (p.kind === 'dots') {
        ctx.beginPath()
        ctx.arc((i + 0.5) * cell, (j + 0.5) * cell, cell * 0.5 * Math.sqrt(ratio) * 0.9, 0, Math.PI * 2)
        ctx.fill()
      } else if ((i + j) % 2 === 0) {
        ctx.fillRect(i * cell, j * cell, cell, cell)
      }
    }
  }
  ctx.restore()
}

/** The object's paint as a square picture: left to right and top to bottom are its width and height. */
function paintTexture(color: string, g: GradientData | undefined, p: PatternData | undefined, S = PAINT_PX): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = S
  const ctx = canvas.getContext('2d')!
  if (g && g.stops.length >= 2) fillGradient(ctx, g, S)
  else {
    ctx.fillStyle = color
    ctx.fillRect(0, 0, S, S)
  }
  if (p) drawPattern(ctx, p, S)
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  texture.anisotropy = 8
  return texture
}

// ── Surface relief ─────────────────────────────────────────────────────────

const reliefCanvases = new Map<SurfaceKind, HTMLCanvasElement>()

function seeded(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A tiling height picture (white is high) for each kind of relief. */
function reliefCanvas(kind: SurfaceKind): HTMLCanvasElement {
  const cached = reliefCanvases.get(kind)
  if (cached) return cached
  const S = 256
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = S
  const ctx = canvas.getContext('2d')!
  const rnd = seeded(kind.length * 7919 + 13)
  ctx.fillStyle = '#808080'
  ctx.fillRect(0, 0, S, S)
  if (kind === 'grain' || kind === 'brushed') {
    const img = ctx.getImageData(0, 0, S, S)
    for (let y = 0; y < S; y++) {
      let run = 0, v = 128
      for (let x = 0; x < S; x++) {
        if (kind === 'grain' || run <= 0) {
          v = 128 + (rnd() - 0.5) * (kind === 'grain' ? 170 : 150)
          run = 6 + Math.floor(rnd() * 40)
        }
        run--
        const i = (y * S + x) * 4
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v
      }
    }
    ctx.putImageData(img, 0, 0)
  } else if (kind === 'hammered') {
    // Soft dents, drawn nine times around the edges so the picture tiles.
    for (let k = 0; k < 90; k++) {
      const x = rnd() * S, y = rnd() * S, r = 10 + rnd() * 18
      for (const ox of [-S, 0, S]) {
        for (const oy of [-S, 0, S]) {
          const g = ctx.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, r)
          g.addColorStop(0, 'rgba(30,30,30,0.85)')
          g.addColorStop(1, 'rgba(128,128,128,0)')
          ctx.fillStyle = g
          ctx.fillRect(x + ox - r, y + oy - r, r * 2, r * 2)
        }
      }
    }
  } else {
    const img = ctx.getImageData(0, 0, S, S)
    const waves = kind === 'fabric' ? 32 : 16
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const a = Math.sin((x / S) * Math.PI * 2 * waves), b = Math.sin((y / S) * Math.PI * 2 * waves)
        const v = kind === 'fabric' ? 128 + 60 * a * (y % 16 < 8 ? 1 : -1) + 60 * b * (x % 16 < 8 ? 1 : -1) : 128 + 120 * b
        const i = (y * S + x) * 4
        img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.max(0, Math.min(255, v))
      }
    }
    ctx.putImageData(img, 0, 0)
  }
  reliefCanvases.set(kind, canvas)
  return canvas
}

const RELIEF_REPEAT: Record<SurfaceKind, number> = { grain: 3, brushed: 1.5, hammered: 2, fabric: 2, ribbed: 1 }

function reliefTexture(s: SurfaceData): CanvasTexture {
  const texture = new CanvasTexture(reliefCanvas(s.kind))
  texture.wrapS = texture.wrapT = RepeatWrapping
  const repeat = Math.max(0.1, s.scale ?? RELIEF_REPEAT[s.kind])
  texture.repeat.set(repeat, repeat)
  texture.anisotropy = 8
  return texture
}

// ── Materials ──────────────────────────────────────────────────────────────

/** Everything about an object that decides its material. */
export interface MaterialSpec {
  color: string
  finish: Finish
  gradient?: GradientData
  pattern?: PatternData
  surface?: SurfaceData
  glow?: number
  opacity?: number
  material?: MaterialData
  /** Flat shapes count as thin walls when see-through, not solid volumes. */
  shape?: string
  /** An imported mesh: its own picture and vertex colours paint it. */
  mesh?: string
  /** 3D paint, composited over the model's UVs (three/paint.ts): replaces the material's own pictures. */
  painted?: BakedMaps
  /** Which texture tile of the mesh this material is for (tiles.ts). */
  tile?: number
  /** Changes whenever `painted` does, so materials are remade. */
  paintKey?: string
  /** A picture shown on the face, cut out by its alpha (a 2D layer as a card). */
  card?: string
  /** Cloth: an open sheet seen from both sides. */
  pointCache?: unknown
  /**
   * The height a displaced shape already has in its geometry (displace.ts), over the same UVs, v = 0 in
   * the first row: relief shades height - amount x coarse, so nothing is counted twice. Shared: don't dispose it.
   */
  coarse?: { texture: DataTexture; amount: number; key: string }
  /** The shape has colours at its corners, which multiply the material's. */
  tinted?: boolean
  /** Not a closed solid: its inside shows. */
  open?: boolean
}

/** Leaves out where nodes sit in the editor and the frames around them: neither changes the picture. */
const dropPlace = (k: string, v: unknown): unknown => (k === 'x' || k === 'y' || k === 'frames' ? undefined : v)

export function materialKey(o: MaterialSpec): string {
  return `${o.color}|${o.finish}|${o.gradient ? JSON.stringify(o.gradient) : ''}|${o.pattern ? JSON.stringify(o.pattern) : ''}|${o.surface ? JSON.stringify(o.surface) : ''}|${o.glow ?? ''}|${o.opacity ?? ''}|${o.material ? JSON.stringify(o.material, dropPlace) : ''}|${o.shape === 'plane' ? 'thin' : ''}${o.material?.craft ? `craft:${o.shape}` : ''}|${o.mesh ?? ''}|${o.paintKey ?? ''}${o.card ? `|card:${o.card}:${pictureCanvas(o.card) ? 1 : 0}` : ''}${o.pointCache ? '|2side' : ''}${o.coarse ? `|raised:${o.coarse.key}` : ''}${o.tinted ? '|tinted' : ''}${o.open ? '|open' : ''}`
}

const lighter = (color: string, by: number): Color => new Color(color).lerp(new Color('#ffffff'), by)

/** Shared by every material: how much of the surroundings' light reaches matte surfaces. */
const envDiffuse = { value: 1 }

/** Set before rendering a scene; see LightPreset.envDiffuse. */
export function setEnvDiffuse(v: number): void {
  envDiffuse.value = Math.max(0, Math.min(1, v))
}

const AMBIENT_FROM = 'iblIrradiance += getIBLIrradiance( geometryNormal );'
const LIGHT_MAPS = ShaderChunk.lights_fragment_maps.replace(AMBIENT_FROM, 'iblIrradiance += getIBLIrradiance( geometryNormal ) * uEnvDiffuse;')

/**
 * Lets the surroundings light matte surfaces less than they show in
 * reflections. Without it a bright studio fills every shadow.
 */
function splitAmbient(m: MeshStandardMaterial, sss?: SssLook, live?: { set: LiveSet; glow: boolean }): void {
  const worked = m.userData.craft as CraftLook | undefined
  if (!live && !worked && !ShaderChunk.lights_fragment_maps.includes(AMBIENT_FROM)) return
  const scatter = sss && SSS_READY ? sss : null
  if (scatter) {
    // Kept on the material, so each draw can say how thick its object is (fitSubsurface).
    m.userData.sssUniforms = {
      uSss: { value: scatter.weight },
      uSssColor: { value: scatter.color },
      uSssWrap: { value: scatter.wrap },
      uSssBack: { value: scatter.back },
      uSssThin: { value: 0.3 },
      uSssRadius: { value: scatter.radius }
    }
  }
  m.onBeforeCompile = (shader) => {
    if (live) {
      Object.assign(shader.uniforms, live.set.uniforms)
      shader.fragmentShader = liveFragment(shader.fragmentShader, live.set.shader, live.glow) ?? shader.fragmentShader
    }
    if (worked) {
      shader.uniforms.uSxCraft = worked.uniform
      drawCraft(shader)
    }
    shader.uniforms.uEnvDiffuse = envDiffuse
    shader.uniforms.uAreaShadows = areaShadows
    let head = '#include <common>\nuniform float uEnvDiffuse;\nuniform float uAreaShadows;'
    let begin = LIGHTS_BEGIN
    if (scatter) {
      Object.assign(shader.uniforms, m.userData.sssUniforms)
      head += '\nuniform float uSss;\nuniform vec3 uSssColor;\nuniform float uSssWrap;\nuniform float uSssBack;\nuniform float uSssThin;\nvec3 sxRaw = vec3( 0.0 );'
      for (const call of SSS_INFO_CALLS) begin = begin.split(call).join(`${call}\n\t\tsxRaw = directLight.color;`)
      shader.fragmentShader = shader.fragmentShader.replace('#include <lights_physical_pars_fragment>', SSS_PARS)
    }
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', head)
      .replace('#include <lights_fragment_maps>', LIGHT_MAPS)
      .replace('#include <lights_fragment_begin>', begin)
  }
  // The graph's code is in the name, so graphs of one shape share a program and others never do.
  const name = `${scatter ? 'sx-split-ambient-area-sss' : 'sx-split-ambient-area'}${live ? `|${live.set.shader.key}${live.glow ? '|glow' : ''}` : ''}${worked ? '|craft' : ''}`
  m.customProgramCacheKey = () => name
}

/** A worked surface (craft.ts) in the raster views: its data, and the numbers the shader reads. */
interface CraftLook {
  spec: Pick<MaterialSpec, 'material' | 'shape'>
  uniform: { value: Vector3[] }
}

const CRAFT_FRAGMENT = `${CRAFT_EVAL}
	normal = normalize( normal + sxAxes * sxTilt );
	#include <lights_physical_fragment>
	#ifdef USE_ANISOTROPY
	if ( dot( sxAlong, sxAlong ) > 0.0 ) {
		vec3 sxT = sxAxes * sxAlong;
		material.anisotropyT = normalize( sxT - normal * dot( normal, sxT ) );
		material.anisotropyB = cross( normal, material.anisotropyT );
	}
	#endif`

function drawCraft(shader: { vertexShader: string; fragmentShader: string }): void {
  shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\n${CRAFT_VARYINGS}`).replace('#include <project_vertex>', `#include <project_vertex>\n${CRAFT_VERTEX}`)
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', () => `#include <common>\n${CRAFT_VARYINGS}\nuniform vec3 uSxCraft[ 5 ];\n${CRAFT_GLSL}`)
    .replace('#include <lights_physical_fragment>', CRAFT_FRAGMENT)
}

/** Before each draw: a worked surface's marks at the object's size now. */
export function fitCraft(material: Material | Material[], size: number): void {
  if (Array.isArray(material)) return
  const look = material.userData.craft as CraftLook | undefined
  if (!look) return
  const n = craftNumbers(look.spec.material!.craft!, size, glassScale(look.spec.material, size), look.spec.shape)
  look.uniform.value.forEach((v, i) => v.fromArray(n, i * 3))
}

/**
 * Subsurface scattering in the quick and high-quality views, which have no light inside objects:
 * light wraps past the shadow line, tinted by the deep colour, and glows through from behind.
 * Both use the light before its shadow (sxRaw), or the object would shadow its own glow.
 * The path tracer scatters it for real (pathtrace.ts).
 */
interface SssLook {
  weight: number
  /** Linear. */
  color: Color
  wrap: number
  back: number
  /** Pixels, at the size the material was resolved for. */
  radius: number
}

/**
 * Before each draw: how much light gets through the object, from its size now
 * against how far light goes inside (a thin leaf glows across, a thick ball
 * only at its rim). Does nothing for materials without subsurface.
 */
export function fitSubsurface(material: Material | Material[], size: number): void {
  if (Array.isArray(material)) return
  const u = material.userData.sssUniforms as { uSssThin: { value: number }; uSssRadius: { value: number } } | undefined
  if (!u) return
  u.uSssThin.value = Math.exp(-Math.max(1, size) / (8 * Math.max(0.1, u.uSssRadius.value)))
}

const SSS_INFO_CALLS = [
  'getPointLightInfo( pointLight, geometryPosition, directLight );',
  'getSpotLightInfo( spotLight, geometryPosition, directLight );',
  'getSunLightInfo( sunLight, directLight );',
  'getDirectionalLightInfo( directionalLight, directLight );'
]
const SSS_FROM = 'vec3 irradiance = dotNL * directLight.color;'
const SSS_READY = ShaderChunk.lights_physical_pars_fragment.split(SSS_FROM).length === 2 &&
  SSS_INFO_CALLS.every((c) => ShaderChunk.lights_fragment_begin.includes(c))
const SSS_PARS = ShaderChunk.lights_physical_pars_fragment.replace(SSS_FROM, `${SSS_FROM}
	{
		float sxNdl = dot( geometryNormal, directLight.direction );
		// Light soaks past the shadow line: the wrapped lighting less the plain.
		float sxSoak = max( saturate( ( sxNdl + uSssWrap ) / ( 1.0 + uSssWrap ) ) - saturate( sxNdl ), 0.0 );
		// And glows through toward the eye when the light is behind: across a thin object,
		// only at the thin rim of a thick one.
		vec3 sxH = normalize( directLight.direction + geometryNormal * 0.45 );
		float sxRim = pow( 1.0 - saturate( dot( geometryNormal, geometryViewDir ) ), 2.0 );
		float sxBack = pow( saturate( dot( geometryViewDir, - sxH ) ), 3.0 ) * uSssBack * mix( sxRim, 1.0, uSssThin );
		// Light that came all the way through has scattered longest: the deep colour, deeper.
		reflectedLight.directDiffuse += uSss * ( sxSoak * uSssColor + sxBack * uSssColor * uSssColor ) * sxRaw * RECIPROCAL_PI;
		irradiance *= 1.0 - 0.3 * uSss;
	}`)

/** The look of a material's subsurface in the raster views, or undefined for none. */
function sssLook(o: MaterialSpec, p: PhysicalParams): SssLook | undefined {
  if (!(p.subsurface > 0) || p.metalness >= 1) return undefined
  const r = Math.max(0.1, p.subsurfaceRadius)
  return {
    weight: p.subsurface * (1 - p.metalness),
    color: new Color(p.subsurfaceColor ?? o.color),
    // A longer reach lets light wrap further round and shine through more.
    wrap: Math.min(0.7, 0.2 + r / 50),
    back: 0.45,
    radius: r
  }
}

/**
 * Area light shadows in the quick view. three.js has no shadow map for area lights, so
 * each visible area light gets a dark spot light at its panel that casts the shadow
 * (scene-layer.ts adds them after every other light, so they are the last spot shadows,
 * in the same order as the area lights), and its light is dimmed by that shadow.
 */
const areaShadows = { value: 0 }

/** Set before rendering a scene: true when its last spot shadows stand for its area lights. */
export function setAreaShadows(on: boolean): void {
  areaShadows.value = on ? 1 : 0
}

const RECT_FROM = 'RE_Direct_RectArea( rectAreaLight,'
const AREA_SHADOW = 'NUM_SPOT_LIGHT_SHADOWS - NUM_RECT_AREA_LIGHTS + UNROLLED_LOOP_INDEX'
const LIGHTS_BEGIN = ShaderChunk.lights_fragment_begin.includes(RECT_FROM)
  ? ShaderChunk.lights_fragment_begin.replace(
      RECT_FROM,
      `#if defined( USE_SHADOWMAP ) && ( NUM_SPOT_LIGHT_SHADOWS >= NUM_RECT_AREA_LIGHTS )
		if ( uAreaShadows > 0.5 && receiveShadow ) {
			spotLightShadow = spotLightShadows[ ${AREA_SHADOW} ];
			rectAreaLight.color *= getShadow( spotShadowMap[ ${AREA_SHADOW} ], spotLightShadow.shadowMapSize, spotLightShadow.shadowIntensity, spotLightShadow.shadowBias, spotLightShadow.shadowRadius, vSpotLightCoord[ ${AREA_SHADOW} ] );
		}
		#endif
		${RECT_FROM}`
    )
  : '#include <lights_fragment_begin>'

/** Size of pictures baked on the processor, px. */
const TEXTURE_PX = 1024
/** And of the ones shown for a moment while a shader compiles: worked out in a few milliseconds. */
const STAND_IN_PX = 128

/** The pictures a material reads instead of single values: paint, roughness and metal, relief. */
export interface BakedMaps {
  map: Texture | null
  /** Green roughness, blue metalness (the glTF layout three.js reads). */
  rm: Texture | null
  /** Relief as a tangent-space normal map. */
  normal: Texture | null
  /** The rm picture's red channel holds ambient occlusion. */
  ao?: boolean
  /** The rm picture's red channel holds the clear coat. */
  coat?: boolean
  emission?: Texture | null
  opacity?: Texture | null
  /** Not pictures but what the material's graph needs to know about the object (paint.ts composePaint). */
  graph?: GraphInputs
}

function canvasTexture(canvas: HTMLCanvasElement, color: boolean): CanvasTexture {
  const t = new CanvasTexture(canvas)
  if (color) t.colorSpace = SRGBColorSpace
  t.anisotropy = 8
  return t
}

const isPainted = (o: MaterialSpec): boolean => (!!o.gradient && o.gradient.stops.length >= 2) || !!o.pattern

/** The maps an object has without its material's graph or textures: 3D paint, a card's picture, a gradient or pattern. */
function plainMaps(o: MaterialSpec, own = true): BakedMaps {
  const out: BakedMaps = { map: null, rm: null, normal: null }
  if (o.painted && !o.painted.graph) return { ...o.painted }
  if (o.card) {
    const pic = pictureCanvas(o.card)
    if (pic) out.map = canvasTexture(pic, true)
  } else if (own && isPainted(o)) out.map = paintTexture(o.color, o.gradient, o.pattern, PAINT_PX)
  return out
}

// ── Graphs and texture stacks ──────────────────────────────────────────────

interface GraphPlan {
  graph: NodeGraph
  on: LiveOn
  /** What the processor reads for the same graph. */
  ctx: EvalContext
  /** Null when it has to be baked on the processor. */
  shader: LiveShader | null
  outputs: LiveOutputs
}

/** The graph an object's material computes (texture stacks are turned into one), or null when it has none. */
function graphPlan(o: MaterialSpec, p: PhysicalParams): GraphPlan | null {
  if (o.card || (o.painted && !o.painted.graph)) return null
  const layers = o.material?.textures ?? []
  if (!o.material?.nodes && !layers.length) return null
  const painted = !o.material?.nodes && isPainted(o)
  const graph = o.material?.nodes ?? stackGraph(layers, {
    color: o.color, roughness: p.roughness, metalness: p.metalness, painted,
    dark: '#' + new Color(o.color).multiplyScalar(0.45).getHexString(), light: '#' + lighter(o.color, 0.25).getHexString()
  })
  const inputs = o.painted?.graph
  const on: LiveOn = {
    ...(inputs ? { inputs } : {}),
    ...(o.coarse ? { coarse: o.coarse } : {}),
    ...(painted ? { paint: { key: `${o.color}|${JSON.stringify(o.gradient ?? '')}|${JSON.stringify(o.pattern ?? '')}`, canvas: () => paintTexture(o.color, o.gradient, o.pattern, TEXTURE_PX).image as HTMLCanvasElement } } : {})
  }
  const ctx: EvalContext = { ...inputs?.ctx }
  let shader: LiveShader | null = compileLive(graph, { place: placeNumbers(inputs), coarse: o.coarse?.amount })
  const { outputs } = shader
  if (isBroken(shader.key) || liveProblem(shader) || !liveFragment(ShaderLib.physical.fragmentShader, shader, true)) shader = null
  return { graph, on, ctx, shader, outputs }
}

/** The processor's work for a plan at a size, and a name for it. */
function graphJob(o: MaterialSpec, p: PhysicalParams, plan: GraphPlan, size: number): { key: string; job: GraphJob; ctx: EvalContext } {
  const c = o.coarse
  const paint = plan.on.paint
  // Pictures still loading are baked grey, which must not be kept for when they are there.
  const loading = plan.graph.nodes.filter((n) => n.type === 'image' && !pictureCanvas(String(n.params?.picture ?? ''))).map((n) => n.id).join()
  return {
    key: `${size}|${p.roughness}|${p.metalness}|${plan.on.inputs?.key ?? ''}|${paint?.key ?? ''}|${c?.key ?? ''}|${loading}|${JSON.stringify(plan.graph, dropPlace)}`,
    job: {
      graph: plan.graph, size, roughness: p.roughness, metalness: p.metalness,
      ...(c ? { coarse: { data: c.texture.image.data as Float32Array, width: c.texture.image.width, amount: c.amount } } : {})
    },
    ctx: { ...plan.ctx, ...(paint ? { paint: () => canvasColors(paint.canvas(), size) } : {}) }
  }
}

/** A canvas's colours at size x size, 0..1, three a pixel. */
function canvasColors(src: HTMLCanvasElement, size: number): Float32Array {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(src, 0, 0, size, size)
  const d = ctx.getImageData(0, 0, size, size).data
  const out = new Float32Array(size * size * 3)
  for (let i = 0; i < size * size; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = d[i * 4 + k] / 255
  return out
}

const pixelCache = new Map<string, GraphPixels>()

function keepPixels(key: string, px: GraphPixels): GraphPixels {
  pixelCache.set(key, px)
  while (pixelCache.size > 3) pixelCache.delete(pixelCache.keys().next().value!)
  return px
}

function pixelTexture(d: Uint8ClampedArray<ArrayBuffer>, color: boolean): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = Math.round(Math.sqrt(d.length / 4))
  canvas.getContext('2d')!.putImageData(new ImageData(d, canvas.width), 0, 0)
  return canvasTexture(canvas, color)
}

/** Maps from a graph's pictures; what the graph leaves empty keeps the object's own paint. */
function mapsOf(o: MaterialSpec, px: GraphPixels, outputs: LiveOutputs): BakedMaps {
  return {
    ...plainMaps(o, !px.color),
    ...(px.color ? { map: pixelTexture(px.color, true) } : {}),
    rm: px.rm ? pixelTexture(px.rm, false) : null,
    normal: px.normal ? pixelTexture(px.normal, false) : null,
    emission: px.emission ? pixelTexture(px.emission, true) : null,
    opacity: px.opacity ? pixelTexture(px.opacity, false) : null,
    coat: outputs.clearcoat
  }
}

/** Bakes a plan on the processor, here and now. */
function bakePlan(o: MaterialSpec, p: PhysicalParams, plan: GraphPlan, size = TEXTURE_PX): BakedMaps {
  const { key, job, ctx } = graphJob(o, p, plan, size)
  const px = pixelCache.get(key) ?? (size === TEXTURE_PX ? keepPixels(key, runGraph(job, ctx)) : runGraph(job, ctx))
  return mapsOf(o, px, plan.outputs)
}

let worker: Worker | null = null
let workerFails = false
const jobs = new Map<number, (px: GraphPixels | null) => void>()
let jobId = 0

let bakeTurn: Promise<unknown> = Promise.resolve()

/** Bakes in a worker, one after another. Null if there is no worker, it failed, or nobody wants the result any more. */
function bakeAway(job: GraphJob, ctx: EvalContext, wanted: () => boolean = () => true): Promise<GraphPixels | null> {
  const mine = bakeTurn.then(async () => {
    // What it reads of the object's shape is worked out here, a few milliseconds at a time.
    let since = performance.now()
    for (const _ of fieldSteps(job.graph, ctx)) {
      if (!wanted()) return null
      if (performance.now() - since < 20) continue
      await pause(4)
      since = performance.now()
    }
    return wanted() ? inWorker(job, ctx) : null
  })
  bakeTurn = mine.catch(() => null)
  return mine
}

function inWorker(job: GraphJob, ctx: EvalContext): Promise<GraphPixels | null> {
  if (!worker && !workerFails) {
    try {
      worker = new Worker(new URL('./node-worker.ts', import.meta.url), { type: 'module' })
      worker.onmessage = ({ data }: MessageEvent<{ id: number; pixels?: GraphPixels; error?: string }>) => {
        if (data.error) console.warn('[3d] a node material could not be baked:', data.error)
        jobs.get(data.id)?.(data.pixels ?? null)
        jobs.delete(data.id)
      }
      worker.onerror = (e) => {
        e.preventDefault()
        workerFails = true
        worker = null
        for (const done of jobs.values()) done(null)
        jobs.clear()
      }
    } catch {
      workerFails = true
    }
  }
  if (!worker) return Promise.resolve(null)
  const id = ++jobId
  return new Promise((done) => {
    jobs.set(id, done)
    worker!.postMessage({ ...job, id, fields: fieldsFor(job.graph, job.size, ctx) })
  })
}

function normalTexture(h: Float32Array, size: number, strength: number): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  const img = ctx.createImageData(size, size)
  img.data.set(heightToNormals(h, size, strength))
  ctx.putImageData(img, 0, 0)
  return canvasTexture(canvas, false)
}

/** The surface relief as a normal map, for the path tracer, which can't read bump maps. */
function reliefNormals(s: SurfaceData): CanvasTexture {
  const canvas = reliefCanvas(s.kind)
  const S = canvas.width
  const px = canvas.getContext('2d')!.getImageData(0, 0, S, S).data
  const h = new Float32Array(S * S)
  for (let i = 0; i < S * S; i++) h[i] = px[i * 4] / 255
  // Matches the raster bump's height: bumpScale is strength x 6 there.
  const t = normalTexture(h, S, Math.max(0, Math.min(1, s.strength ?? 0.5)) * 0.9)
  t.wrapS = t.wrapT = RepeatWrapping
  const repeat = Math.max(0.1, s.scale ?? RELIEF_REPEAT[s.kind])
  t.repeat.set(repeat, repeat)
  return t
}

/** Settings shared by both kinds of material: everything but see-through-ness and relief. */
function physicalBase(o: MaterialSpec, p: PhysicalParams, maps: BakedMaps, live?: LiveOutputs): MeshPhysicalMaterial {
  // A baked paint already holds the colour; a model's own picture is tinted by it instead.
  const colored = !!maps.map || !!live?.color, rough = !!maps.rm || !!live?.roughness || !!live?.metalness
  const own = colored ? null : meshTexture(o.mesh, 'map', o.tile)
  const map = maps.map ?? own
  // A model's own roughness-metal and normal pictures, unless a material texture replaces them.
  const ownOrm = rough ? null : meshTexture(o.mesh, 'ormMap', o.tile)
  const ownNormal = maps.normal || live?.relief ? null : meshTexture(o.mesh, 'normalMap', o.tile)
  const m = new MeshPhysicalMaterial({
    color: colored ? new Color('#ffffff') : new Color(o.color),
    vertexColors: !!o.tinted || !!(o.mesh && getMesh(o.mesh)?.colors),
    ...(o.open ? { side: DoubleSide } : {}),
    map,
    roughness: maps.rm ? 1 : p.roughness,
    metalness: maps.rm ? 1 : p.metalness,
    roughnessMap: maps.rm ?? ownOrm,
    metalnessMap: maps.rm ?? ownOrm,
    clearcoat: maps.coat || live?.clearcoat ? 1 : p.clearcoat,
    clearcoatMap: maps.coat ? maps.rm : null,
    clearcoatRoughness: p.clearcoatRoughness,
    sheen: p.sheen,
    sheenRoughness: p.sheenRoughness,
    sheenColor: p.sheenColor ? new Color(p.sheenColor) : lighter(o.color, p.sheenLift),
    iridescence: p.iridescence,
    iridescenceIOR: p.iridescenceIOR,
    iridescenceThicknessMinimum: p.iridescenceRange[0],
    iridescenceThicknessMaximum: p.iridescenceRange[1],
    anisotropy: p.anisotropy,
    anisotropyRotation: (p.anisotropyRotation * Math.PI) / 180,
    specularIntensity: p.specular,
    specularColor: new Color(p.specularColor),
    ior: p.ior,
    envMapIntensity: p.envIntensity
  })
  // Baked ambient occlusion rides in the red channel of the roughness-metal picture.
  if (maps.ao && maps.rm) m.aoMap = maps.rm
  else if (ownOrm && o.mesh && getMesh(o.mesh)?.occlusion) m.aoMap = ownOrm
  if (maps.normal) m.normalMap = maps.normal
  else if (ownNormal) {
    m.normalMap = ownNormal
    const s = o.mesh ? getMesh(o.mesh)?.normalScale : undefined
    if (s) m.normalScale.set(s[0], s[1])
  }
  if (maps.emission || live?.emission) {
    // The graph's glow, as strong as the object's own or plainly on.
    m.emissive = new Color('#ffffff')
    m.emissiveMap = maps.emission ?? null
    m.emissiveIntensity = p.emissive > 0 ? p.emissive : 1
  } else if (p.emissive > 0) {
    m.emissive = map || colored ? new Color('#ffffff') : new Color(o.color)
    m.emissiveMap = map
    m.emissiveIntensity = p.emissive
  }
  if (maps.opacity || live?.opacity) {
    m.alphaMap = maps.opacity ?? null
    cutOut(m)
  }
  return m
}

/** A card's picture shows from both sides, and its clear pixels are holes (shadows too). */
function cutOut(m: MeshPhysicalMaterial | Material): void {
  if (!(m instanceof MeshPhysicalMaterial)) return
  m.transparent = true
  m.alphaTest = 0.04
  m.side = DoubleSide
}

/** A material for the fast and high-quality renders. Its patterns are worked out as it is drawn where they can be (see MaterialWork). */
export function makeMaterial(o: MaterialSpec): Material {
  const p = resolveMaterial(o)
  const plan = graphPlan(o, p)
  if (!plan) return rasterMaterial(o, p, plainMaps(o))
  return plan.shader ? liveMaterial(o, p, plan, plan.shader) : bakedMaterial(o, p, plan)
}

function rasterMaterial(o: MaterialSpec, p: PhysicalParams, maps: BakedMaps, live?: LiveSet): MeshPhysicalMaterial {
  const outputs = live?.shader.outputs
  const m = physicalBase(o, p, maps, outputs)
  if (o.pointCache) m.side = DoubleSide
  if (p.transmission > 0) {
    // Rasterized glass can't see the canvas through itself; blending stands in for refraction.
    m.transparent = true
    m.opacity = 1 - 0.58 * p.transmission
    m.side = DoubleSide
    m.depthWrite = false
  }
  if (o.opacity !== undefined && o.opacity < 0.999) {
    m.transparent = true
    m.opacity = Math.max(0, Math.min(1, o.opacity)) * m.opacity
    m.depthWrite = m.opacity > 0.6
  }
  if (o.card) cutOut(m)
  if (o.surface && !maps.normal && !outputs?.relief) {
    m.bumpMap = reliefTexture(o.surface)
    m.bumpScale = Math.max(0, Math.min(1, o.surface.strength ?? 0.5)) * 6
  }
  if (o.material?.craft && !o.card) {
    m.userData.craft = { spec: { material: o.material, shape: o.shape }, uniform: { value: Array.from({ length: 5 }, () => new Vector3()) } } satisfies CraftLook
    fitCraft(m, 200)
  }
  if (live || m.userData.craft) m.defines = { ...m.defines, USE_UV: '' }
  splitAmbient(m, sssLook(o, p), live && { set: live, glow: p.emissive > 0 })
  return m
}

/** What each material with a graph was made from, and its version with pictures (see withPictures). */
const specs = new WeakMap<Material, MaterialSpec>()
const pictured = new WeakMap<Material, MeshPhysicalMaterial>()
/** Pictures made for files, by what is on them: objects that look the same share theirs, so a file holds each once. */
const filePictures = new Map<string, WeakRef<Texture>>()

const setWork = (m: Material, work: MaterialWork): void => void extras.set(m, { work })

function standIn(o: MaterialSpec, p: PhysicalParams, plan: GraphPlan): Material {
  // Shape and picture nodes are worked out at their own size only: without them the look is near enough for a moment.
  return rasterMaterial(o, p, bakePlan(o, p, { ...plan, ctx: {} }, STAND_IN_PX))
}

function liveMaterial(o: MaterialSpec, p: PhysicalParams, plan: GraphPlan, shader: LiveShader): Material {
  const set = new LiveSet(shader, plan.on)
  const m = rasterMaterial(o, p, plainMaps(o, !shader.outputs.color), set)
  // What the pattern looks like from afar. Shadows of a see-through one read a picture too: they are drawn by three.js's own shader.
  const names = farPictures(shader)
  const far = names || shader.outputs.opacity ? takeBake(shader, plan.on, TEXTURE_PX, { base: p, ...(names ? {} : { only: ['opacity'] }) }) : null
  if (far) m.alphaMap = far.bake.opacity
  if (names) {
    set.uniforms.uSxFar = { value: far ? 1 : 0 }
    for (const [part, name] of Object.entries(names)) set.uniforms[name] = { value: far?.bake[part as keyof FarPictures] ?? null }
  }
  const free = (): void => {
    set.dispose()
    far?.bake.release()
  }
  setWork(m, {
    shader: shader.key,
    step: (r, wait) => set.prepare(r, wait) && (!far || far.step(wait)),
    giveUp: () => {
      free()
      becomeBaked(m, o, p, plan)
    },
    standIn: () => standIn(o, p, plan),
    dispose: free
  })
  specs.set(m, o)
  return m
}

/** A material whose graph is baked on the processor, in a worker: pictures come in when they are done. */
function bakedMaterial(o: MaterialSpec, p: PhysicalParams, plan: GraphPlan): Material {
  const m = rasterMaterial(o, p, { map: null, rm: null, normal: null })
  becomeBaked(m, o, p, plan)
  specs.set(m, o)
  return m
}

/** What tells one of our materials from another, besides colours that never change. */
const LOOK = [
  'color', 'map', 'roughness', 'metalness', 'roughnessMap', 'metalnessMap', 'aoMap', 'normalMap', 'normalScale', 'bumpMap', 'bumpScale', 'emissive', 'emissiveMap',
  'emissiveIntensity', 'alphaMap', 'alphaTest', 'clearcoat', 'clearcoatMap', 'transparent', 'opacity', 'side', 'depthWrite', 'defines', 'onBeforeCompile', 'customProgramCacheKey'
] as const

function becomeBaked(m: MeshPhysicalMaterial, o: MaterialSpec, p: PhysicalParams, plan: GraphPlan): void {
  let done = false, asked = false, gone = false
  const { key, job, ctx } = graphJob(o, p, plan, TEXTURE_PX)
  const take = (px: GraphPixels): void => {
    if (done || gone) return
    done = true
    const next = rasterMaterial(o, p, mapsOf(o, px, plan.outputs))
    for (const k of LOOK) (m as unknown as Record<string, unknown>)[k] = next[k]
    m.userData.sssUniforms = next.userData.sssUniforms
    m.userData.craft = next.userData.craft
    m.needsUpdate = true
  }
  setWork(m, {
    shader: null,
    step: (_, wait) => {
      const known = pixelCache.get(key)
      if (known) take(known)
      else if (!done && wait) take(keepPixels(key, runGraph(job, ctx)))
      else if (!asked) {
        asked = true
        void bakeAway(job, ctx, () => !gone && !done).then((px) => {
          if (!gone && !done) take(keepPixels(key, px ?? runGraph(job, ctx)))
        })
      }
      return done
    },
    giveUp: () => undefined,
    standIn: () => standIn(o, p, plan),
    dispose: () => (gone = true)
  })
}

/** How large the pictures for a file are, px, when nobody says. */
const FILE_PX = 2048

/** A material whose patterns are pictures: files and mesh tools can't run its shader. The caller must not dispose it. */
export function withPictures(m: Material, size = FILE_PX): Material {
  const o = specs.get(m)
  if (!o) return m
  const known = pictured.get(m)
  if (known) return known
  const p = resolveMaterial(o)
  const { maps, release, key } = bakedMaps(o, p, size)
  const canvas = (part: 'map' | 'rm' | 'normal' | 'emission' | 'opacity', color = false): Texture | null => {
    const t = maps[part]
    if (!t?.isRenderTargetTexture) return t ?? null
    const name = `${part}|${key}`, had = filePictures.get(name)?.deref()
    if (had) return had
    const made = canvasTexture(textureCanvas(t), color)
    // As the material repeats in the view: a file would smear its last row of pixels otherwise.
    made.wrapS = made.wrapT = RepeatWrapping
    filePictures.set(name, new WeakRef(made))
    for (const [k, ref] of filePictures) if (!ref.deref()) filePictures.delete(k)
    return made
  }
  const out = rasterMaterial(o, p, { ...maps, map: canvas('map', true), rm: canvas('rm'), normal: canvas('normal'), emission: canvas('emission', true), opacity: canvas('opacity') })
  release()
  pictured.set(m, out)
  return out
}

/** A material's maps with its graph drawn into pictures of `size` px, on the graphics card where it can be. */
function bakedMaps(o: MaterialSpec, p: PhysicalParams, size: number): { maps: BakedMaps; release: () => void; key?: string } {
  const plan = graphPlan(o, p)
  if (!plan) return { maps: plainMaps(o), release: () => undefined }
  const baked = plan.shader && takeBake(plan.shader, plan.on, size, { base: p })
  if (baked && baked.finish()) return { maps: liveMaps(o, baked.bake, plan.outputs), release: baked.bake.release, key: baked.key }
  baked?.bake.release()
  return { maps: bakePlan(o, p, plan), release: () => undefined }
}

const liveMaps = (o: MaterialSpec, b: LivePictures, outputs: LiveOutputs): BakedMaps => ({
  ...plainMaps(o, !b.color), ...(b.color ? { map: b.color } : {}), rm: b.rm, normal: b.normal, emission: b.emission, opacity: b.opacity, coat: outputs.clearcoat
})

/**
 * Draws the pictures makePathMaterial will need, in short bursts. Null when
 * they are there already; otherwise resolves when they are.
 */
export function preparePathMaterial(o: MaterialSpec, size: number): Promise<void> | null {
  const p = resolveMaterial(o)
  const plan = graphPlan(o, p)
  if (!plan) return null
  const baked = plan.shader && takeBake(plan.shader, plan.on, size, { base: p })
  if (baked) {
    if (baked.bake.ready()) {
      baked.bake.release()
      return null
    }
    return baked.work().then(() => baked.bake.release())
  }
  const { key, job, ctx } = graphJob(o, p, plan, TEXTURE_PX)
  if (pixelCache.has(key)) return null
  return bakeAway(job, ctx).then((px) => void keepPixels(key, px ?? runGraph(job, ctx)))
}

/** How many pictures of one size a material's graph makes for the path tracer: 0 without a graph. */
export function pathPictures(o: MaterialSpec): number {
  const g = graphPlan(o, resolveMaterial(o))?.outputs
  return g ? [g.color, g.roughness || g.metalness || g.clearcoat, g.relief, g.emission, g.opacity].filter(Boolean).length : 0
}

/**
 * A material for the path tracer: the same settings, with real transmission
 * and refraction, and relief as a normal map (the path tracer reads no bump maps).
 * `size`: of the pictures a graph is drawn into, px.
 */
export function makePathMaterial(o: MaterialSpec, size = FILE_PX): MeshPhysicalMaterial {
  const p = resolveMaterial(o)
  const { maps, release } = bakedMaps(o, p, size)
  if (!maps.normal && o.surface) maps.normal = reliefNormals(o.surface)
  const m = physicalBase(o, p, maps)
  extras.set(m, { release })
  m.transmission = p.transmission
  if (p.transmission > 0) {
    // A solid needs some thickness to refract; a flat shape stays a thin wall.
    m.thickness = o.shape === 'plane' ? 0 : Math.max(1, p.thickness)
    m.attenuationColor = new Color(p.attenuationColor)
    m.attenuationDistance = p.attenuationDistance
  }
  m.envMapIntensity = 1
  if (o.opacity !== undefined && o.opacity < 0.999) {
    m.transparent = true
    m.opacity = Math.max(0, Math.min(1, o.opacity))
  }
  // The tracer takes anything over the limit as solid. Without one, half-clear lets half the light through.
  if (maps.opacity) m.alphaTest = 0
  if (o.card) cutOut(m)
  else subsurfaceSkin(m, o, p)
  return m
}

/**
 * A subsurface object traces as a clear skin over a scattering fog (sss.ts): the
 * skin refracts light in and out, so it is see-through by the subsurface weight
 * and its colour moves to white (the fog gives the colour). Flat shapes, cards,
 * cloth and metal have no inside to scatter in and keep their surface.
 */
function subsurfaceSkin(m: MeshPhysicalMaterial, o: MaterialSpec, p: PhysicalParams): void {
  const w = p.subsurface * (1 - p.metalness)
  if (!(w > 0) || o.shape === 'plane' || o.pointCache || p.transmission > 0) return
  const look = new Color(p.subsurfaceColor ?? o.color)
  const fog: SssFog = { look, albedo: scatterColor(look), density: 1 / Math.max(0.1, p.subsurfaceRadius) }
  m.userData.sss = fog
  m.transmission = w
  m.thickness = 1
  m.color.lerp(new Color(1, 1, 1), w)
  // Its roughness stays: a rough skin blurs what refracts through it, as it should.
}

/**
 * Sets a path material's thickness and attenuation for the object's size now
 * (materials.ts glassSize): the path material is cached across resizes, so
 * the scene calls this each time it hands the tracer its meshes.
 */
export function fitGlass(m: MeshPhysicalMaterial, o: MaterialSpec, size: number, at?: Matrix4): void {
  const p = resolveMaterial(o, size)
  setShine(m, p.edge)
  if (o.material?.craft && at && !o.card) setCraft(m, craftNumbers(o.material.craft, size, glassScale(o.material, size), o.shape), at)
  const fog = m.userData.sss as SssFog | undefined
  if (fog) fog.density = 1 / Math.max(0.1, p.subsurfaceRadius)
  if (p.transmission <= 0) return
  m.thickness = o.shape === 'plane' ? 0 : Math.max(1, p.thickness)
  m.attenuationDistance = p.attenuationDistance
}

/** Frees a material from makeMaterial or makePathMaterial, with the pictures it may carry. */
export function disposeMaterial(material: Material): void {
  const m = material as MeshPhysicalMaterial
  // A model's own pictures, 3D paint and pictures of live materials are shared, and freed by their owners.
  for (const t of new Set([m.map, m.bumpMap, m.normalMap, m.roughnessMap, m.emissiveMap, m.alphaMap, m.clearcoatMap])) if (t && !t.userData.shared) t.dispose()
  const { work, release } = extras.get(m) ?? {}
  work?.dispose()
  release?.()
  extras.delete(m)
  const files = pictured.get(m)
  if (files) disposeMaterial(files)
  pictured.delete(m)
  specs.delete(m)
  // Its shader is kept for the next material like it.
  if (work?.shader) retire(m)
  else freeMaterial(m)
}
onContext('back', forgetLive)

// ── HDRI surroundings ───────────────────────────────────────────────────────

export interface HdriMaps {
  /** Prefiltered for lighting and reflections. */
  env: Texture
  /** The picture itself, for the background. */
  map: Texture
}

const hdris = new Map<string, HdriMaps>()
const hdriLoads = new Map<string, Promise<HdriMaps>>()
const hdriErrors = new Map<string, string>()

/** The HDRI at `path` if it is loaded, or null (a load is started if none is running). */
export function getHdri(path: string, onLoad?: () => void): HdriMaps | null {
  const done = hdris.get(path)
  if (done) return done
  if (isStudio(path) && !hdriErrors.has(path)) {
    // Worked out on the spot: no file to wait for.
    const r = getRenderer()
    if (!r) return null
    try {
      return keepStudio(r, path)
    } catch (err) {
      hdriErrors.set(path, (err as Error).message)
      return null
    }
  }
  if (!hdriErrors.has(path)) void loadHdri(path).then(() => onLoad?.(), () => onLoad?.())
  return null
}

/** Why the HDRI at `path` couldn't be loaded, if it couldn't. */
export function hdriError(path: string): string | undefined {
  return hdriErrors.get(path)
}

function prefilter(r: WebGLRenderer, map: Texture): Texture {
  const pmrem = new PMREMGenerator(r)
  const env = pmrem.fromEquirectangular(map).texture
  pmrem.dispose()
  return env
}

/** How many studios stay ready: trying many must not fill the graphics memory. */
const STUDIOS_KEPT = 6

/** Makes the surroundings a `studio:` path describes. */
function keepStudio(r: WebGLRenderer, path: string): HdriMaps {
  const map = studioTexture(path), maps = { env: prefilter(r, map), map }
  const old = [...hdris.keys()].filter(isStudio)
  for (const k of old.slice(0, Math.max(0, old.length + 1 - STUDIOS_KEPT))) {
    const m = hdris.get(k)!
    m.env.dispose()
    m.map.dispose()
    hdris.delete(k)
  }
  hdris.set(path, maps)
  return maps
}

/** Loads an .hdr or .exr file into lighting and background textures. */
export function loadHdri(path: string): Promise<HdriMaps> {
  const done = hdris.get(path)
  if (done) return Promise.resolve(done)
  let p = hdriLoads.get(path)
  if (p) return p
  p = (async () => {
    const r = getRenderer()
    if (!r) throw new Error('3D rendering is not available on this computer.')
    if (isStudio(path)) return keepStudio(r, path)
    const file = await window.sxpaint?.readFile(path)
    if (!file) throw new Error(`Couldn't read ${path}.`)
    const exr = /\.exr$/i.test(path)
    if (!exr && !/\.hdr$/i.test(path)) throw new Error('An HDRI must be an .hdr or .exr file.')
    const url = URL.createObjectURL(new Blob([file.data as BlobPart]))
    try {
      const { HDRLoader } = await import('three/examples/jsm/loaders/HDRLoader.js')
      const { EXRLoader } = await import('three/examples/jsm/loaders/EXRLoader.js')
      const map = await (exr ? new EXRLoader() : new HDRLoader()).loadAsync(url)
      map.mapping = EquirectangularReflectionMapping
      const maps = { env: prefilter(r, map), map }
      hdris.set(path, maps)
      return maps
    } catch (err) {
      throw new Error(`${path.split(/[\\/]/).pop()} isn't an HDR picture sxpaint can read (${(err as Error).message}).`)
    } finally {
      URL.revokeObjectURL(url)
    }
  })()
  hdriLoads.set(path, p)
  p.then(
    () => hdriLoads.delete(path),
    (err: Error) => {
      hdriLoads.delete(path)
      hdriErrors.set(path, err.message)
    }
  )
  return p
}
