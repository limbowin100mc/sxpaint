// Raised detail: moves a surface by the height of its material, so bricks and
// treads have real outlines and shadows. The triangles are split first, only
// where the height really changes, then every point moves along the surface's
// direction. Plain numbers in and out (no three.js, no DOM), so the same code
// runs in a worker, on the UI thread when a picture is needed at once, and in tests.
//
// No cracks: splitting works on edges, not on triangles. Two triangles that
// meet share one edge (also across texture seams and hard edges, where their
// corners differ), so both always split it at the same point, and that point
// moves to one place.

import { textureStrength } from './materials'
import { findSeams } from './displace-seams'
import { contextOf, type GraphFields } from './node-worker'
import { GraphEval, param, type NodeGraph } from './nodes'
import { textureValues } from './procedural'
import type { TextureLayer } from './types'

// ── Heights ────────────────────────────────────────────────────────────────

/** A square of heights over the texture coordinates, 0..1. The first row is at v = 0. */
export interface HeightMap {
  size: number
  data: Float32Array
}

/** Where heights come from, in a form a worker can take. */
export interface HeightSource {
  /** A graph that needs nothing of the object: its height output, or its bump. */
  graph?: NodeGraph
  /** For a graph that reads the object's shape: what it reads, `size` texels wide. */
  fields?: GraphFields
  size?: number
  /** The bump textures of a stack. */
  layers?: TextureLayer[]
  /** Heights worked out already. */
  given?: HeightMap
  /** Painted heights, -1..1 from low to high, first row at v = 0; `covered` says which texels lie on the model. */
  paint?: HeightMap & { covered?: Uint8Array }
}

/** The output node's input a graph raises the surface by, or null when it has none. */
export function heightInput(g: NodeGraph): 'height' | 'bump' | null {
  const out = g.nodes.find((n) => n.type === 'output')
  if (!out) return null
  const has = (input: string): boolean => g.links.some((l) => l.to === out.id && l.input === input)
  return has('height') ? 'height' : has('bump') ? 'bump' : null
}

/** The graph with only its height plugged in, at full strength: `amount` says how far it goes. */
export function heightGraph(g: NodeGraph): NodeGraph {
  const input = heightInput(g)
  const out = g.nodes.find((n) => n.type === 'output')
  return {
    ...g,
    nodes: g.nodes.map((n) => (n === out && input === 'bump' ? { ...n, params: { ...n.params, strength: 1 } } : n)),
    links: g.links.filter((l) => l.to !== out?.id || l.input === input)
  }
}

/**
 * How much of the source's own swing (0..1) the material's relief shows as shading:
 * bump goes through a strength, a height output doesn't.
 */
export function reliefStrength(src: { graph?: NodeGraph; layers?: TextureLayer[] }): number {
  if (src.graph) {
    const out = src.graph.nodes.find((n) => n.type === 'output')
    return heightInput(src.graph) === 'bump' && out ? param<number>(out, 'strength') : 1
  }
  return Math.min(1, (src.layers ?? []).reduce((n, t) => n + textureStrength(t), 0)) || 1
}

/** Pictures run top to bottom, texture coordinates bottom to top. */
export function flipRows(v: Float32Array, S: number): Float32Array {
  const out = new Float32Array(v.length)
  for (let y = 0; y < S; y++) out.set(v.subarray(y * S, (y + 1) * S), (S - 1 - y) * S)
  return out
}

const heightCache = new Map<string, HeightMap>()

/** Works the heights out at `size` px. `key` names the source, for a small cache. */
export function heightsOf(src: HeightSource, size: number, key = ''): HeightMap {
  const ck = key && `${size}|${key}`
  const hit = ck ? heightCache.get(ck) : undefined
  if (hit) return hit
  let map: HeightMap
  if (src.graph) {
    const b = new GraphEval(heightGraph(src.graph), size, undefined, src.fields && contextOf(src.fields, size)).bake() as { height?: Float32Array; bump?: Float32Array }
    const h = b.height ?? b.bump
    map = { size, data: h ? flipRows(h, size) : new Float32Array(size * size).fill(0.5) }
  } else if (src.layers?.length) {
    const h = new Float32Array(size * size)
    let total = 0
    for (const t of src.layers) {
      const k = textureStrength(t)
      if (!(k > 0)) continue
      total += k
      const v = textureValues(t, size)
      for (let i = 0; i < h.length; i++) h[i] += (v[i] - 0.5) * k
    }
    for (let i = 0; i < h.length; i++) h[i] = 0.5 + h[i] / (total || 1)
    map = { size, data: flipRows(h, size) }
  } else if (src.given) map = src.given
  else map = { size, data: new Float32Array(size * size).fill(0.5) }
  if (src.paint) map = withPaint(map, src.paint, size)
  if (ck) {
    heightCache.set(ck, map)
    while (heightCache.size > 3) heightCache.delete(heightCache.keys().next().value!)
  }
  return map
}

/** Painted height on top of the material's: a full stroke moves it by half the range either way. */
function withPaint(base: HeightMap, paint: HeightMap & { covered?: Uint8Array }, size: number): HeightMap {
  const S = Math.max(size, base.size)
  const own = paint.covered ? spread(paint.data, paint.size, paint.covered) : paint.data
  const out = new Float32Array(S * S)
  const p = { size: paint.size, data: own }
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) out[y * S + x] = sampleHeight(base, (x + 0.5) / S, (y + 0.5) / S) + 0.5 * sampleHeight(p, (x + 0.5) / S, (y + 0.5) / S)
  return { size: S, data: out }
}

/**
 * Raised detail as a paint layer: `heights` as coverage 0..1, and the layer's
 * height, amount and middle that raise the surface as `amount` and `mid` did.
 * Painted height starts from the middle (0.5) and moves half the range.
 * `size` is the object's longest side, `amount` in its pixels.
 */
export function heightLayer(heights: Float32Array, d: { amount: number; mid?: number }, size: number): { cover: Float32Array; height: number; amount: number; mid: number } {
  const mid = d.mid ?? 0.5
  let lo = mid, hi = mid
  for (const h of heights) {
    if (h < lo) lo = h
    if (h > hi) hi = h
  }
  const span = Math.max(1e-6, hi - lo)
  // Full painted height is shaded as 0.012 of the size: no more of it than the shape really has.
  const height = Math.min(1, Math.max(0.01, (d.amount * span) / (0.012 * Math.max(1, size))))
  return { cover: heights.map((h) => (h - lo) / span), height, amount: (d.amount * 2 * span) / height, mid: 0.5 + ((mid - lo) * height) / (2 * span) }
}

/** Fills texels off the model from the ones on it, so averaging near an island's rim brings in no zeros. */
function spread(data: Float32Array, S: number, covered: Uint8Array): Float32Array {
  const levels: { v: Float32Array; w: Float32Array; S: number }[] = [{ v: Float32Array.from(data, (x, i) => (covered[i] ? x : 0)), w: Float32Array.from(covered, (c) => (c ? 1 : 0)), S }]
  while (levels[levels.length - 1].S > 1) {
    const a = levels[levels.length - 1], H = a.S >> 1
    const v = new Float32Array(H * H), w = new Float32Array(H * H)
    for (let y = 0; y < H; y++) for (let x = 0; x < H; x++) {
      let sum = 0, tot = 0
      for (let k = 0; k < 4; k++) {
        const i = (y * 2 + (k >> 1)) * a.S + x * 2 + (k & 1)
        sum += a.v[i] * a.w[i]
        tot += a.w[i]
      }
      if (tot > 0) {
        v[y * H + x] = sum / tot
        w[y * H + x] = 1
      }
    }
    levels.push({ v, w, S: H })
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const a = levels[l], up = levels[l + 1]
    for (let y = 0; y < a.S; y++) for (let x = 0; x < a.S; x++) {
      const i = y * a.S + x
      if (!a.w[i]) a.v[i] = up.v[(y >> 1) * up.S + (x >> 1)]
    }
  }
  return levels[0].v
}

/** Half the size, each texel the middle of four: finer detail than the raised faces can hold is averaged away. */
export function halved(m: HeightMap): HeightMap {
  const S = m.size, H = S >> 1
  const out = new Float32Array(H * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < H; x++) {
    const i = y * 2 * S + x * 2
    out[y * H + x] = (m.data[i] + m.data[i + 1] + m.data[i + S] + m.data[i + S + 1]) / 4
  }
  return { size: H, data: out }
}

/**
 * The height at a texture coordinate, blended between texels. Inside 0..1 the rim texels
 * hold to the edge, so one side of a picture never bleeds into the other; outside, it repeats.
 */
export function sampleHeight(m: HeightMap, u: number, v: number): number {
  const S = m.size, d = m.data
  const x = u * S - 0.5, y = v * S - 0.5
  let x0 = Math.floor(x), y0 = Math.floor(y)
  const fx = x - x0, fy = y - y0
  let x1 = x0 + 1, y1 = y0 + 1
  if (u >= 0 && u <= 1) {
    if (x0 < 0) x0 = 0
    if (x1 > S - 1) x1 = S - 1
    if (x0 > S - 1) x0 = S - 1
  } else {
    x0 = ((x0 % S) + S) % S
    x1 = ((x1 % S) + S) % S
  }
  if (v >= 0 && v <= 1) {
    if (y0 < 0) y0 = 0
    if (y1 > S - 1) y1 = S - 1
    if (y0 > S - 1) y0 = S - 1
  } else {
    y0 = ((y0 % S) + S) % S
    y1 = ((y1 % S) + S) % S
  }
  const a = d[y0 * S + x0], b = d[y0 * S + x1], c = d[y1 * S + x0], e = d[y1 * S + x1]
  const t = a + (b - a) * fx, w = c + (e - c) * fx
  return t + (w - t) * fy
}

/** Lowest and highest heights over ever larger squares, to tell at once whether a stretch is flat. */
class Extremes {
  private lo: Float32Array[] = []
  private hi: Float32Array[] = []
  constructor(private m: HeightMap) {
    let S = m.size, lo = m.data, hi = m.data
    this.lo.push(lo)
    this.hi.push(hi)
    while (S > 1) {
      const H = S >> 1
      const l = new Float32Array(H * H), h = new Float32Array(H * H)
      for (let y = 0; y < H; y++) for (let x = 0; x < H; x++) {
        const i = y * 2 * S + x * 2
        l[y * H + x] = Math.min(lo[i], lo[i + 1], lo[i + S], lo[i + S + 1])
        h[y * H + x] = Math.max(hi[i], hi[i + 1], hi[i + S], hi[i + S + 1])
      }
      this.lo.push((lo = l))
      this.hi.push((hi = h))
      S = H
    }
  }
  /** Highest less lowest over all of it. */
  get full(): number {
    return this.hi[this.hi.length - 1][0] - this.lo[this.lo.length - 1][0]
  }
  /** Highest less lowest over a rectangle of texture coordinates (a little more than it, never less). */
  range(u0: number, v0: number, u1: number, v1: number): number {
    const S = this.m.size
    const inU = u0 >= 0 && u1 <= 1, inV = v0 >= 0 && v1 <= 1
    let x0 = Math.floor(u0 * S - 0.5), x1 = Math.floor(u1 * S - 0.5) + 1, y0 = Math.floor(v0 * S - 0.5), y1 = Math.floor(v1 * S - 0.5) + 1
    if (x1 - x0 >= S || y1 - y0 >= S) return this.full
    if (inU) {
      x0 = Math.max(0, x0)
      x1 = Math.min(S - 1, x1)
    }
    if (inV) {
      y0 = Math.max(0, y0)
      y1 = Math.min(S - 1, y1)
    }
    let k = 0
    const span = Math.max(x1 - x0, y1 - y0)
    while (span >> k > 2 && k < this.lo.length - 1) k++
    const L = this.lo[k], H = this.hi[k], n = S >> k
    let lo = Infinity, hi = -Infinity
    for (let y = y0 >> k; y <= y1 >> k; y++) for (let x = x0 >> k; x <= x1 >> k; x++) {
      const i = (((y % n) + n) % n) * n + (((x % n) + n) % n)
      if (L[i] < lo) lo = L[i]
      if (H[i] > hi) hi = H[i]
    }
    return hi - lo
  }
}

// ── The surface ────────────────────────────────────────────────────────────

/** The camera, for splitting finer where the picture looks closer. */
export interface RaiseView {
  /** From the object's own space in true pixels to the camera's (column-major; it looks down -z). */
  matrix: number[]
  /** Canvas pixels one unit covers at a distance of one. */
  focal: number
  width: number
  height: number
}

export interface RaiseSettings {
  /** The object's size in pixels: its points are a unit box. */
  size: [number, number, number]
  /** Pixels between height 0 and height 1. */
  amount: number
  /** The height that stays where the surface was. */
  mid: number
  /** Longest edge of a raised face, canvas pixels. */
  detail: number
  /** Canvas pixels per true pixel, when there is no `view`. */
  scale: number
  view?: RaiseView
  weld: boolean
  maxTriangles: number
  /** Also says what each new point is made of, for skins, shape keys and colours. */
  track?: boolean
}

export interface RaiseMesh {
  /** Points of the unit box, three numbers each. */
  position: Float32Array
  normal?: Float32Array | null
  uv: Float32Array
  index?: Uint32Array | null
  /** Per point colours, kept apart where they differ. */
  color?: Float32Array | null
  groups?: { start: number; count: number; materialIndex?: number }[]
}

/** What a raised surface's points are made of: enough to raise it again when the shape under it bends. */
export interface RaiseRecipe {
  /** Up to three of the plain shape's points for each raised one, and how much of each. */
  from: Uint32Array
  share: Float32Array
  /** The raised points that are one place on the surface. */
  place: Uint32Array
  places: number
  /** How far each point goes along its own direction, pixels. */
  lift: Float32Array
  weld: boolean
  size: [number, number, number]
}

export interface Raised {
  position: Float32Array
  normal: Float32Array
  uv: Float32Array
  index: Uint32Array
  groups: { start: number; count: number; materialIndex?: number }[]
  /** Lowest corner and highest corner, unit box. */
  box: [number, number, number, number, number, number]
  /** Boxes around every CHUNK triangles, six numbers each, so picking tests few of them. */
  chunks: Float32Array
  recipe?: RaiseRecipe
  /** The heights as the surface has them: finer detail is left to shading. */
  coarse: HeightMap
  /** The longest edge it got to, canvas pixels. */
  detail: number
  /** The triangle limit kept it coarser than asked. */
  reduced: boolean
}

export const CHUNK = 256

/** Texture coordinates to true pixels: how long one full repeat is, averaged over the surface, and the surface's area. */
export function surfaceMeasure(mesh: { position: ArrayLike<number>; uv: ArrayLike<number>; index?: ArrayLike<number> | null }, size: [number, number, number]): { area: number; perUv: number } {
  const { position: p, uv, index } = mesh
  const n = index ? index.length : p.length / 3
  let area = 0, uvArea = 0
  for (let i = 0; i + 2 < n; i += 3) {
    const a = index ? index[i] : i, b = index ? index[i + 1] : i + 1, c = index ? index[i + 2] : i + 2
    const ux = (p[b * 3] - p[a * 3]) * size[0], uy = (p[b * 3 + 1] - p[a * 3 + 1]) * size[1], uz = (p[b * 3 + 2] - p[a * 3 + 2]) * size[2]
    const vx = (p[c * 3] - p[a * 3]) * size[0], vy = (p[c * 3 + 1] - p[a * 3 + 1]) * size[1], vz = (p[c * 3 + 2] - p[a * 3 + 2]) * size[2]
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
    uvArea += Math.abs((uv[b * 2] - uv[a * 2]) * (uv[c * 2 + 1] - uv[a * 2 + 1]) - (uv[c * 2] - uv[a * 2]) * (uv[b * 2 + 1] - uv[a * 2 + 1])) / 2
  }
  return { area, perUv: uvArea > 1e-12 ? Math.sqrt(area / uvArea) : 0 }
}

/** The height picture the raised faces can hold: its texels one to two faces (`detail` true pixels) wide, or steep sides come out like combs. */
const faceTexels = (perUv: number, detail: number): number => Math.max(32, 2 ** Math.floor(Math.log2(Math.max(1, perUv / Math.max(1e-6, detail)))))

/** How large to work the heights out: twice as fine as the faces, and averaged down from there. */
export function heightSize(perUv: number, detail: number, max = 4096): number {
  return Math.min(max, faceTexels(perUv, detail) * 2)
}

/** Points closer than `eps` become one place. Returns each point's place and how many there are. */
function weldPlaces(pos: Float32Array, eps: number): { place: Uint32Array; count: number } {
  const n = pos.length / 3
  const place = new Uint32Array(n)
  let cap = 16
  while (cap < n * 2) cap *= 2
  const head = new Int32Array(cap).fill(-1), next = new Int32Array(n), at = new Uint32Array(n)
  const cell = eps * 8, mask = cap - 1
  const hash = (x: number, y: number, z: number): number => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
  let count = 0
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    // Nearly always one cell; more only right at a cell's rim.
    const x0 = Math.floor((x - eps) / cell), x1 = Math.floor((x + eps) / cell)
    const y0 = Math.floor((y - eps) / cell), y1 = Math.floor((y + eps) / cell)
    const z0 = Math.floor((z - eps) / cell), z1 = Math.floor((z + eps) / cell)
    let found = -1
    for (let cx = x0; cx <= x1 && found < 0; cx++) for (let cy = y0; cy <= y1 && found < 0; cy++) for (let cz = z0; cz <= z1 && found < 0; cz++) {
      for (let k = head[hash(cx, cy, cz)]; k >= 0; k = next[k]) {
        const j = at[k] * 3
        if (Math.abs(pos[j] - x) <= eps && Math.abs(pos[j + 1] - y) <= eps && Math.abs(pos[j + 2] - z) <= eps) {
          found = k
          break
        }
      }
    }
    if (found < 0) {
      found = count++
      at[found] = i
      const h = hash(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell))
      next[found] = head[h]
      head[h] = found
    }
    place[i] = found
  }
  return { place, count }
}

function grown<T extends Float32Array | Uint32Array | Int32Array | Uint8Array>(a: T, need: number): T {
  if (a.length >= need) return a
  const out = new (a.constructor as new (n: number) => T)(Math.max(need, Math.ceil(a.length * 1.6)))
  out.set(a as never)
  return out
}

/**
 * Splits and raises a surface. Null when there is nothing to raise (the
 * height is even and stays where it is): the plain shape is right as it is.
 * `map` is worked out for these settings by heightsOf at heightSize.
 */
export function raiseSurface(mesh: RaiseMesh, map: HeightMap, s: RaiseSettings, step?: () => void): Raised | null {
  const size = s.size
  const amount = Number.isFinite(s.amount) ? s.amount : 0
  if (!amount || !mesh.position.length) return null

  // True pixels: edge lengths and directions mean nothing in a stretched unit box.
  const n0 = mesh.position.length / 3
  const true0 = new Float32Array(n0 * 3)
  let reach = 1e-6
  for (let i = 0; i < n0 * 3; i++) {
    true0[i] = mesh.position[i] * size[i % 3]
    const v = Math.abs(true0[i])
    if (v > reach) reach = v
  }
  const eps = Math.max(1e-3, reach * 1e-5)
  const { place, count: nPlaces } = weldPlaces(true0, eps)

  // Corners: one per place, direction and texture coordinate. A shape made of loose triangles repeats them.
  const dir0 = cornerDirections(mesh, true0, size)
  const remap = new Uint32Array(n0)
  const cornerHead = new Int32Array(nPlaces).fill(-1), cornerNext = new Int32Array(n0)
  const src = new Uint32Array(n0)
  let nw = 0
  for (let i = 0; i < n0; i++) {
    const p = place[i]
    let hit = -1
    for (let k = cornerHead[p]; k >= 0; k = cornerNext[k]) {
      const j = src[k]
      if (dir0[i * 3] * dir0[j * 3] + dir0[i * 3 + 1] * dir0[j * 3 + 1] + dir0[i * 3 + 2] * dir0[j * 3 + 2] < 0.99995) continue
      if (Math.abs(mesh.uv[i * 2] - mesh.uv[j * 2]) > 1e-6 || Math.abs(mesh.uv[i * 2 + 1] - mesh.uv[j * 2 + 1]) > 1e-6) continue
      const c = mesh.color
      if (c && (Math.abs(c[i * 3] - c[j * 3]) > 1e-3 || Math.abs(c[i * 3 + 1] - c[j * 3 + 1]) > 1e-3 || Math.abs(c[i * 3 + 2] - c[j * 3 + 2]) > 1e-3)) continue
      hit = k
      break
    }
    if (hit < 0) {
      hit = nw++
      src[hit] = i
      cornerNext[hit] = cornerHead[p]
      cornerHead[p] = hit
    }
    remap[i] = hit
  }

  let wp = new Uint32Array(nw * 2), wu = new Float32Array(nw * 4), wn = new Float32Array(nw * 6)
  let from = new Uint32Array(s.track ? nw * 6 : 0), share = new Float32Array(s.track ? nw * 6 : 0)
  let pp = new Float32Array(nPlaces * 6)
  for (let k = 0; k < nw; k++) {
    const i = src[k], p = place[i]
    wp[k] = p
    wu[k * 2] = mesh.uv[i * 2]
    wu[k * 2 + 1] = mesh.uv[i * 2 + 1]
    wn[k * 3] = dir0[i * 3]
    wn[k * 3 + 1] = dir0[i * 3 + 1]
    wn[k * 3 + 2] = dir0[i * 3 + 2]
    pp[p * 3] = true0[i * 3]
    pp[p * 3 + 1] = true0[i * 3 + 1]
    pp[p * 3 + 2] = true0[i * 3 + 2]
    if (s.track) {
      from[k * 3] = from[k * 3 + 1] = from[k * 3 + 2] = i
      share[k * 3] = 1
    }
  }
  let np = nPlaces

  // Triangles, in their own order; ones that are only a line or a point are left out.
  const corners = mesh.index ? mesh.index.length : n0
  let tw = new Uint32Array(corners), ts = new Uint32Array((corners / 3) | 0)
  let nt = 0
  for (let c = 0; c + 2 < corners; c += 3) {
    const a = remap[mesh.index ? mesh.index[c] : c], b = remap[mesh.index ? mesh.index[c + 1] : c + 1], d = remap[mesh.index ? mesh.index[c + 2] : c + 2]
    if (wp[a] === wp[b] || wp[b] === wp[d] || wp[a] === wp[d]) continue
    tw[nt * 3] = a
    tw[nt * 3 + 1] = b
    tw[nt * 3 + 2] = d
    ts[nt++] = (c / 3) | 0
  }
  if (!nt) return null

  // How far apart the finest faces' points may be, at a place.
  const needAt = needer(s)
  // The heights at the size of the faces: pictures finer than them would come out jagged.
  const holds = faceTexels(surfaceMeasure(mesh, size).perUv, needAt.finest)
  let base = map
  while (base.size > holds) base = halved(base)
  const ext = new Extremes(base)
  const raise = Math.abs(amount)
  if (ext.full * raise < 1e-6 && Math.abs(base.data[0] - s.mid) * raise < 1e-6) return null

  // Where the sides of an edge disagree about the height, they meet over a band.
  const seams = s.weld ? findSeams({ points: pp, place: wp, uv: wu, dir: wn, tri: tw, count: nt, corners: nw, places: np }, base, amount, ext.full * raise, needAt.finest) : null
  const patchOf = new Uint32Array(seams ? Math.ceil(corners / 3) : 0)
  if (seams) for (let t = 0; t < nt; t++) patchOf[ts[t]] = seams.patch[t]

  // Edges between places.
  let ea = new Uint32Array(nt * 3), eb = new Uint32Array(nt * 3), el = new Float32Array(nt * 3), er = new Float32Array(nt * 3)
  let te = new Uint32Array(nt * 3)
  let ne = 0
  const newEdge = (a: number, b: number): number => {
    const x = pp[a * 3] - pp[b * 3], y = pp[a * 3 + 1] - pp[b * 3 + 1], z = pp[a * 3 + 2] - pp[b * 3 + 2]
    const l = Math.sqrt(x * x + y * y + z * z)
    ea[ne] = a
    eb[ne] = b
    el[ne] = l
    // How many times too long it is.
    er[ne] = l / needAt((pp[a * 3] + pp[b * 3]) / 2, (pp[a * 3 + 1] + pp[b * 3 + 1]) / 2, (pp[a * 3 + 2] + pp[b * 3 + 2]) / 2)
    return ne++
  }
  {
    let cap = 16
    while (cap < nt * 6) cap *= 2
    const table = new Int32Array(cap).fill(-1)
    for (let c = 0; c < nt * 3; c++) {
      const t = c - (c % 3)
      const p = wp[tw[c]], q = wp[tw[t + ((c + 1) % 3)]]
      const a = p < q ? p : q, b = p < q ? q : p
      let h = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b)) >>> 0
      h = (h ^ (h >>> 15)) & (cap - 1)
      while (table[h] >= 0 && (ea[table[h]] !== a || eb[table[h]] !== b)) h = (h + 1) & (cap - 1)
      if (table[h] < 0) table[h] = newEdge(a, b)
      te[c] = table[h]
    }
  }

  // ── Splitting ──
  // Below this a bump is not worth a triangle: a sixteenth of a canvas pixel.
  const small = 0.06
  const S = base.size
  /** Whether a triangle's heights are told well enough by its three corners. */
  const flatEnough = (t: number): boolean => {
    const a = tw[t * 3], b = tw[t * 3 + 1], c = tw[t * 3 + 2]
    const ua = wu[a * 2], va = wu[a * 2 + 1], ub = wu[b * 2], vb = wu[b * 2 + 1], uc = wu[c * 2], vc = wu[c * 2 + 1]
    const e0 = te[t * 3], tol = (small / raise) * (el[e0] / Math.max(1e-9, er[e0])) / s.detail
    if (seams) {
      const n = patchOf[ts[t]], p = wp[a] * 3, q = wp[b] * 3, r = wp[c] * 3
      if (seams.touches(n, Math.min(pp[p], pp[q], pp[r]), Math.min(pp[p + 1], pp[q + 1], pp[r + 1]), Math.min(pp[p + 2], pp[q + 2], pp[r + 2]), Math.max(pp[p], pp[q], pp[r]), Math.max(pp[p + 1], pp[q + 1], pp[r + 1]), Math.max(pp[p + 2], pp[q + 2], pp[r + 2]))) {
        const long = Math.max(el[e0], el[te[t * 3 + 1]], el[te[t * 3 + 2]])
        const wide = Math.max(Math.abs(ub - ua), Math.abs(uc - ua), Math.abs(uc - ub), Math.abs(vb - va), Math.abs(vc - va), Math.abs(vc - vb)) * S
        if (long > seams.band / 2 || wide > 5) return false
        const k = Math.max(2, Math.ceil(wide * 2))
        const height = (x: number, y: number, z: number): number =>
          seams.blend(n, pp[p] * z + pp[q] * x + pp[r] * y, pp[p + 1] * z + pp[q + 1] * x + pp[r + 1] * y, pp[p + 2] * z + pp[q + 2] * x + pp[r + 2] * y, sampleHeight(base, ua * z + ub * x + uc * y, va * z + vb * x + vc * y))
        const ha = height(0, 0, 1), hb = height(1, 0, 0), hc = height(0, 1, 0)
        for (let i = 0; i <= k; i++) for (let j = 0; i + j <= k; j++) {
          const x = i / k, y = j / k, z = 1 - x - y
          if (Math.abs(height(x, y, z) - (ha * z + hb * x + hc * y)) > tol * 2) return false
        }
        return true
      }
    }
    if (ext.range(Math.min(ua, ub, uc), Math.min(va, vb, vc), Math.max(ua, ub, uc), Math.max(va, vb, vc)) <= tol) return true
    const span = Math.max(Math.abs(ub - ua), Math.abs(uc - ua), Math.abs(uc - ub), Math.abs(vb - va), Math.abs(vc - va), Math.abs(vc - vb)) * S
    if (span > 5) return false
    // Small enough to look at half texel by half texel: a slope needs no more triangles.
    const k = Math.max(2, Math.ceil(span * 2))
    const ha = sampleHeight(base, ua, va), hb = sampleHeight(base, ub, vb), hc = sampleHeight(base, uc, vc)
    for (let i = 0; i <= k; i++) for (let j = 0; i + j <= k; j++) {
      const x = i / k, y = j / k, z = 1 - x - y
      if (Math.abs(sampleHeight(base, ua * z + ub * x + uc * y, va * z + vb * x + vc * y) - (ha * z + hb * x + hc * y)) > tol) return false
    }
    return true
  }

  let settled = new Uint8Array(nt)
  let mult = 1
  let reduced = false
  // The largest face that should still be smaller, against the size asked for.
  let worst = 1
  // Room for the triangles splitting next to a split one adds.
  const budget = Math.max(nt, Math.floor(s.maxTriangles))
  for (let pass = 0; pass < 48; pass++) {
    step?.()
    // How many triangles there would be at each size of face, by how often each still has to be cut in four.
    const steps = new Float64Array(200)
    let done = 0
    worst = 1
    for (let t = 0; t < nt; t++) {
      if (settled[t]) {
        done++
        continue
      }
      const r = Math.max(er[te[t * 3]], er[te[t * 3 + 1]], er[te[t * 3 + 2]])
      if (r <= 1 || flatEnough(t)) {
        settled[t] = 1
        done++
      } else {
        steps[Math.min(199, Math.floor(Math.log2(r) * 8) + 1)]++
        worst = Math.max(worst, r)
      }
    }
    mult = 1
    for (let m = 0; m < 160; m++) {
      let total = done
      for (let k = 1; k < 200; k++) if (steps[k]) total += steps[k] * 4 ** Math.max(0, Math.ceil((k - m) / 8))
      mult = 2 ** (m / 8)
      if (total <= budget * 0.9) break
    }

    const mark = new Uint8Array(ne)
    let marked = 0
    for (let t = 0; t < nt; t++) {
      if (settled[t]) continue
      for (let k = 0; k < 3; k++) {
        const e = te[t * 3 + k]
        if (!mark[e] && er[e] > mult) {
          mark[e] = 1
          marked++
        }
      }
    }
    if (!marked) {
      reduced = mult > 1 && done < nt
      break
    }
    // A triangle that is cut at all is cut across its longest edge, so none gets thinner and thinner.
    const longest = (t: number): number => {
      const a = te[t * 3], b = te[t * 3 + 1], c = te[t * 3 + 2]
      const ab = el[a] > el[b] || (el[a] === el[b] && a > b) ? 0 : 1
      const m = ab ? b : a
      return el[c] > el[m] || (el[c] === el[m] && c > m) ? 2 : ab
    }
    for (let again = true, back = false; again; back = !back) {
      again = false
      for (let i = 0; i < nt; i++) {
        const t = back ? nt - 1 - i : i
        if (!mark[te[t * 3]] && !mark[te[t * 3 + 1]] && !mark[te[t * 3 + 2]]) continue
        const e = te[t * 3 + longest(t)]
        if (mark[e]) continue
        mark[e] = 1
        marked++
        again = true
      }
    }
    let cuts = 0
    for (let c = 0; c < nt * 3; c++) if (mark[te[c]]) cuts++
    if (nt + cuts > budget) {
      reduced = true
      break
    }

    // New points, one in the middle of each marked edge.
    pp = grown(pp, (np + marked) * 3)
    const moreEdges = ne + marked * 2 + cuts
    ea = grown(ea, moreEdges)
    eb = grown(eb, moreEdges)
    el = grown(el, moreEdges)
    er = grown(er, moreEdges)
    const mid = new Uint32Array(ne), half = new Uint32Array(ne)
    const oldEdges = ne
    for (let e = 0; e < oldEdges; e++) {
      if (!mark[e]) continue
      const a = ea[e], b = eb[e], m = np++
      pp[m * 3] = (pp[a * 3] + pp[b * 3]) / 2
      pp[m * 3 + 1] = (pp[a * 3 + 1] + pp[b * 3 + 1]) / 2
      pp[m * 3 + 2] = (pp[a * 3 + 2] + pp[b * 3 + 2]) / 2
      mid[e] = m
      half[e] = newEdge(a, m)
      newEdge(m, b)
    }
    const maxCorners = nw + cuts
    wp = grown(wp, maxCorners)
    wu = grown(wu, maxCorners * 2)
    wn = grown(wn, maxCorners * 3)
    if (s.track) {
      from = grown(from, maxCorners * 3)
      share = grown(share, maxCorners * 3)
    }
    // The corners in the middle of each edge: one, or one for each side of a seam.
    const midHead = new Int32Array(oldEdges).fill(-1)
    const midNext = new Int32Array(cuts), midA = new Uint32Array(cuts), midB = new Uint32Array(cuts), midAt = new Uint32Array(cuts)
    let mids = 0
    const between = (e: number, x: number, y: number): number => {
      const a = x < y ? x : y, b = x < y ? y : x
      for (let k = midHead[e]; k >= 0; k = midNext[k]) if (midA[k] === a && midB[k] === b) return midAt[k]
      const w = nw++
      wp[w] = mid[e]
      wu[w * 2] = (wu[a * 2] + wu[b * 2]) / 2
      wu[w * 2 + 1] = (wu[a * 2 + 1] + wu[b * 2 + 1]) / 2
      const nx = wn[a * 3] + wn[b * 3], ny = wn[a * 3 + 1] + wn[b * 3 + 1], nz = wn[a * 3 + 2] + wn[b * 3 + 2]
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz)
      const k = l > 1e-6 ? 1 / l : 0
      wn[w * 3] = k ? nx * k : wn[a * 3]
      wn[w * 3 + 1] = k ? ny * k : wn[a * 3 + 1]
      wn[w * 3 + 2] = k ? nz * k : wn[a * 3 + 2]
      if (s.track) blendShares(from, share, a, b, w)
      midA[mids] = a
      midB[mids] = b
      midAt[mids] = w
      midNext[mids] = midHead[e]
      midHead[e] = mids++
      return w
    }
    const part = (e: number, p: number): number => (ea[e] === p ? half[e] : half[e] + 1)

    const total = nt + cuts
    const TW = new Uint32Array(total * 3), TE = new Uint32Array(total * 3), TS = new Uint32Array(total), SE = new Uint8Array(total)
    let o = 0
    const put = (a: number, b: number, c: number, x: number, y: number, z: number, t: number): void => {
      TW[o * 3] = a
      TW[o * 3 + 1] = b
      TW[o * 3 + 2] = c
      TE[o * 3] = x
      TE[o * 3 + 1] = y
      TE[o * 3 + 2] = z
      TS[o] = ts[t]
      SE[o++] = settled[t]
    }
    for (let t = 0; t < nt; t++) {
      const m0 = mark[te[t * 3]], m1 = mark[te[t * 3 + 1]], m2 = mark[te[t * 3 + 2]]
      if (!m0 && !m1 && !m2) {
        put(tw[t * 3], tw[t * 3 + 1], tw[t * 3 + 2], te[t * 3], te[t * 3 + 1], te[t * 3 + 2], t)
        continue
      }
      // Turned so its longest edge runs from its first corner to its second.
      const r = longest(t)
      const a = tw[t * 3 + r], b = tw[t * 3 + ((r + 1) % 3)], c = tw[t * 3 + ((r + 2) % 3)]
      const e0 = te[t * 3 + r], e1 = te[t * 3 + ((r + 1) % 3)], e2 = te[t * 3 + ((r + 2) % 3)]
      const m = between(e0, a, b)
      const cut = newEdge(wp[m], wp[c])
      const ea0 = part(e0, wp[a]), eb0 = part(e0, wp[b])
      if (mark[e2]) {
        const q = between(e2, c, a), i = newEdge(wp[m], wp[q])
        put(a, m, q, ea0, i, part(e2, wp[a]), t)
        put(q, m, c, i, cut, part(e2, wp[c]), t)
      } else put(a, m, c, ea0, cut, e2, t)
      if (mark[e1]) {
        const q = between(e1, b, c), i = newEdge(wp[m], wp[q])
        put(m, b, q, eb0, part(e1, wp[b]), i, t)
        put(m, q, c, i, part(e1, wp[c]), cut, t)
      } else put(m, b, c, eb0, e1, cut, t)
    }
    tw = TW
    te = TE
    ts = TS
    settled = SE
    nt = o
  }
  step?.()

  // ── Raising ──
  // Coarser faces than asked read coarser heights, for the same reason as above.
  let shown = base
  mult = reduced ? worst : 1
  for (let k = Math.round(Math.log2(mult)); k > 0 && shown.size > 16; k--) shown = halved(shown)
  const lift = new Float32Array(nw)
  const pos = new Float32Array(nw * 3)
  const ladder = s.view ? [shown] : null
  const patchAt = new Uint32Array(seams ? nw : 0)
  if (seams) for (let c = 0; c < nt * 3; c++) patchAt[tw[c]] = patchOf[ts[(c / 3) | 0]]
  for (let w = 0; w < nw; w++) {
    const p = wp[w]
    pos[w * 3] = pp[p * 3]
    pos[w * 3 + 1] = pp[p * 3 + 1]
    pos[w * 3 + 2] = pp[p * 3 + 2]
    let from = shown
    if (ladder) {
      // Far from what the camera sees the faces are large: smoother heights there too.
      const k = Math.max(0, Math.round(Math.log2(needAt(pos[w * 3], pos[w * 3 + 1], pos[w * 3 + 2]) / needAt.finest) - 0.6))
      while (ladder.length <= k && ladder[ladder.length - 1].size > 16) ladder.push(halved(ladder[ladder.length - 1]))
      from = ladder[Math.min(k, ladder.length - 1)]
    }
    const h = sampleHeight(from, wu[w * 2], wu[w * 2 + 1])
    lift[w] = ((seams ? seams.blend(patchAt[w], pos[w * 3], pos[w * 3 + 1], pos[w * 3 + 2], h) : h) - s.mid) * amount
  }
  const index = tw.length === nt * 3 ? tw : tw.slice(0, nt * 3)
  const place1 = wp.slice(0, nw)
  const out = liftSurface(pos, wn.subarray(0, nw * 3), index, place1, np, lift, s.weld)
  step?.()
  const unit = toUnit(out.position, out.normal, size)

  return {
    ...unit,
    uv: wu.slice(0, nw * 2),
    index,
    groups: keptGroups(mesh.groups, ts, nt),
    ...bounds(unit.position, index),
    ...(s.track ? { recipe: { from: from.slice(0, nw * 3), share: share.slice(0, nw * 3), place: place1, places: np, lift, weld: s.weld, size } } : {}),
    coarse: shown,
    detail: s.detail * mult,
    reduced
  }
}

/** The direction each point is shaded by, in true pixels, or its face's where the shape has none or it points the wrong way. */
function cornerDirections(mesh: RaiseMesh, pos: Float32Array, size: [number, number, number]): Float32Array {
  const n = pos.length / 3
  const face = new Float32Array(n * 3)
  const count = mesh.index ? mesh.index.length : n
  for (let i = 0; i + 2 < count; i += 3) {
    const a = mesh.index ? mesh.index[i] : i, b = mesh.index ? mesh.index[i + 1] : i + 1, c = mesh.index ? mesh.index[i + 2] : i + 2
    const ux = pos[b * 3] - pos[a * 3], uy = pos[b * 3 + 1] - pos[a * 3 + 1], uz = pos[b * 3 + 2] - pos[a * 3 + 2]
    const vx = pos[c * 3] - pos[a * 3], vy = pos[c * 3 + 1] - pos[a * 3 + 1], vz = pos[c * 3 + 2] - pos[a * 3 + 2]
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx
    for (const k of [a, b, c]) {
      face[k * 3] += x
      face[k * 3 + 1] += y
      face[k * 3 + 2] += z
    }
  }
  const out = new Float32Array(n * 3)
  const nor = mesh.normal
  for (let i = 0; i < n * 3; i += 3) {
    let fx = face[i], fy = face[i + 1], fz = face[i + 2]
    const fl = Math.hypot(fx, fy, fz)
    if (fl > 0) {
      fx /= fl
      fy /= fl
      fz /= fl
    }
    let x = fx, y = fy, z = fz
    if (nor) {
      // Out of the unit box: a direction square to the surface shrinks where the box is stretched.
      const nx = nor[i] / size[0], ny = nor[i + 1] / size[1], nz = nor[i + 2] / size[2], l = Math.hypot(nx, ny, nz)
      if (l > 0 && (fl === 0 || (nx * fx + ny * fy + nz * fz) / l > 0.15)) {
        x = nx / l
        y = ny / l
        z = nz / l
      }
    }
    if (x === 0 && y === 0 && z === 0) z = 1
    out[i] = x
    out[i + 1] = y
    out[i + 2] = z
  }
  return out
}

/** The distance between points a place needs, in true pixels: even all over, or by how close the camera is. */
function needer(s: RaiseSettings): { (x: number, y: number, z: number): number; finest: number } {
  const v = s.view
  if (!v) {
    const d = s.detail / Math.max(1e-6, s.scale)
    return Object.assign(() => d, { finest: d })
  }
  const m = v.matrix
  // What the finest needs: at the camera's own scale. Nearer than that is not worth more.
  const finest = s.detail / Math.max(1e-6, s.scale)
  return Object.assign(
    (x: number, y: number, z: number): number => {
      const depth = -(m[2] * x + m[6] * y + m[10] * z + m[14])
      if (depth <= 1) return finest * 16
      const k = v.focal / depth
      const cx = Math.abs(m[0] * x + m[4] * y + m[8] * z + m[12]) * k, cy = Math.abs(m[1] * x + m[5] * y + m[9] * z + m[13]) * k
      // Out of the picture it still casts shadows and shows in reflections, so it only gets coarser by and by.
      const out = Math.max(0, Math.max(cx / (v.width / 2), cy / (v.height / 2)) - 1.2)
      return Math.max(finest, s.detail / k) * Math.min(16, 1 + out * 6)
    },
    { finest }
  )
}

/** Half of point a's makeup and half of b's, into w: never more than three, as both lie in one of the plain shape's triangles. */
function blendShares(from: Uint32Array, share: Float32Array, a: number, b: number, w: number): void {
  let n = 0
  const at = w * 3
  for (const v of [a, b]) for (let k = v * 3; k < v * 3 + 3; k++) {
    const h = share[k] / 2
    if (!(h > 0)) continue
    let j = 0
    while (j < n && from[at + j] !== from[k]) j++
    if (j < n) share[at + j] += h
    else if (n < 3) {
      from[at + n] = from[k]
      share[at + n++] = h
    }
  }
  for (; n < 3; n++) {
    from[at + n] = from[at]
    share[at + n] = 0
  }
}

/**
 * Moves every point by its lift and works out how the result is shaded. All
 * corners of one place move together: where they face one way, along it by
 * the middle of their lifts; at a hard edge, to where the raised faces meet,
 * so a box raised evenly is a larger box and not one with cut corners.
 */
export function liftSurface(pos: Float32Array, dir: Float32Array, index: Uint32Array, place: Uint32Array, places: number, lift: Float32Array, weld: boolean): { position: Float32Array; normal: Float32Array } {
  const n = pos.length / 3
  // Corners of each place.
  const head = new Int32Array(places).fill(-1), next = new Int32Array(n)
  for (let w = n - 1; w >= 0; w--) {
    next[w] = head[place[w]]
    head[place[w]] = w
  }
  // The angle each corner takes up around its place, only where there are several.
  const angle = new Float32Array(n)
  for (let c = 0; c < index.length; c++) {
    const w = index[c]
    if (next[head[place[w]]] < 0) continue
    const t = c - (c % 3)
    const a = index[t + ((c + 1) % 3)] * 3, b = index[t + ((c + 2) % 3)] * 3, i = w * 3
    const ux = pos[a] - pos[i], uy = pos[a + 1] - pos[i + 1], uz = pos[a + 2] - pos[i + 2]
    const vx = pos[b] - pos[i], vy = pos[b + 1] - pos[i + 1], vz = pos[b + 2] - pos[i + 2]
    const l = Math.sqrt((ux * ux + uy * uy + uz * uz) * (vx * vx + vy * vy + vz * vz))
    if (l > 0) angle[w] += Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy + uz * vz) / l)))
  }
  const out = new Float32Array(n * 3)
  const move = [0, 0, 0]
  for (let p = 0; p < places; p++) {
    const first = head[p]
    if (first < 0) continue
    const alone = next[first] < 0
    if (!alone && weld) meet(first, next, dir, angle, lift, move)
    for (let w = first; w >= 0; w = next[w]) {
      const i = w * 3
      if (alone || !weld) {
        out[i] = pos[i] + dir[i] * lift[w]
        out[i + 1] = pos[i + 1] + dir[i + 1] * lift[w]
        out[i + 2] = pos[i + 2] + dir[i + 2] * lift[w]
      } else {
        out[i] = pos[first * 3] + move[0]
        out[i + 1] = pos[first * 3 + 1] + move[1]
        out[i + 2] = pos[first * 3 + 2] + move[2]
      }
    }
  }

  if (weld) trimEdges(pos, dir, index, place, head, next, lift, out)

  // Shading: corners of a place that faced the same way before still shade as one, and hard edges stay hard.
  const lead = new Uint32Array(n)
  for (let p = 0; p < places; p++) {
    for (let w = head[p]; w >= 0; w = next[w]) {
      lead[w] = w
      for (let k = head[p]; k !== w; k = next[k]) {
        if (lead[k] === k && dir[k * 3] * dir[w * 3] + dir[k * 3 + 1] * dir[w * 3 + 1] + dir[k * 3 + 2] * dir[w * 3 + 2] > 0.985) {
          lead[w] = k
          break
        }
      }
    }
  }
  const before = new Float32Array(n * 3), after = new Float32Array(n * 3)
  const gather = (P: Float32Array, N: Float32Array): void => {
    for (let t = 0; t < index.length; t += 3) {
      const a = index[t], b = index[t + 1], c = index[t + 2]
      const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2]
      const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2]
      const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx
      const area = Math.sqrt(x * x + y * y + z * z)
      if (!(area > 0)) continue
      // By the angle at each corner, not the area: how a face was split must not show as stripes on steep sides.
      const uu = ux * ux + uy * uy + uz * uz, vv = vx * vx + vy * vy + vz * vz, uv = ux * vx + uy * vy + uz * vz
      const wa = Math.atan2(area, uv) / area, wb = Math.atan2(area, uu - uv) / area, wc = Math.atan2(area, vv - uv) / area
      const i = lead[a] * 3, j = lead[b] * 3, k = lead[c] * 3
      N[i] += x * wa; N[i + 1] += y * wa; N[i + 2] += z * wa
      N[j] += x * wb; N[j + 1] += y * wb; N[j + 2] += z * wb
      N[k] += x * wc; N[k + 1] += y * wc; N[k + 2] += z * wc
    }
  }
  gather(pos, before)
  gather(out, after)
  const normal = new Float32Array(n * 3)
  for (let w = 0; w < n; w++) {
    const i = w * 3, l = lead[w] * 3
    const bl = Math.sqrt(before[l] ** 2 + before[l + 1] ** 2 + before[l + 2] ** 2), al = Math.sqrt(after[l] ** 2 + after[l + 1] ** 2 + after[l + 2] ** 2)
    let x = dir[i], y = dir[i + 1], z = dir[i + 2]
    if (bl > 0 && al > 0) {
      // Only the change is added: a round shape made of flat faces keeps shading round where nothing was raised.
      x += after[l] / al - before[l] / bl
      y += after[l + 1] / al - before[l + 1] / bl
      z += after[l + 2] / al - before[l + 2] / bl
    }
    const k = Math.sqrt(x * x + y * y + z * z)
    if (k > 1e-6) {
      normal[i] = x / k
      normal[i + 1] = y / k
      normal[i + 2] = z / k
    } else {
      normal[i] = dir[i]
      normal[i + 1] = dir[i + 1]
      normal[i + 2] = dir[i + 2]
    }
  }
  return { position: out, normal }
}

/**
 * Along a hard edge whose neighbour face goes in (mortar beside a brick), the
 * points near it would stand out over the recess in thin lips. They go back to
 * the neighbour's sunken face instead, so the brick ends where it does.
 */
function trimEdges(pos: Float32Array, dir: Float32Array, index: Uint32Array, place: Uint32Array, head: Int32Array, next: Int32Array, lift: Float32Array, out: Float32Array): void {
  const places = head.length
  const facing = (a: number, b: number): number => dir[a * 3] * dir[b * 3] + dir[a * 3 + 1] * dir[b * 3 + 1] + dir[a * 3 + 2] * dir[b * 3 + 2]
  // Two sunken faces a point may be near, by the edge corner they start from; at a box's corner it can be both.
  let near: Int32Array | null = null
  let reach = 0
  const todo: number[] = []
  const away = (p: number, c: number): number => {
    const i = head[p] * 3, j = c * 3
    return (pos[i] - pos[j]) ** 2 + (pos[i + 1] - pos[j + 1]) ** 2 + (pos[i + 2] - pos[j + 2]) ** 2
  }
  const offer = (p: number, c: number): boolean => {
    const at = near!, a = at[p * 2], b = at[p * 2 + 1]
    // The same face from a nearer point of the edge takes the farther one's place.
    const slot = a < 0 || facing(a, c) > 0.7 ? 0 : b < 0 || facing(b, c) > 0.7 ? 1 : -1
    if (slot < 0) return false
    const had = at[p * 2 + slot]
    if (had === c) return false
    if (had >= 0) {
      const x = away(p, c), y = away(p, had)
      if (x > y || (x === y && c > had)) return false
    }
    at[p * 2 + slot] = c
    return true
  }
  for (let p = 0; p < places; p++) {
    const first = head[p]
    if (first < 0 || next[first] < 0) continue
    for (let c = first; c >= 0; c = next[c]) {
      if (lift[c] >= -1e-6) continue
      let hard = false
      for (let w = first; w >= 0 && !hard; w = next[w]) hard = facing(w, c) < 0.7
      if (!hard) continue
      near ??= new Int32Array(places * 2).fill(-1)
      if (!offer(p, c)) continue
      reach = Math.max(reach, -lift[c])
      todo.push(p)
    }
  }
  if (!near) return
  // Triangles around each place.
  const start = new Uint32Array(places + 1)
  for (let c = 0; c < index.length; c++) start[place[index[c]] + 1]++
  for (let p = 0; p < places; p++) start[p + 1] += start[p]
  const fill = start.slice(), around = new Uint32Array(index.length)
  for (let c = 0; c < index.length; c++) around[fill[place[index[c]]]++] = c - (c % 3)
  // Outward from the edges, as far as the deepest recess.
  const far = (reach * 1.05) ** 2
  for (let at = 0; at < todo.length; at++) {
    const p = todo[at]
    for (let e = start[p]; e < start[p + 1]; e++) for (let k = 0; k < 3; k++) {
      const q = place[index[around[e] + k]]
      if (q === p) continue
      let took = false
      for (let s = 0; s < 2; s++) {
        const c = near[p * 2 + s]
        if (c >= 0 && away(q, c) <= far && offer(q, c)) took = true
      }
      if (took) todo.push(q)
    }
  }
  for (let p = 0; p < places; p++) for (let s = 0; s < 2; s++) {
    const c = near[p * 2 + s]
    if (c < 0) continue
    const j = c * 3, x = dir[j], y = dir[j + 1], z = dir[j + 2]
    let own = false
    for (let w = head[p]; w >= 0 && !own; w = next[w]) own = facing(w, c) >= 0.7
    // The sunken face itself, and edges (which are where they belong).
    if (own) continue
    const i = head[p] * 3
    // On the outside of an inner corner the recess opens away from here.
    if ((pos[i] - pos[j]) * x + (pos[i + 1] - pos[j + 1]) * y + (pos[i + 2] - pos[j + 2]) * z > 1e-3) continue
    const over = (out[i] - pos[j]) * x + (out[i + 1] - pos[j + 1]) * y + (out[i + 2] - pos[j + 2]) * z - lift[c]
    if (over <= 0) continue
    for (let w = head[p]; w >= 0; w = next[w]) {
      out[w * 3] -= x * over
      out[w * 3 + 1] -= y * over
      out[w * 3 + 2] -= z * over
    }
  }
}

/** Where the raised faces around a place meet: the move m for which m along each direction is that side's lift, as near as can be. */
function meet(first: number, next: Int32Array, dir: Float32Array, weight: Float32Array, lift: Float32Array, out: number[]): void {
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0, bx = 0, by = 0, bz = 0, total = 0, most = 0
  let same = true, sum = 0
  for (let w = first; w >= 0; w = next[w]) {
    const k = weight[w] + 1e-6, i = w * 3, x = dir[i], y = dir[i + 1], z = dir[i + 2], h = lift[w]
    if (x * dir[first * 3] + y * dir[first * 3 + 1] + z * dir[first * 3 + 2] < 0.9998) same = false
    xx += k * x * x; xy += k * x * y; xz += k * x * z; yy += k * y * y; yz += k * y * z; zz += k * z * z
    bx += k * h * x; by += k * h * y; bz += k * h * z
    total += k
    sum += k * h
    most = Math.max(most, Math.abs(h))
  }
  if (same) {
    const h = sum / total, i = first * 3
    out[0] = dir[i] * h
    out[1] = dir[i + 1] * h
    out[2] = dir[i + 2] * h
    return
  }
  // The three main directions of the sides. One that they hardly differ in says nothing, and would only make spikes.
  const m = [xx, xy, xz, xy, yy, yz, xz, yz, zz].map((v) => v / total)
  const { values, vectors } = eigen3(m)
  const b = [bx / total, by / total, bz / total]
  let x = 0, y = 0, z = 0
  for (let k = 0; k < 3; k++) {
    const t = Math.max(0, Math.min(1, (values[k] - 0.02) / 0.05)), keep = t * t * (3 - 2 * t)
    if (!keep) continue
    const v = vectors[k], c = ((v[0] * b[0] + v[1] * b[1] + v[2] * b[2]) / values[k]) * keep
    x += v[0] * c
    y += v[1] * c
    z += v[2] * c
  }
  // A sharp point would run away along its axis: twice the lift is as far as it goes.
  const l = Math.hypot(x, y, z), k = l > most * 2 ? (most * 2) / l : 1
  out[0] = x * k
  out[1] = y * k
  out[2] = z * k
}

/** Eigenvalues and vectors of a symmetric 3x3 matrix, by Jacobi turns. */
function eigen3(a: number[]): { values: number[]; vectors: number[][] } {
  const m = [a.slice(0, 3), a.slice(3, 6), a.slice(6, 9)]
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  for (let sweep = 0; sweep < 12; sweep++) {
    if (Math.abs(m[0][1]) + Math.abs(m[0][2]) + Math.abs(m[1][2]) < 1e-12) break
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(m[p][q]) < 1e-15) continue
      const th = (m[q][q] - m[p][p]) / (2 * m[p][q])
      const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c
      for (let k = 0; k < 3; k++) {
        const x = m[k][p], y = m[k][q]
        m[k][p] = c * x - s * y
        m[k][q] = s * x + c * y
      }
      for (let k = 0; k < 3; k++) {
        const x = m[p][k], y = m[q][k]
        m[p][k] = c * x - s * y
        m[q][k] = s * x + c * y
      }
      for (let k = 0; k < 3; k++) {
        const x = v[k][p], y = v[k][q]
        v[k][p] = c * x - s * y
        v[k][q] = s * x + c * y
      }
    }
  }
  return { values: [m[0][0], m[1][1], m[2][2]], vectors: [0, 1, 2].map((k) => [v[0][k], v[1][k], v[2][k]]) }
}

/** Back into the unit box the object's size stretches. */
function toUnit(pos: Float32Array, nor: Float32Array, size: [number, number, number]): { position: Float32Array; normal: Float32Array } {
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] /= size[0]
    pos[i + 1] /= size[1]
    pos[i + 2] /= size[2]
    const x = nor[i] * size[0], y = nor[i + 1] * size[1], z = nor[i + 2] * size[2], l = Math.sqrt(x * x + y * y + z * z) || 1
    nor[i] = x / l
    nor[i + 1] = y / l
    nor[i + 2] = z / l
  }
  return { position: pos, normal: nor }
}

/** The plain shape's material groups over the split triangles, which kept their order. */
function keptGroups(groups: RaiseMesh['groups'], ts: Uint32Array, nt: number): Raised['groups'] {
  if (!groups?.length) return []
  const firstOf = (tri: number): number => {
    let lo = 0, hi = nt
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (ts[m] < tri) lo = m + 1
      else hi = m
    }
    return lo
  }
  return groups.map((g) => {
    const a = firstOf(Math.floor(g.start / 3)), b = Number.isFinite(g.count) ? firstOf(Math.floor((g.start + g.count) / 3)) : nt
    return { start: a * 3, count: (b - a) * 3, ...(g.materialIndex !== undefined ? { materialIndex: g.materialIndex } : {}) }
  })
}

function bounds(pos: Float32Array, index: Uint32Array): { box: Raised['box']; chunks: Float32Array } {
  const n = Math.ceil(index.length / 3 / CHUNK)
  const chunks = new Float32Array(n * 6)
  const box: Raised['box'] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (let k = 0; k < n; k++) {
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (let c = k * CHUNK * 3; c < Math.min(index.length, (k + 1) * CHUNK * 3); c++) {
      const i = index[c] * 3
      for (let a = 0; a < 3; a++) {
        const v = pos[i + a]
        if (v < b[a]) b[a] = v
        if (v > b[a + 3]) b[a + 3] = v
      }
    }
    chunks.set(b, k * 6)
    for (let a = 0; a < 3; a++) {
      box[a] = Math.min(box[a], b[a])
      box[a + 3] = Math.max(box[a + 3], b[a + 3])
    }
  }
  return { box, chunks }
}

// ── A surface that bends ───────────────────────────────────────────────────

/** Any per-point numbers of the plain shape (colours, shape key steps) at the raised points. */
export function spreadValues(r: RaiseRecipe, src: ArrayLike<number>, width: number): Float32Array {
  const n = r.from.length / 3
  const out = new Float32Array(n * width)
  for (let w = 0; w < n; w++) for (let k = 0; k < 3; k++) {
    const s = r.share[w * 3 + k]
    if (!s) continue
    const i = r.from[w * 3 + k] * width
    for (let c = 0; c < width; c++) out[w * width + c] += src[i + c] * s
  }
  return out
}

/** Skin weights (four bones, four shares a point) at the raised points: the strongest four of what they are made of. */
export function spreadWeights(r: RaiseRecipe, src: ArrayLike<number>, stride: number): Float32Array {
  const n = r.from.length / 3
  const out = new Float32Array(n * stride)
  const bone: number[] = [], much: number[] = []
  for (let w = 0; w < n; w++) {
    bone.length = much.length = 0
    for (let k = 0; k < 3; k++) {
      const s = r.share[w * 3 + k]
      if (!s) continue
      const i = r.from[w * 3 + k] * stride
      for (let j = 0; j < 4; j++) {
        const v = src[i + 4 + j] * s
        if (!(v > 0)) continue
        const b = src[i + j], at = bone.indexOf(b)
        if (at < 0) {
          bone.push(b)
          much.push(v)
        } else much[at] += v
      }
    }
    let total = 0
    for (let j = 0; j < 4; j++) {
      let best = -1
      for (let k = 0; k < much.length; k++) if (much[k] > 0 && (best < 0 || much[k] > much[best])) best = k
      if (best < 0) break
      out[w * stride + j] = bone[best]
      out[w * stride + 4 + j] = much[best]
      total += much[best]
      much[best] = 0
    }
    if (total > 0) for (let j = 0; j < 4; j++) out[w * stride + 4 + j] /= total
  }
  return out
}

/** Raises a bent version of the same plain shape (a cloth's next frame, a shape key): same triangles, same heights. */
export function raiseAgain(r: RaiseRecipe, index: Uint32Array, position: ArrayLike<number>, normal: ArrayLike<number>): { position: Float32Array; normal: Float32Array } {
  const pos = spreadValues(r, position, 3), nor = spreadValues(r, normal, 3)
  const [w, h, d] = r.size
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] *= w
    pos[i + 1] *= h
    pos[i + 2] *= d
    const x = nor[i] / w, y = nor[i + 1] / h, z = nor[i + 2] / d, l = Math.hypot(x, y, z) || 1
    nor[i] = x / l
    nor[i + 1] = y / l
    nor[i + 2] = z / l
  }
  const out = liftSurface(pos, nor, index, r.place, r.places, r.lift, r.weld)
  return toUnit(out.position, out.normal, r.size)
}
