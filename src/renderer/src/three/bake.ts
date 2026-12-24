// Maps baked over a model's UV layout, for 3D painting. For every texel of
// the texture: where it is on the model (position and normal, object space),
// how curved the surface is there (edges and cavities), and how much light can
// reach it (ambient occlusion). Painting projects strokes through the position
// map, and paint masks come from curvature and occlusion.
//
// Texel i is (x, y) = (i % S, floor(i / S)); y runs down the picture, which is
// v in glTF's layout (textures here use flipY = false).

import {
  Color, BufferGeometry, Matrix3, DoubleSide, FloatType, Matrix4, Mesh, NearestFilter, NoBlending, OrthographicCamera,
  RGBAFormat, Scene, ShaderMaterial, Vector3, WebGLRenderTarget, AdditiveBlending, LinearFilter, type WebGLRenderer
} from 'three'
import { getRenderer } from './renderer'
import { hop, Pacer } from './slices'
import { nativeHasEmbree, nativeOcclusion, nativeRaycast, nativeThickness } from '../engine/native'

/** One tile of a layout spread over grid x grid texture tiles (tiles.ts): its number, left to right, then down. -1 is all of them at once. */
export interface BakeTile {
  index: number
  grid: number
}

export interface BakeData {
  size: number
  /** The part of the layout this covers; unset: all of it. */
  tile?: BakeTile
  /** 1 where a texel lies on the model. */
  covered: Uint8Array
  /** Object-space position (true size, around the centre) and unit normal per texel. */
  position: Float32Array
  normal: Float32Array
  /** Signed curvature, about -0.5..0.5 (see vertexCurvature): above 0 convex (edges), below 0 concave (creases). */
  curvature: Float32Array
  /** The curvature that counts as a full edge, and as a full cavity (see curvatureScale). */
  edgeScale: number
  cavityScale: number
  /** For a texel off the model: the nearest covered texel, to copy, so filtering and smaller mip levels find paint, not the background. -1 none. */
  fillFrom: Int32Array
  /** The longest side, object units. */
  extent: number
  /** 0 (fully hidden) to 1 (open), made on first use. */
  occlusion?: Float32Array
  /** Rays per texel of a ray-traced occlusion (bakeOcclusionNative); unset for the GPU bake. */
  occlusionRays?: number
  /**
   * Large maps are worked out on first use: these are the steps to do that a
   * little at a time (each `yield` is a place to stop). Unset: all is there.
   */
  need?(what: 'position' | 'normal' | 'curvature' | 'fillFrom'): Generator<void>
  /** Lets go of the position and normal maps, by far the largest. */
  forget?(): void
}

const cache = new Map<string, BakeData>()

/** How far around each point curvature looks, as a share of the object's longest side. */
export const CURVE_REACH = 0.05

/** Shapes bending less than this everywhere (a big ball) count as having no edges. */
const CURVE_FLOOR = 0.06

/** Places a tile of the layout (uTile: column, row, share of the target one tile fills) over the target. */
export const TILE_UV = 'vec2 tileUv(vec2 p, vec3 t) { return (p - t.xy) * t.z; }'

/** The uTile uniform for a tile, or for the whole layout. */
export const tileUniform = (tile?: BakeTile): Vector3 =>
  !tile ? new Vector3(0, 0, 1) : tile.index < 0 ? new Vector3(0, 0, 1 / tile.grid) : new Vector3(tile.index % tile.grid, Math.floor(tile.index / tile.grid), 1)

const UV_VERT = /* glsl */ `
uniform vec3 uSize;
uniform vec3 uTile;
varying vec3 vPos;
varying vec3 vNrm;
${TILE_UV}
void main() {
  vPos = position * uSize;
  vNrm = normal / uSize;
  gl_Position = vec4(tileUv(uv, uTile) * 2.0 - 1.0, 0.0, 1.0);
}`

const uvPass = (frag: string, extra: Record<string, { value: unknown }> = {}, tile?: BakeTile): ShaderMaterial =>
  new ShaderMaterial({
    uniforms: { uSize: { value: new Vector3(1, 1, 1) }, uTile: { value: tileUniform(tile) }, ...extra },
    vertexShader: UV_VERT,
    fragmentShader: frag,
    side: DoubleSide,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending
  })

function floatTarget(w: number, h: number, linear = false): WebGLRenderTarget {
  return new WebGLRenderTarget(w, h, {
    type: FloatType,
    format: RGBAFormat,
    minFilter: linear ? LinearFilter : NearestFilter,
    magFilter: linear ? LinearFilter : NearestFilter,
    depthBuffer: true,
    generateMipmaps: false
  })
}

/** Runs `fn` with the shared renderer, putting its target and clear colour back afterwards. */
function withRenderer<T>(fn: (r: WebGLRenderer) => T): T {
  const r = getRenderer()
  if (!r) throw new Error('3D baking needs WebGL, which is not available.')
  const target = r.getRenderTarget()
  const autoClear = r.autoClear
  const clearAlpha = r.getClearAlpha(), clearColor = r.getClearColor(new Color())
  try {
    return fn(r)
  } finally {
    r.setRenderTarget(target)
    r.autoClear = autoClear
    r.setClearColor(clearColor, clearAlpha)
  }
}

function readTarget(r: WebGLRenderer, t: WebGLRenderTarget): Float32Array {
  const px = new Float32Array(t.width * t.height * 4)
  r.readRenderTargetPixels(t, 0, 0, t.width, t.height, px)
  return px
}

/** Points spread evenly over the surface, in a grid by place: what curvature is measured against. */
interface Cloud {
  position: Float32Array
  grid: Map<number, number[]>
}

const cellKey = (x: number, y: number, z: number): number => ((x + 1024) * 2048 + (y + 1024)) * 2048 + (z + 1024)

/** Cells across the coarse grid curvature is measured on. */
const CURVE_GRID = 256

/** One texel per cell of an L x L grid over the picture: its centre texel, or any covered texel in it. -1 where there is none. */
function samples(covered: Uint8Array, S: number, L: number): Int32Array {
  const step = S / L
  const sample = new Int32Array(L * L).fill(-1)
  for (let cy = 0; cy < L; cy++) {
    for (let cx = 0; cx < L; cx++) {
      const x0 = Math.floor(cx * step), y0 = Math.floor(cy * step), x1 = Math.floor((cx + 1) * step), y1 = Math.floor((cy + 1) * step)
      const mid = Math.floor((cy + 0.5) * step) * S + Math.floor((cx + 0.5) * step)
      if (covered[mid]) {
        sample[cy * L + cx] = mid
        continue
      }
      search: for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (covered[y * S + x]) {
        sample[cy * L + cx] = y * S + x
        break search
      }
    }
  }
  return sample
}

/** `position` holds xyz per entry; `has` says which entries are there (all, when left out). */
function cloudOf(position: Float32Array, has: ArrayLike<number> | null, radius: number): Cloud {
  const cell = (v: number): number => Math.floor(v / radius)
  const grid = new Map<number, number[]>()
  for (let i = 0; i < position.length / 3; i++) {
    if (has && !has[i]) continue
    const k = cellKey(cell(position[i * 3]), cell(position[i * 3 + 1]), cell(position[i * 3 + 2]))
    let list = grid.get(k)
    if (!list) grid.set(k, (list = []))
    list.push(i)
  }
  return { position, grid }
}

/** How far the surface around a point lies below its tangent plane, as a share of the radius looked over. */
function bend(cloud: Cloud, radius: number, px: number, py: number, pz: number, nx: number, ny: number, nz: number): number {
  const { position, grid } = cloud
  const cell = (v: number): number => Math.floor(v / radius)
  const nl = Math.hypot(nx, ny, nz) || 1
  nx /= nl
  ny /= nl
  nz /= nl
  const r2 = radius * radius
  const cx = cell(px), cy = cell(py), cz = cell(pz)
  let sum = 0, weight = 0
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dz = -1; dz <= 1; dz++) {
        const list = grid.get(cellKey(cx + dx, cy + dy, cz + dz))
        if (!list) continue
        for (const j of list) {
          const ox = px - position[j * 3], oy = py - position[j * 3 + 1], oz = pz - position[j * 3 + 2]
          const d2 = ox * ox + oy * oy + oz * oz
          if (d2 >= r2) continue
          const wt = 1 - Math.sqrt(d2) / radius
          sum += wt * (nx * ox + ny * oy + nz * oz)
          weight += wt
        }
      }
  return weight ? sum / weight / radius : 0
}

/**
 * Curvature per texel, measured over a neighbourhood `radius` wide so a worn
 * edge has a band, not a line: the average height of the surface around a
 * point below its tangent plane, as a share of the radius. Above 0 on convex
 * edges, below 0 in creases, 0 on flat faces. The neighbours are texels on an
 * L x L grid: an even sampling of the surface, joined across UV seams by
 * their 3D positions. For one tile of a layout `whole` holds the neighbours
 * from every tile, so a tile's border isn't taken for an edge.
 */
function* texelCurvature(covered: Uint8Array, at: CurvePoints, S: number, radius: number, whole?: Cloud): Generator<void, Float32Array> {
  const L = Math.min(S, CURVE_GRID)
  const step = S / L
  const { position: p, normal: n } = at
  const has = Uint8Array.from(at.sample, (i) => (i >= 0 ? 1 : 0))
  const cloud = whole ?? cloudOf(p, has, radius)
  const low = new Float32Array(L * L)
  for (let c = 0; c < L * L; c++) {
    if (c % 1024 === 1023) yield
    if (has[c]) low[c] = bend(cloud, radius, p[c * 3], p[c * 3 + 1], p[c * 3 + 2], n[c * 3], n[c * 3 + 1], n[c * 3 + 2])
  }
  // Back to full size: each texel blends the grid samples around it that lie on the model.
  const out = new Float32Array(S * S)
  for (let y = 0; y < S; y++) {
    if (y % 64 === 63) yield
    const gy = (y + 0.5) / step - 0.5
    const y0 = Math.max(0, Math.min(L - 1, Math.floor(gy))), y1 = Math.min(L - 1, y0 + 1), fy = Math.max(0, Math.min(1, gy - y0))
    for (let x = 0; x < S; x++) {
      const i = y * S + x
      if (!covered[i]) continue
      const gx = (x + 0.5) / step - 0.5
      const x0 = Math.max(0, Math.min(L - 1, Math.floor(gx))), x1 = Math.min(L - 1, x0 + 1), fx = Math.max(0, Math.min(1, gx - x0))
      const c00 = y0 * L + x0, c10 = y0 * L + x1, c01 = y1 * L + x0, c11 = y1 * L + x1
      const k00 = has[c00] ? (1 - fx) * (1 - fy) : 0, k10 = has[c10] ? fx * (1 - fy) : 0, k01 = has[c01] ? (1 - fx) * fy : 0, k11 = has[c11] ? fx * fy : 0
      let v = 0, w = 0
      if (k00 > 0) {
        v += low[c00] * k00
        w += k00
      }
      if (k10 > 0) {
        v += low[c10] * k10
        w += k10
      }
      if (k01 > 0) {
        v += low[c01] * k01
        w += k01
      }
      if (k11 > 0) {
        v += low[c11] * k11
        w += k11
      }
      out[i] = w ? v / w : low[Math.round(gy) * L + Math.round(gx)] || 0
    }
  }
  return out
}

/** The surface at the coarse grid's samples: the texel each came from (-1 for none), and xyz per cell. */
interface CurvePoints {
  sample: Int32Array
  position: Float32Array
  normal: Float32Array
}

const pick = (sample: Int32Array, from: Float32Array): Float32Array => {
  const out = new Float32Array(sample.length * 3)
  sample.forEach((i, c) => {
    if (i >= 0) out.set(from.subarray(i * 3, i * 3 + 3), c * 3)
  })
  return out
}

/** Runs steps to their end in one go. */
export function finish<T>(steps: Generator<void, T>): T {
  for (;;) {
    const s = steps.next()
    if (s.done) return s.value
  }
}

/** The curvature that counts as fully "edge" (or fully "cavity"): the object's sharpest, with a floor so gentle shapes stay unworn. */
function curvatureScale(curvature: Float32Array, covered: Uint8Array, sign: 1 | -1): number {
  const step = Math.max(1, Math.floor(curvature.length / 200_000))
  const all = new Float32Array(Math.ceil(curvature.length / step))
  let found = 0, on = 0
  for (let i = 0; i < curvature.length; i += step) if (covered[i] && sign * curvature[i] > 0) all[found++] = sign * curvature[i]
  if (!found) return CURVE_FLOOR
  for (let i = 0; i < covered.length; i++) on += covered[i]
  // Numbers of one kind sort many times faster than a list with a comparison.
  const vals = all.subarray(0, found).sort()
  // The 99.5th percentile of the points that bend that way, scaled over all points.
  const covers = vals.length / Math.max(1, Math.floor(on / step))
  const q = Math.max(0, 1 - 0.005 / Math.max(covers, 0.005))
  return Math.max(CURVE_FLOOR, vals[Math.min(vals.length - 1, Math.floor(q * (vals.length - 1)))])
}

/** For each texel off the model, the nearest covered texel within `reach` (breadth first), or -1. */
export function* dilationMap(covered: Uint8Array, S: number, reach: number): Generator<void, Int32Array> {
  const n = S * S
  const from = new Int32Array(n).fill(-1)
  // Every texel joins the queue once at most, so one array of them is enough.
  const queue = new Int32Array(n)
  let tail = 0
  for (let i = 0; i < n; i++) {
    if (!covered[i]) continue
    from[i] = i
    // Only the islands' rims have anywhere to grow.
    const x = i % S
    if ((x > 0 && !covered[i - 1]) || (x < S - 1 && !covered[i + 1]) || (i >= S && !covered[i - S]) || (i < n - S && !covered[i + S])) queue[tail++] = i
  }
  yield
  let head = 0
  for (let step = 0; step < reach && head < tail; step++) {
    const end = tail
    for (; head < end; head++) {
      if ((head & 262143) === 262143) yield
      const i = queue[head]
      const x = i % S, src = from[i]
      if (x < S - 1 && from[i + 1] === -1) {
        from[i + 1] = src
        queue[tail++] = i + 1
      }
      if (x > 0 && from[i - 1] === -1) {
        from[i - 1] = src
        queue[tail++] = i - 1
      }
      if (i < n - S && from[i + S] === -1) {
        from[i + S] = src
        queue[tail++] = i + S
      }
      if (i >= S && from[i - S] === -1) {
        from[i - S] = src
        queue[tail++] = i - S
      }
    }
  }
  yield
  for (let i = 0; i < n; i++) if (covered[i]) from[i] = -1
  return from
}

type Dims = { w: number; h: number; d: number }

/** Rows of a large float target read at a time, so no single read stalls the window. */
const READ_ROWS = 256

/** Draws the geometry over its UV layout and hands the target to `read`. */
function* uvDraw<T>(geometry: BufferGeometry, material: ShaderMaterial, size: Dims, target: WebGLRenderTarget, read: () => Generator<void, T>): Generator<void, T> {
  material.uniforms.uSize.value.set(size.w, size.h, size.d)
  const mesh = new Mesh(geometry, material)
  mesh.frustumCulled = false
  const scene = new Scene()
  scene.add(mesh)
  try {
    withRenderer((r) => {
      r.setClearColor(0x000000, 0)
      r.setRenderTarget(target)
      r.clear()
      r.render(scene, new OrthographicCamera(-1, 1, 1, -1, -1, 1))
    })
    yield
    return yield* read()
  } finally {
    target.dispose()
    material.dispose()
  }
}

const POSITION_FRAG = 'varying vec3 vPos; void main() { gl_FragColor = vec4(vPos, 1.0); }'
const NORMAL_FRAG = 'varying vec3 vNrm; void main() { gl_FragColor = vec4(normalize(vNrm), 1.0); }'

/** A float pass over the layout, handed to `take` a band of rows at a time (RGBA; alpha 0 off the model). */
function* readBands(geometry: BufferGeometry, frag: string, size: Dims, S: number, tile: BakeTile | undefined, take: (px: Float32Array, from: number, count: number) => void): Generator<void> {
  const t = floatTarget(S, S)
  yield* uvDraw(geometry, uvPass(frag, {}, tile), size, t, function* () {
    const rows = Math.min(S, READ_ROWS)
    const px = new Float32Array(S * rows * 4)
    for (let y = 0; y < S; y += rows) {
      withRenderer((r) => r.readRenderTargetPixels(t, 0, y, S, rows, px))
      take(px, y * S, S * rows)
      yield
    }
  })
}

/** A float pass over the layout as xyz per texel (0 off the model). */
function* readXyz(geometry: BufferGeometry, frag: string, size: Dims, S: number, tile?: BakeTile): Generator<void, Float32Array> {
  const out = new Float32Array(S * S * 3)
  yield* readBands(geometry, frag, size, S, tile, (px, from, count) => {
    for (let i = 0; i < count; i++) {
      if (px[i * 4 + 3] < 0.5) continue
      out[(from + i) * 3] = px[i * 4]
      out[(from + i) * 3 + 1] = px[i * 4 + 1]
      out[(from + i) * 3 + 2] = px[i * 4 + 2]
    }
  })
  return out
}

/** The same at a few texels only, so a large map never has to be held whole. */
function* readPoints(geometry: BufferGeometry, frag: string, size: Dims, S: number, sample: Int32Array, tile?: BakeTile): Generator<void, Float32Array> {
  const out = new Float32Array(sample.length * 3)
  yield* readBands(geometry, frag, size, S, tile, (px, from, count) => {
    for (let c = 0; c < sample.length; c++) {
      const i = sample[c] - from
      if (sample[c] < 0 || i < 0 || i >= count || px[i * 4 + 3] < 0.5) continue
      out[c * 3] = px[i * 4]
      out[c * 3 + 1] = px[i * 4 + 1]
      out[c * 3 + 2] = px[i * 4 + 2]
    }
  })
  return out
}

function readCovered(geometry: BufferGeometry, size: Dims, S: number, tile?: BakeTile): Uint8Array {
  const t = new WebGLRenderTarget(S, S, { minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false, generateMipmaps: false })
  return finish(
    uvDraw(geometry, uvPass('void main() { gl_FragColor = vec4(1.0); }', {}, tile), size, t, function* () {
      const out = new Uint8Array(S * S)
      const rows = Math.min(S, READ_ROWS)
      const px = new Uint8Array(S * rows * 4)
      for (let y = 0; y < S; y += rows) {
        withRenderer((r) => r.readRenderTargetPixels(t, 0, y, S, rows, px))
        for (let i = 0; i < S * rows; i++) if (px[i * 4 + 3] > 127) out[y * S + i] = 1
      }
      return out
    })
  )
}

/** The whole layout's surface points and curvature scales, for the tiles of a layout: shared by all of them. */
interface Whole extends Cloud {
  edgeScale: number
  cavityScale: number
}
const wholes = new Map<string, Whole>()

function* wholeOf(key: string, geometry: BufferGeometry, size: Dims, extent: number, grid: number): Generator<void, Whole> {
  const known = wholes.get(key)
  if (known) return known
  const S = 512 * grid
  const all: BakeTile = { index: -1, grid }
  const covered = readCovered(geometry, size, S, all)
  yield
  const radius = extent * CURVE_REACH
  const sample = samples(covered, S, CURVE_GRID).filter((i) => i >= 0)
  const points = yield* readPoints(geometry, POSITION_FRAG, size, S, sample, all)
  const n = yield* readPoints(geometry, NORMAL_FRAG, size, S, sample, all)
  const cloud = cloudOf(points, null, radius)
  const curvature = new Float32Array(sample.length)
  for (let k = 0; k < sample.length; k++) {
    if (k % 1024 === 1023) yield
    curvature[k] = bend(cloud, radius, points[k * 3], points[k * 3 + 1], points[k * 3 + 2], n[k * 3], n[k * 3 + 1], n[k * 3 + 2])
  }
  const every = new Uint8Array(sample.length).fill(1)
  const out: Whole = { ...cloud, edgeScale: curvatureScale(curvature, every, 1), cavityScale: curvatureScale(curvature, every, -1) }
  wholes.set(key, out)
  while (wholes.size > 4) wholes.delete(wholes.keys().next().value!)
  return out
}

/**
 * The maps of a large picture, or of one tile. At 4096 px all of them take
 * half a gigabyte and seconds to make, and most paint needs only one or two:
 * each is made when first read, or beforehand in steps (`need`).
 */
class LargeBake implements BakeData {
  private maps: { position?: Float32Array; normal?: Float32Array; curvature?: Float32Array; fillFrom?: Int32Array } = {}
  private scale: { edgeScale: number; cavityScale: number } | null = null
  readonly covered: Uint8Array
  occlusion?: Float32Array
  occlusionRays?: number

  constructor(private key: string, private geometry: BufferGeometry, private dims: Dims, readonly size: number, readonly extent: number, readonly tile?: BakeTile) {
    this.covered = readCovered(geometry, dims, size, tile)
  }

  *need(what: 'position' | 'normal' | 'curvature' | 'fillFrom'): Generator<void> {
    if (this.maps[what]) return
    if (what === 'position') this.maps.position = yield* readXyz(this.geometry, POSITION_FRAG, this.dims, this.size, this.tile)
    else if (what === 'normal') this.maps.normal = yield* readXyz(this.geometry, NORMAL_FRAG, this.dims, this.size, this.tile)
    else if (what === 'fillFrom') this.maps.fillFrom = yield* dilationMap(this.covered, this.size, this.size)
    else {
      const { geometry, dims, size, tile } = this
      const sample = samples(this.covered, size, CURVE_GRID)
      const whole = tile ? yield* wholeOf(this.key, geometry, dims, this.extent, tile.grid) : undefined
      const at = { sample, position: yield* readPoints(geometry, POSITION_FRAG, dims, size, sample, tile), normal: yield* readPoints(geometry, NORMAL_FRAG, dims, size, sample, tile) }
      const c = yield* texelCurvature(this.covered, at, size, this.extent * CURVE_REACH, whole)
      if (whole) this.scale = whole
      else {
        // Each sorts a lot of numbers: with a stop between and after them.
        const edgeScale = curvatureScale(c, this.covered, 1)
        yield
        this.scale = { edgeScale, cavityScale: curvatureScale(c, this.covered, -1) }
      }
      this.maps.curvature = c
      yield
    }
    trim()
  }

  private get<K extends 'position' | 'normal' | 'curvature' | 'fillFrom'>(k: K): NonNullable<LargeBake['maps'][K]> {
    if (!this.maps[k]) finish(this.need(k))
    return this.maps[k]!
  }

  get position(): Float32Array {
    return this.get('position')
  }

  get normal(): Float32Array {
    return this.get('normal')
  }

  get curvature(): Float32Array {
    return this.get('curvature')
  }

  get fillFrom(): Int32Array {
    return this.get('fillFrom')
  }

  get edgeScale(): number {
    this.get('curvature')
    return this.scale!.edgeScale
  }

  get cavityScale(): number {
    this.get('curvature')
    return this.scale!.cavityScale
  }

  /** Lets go of the largest maps; they are made again if anything asks. An ordinary picture's stay, so the next stroke is quick. */
  forget(): void {
    if (this.size <= 1024 && !this.tile) return
    this.maps.position = this.maps.normal = undefined
  }

  /** Bytes held now. */
  get bytes(): number {
    return this.covered.byteLength + (this.occlusion?.byteLength ?? 0) + Object.values(this.maps).reduce((n, m) => n + (m?.byteLength ?? 0), 0)
  }
}

/**
 * The baked maps for a model (geometry in its unit box, with unique UVs) at
 * `size` (object units), on an S x S texture, or for one tile of its layout.
 * Cached by `key`.
 */
export function bakeMaps(key: string, geometry: BufferGeometry, size: Dims, S: number, tile?: BakeTile): BakeData {
  const base = `${key}|${Math.round(size.w)}x${Math.round(size.h)}x${Math.round(size.d)}`
  const full = `${base}|${S}${tile ? `|tile${tile.index}/${tile.grid}` : ''}`
  const known = cache.get(full)
  if (known) {
    // Used again: last to go.
    cache.delete(full)
    cache.set(full, known)
    return known
  }
  if (!geometry.getAttribute('uv')) throw new Error('The model has no UV layout to bake over. Unwrap it first.')
  const extent = Math.max(size.w, size.h, size.d, 1)
  const out = tile || S >= 1024 ? new LargeBake(base, geometry, size, S, extent, tile) : smallBake(geometry, size, S, extent)
  cache.set(full, out)
  trim()
  return out
}

function smallBake(geometry: BufferGeometry, size: Dims, S: number, extent: number): BakeData {
  const covered = readCovered(geometry, size, S)
  const position = finish(readXyz(geometry, POSITION_FRAG, size, S))
  const normal = finish(readXyz(geometry, NORMAL_FRAG, size, S))
  const sample = samples(covered, S, Math.min(S, CURVE_GRID))
  const curvature = finish(texelCurvature(covered, { sample, position: pick(sample, position), normal: pick(sample, normal) }, S, extent * CURVE_REACH))
  return {
    size: S,
    extent,
    covered,
    position,
    normal,
    curvature,
    edgeScale: curvatureScale(curvature, covered, 1),
    cavityScale: curvatureScale(curvature, covered, -1),
    fillFrom: finish(dilationMap(covered, S, S))
  }
}

/** Memory the kept maps may take, bytes, and how many are kept: about one 4096 px picture with all its maps, or many small ones. */
const CACHE_BYTES = 768 * 1048576
const CACHE_COUNT = 24

const bytesOf = (d: BakeData): number => (d instanceof LargeBake ? d.bytes : d.size * d.size * 37)

function trim(): void {
  let sum = 0
  for (const d of cache.values()) sum += bytesOf(d)
  // The newest always stays: it is being worked on.
  while (cache.size > 1 && (sum > CACHE_BYTES || cache.size > CACHE_COUNT)) {
    const [key, d] = cache.entries().next().value!
    sum -= bytesOf(d)
    cache.delete(key)
  }
}

const DEPTH_VERT = /* glsl */ `
uniform vec3 uSize;
void main() { gl_Position = projectionMatrix * viewMatrix * vec4(position * uSize, 1.0); }`

/**
 * Ambient occlusion over the UV layout: from `rays` directions spread over the
 * sphere, the share of each texel's open sky it sees, weighted by the angle
 * (as diffuse light falls). The model alone; other objects don't shade it.
 */
export function bakeOcclusion(d: BakeData, geometry: BufferGeometry, size: Dims, rays = 96): Float32Array {
  return finish(occlusionSteps(d, geometry, size, rays))
}

/** Directions between two stops of occlusionSteps. */
const RAYS_A_STEP = 8

/** bakeOcclusion a few directions at a time. */
export function* occlusionSteps(d: BakeData, geometry: BufferGeometry, size: Dims, rays = 96): Generator<void, Float32Array> {
  if (d.occlusion) return d.occlusion
  const S = d.size
  const R = (Math.hypot(size.w, size.h, size.d) / 2) * 1.02
  const DEPTH = 1024
  const { ray, read, free } = withRenderer((r) => {
    const depthT = floatTarget(DEPTH, DEPTH)
    const sumT = floatTarget(S, S)
    const light = new OrthographicCamera(-R, R, R, -R, 0.01, R * 4)
    const depthMat = new ShaderMaterial({
      uniforms: { uSize: { value: new Vector3(size.w, size.h, size.d) } },
      vertexShader: DEPTH_VERT,
      fragmentShader: 'void main() { gl_FragColor = vec4(gl_FragCoord.z, 0.0, 0.0, 1.0); }',
      side: DoubleSide
    })
    const gather = uvPass(
      /* glsl */ `
      uniform sampler2D uDepth;
      uniform mat4 uLight;
      uniform vec3 uDir;
      uniform float uBias, uTexel;
      varying vec3 vPos;
      varying vec3 vNrm;
      void main() {
        vec3 n = normalize(vNrm);
        float w = max(dot(n, uDir), 0.0);
        if (w <= 0.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
        vec4 lp = uLight * vec4(vPos + n * uBias, 1.0);
        vec3 c = lp.xyz / lp.w * 0.5 + 0.5;
        float vis = 0.0;
        for (int dx = -1; dx <= 1; dx++) for (int dy = -1; dy <= 1; dy++) {
          float stored = textureLod(uDepth, c.xy + vec2(float(dx), float(dy)) * uTexel, 0.0).r;
          vis += c.z <= stored + 0.0005 ? 1.0 : 0.0;
        }
        gl_FragColor = vec4(w * vis / 9.0, w, 0.0, 1.0);
      }`,
      { uDepth: { value: depthT.texture }, uLight: { value: new Matrix4() }, uDir: { value: new Vector3() }, uBias: { value: R * 0.006 }, uTexel: { value: 1 / DEPTH } },
      d.tile
    )
    gather.blending = AdditiveBlending
    gather.uniforms.uSize.value.set(size.w, size.h, size.d)
    const depthScene = new Scene(), uvScene = new Scene()
    const dm = new Mesh(geometry, depthMat), um = new Mesh(geometry, gather)
    dm.frustumCulled = um.frustumCulled = false
    depthScene.add(dm)
    uvScene.add(um)
    const uvCam = new OrthographicCamera(-1, 1, 1, -1, -1, 1)
    r.setClearColor(0x000000, 0)
    r.setRenderTarget(sumT)
    r.clear()
    const dir = new Vector3()
    const ray = (i: number): void => {
      // Evenly spread over the sphere (a Fibonacci sphere).
      const z = 1 - (2 * i + 1) / rays, ring = Math.sqrt(Math.max(0, 1 - z * z)), phi = i * 2.399963229728653
      dir.set(ring * Math.cos(phi), ring * Math.sin(phi), z)
      light.position.copy(dir).multiplyScalar(R * 2)
      light.up.set(Math.abs(dir.y) > 0.9 ? 1 : 0, Math.abs(dir.y) > 0.9 ? 0 : 1, 0)
      light.lookAt(0, 0, 0)
      light.updateMatrixWorld(true)
      light.updateProjectionMatrix()
      r.setRenderTarget(depthT)
      r.setClearColor(0xffffff, 1)
      r.clear()
      r.render(depthScene, light)
      gather.uniforms.uLight.value.multiplyMatrices(light.projectionMatrix, light.matrixWorldInverse)
      gather.uniforms.uDir.value.copy(dir)
      r.setRenderTarget(sumT)
      r.autoClear = false
      r.render(uvScene, uvCam)
      r.autoClear = true
    }
    return { ray, read: () => readTarget(r, sumT), free: () => [depthT, sumT, depthMat, gather].forEach((x) => x.dispose()) }
  })
  try {
    for (let i = 0; i < rays; i += RAYS_A_STEP) {
      withRenderer((r) => {
        const pace = new Pacer(r)
        for (let k = i; k < Math.min(rays, i + RAYS_A_STEP); k++) {
          ray(k)
          pace.after()
        }
      })
      yield
    }
    const px = withRenderer(read)
    yield
    const { covered } = d
    const out = new Float32Array(S * S)
    for (let i = 0; i < S * S; i++) out[i] = covered[i] ? Math.min(1, px[i * 4] / Math.max(1e-6, px[i * 4 + 1])) : 1
    d.occlusion = out
    return out
  } finally {
    free()
  }
}

// ── Ray-traced occlusion (Embree in the native core) ─────────────────────

/** Something else that shades the model: its geometry and the matrix from that geometry into the model's own space (true size, around the centre). */
export interface Occluder {
  geometry: BufferGeometry
  matrix: Matrix4
  /** Changes when the occluder or where it stands changes. */
  key: string
}

/** A geometry's triangles as flat arrays, each point through `m`. */
export function triangles(geometry: BufferGeometry, m: Matrix4): { positions: Float32Array; indices: Uint32Array } {
  const pos = geometry.getAttribute('position')
  const positions = new Float32Array(pos.count * 3)
  const v = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(m)
    positions[i * 3] = v.x
    positions[i * 3 + 1] = v.y
    positions[i * 3 + 2] = v.z
  }
  const index = geometry.getIndex()
  const indices = index ? Uint32Array.from(index.array as ArrayLike<number>) : Uint32Array.from({ length: pos.count }, (_, i) => i)
  return { positions, indices: indices.length % 3 ? indices.subarray(0, indices.length - (indices.length % 3)) : indices }
}

/** The model at true size plus its occluders, as one mesh. */
function occlusionMesh(geometry: BufferGeometry, size: { w: number; h: number; d: number }, occluders: Occluder[]): { positions: Float32Array; indices: Uint32Array } {
  const parts = [triangles(geometry, new Matrix4().makeScale(size.w, size.h, size.d)), ...occluders.map((o) => triangles(o.geometry, o.matrix))]
  const positions = new Float32Array(parts.reduce((n, p) => n + p.positions.length, 0))
  const indices = new Uint32Array(parts.reduce((n, p) => n + p.indices.length, 0))
  let pv = 0, pi = 0
  for (const p of parts) {
    positions.set(p.positions, pv * 3)
    for (let i = 0; i < p.indices.length; i++) indices[pi + i] = p.indices[i] + pv
    pv += p.positions.length / 3
    pi += p.indices.length
  }
  return { positions, indices }
}

/**
 * Takes the grain out of a ray-traced map: each texel averages the covered
 * texels around it (5 × 5) that face nearly the same way, so the blur stays
 * on its own surface and doesn't run over creases or across UV islands.
 */
function* smoothOnSurface(d: BakeData, v: Float32Array): Generator<void, Float32Array> {
  const S = d.size, out = new Float32Array(v)
  const N = d.normal
  for (let y = 0; y < S; y++) {
    if (y % 8 === 0) yield
    for (let x = 0; x < S; x++) {
      const i = y * S + x
      if (!d.covered[i]) continue
      let sum = 0, w = 0
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= S) continue
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= S) continue
          const j = yy * S + xx
          if (!d.covered[j]) continue
          const dot = N[i * 3] * N[j * 3] + N[i * 3 + 1] * N[j * 3 + 1] + N[i * 3 + 2] * N[j * 3 + 2]
          if (dot < 0.95) continue
          const k = dx === 0 && dy === 0 ? 2 : 1
          sum += v[j] * k
          w += k
        }
      }
      out[i] = sum / w
    }
  }
  return out
}

/** How the last native occlusion went, for tests and the bake's answer. */
export const lastNativeOcclusion: { ms: number; texels: number; rays: number; occluders: number } = { ms: 0, texels: 0, rays: 0, occluders: 0 }

/**
 * Ambient occlusion over the UV layout, ray traced in the native core:
 * `rays` cosine-weighted rays per texel over the true hemisphere, so no
 * shadow-map blur or acne; `occluders` (other objects) shade it too. Null
 * when the core has no Embree, and callers keep the GPU bake. The model alone
 * is kept as the bake's occlusion, for paint masks and node graphs.
 */
export async function bakeOcclusionNative(
  d: BakeData, geometry: BufferGeometry, size: { w: number; h: number; d: number }, key: string, rays = 96, occluders: Occluder[] = []
): Promise<Float32Array | null> {
  if (!occluders.length && d.occlusion && d.occlusionRays === rays) return d.occlusion
  if (!(await nativeHasEmbree())) return null
  const { at, points, normals } = await coveredPoints(d)
  const meshKey = `occ|${key}|${size.w}x${size.h}x${size.d}|${occluders.map((o) => o.key).join(',')}`
  let res: { values: Float32Array; ms: number }
  try {
    res = await nativeOcclusion(meshKey, () => occlusionMesh(geometry, size, occluders), points, normals, { rays, bias: d.extent * 1.5e-3 })
  } catch (err) {
    console.warn('native occlusion failed; using the GPU bake', err)
    return null
  }
  const raw = new Float32Array(d.size * d.size).fill(1)
  for (let k = 0; k < at.length; k++) raw[at[k]] = res.values[k]
  const out = await easily(smoothOnSurface(d, raw))
  Object.assign(lastNativeOcclusion, { ms: res.ms, texels: at.length, rays, occluders: occluders.length })
  if (!occluders.length) {
    d.occlusion = out
    d.occlusionRays = rays
  }
  return out
}

// ── Thickness and high-to-low normals (Embree) ───────────────────────────

/** Works through `steps` a few milliseconds at a time, letting the window answer in between. */
async function easily<T>(steps: Generator<void, T>): Promise<T> {
  let start = performance.now()
  for (;;) {
    const s = steps.next()
    if (s.done) return s.value
    if (performance.now() - start < 8) continue
    await hop()
    start = performance.now()
  }
}

/** The covered texels' positions and normals, packed for the core. */
export async function coveredPoints(d: BakeData): Promise<{ at: Uint32Array; points: Float32Array; normals: Float32Array }> {
  if (d.need) {
    await easily(d.need('position'))
    await easily(d.need('normal'))
  }
  return easily(packPoints(d))
}

function* packPoints(d: BakeData): Generator<void, { at: Uint32Array; points: Float32Array; normals: Float32Array }> {
  const { covered, position, normal } = d
  let count = 0
  for (let i = 0; i < covered.length; i++) if (covered[i]) count++
  const at = new Uint32Array(count), points = new Float32Array(count * 3), normals = new Float32Array(count * 3)
  for (let i = 0, k = 0; i < covered.length; i++) {
    if ((i & 0xffff) === 0) yield
    if (!covered[i]) continue
    at[k] = i
    for (let c = 0; c < 3; c++) {
      points[k * 3 + c] = position[i * 3 + c]
      normals[k * 3 + c] = normal[i * 3 + c]
    }
    k++
  }
  return { at, points, normals }
}

export interface ThicknessMap {
  /** Distance through the model per texel, object units (0 off the model). */
  distance: Float32Array
  /** 0..1 per texel, white thick: the distance over half the model's longest side. For a picture or a subsurface mask. */
  value: Float32Array
  ms: number
}

/** How thick the model is under each texel: rays from the surface in through the solid (16 in a cone). Null without Embree. */
export async function bakeThicknessNative(d: BakeData, geometry: BufferGeometry, size: { w: number; h: number; d: number }, key: string, rays = 16): Promise<ThicknessMap | null> {
  if (!(await nativeHasEmbree())) return null
  const { at, points, normals } = await coveredPoints(d)
  const far = d.extent * 2
  const res = await nativeThickness(`occ|${key}|${size.w}x${size.h}x${size.d}|`, () => occlusionMesh(geometry, size, []), points, normals, { rays, distance: far, bias: d.extent * 1e-3 })
  const distance = new Float32Array(d.size * d.size)
  at.forEach((i, k) => (distance[i] = res.values[k]))
  const half = d.extent / 2
  const raw = new Float32Array(distance.length)
  for (let i = 0; i < raw.length; i++) raw[i] = d.covered[i] ? Math.min(1, distance[i] / half) : 0
  return { distance, value: await easily(smoothOnSurface(d, raw)), ms: res.ms }
}

/** A detailed model to bake from: its geometry, the matrix into the target's own space (true size, around the centre), and a key for where it stands. */
export type BakeSource = Occluder

export interface HighToLow {
  /** Tangent-space normal picture, RGBA, as the model's normal map (x along u, y along v, as heightNormals). */
  normal: Uint8ClampedArray<ArrayBuffer>
  /** Share of covered texels whose ray found the detailed model. */
  hitShare: number
  /** The largest distance a ray travelled from the low surface to the detail, object units. */
  reach: number
  ms: number
}

/**
 * Normals of a detailed model baked onto this one's UV layout: from a cage
 * `cage` units out along each texel's normal, a ray inward to the detailed
 * surface, whose smooth normal there is written in the texel's tangent frame
 * (along u and v of the layout). Null without Embree.
 */
export async function bakeNormalsFromNative(d: BakeData, source: BakeSource, cage: number): Promise<HighToLow | null> {
  if (!(await nativeHasEmbree())) return null
  const S = d.size, n = S * S
  const tri = triangles(source.geometry, source.matrix)
  // Smooth normals of the source, carried into the target's space.
  const nrmAttr = source.geometry.getAttribute('normal')
  const nm = new Matrix3().getNormalMatrix(source.matrix)
  const vn = new Float32Array(tri.positions.length)
  if (nrmAttr) {
    const v = new Vector3()
    for (let i = 0; i < nrmAttr.count; i++) {
      v.fromBufferAttribute(nrmAttr, i).applyMatrix3(nm).normalize()
      vn.set([v.x, v.y, v.z], i * 3)
    }
  }
  const { at, points, normals } = await coveredPoints(d)
  const rays = new Float32Array(at.length * 6)
  for (let k = 0; k < at.length; k++) {
    for (let c = 0; c < 3; c++) {
      rays[k * 6 + c] = points[k * 3 + c] + normals[k * 3 + c] * cage
      rays[k * 6 + 3 + c] = -normals[k * 3 + c]
    }
  }
  const res = await nativeRaycast(`src|${source.key}`, () => tri, rays, { far: cage * 2 })
  const out = new Uint8ClampedArray(n * 4)
  for (let i = 0; i < n; i++) out.set([128, 128, 255, 255], i * 4)
  let hits = 0, reach = 0, last = performance.now()
  const N = d.normal
  for (let k = 0; k < at.length; k++) {
    if ((k & 0xfff) === 0 && performance.now() - last > 8) {
      await hop()
      last = performance.now()
    }
    const i = at[k]
    const t = res.t[k], f = res.triangle[k]
    if (t < 0 || f < 0) continue
    hits++
    reach = Math.max(reach, Math.abs(t - cage))
    // The detail's smooth normal at the hit: barycentric over its triangle's corners.
    let hx = res.normal[k * 3], hy = res.normal[k * 3 + 1], hz = res.normal[k * 3 + 2]
    if (nrmAttr) {
      const ia = tri.indices[f * 3], ib = tri.indices[f * 3 + 1], ic = tri.indices[f * 3 + 2]
      const q = [rays[k * 6] + rays[k * 6 + 3] * t, rays[k * 6 + 1] + rays[k * 6 + 4] * t, rays[k * 6 + 2] + rays[k * 6 + 5] * t]
      const w = barycentric(tri.positions, ia, ib, ic, q)
      const sx = vn[ia * 3] * w[0] + vn[ib * 3] * w[1] + vn[ic * 3] * w[2]
      const sy = vn[ia * 3 + 1] * w[0] + vn[ib * 3 + 1] * w[1] + vn[ic * 3 + 1] * w[2]
      const sz = vn[ia * 3 + 2] * w[0] + vn[ib * 3 + 2] * w[1] + vn[ic * 3 + 2] * w[2]
      const l = Math.hypot(sx, sy, sz)
      if (l > 1e-6) [hx, hy, hz] = [sx / l, sy / l, sz / l]
      // Geometric normals face either way; keep the one facing out of the low surface.
    } else if (hx * N[i * 3] + hy * N[i * 3 + 1] + hz * N[i * 3 + 2] < 0) [hx, hy, hz] = [-hx, -hy, -hz]
    const fr = texelFrame(d, i)
    if (!fr) continue
    const [tx, ty, tz, bx, by, bz, nx, ny, nz] = fr
    const ex = hx * tx + hy * ty + hz * tz, ey = hx * bx + hy * by + hz * bz, ez = Math.max(0, hx * nx + hy * ny + hz * nz)
    const l = Math.hypot(ex, ey, ez) || 1
    out[i * 4] = Math.round((ex / l) * 127.5 + 127.5)
    out[i * 4 + 1] = Math.round((ey / l) * 127.5 + 127.5)
    out[i * 4 + 2] = Math.round((ez / l) * 127.5 + 127.5)
  }
  // Texels whose ray missed the detail (past its edge, as at a box's corners
  // over a ball) take the normal of the nearest texel that found it.
  const found = new Uint8Array(n)
  for (let k = 0; k < at.length; k++) if (res.t[k] >= 0 && res.triangle[k] >= 0) found[at[k]] = 1
  let left: number[] = []
  for (const i of at) if (!found[i]) left.push(i)
  for (let pass = 0; pass < 256 && left.length; pass++) {
    const next: number[] = [], got: number[] = []
    for (const i of left) {
      const x = i % S, y = (i / S) | 0
      const j = [x > 0 ? i - 1 : -1, x < S - 1 ? i + 1 : -1, y > 0 ? i - S : -1, y < S - 1 ? i + S : -1].find((q) => q >= 0 && found[q] === 1)
      if (j === undefined) next.push(i)
      else {
        out.copyWithin(i * 4, j * 4, j * 4 + 4)
        got.push(i)
      }
    }
    if (!got.length) break
    for (const i of got) found[i] = 1
    left = next
  }
  if (d.need) await easily(d.need('fillFrom'))
  // Off the model: copy the nearest texel on it, so filtering finds normals, not flat blue.
  for (let i = 0; i < n; i++) {
    const j = d.fillFrom[i]
    if (j >= 0 && !d.covered[i]) out.copyWithin(i * 4, j * 4, j * 4 + 4)
  }
  return { normal: out, hitShare: at.length ? hits / at.length : 0, reach, ms: res.ms }
}

/**
 * A texel's tangent frame: how position runs along u (x) and v (y) in the
 * layout, on the surface and square to each other, then the normal. Null where
 * the layout gives no direction.
 */
export function texelFrame(d: BakeData, i: number): [number, number, number, number, number, number, number, number, number] | null {
  const S = d.size, P = d.position, N = d.normal, x = i % S, y = (i / S) | 0
  const covered = (cx: number, cy: number): boolean => cx >= 0 && cy >= 0 && cx < S && cy < S && d.covered[cy * S + cx] === 1
  const x0 = covered(x - 1, y) ? x - 1 : x, x1 = covered(x + 1, y) ? x + 1 : x
  const y0 = covered(x, y - 1) ? y - 1 : y, y1 = covered(x, y + 1) ? y + 1 : y
  const nx = N[i * 3], ny = N[i * 3 + 1], nz = N[i * 3 + 2]
  let tx = 0, ty = 0, tz = 0, bx = 0, by = 0, bz = 0
  if (x1 !== x0) {
    const a = (y * S + x0) * 3, b = (y * S + x1) * 3
    tx = P[b] - P[a]; ty = P[b + 1] - P[a + 1]; tz = P[b + 2] - P[a + 2]
  }
  if (y1 !== y0) {
    const a = (y0 * S + x) * 3, b = (y1 * S + x) * 3
    bx = P[b] - P[a]; by = P[b + 1] - P[a + 1]; bz = P[b + 2] - P[a + 2]
  }
  // Onto the surface, then square to each other.
  let dt = tx * nx + ty * ny + tz * nz
  tx -= nx * dt; ty -= ny * dt; tz -= nz * dt
  let lt = Math.hypot(tx, ty, tz)
  if (lt < 1e-9) {
    // No neighbour along u: any direction on the surface, square to v.
    ;[tx, ty, tz] = [by * nz - bz * ny, bz * nx - bx * nz, bx * ny - by * nx]
    lt = Math.hypot(tx, ty, tz)
    if (lt < 1e-9) return null
  }
  tx /= lt; ty /= lt; tz /= lt
  dt = bx * nx + by * ny + bz * nz
  bx -= nx * dt; by -= ny * dt; bz -= nz * dt
  const du = bx * tx + by * ty + bz * tz
  bx -= tx * du; by -= ty * du; bz -= tz * du
  let lb = Math.hypot(bx, by, bz)
  if (lb < 1e-9) {
    // v runs as the cross of the normal and u, the way the layout turns.
    ;[bx, by, bz] = [ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx]
    lb = 1
  }
  return [tx, ty, tz, bx / lb, by / lb, bz / lb, nx, ny, nz]
}

/** Barycentric weights of point q in triangle (a, b, c) of a flat position array. */
export function barycentric(p: Float32Array, a: number, b: number, c: number, q: number[]): [number, number, number] {
  const v0 = [p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1], p[b * 3 + 2] - p[a * 3 + 2]]
  const v1 = [p[c * 3] - p[a * 3], p[c * 3 + 1] - p[a * 3 + 1], p[c * 3 + 2] - p[a * 3 + 2]]
  const v2 = [q[0] - p[a * 3], q[1] - p[a * 3 + 1], q[2] - p[a * 3 + 2]]
  const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
  const d00 = dot(v0, v0), d01 = dot(v0, v1), d11 = dot(v1, v1), d20 = dot(v2, v0), d21 = dot(v2, v1)
  const den = d00 * d11 - d01 * d01
  if (Math.abs(den) < 1e-20) return [1 / 3, 1 / 3, 1 / 3]
  const v = (d11 * d20 - d01 * d21) / den, w = (d00 * d21 - d01 * d20) / den
  return [1 - v - w, v, w]
}

// ── Noise in object space (no seams across islands) ───────────────────────

function hash3(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ Math.imul(seed, 1274126177)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295
}

function valueNoise(x: number, y: number, z: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  const fx = x - xi, fy = y - yi, fz = z - zi
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy), w = fz * fz * (3 - 2 * fz)
  let out = 0
  for (let c = 0; c < 8; c++) {
    const dx = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1
    const k = (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w)
    out += k * hash3(xi + dx, yi + dy, zi + dz, seed)
  }
  return out
}

/** Four octaves of value noise at each texel's position, 0..1. `scale` is blotches per object width. */
export function* texelNoise(d: BakeData, scale: number, seed: number): Generator<void, Float32Array> {
  const n = d.size * d.size
  const out = new Float32Array(n)
  const k = Math.max(0.1, scale) / d.extent
  if (d.need) yield* d.need('position')
  const { covered, position } = d
  for (let i = 0; i < n; i++) {
    if ((i & 16383) === 16383) yield
    if (!covered[i]) continue
    const x = position[i * 3] * k, y = position[i * 3 + 1] * k, z = position[i * 3 + 2] * k
    let amp = 0.5, f = 1, sum = 0, norm = 0
    for (let o = 0; o < 4; o++) {
      sum += amp * valueNoise(x * f, y * f, z * f, seed + o)
      norm += amp
      amp *= 0.5
      f *= 2.03
    }
    out[i] = sum / norm
  }
  return out
}
