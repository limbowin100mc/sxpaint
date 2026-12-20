// One WebGL renderer shared by every 3D layer. Layers render into it and copy
// the result into their own 2D canvas, so the compositor sees plain pixels.

import {
  BackSide, BufferAttribute, CanvasTexture, Color, DoubleSide, Mesh, MeshBasicMaterial, MeshPhysicalMaterial,
  MeshStandardMaterial, NeutralToneMapping, PCFShadowMap, EquirectangularReflectionMapping, PlaneGeometry, PMREMGenerator, RepeatWrapping, Scene,
  ShaderChunk, SphereGeometry, SRGBColorSpace, WebGLRenderer, type Material, type Texture
} from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js'
import type { EnvKind } from './lighting'
import type { Finish, GradientData, PatternData, SurfaceData, SurfaceKind } from './types'

let renderer: WebGLRenderer | null = null
const envMaps = new Map<EnvKind, Texture>()
let maxSize = 8192
let lost = false

export function getRenderer(): WebGLRenderer | null {
  if (renderer) return lost ? null : renderer
  try {
    const canvas = document.createElement('canvas')
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      lost = true
    })
    canvas.addEventListener('webglcontextrestored', () => {
      lost = false
      envMaps.clear()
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
function paintTexture(color: string, g: GradientData | undefined, p: PatternData | undefined): CanvasTexture {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = PAINT_PX
  const ctx = canvas.getContext('2d')!
  if (g && g.stops.length >= 2) fillGradient(ctx, g, PAINT_PX)
  else {
    ctx.fillStyle = color
    ctx.fillRect(0, 0, PAINT_PX, PAINT_PX)
  }
  if (p) drawPattern(ctx, p, PAINT_PX)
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
}

export function materialKey(o: MaterialSpec): string {
  return `${o.color}|${o.finish}|${o.gradient ? JSON.stringify(o.gradient) : ''}|${o.pattern ? JSON.stringify(o.pattern) : ''}|${o.surface ? JSON.stringify(o.surface) : ''}|${o.glow ?? ''}|${o.opacity ?? ''}`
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
function splitAmbient(m: MeshStandardMaterial): void {
  if (!ShaderChunk.lights_fragment_maps.includes(AMBIENT_FROM)) return
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uEnvDiffuse = envDiffuse
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uEnvDiffuse;')
      .replace('#include <lights_fragment_maps>', LIGHT_MAPS)
  }
  m.customProgramCacheKey = () => 'sx-split-ambient'
}

export function makeMaterial(o: MaterialSpec): Material {
  // A gradient or pattern takes the place of the color: white lets the picture through unchanged.
  const painted = (o.gradient && o.gradient.stops.length >= 2) || !!o.pattern
  const map = painted ? paintTexture(o.color, o.gradient, o.pattern) : null
  const paint = map ? { color: new Color('#ffffff'), map } : { color: new Color(o.color) }
  let m: MeshStandardMaterial
  switch (o.finish) {
    case 'gloss':
      m = new MeshPhysicalMaterial({ ...paint, roughness: 0.28, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.06 })
      break
    case 'dull-metal':
      m = new MeshStandardMaterial({ ...paint, roughness: 0.48, metalness: 1 })
      break
    case 'polished-metal':
      m = new MeshStandardMaterial({ ...paint, roughness: 0.1, metalness: 1 })
      break
    case 'satin-metal':
      m = new MeshStandardMaterial({ ...paint, roughness: 0.28, metalness: 1 })
      break
    case 'chrome':
      m = new MeshStandardMaterial({ ...paint, roughness: 0.03, metalness: 1 })
      break
    case 'soft-plastic':
      m = new MeshPhysicalMaterial({
        ...paint, roughness: 0.42, metalness: 0, clearcoat: 0.3, clearcoatRoughness: 0.42,
        sheen: 0.55, sheenRoughness: 0.45, sheenColor: lighter(o.color, 0.55)
      })
      break
    case 'clay':
      m = new MeshPhysicalMaterial({ ...paint, roughness: 0.78, metalness: 0, sheen: 0.9, sheenRoughness: 0.75, sheenColor: lighter(o.color, 0.35) })
      break
    case 'rubber':
      m = new MeshPhysicalMaterial({ ...paint, roughness: 0.62, metalness: 0, specularIntensity: 0.55 })
      break
    case 'velvet':
      m = new MeshPhysicalMaterial({ ...paint, roughness: 1, metalness: 0, sheen: 1, sheenRoughness: 0.3, sheenColor: lighter(o.color, 0.6) })
      break
    case 'pearl':
      m = new MeshPhysicalMaterial({
        ...paint, roughness: 0.22, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.08,
        iridescence: 1, iridescenceIOR: 1.7, iridescenceThicknessRange: [180, 520]
      })
      break
    case 'glass':
      m = new MeshPhysicalMaterial({
        ...paint, roughness: 0.04, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 1.6,
        transparent: true, opacity: 0.42, side: DoubleSide, depthWrite: false
      })
      break
    case 'glow':
      m = new MeshStandardMaterial({ ...paint, roughness: 0.55, metalness: 0 })
      break
    default:
      m = new MeshStandardMaterial({ ...paint, roughness: 0.86, metalness: 0 })
  }
  const glow = Math.max(0, o.glow ?? (o.finish === 'glow' ? 2 : 0))
  if (glow > 0) {
    m.emissive = map ? new Color('#ffffff') : new Color(o.color)
    m.emissiveMap = map
    m.emissiveIntensity = glow
  }
  if (o.opacity !== undefined && o.opacity < 0.999) {
    m.transparent = true
    m.opacity = Math.max(0, Math.min(1, o.opacity))
    m.depthWrite = m.opacity > 0.6
  }
  if (o.surface) {
    m.bumpMap = reliefTexture(o.surface)
    m.bumpScale = Math.max(0, Math.min(1, o.surface.strength ?? 0.5)) * 6
  }
  splitAmbient(m)
  return m
}

/** Frees a material from makeMaterial, with the pictures it may carry. */
export function disposeMaterial(material: Material): void {
  const m = material as MeshStandardMaterial
  m.map?.dispose()
  m.bumpMap?.dispose()
  material.dispose()
}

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
  if (!hdriErrors.has(path)) void loadHdri(path).then(() => onLoad?.(), () => onLoad?.())
  return null
}

/** Why the HDRI at `path` couldn't be loaded, if it couldn't. */
export function hdriError(path: string): string | undefined {
  return hdriErrors.get(path)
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
      const pmrem = new PMREMGenerator(r)
      const env = pmrem.fromEquirectangular(map).texture
      pmrem.dispose()
      const maps = { env, map }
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
