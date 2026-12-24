// Automatic UV unwrapping with xatlas (WebAssembly): every part of the
// surface gets its own spot in one square texture, nothing overlapping, which
// is what 3D painting and baking need. The pure part works on plain arrays
// (and runs in the unit tests under Node); `xatlas()` loads the module in the app.

import type { XAtlas, XAtlasModule } from 'xatlas-wasm'
import type { UnwrapAnswer } from './uv-worker'

export interface UnwrapInput {
  /** Vertex positions, xyz, in the space the texture density should follow (true proportions). */
  positions: Float32Array
  normals?: Float32Array
  /** Per-vertex colours, rgb, carried through. */
  colors?: Float32Array
  /** The old UV layout, carried through as `oldUvs` (to move pictures onto the new layout). */
  uvs?: Float32Array
  indices?: Uint32Array
  /** A number per vertex: two at the same place are only joined when theirs are the same (a closed mouth's lips move apart in a shape key). */
  apart?: Uint32Array
}

export interface UnwrapOptions {
  /** The texture size the layout is packed for. Default 1024. */
  resolution?: number
  /** Empty texels around each island, so painting and filtering don't bleed. Default 4 (scaled with the resolution). */
  padding?: number
  /**
   * Squares of `resolution` texels to spread the islands over: 1, 4, 9 or 16.
   * With more than one, texture coordinates run from 0 to 2, 3 or 4: the whole
   * part says which square (tiles.ts). No island crosses from one to another.
   * A flat face stays one island, so a plain box gains nothing past 9 tiles.
   */
  tiles?: number
}

export interface UnwrapOutput {
  /** The input vertices, split along the new seams. */
  positions: Float32Array
  normals?: Float32Array
  colors?: Float32Array
  /** 0..1 (or up to 2, 3 or 4 over tiles), glTF layout (v down the picture). */
  uvs: Float32Array
  oldUvs?: Float32Array
  indices: Uint32Array
  /** The input vertex each output vertex was split from. */
  source: Uint32Array
  /** Islands in the layout. */
  charts: number
  /** Share of the texture the islands cover, 0..1. */
  utilization: number
  /** The tiles the layout is made for, and how many have islands on them. */
  tiles: number
  used: number
}

/** Merges vertices at the same position (and normal), so xatlas sees connected surfaces. */
function indexed(input: UnwrapInput): { positions: Float32Array; normals?: Float32Array; colors?: Float32Array; uvs?: Float32Array; indices: Uint32Array; order: number[] } {
  const { positions, normals, colors, uvs, apart } = input
  const count = positions.length / 3
  const src = input.indices ?? Uint32Array.from({ length: count }, (_, i) => i)
  const key = (i: number): string => {
    const q = (v: number): number => Math.round(v * 1e5)
    let k = `${q(positions[i * 3])},${q(positions[i * 3 + 1])},${q(positions[i * 3 + 2])}`
    if (normals) k += `|${Math.round(normals[i * 3] * 1e3)},${Math.round(normals[i * 3 + 1] * 1e3)},${Math.round(normals[i * 3 + 2] * 1e3)}`
    if (colors) k += `|${Math.round(colors[i * 3] * 255)},${Math.round(colors[i * 3 + 1] * 255)},${Math.round(colors[i * 3 + 2] * 255)}`
    if (uvs) k += `|${Math.round(uvs[i * 2] * 1e4)},${Math.round(uvs[i * 2 + 1] * 1e4)}`
    if (apart) k += `|${apart[i]}`
    return k
  }
  const seen = new Map<string, number>()
  const remap = new Uint32Array(count)
  const order: number[] = []
  for (let i = 0; i < count; i++) {
    const k = key(i)
    let j = seen.get(k)
    if (j === undefined) {
      j = order.length
      seen.set(k, j)
      order.push(i)
    }
    remap[i] = j
  }
  const pick = (a: Float32Array | undefined, n = 3): Float32Array | undefined => {
    if (!a) return undefined
    const out = new Float32Array(order.length * n)
    order.forEach((i, j) => out.set(a.subarray(i * n, i * n + n), j * n))
    return out
  }
  const indices = new Uint32Array(src.length)
  for (let i = 0; i < src.length; i++) indices[i] = remap[src[i]]
  return { positions: pick(positions)!, normals: pick(normals), colors: pick(colors), uvs: pick(uvs, 2), indices, order }
}

/**
 * How much of a UV layout is shared by more than one triangle or falls
 * outside the square, 0..1 of the covered area, on an n x n grid. A layout
 * fit for painting scores about 0. `across`: the layout has that many tiles
 * each way, and a triangle that crosses from one to another counts as outside.
 */
export function layoutOverlap(uvs: Float32Array, indices: Uint32Array | null, n = 256, across = 1): number {
  if (across > 1) return tiledOverlap(uvs, indices, n, across)
  const grid = new Uint16Array(n * n)
  let outside = 0, inside = 0
  const count = indices ? indices.length : uvs.length / 2
  const at = (k: number): number => (indices ? indices[k] : k)
  for (let t = 0; t + 2 < count; t += 3) {
    const a = at(t), b = at(t + 1), c = at(t + 2)
    const ax = uvs[a * 2] * n, ay = uvs[a * 2 + 1] * n, bx = uvs[b * 2] * n, by = uvs[b * 2 + 1] * n, cx = uvs[c * 2] * n, cy = uvs[c * 2 + 1] * n
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
    if (Math.abs(area) < 1e-9) continue
    const minX = Math.floor(Math.min(ax, bx, cx)), maxX = Math.ceil(Math.max(ax, bx, cx))
    const minY = Math.floor(Math.min(ay, by, cy)), maxY = Math.ceil(Math.max(ay, by, cy))
    if (minX < -1 || minY < -1 || maxX > n + 1 || maxY > n + 1) outside += Math.abs(area) / 2
    for (let y = Math.max(0, minY); y < Math.min(n, maxY); y++)
      for (let x = Math.max(0, minX); x < Math.min(n, maxX); x++) {
        const px = x + 0.5, py = y + 0.5
        const w0 = ((cx - bx) * (py - by) - (cy - by) * (px - bx)) / area
        const w1 = ((ax - cx) * (py - cy) - (ay - cy) * (px - cx)) / area
        const w2 = 1 - w0 - w1
        // Strictly inside, so neighbours sharing an edge don't count twice.
        if (w0 > 0.02 && w1 > 0.02 && w2 > 0.02) grid[y * n + x]++
      }
  }
  let twice = 0
  for (const v of grid) {
    if (v) inside++
    if (v > 1) twice++
  }
  return inside ? Math.min(1, twice / inside + outside / (n * n)) : 1
}

function tiledOverlap(uvs: Float32Array, indices: Uint32Array | null, n: number, across: number): number {
  const count = indices ? indices.length : uvs.length / 2
  const own: number[][] = Array.from({ length: across * across }, () => [])
  for (let t = 0; t + 2 < count; t += 3) {
    const v = [0, 1, 2].map((k) => (indices ? indices[t + k] : t + k))
    const mid = (axis: number): number => (uvs[v[0] * 2 + axis] + uvs[v[1] * 2 + axis] + uvs[v[2] * 2 + axis]) / 3
    const x = Math.floor(mid(0)), y = Math.floor(mid(1))
    if (x < 0 || y < 0 || x >= across || y >= across) return 1
    own[y * across + x].push(...v)
  }
  let worst = 0
  own.forEach((list, tile) => {
    if (!list.length) return
    const local = new Float32Array(list.length * 2)
    list.forEach((v, i) => local.set([uvs[v * 2] - (tile % across), uvs[v * 2 + 1] - Math.floor(tile / across)], i * 2))
    worst = Math.max(worst, layoutOverlap(local, null, n))
  })
  return worst
}

/** The whole surface of a triangle mesh. */
function surfaceArea(p: Float32Array, tris: number[]): number {
  let sum = 0
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2]
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2]
    sum += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
  }
  return sum
}

/**
 * Packs the islands over up to `tiles` squares of `size` texels, as large as
 * they fit. xatlas opens a new square whenever the last is full, so the
 * largest density that needs no more than `tiles` of them is searched for.
 */
function packTiles(atlas: XAtlas, area: number, tiles: number, size: number, padding: number): void {
  const pack = (texelsPerUnit: number): boolean => {
    atlas.packCharts({ resolution: size, texelsPerUnit, padding, bilinear: true, blockAlign: false, rotateCharts: true })
    return atlas.atlasCount <= tiles
  }
  // Islands covering all of every square: more than can ever fit.
  let hi = Math.sqrt((tiles * size * size) / Math.max(area, 1e-12))
  let lo = hi * 0.75
  for (let k = 0; k < 12 && !pack(lo); k++) {
    hi = lo
    lo *= 0.8
  }
  let last = lo
  for (let k = 0; k < 5; k++) {
    last = (lo + hi) / 2
    if (pack(last)) lo = last
    else hi = last
  }
  if (last !== lo) pack(lo)
}

/** Values that belonged to the input's vertices, `each` to a vertex, for the output's: `source` is UnwrapOutput's. */
export function forNewPoints(values: ArrayLike<number>, source: Uint32Array, each: number): Float32Array {
  const out = new Float32Array(source.length * each)
  for (let i = 0; i < source.length; i++) for (let c = 0; c < each; c++) out[i * each + c] = values[source[i] * each + c]
  return out
}

/** One number per vertex, the same for two of them only where all of `sets` (so many values to a vertex) agree. */
export function apartBy(sets: { values: ArrayLike<number>; each: number }[], count: number): Uint32Array | undefined {
  if (!sets.length) return undefined
  const seen = new Map<string, number>(), out = new Uint32Array(count)
  for (let i = 0; i < count; i++) {
    let k = ''
    for (const { values, each } of sets) for (let c = 0; c < each; c++) k += `${Math.round(values[i * each + c] * 1e5)},`
    let n = seen.get(k)
    if (n === undefined) seen.set(k, (n = seen.size))
    out[i] = n
  }
  return out
}

/** Unwraps a triangle mesh. Throws when xatlas refuses it. */
export function unwrapArrays(xatlas: XAtlasModule, input: UnwrapInput, options: UnwrapOptions = {}): UnwrapOutput {
  // The search for the best fit over tiles packs many times, and its time grows with the texels: up to 1024 a side is fine
  // enough, as the space between islands is a share of the picture either way.
  const most = (options.tiles ?? 1) > 1 ? 1024 : 8192
  const resolution = Math.max(64, Math.min(most, Math.round(options.resolution ?? 1024)))
  const padding = Math.max(1, Math.round(options.padding ?? Math.max(2, (4 * resolution) / 1024)))
  const tiles = Math.max(1, Math.round(options.tiles ?? 1)), grid = Math.round(Math.sqrt(tiles))
  const mesh = indexed(input)
  // Drop triangles with a repeated corner: xatlas counts them as errors.
  const tris: number[] = []
  for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
    const a = mesh.indices[i], b = mesh.indices[i + 1], c = mesh.indices[i + 2]
    if (a !== b && b !== c && a !== c) tris.push(a, b, c)
  }
  if (!tris.length) throw new Error('The shape has no surface to unwrap.')
  const atlas = xatlas.createAtlas()
  try {
    const err = atlas.addMesh({ positions: mesh.positions, ...(mesh.normals ? { normals: mesh.normals } : {}), indices: Uint32Array.from(tris) })
    if (err !== xatlas.AddMeshError.Success) throw new Error(`Couldn't unwrap the shape: ${xatlas.addMeshErrorString(err)}.`)
    // Islands keep clear of a tile's rim: its picture repeats, so the far side would show through there.
    const rim = grid > 1 ? padding : 0
    if (grid > 1) {
      const area = surfaceArea(mesh.positions, tris)
      // No island larger than a third of a tile's share, or they couldn't be spread evenly.
      atlas.computeCharts({ maxChartArea: area / tiles / 3 })
      packTiles(atlas, area, tiles, resolution - rim * 2, padding)
    } else atlas.generate({}, { resolution, padding, bilinear: true, blockAlign: false, rotateCharts: true })
    const out = atlas.getMesh(0)
    // The islands keep their proportions: the longer side of what was packed fills the picture.
    const w = atlas.width || resolution, h = atlas.height || resolution, side = Math.max(w, h)
    const used = new Set<number>()
    const n = out.vertexCount
    const positions = new Float32Array(n * 3)
    const normals = mesh.normals ? new Float32Array(n * 3) : undefined
    const colors = mesh.colors ? new Float32Array(n * 3) : undefined
    const uvs = new Float32Array(n * 2)
    const oldUvs = mesh.uvs ? new Float32Array(n * 2) : undefined
    const source = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      const v = out.vertices[i]
      const x = v.xref
      source[i] = mesh.order[x]
      positions.set(mesh.positions.subarray(x * 3, x * 3 + 3), i * 3)
      if (normals) normals.set(mesh.normals!.subarray(x * 3, x * 3 + 3), i * 3)
      if (colors) colors.set(mesh.colors!.subarray(x * 3, x * 3 + 3), i * 3)
      if (oldUvs) oldUvs.set(mesh.uvs!.subarray(x * 2, x * 2 + 2), i * 2)
      if (grid > 1) {
        const tile = Math.max(0, v.atlasIndex)
        used.add(tile)
        uvs[i * 2] = (tile % grid) + (v.uv[0] + rim) / resolution
        uvs[i * 2 + 1] = Math.floor(tile / grid) + (v.uv[1] + rim) / resolution
        continue
      }
      uvs[i * 2] = v.uv[0] / side
      uvs[i * 2 + 1] = v.uv[1] / side
    }
    let utilization = atlas.atlasCount ? (atlas.getUtilization(0) * w * h) / (side * side) : 0
    if (grid > 1) {
      utilization = 0
      for (let k = 0; k < atlas.atlasCount; k++) utilization += atlas.getUtilization(k) / tiles
    }
    return { positions, normals, colors, uvs, oldUvs, indices: Uint32Array.from(out.indices), source, charts: out.chartCount, utilization, tiles: grid * grid, used: Math.max(1, used.size) }
  } finally {
    atlas.destroy()
  }
}

let loading: Promise<XAtlasModule> | null = null

/** The xatlas module, loaded once on first use. */
export function xatlas(): Promise<XAtlasModule> {
  loading ??= import('xatlas-wasm').then((m) => m.default())
  return loading
}

let worker: Worker | null | undefined
let jobs = 0
const waiting = new Map<number, { done(out: UnwrapOutput): void; fail(err: Error): void; here(): void }>()

function unwrapWorker(): Worker | null {
  if (worker !== undefined) return worker
  try {
    worker = new Worker(new URL('./uv-worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }: MessageEvent<UnwrapAnswer>) => {
      const job = waiting.get(data.id)
      waiting.delete(data.id)
      if (data.out) job?.done(data.out)
      else if (data.noStart) job?.here()
      else job?.fail(new Error(data.error ?? "Couldn't unwrap the shape."))
    }
    worker.onerror = (e) => {
      e.preventDefault()
      worker = null
      for (const [id, job] of [...waiting]) {
        waiting.delete(id)
        job.here()
      }
    }
  } catch {
    worker = null
  }
  return worker
}

/** unwrapArrays in a worker, so the window goes on answering; in the window itself where a worker can't. */
export function unwrapSoon(input: UnwrapInput, options: UnwrapOptions = {}): Promise<UnwrapOutput> {
  const here = async (): Promise<UnwrapOutput> => unwrapArrays(await xatlas(), input, options)
  const w = unwrapWorker()
  if (!w) return here()
  return new Promise((done, fail) => {
    const id = ++jobs
    waiting.set(id, { done, fail, here: () => void here().then(done, fail) })
    w.postMessage({ id, input, options })
  })
}
