// Fewer triangles for games: chains of ever lighter versions of a surface,
// and one triangle budget shared between the parts of a model so that every
// part is off by about the same distance. Simplifying only drops points, so
// whatever a point carries (skin weights, shape keys, texture coordinates)
// goes along untouched. A part made of many small pieces (hair, brows, zip
// teeth) can't be cut below a few triangles a piece: past that, pieces go and
// the ones left grow thicker to cover for them.

import { MeshoptSimplifier } from 'meshoptimizer'

export interface Surface {
  /** xyz in true size. */
  positions: Float32Array
  normals: Float32Array
  uvs?: Float32Array
  colors?: Float32Array
  indices: Uint32Array
}

export interface LodStep {
  triangles: number
  /** How far the surface is off the original, in the units of its positions. */
  error: number
  indices: Uint32Array
  /** Set where pieces were thickened: the surface's points, moved. */
  positions?: Float32Array
  /** The step the pieces were dropped from. */
  base?: LodStep
}

/** What simplifying should hold on to besides the shape. */
export interface SimplifyCare {
  uvs?: boolean
  colors?: boolean
  /** Strands: only their run matters, not how round they are. */
  strands?: boolean
}

export async function simplifierReady(): Promise<void> {
  await MeshoptSimplifier.ready
}

/** Points alike in everything drawn become one, so the surface hangs together. `from` names the old point of each new one. */
export function weldSurface(s: Omit<Surface, 'indices'> & { indices?: Uint32Array }): { surface: Surface; from: Uint32Array } {
  const count = s.positions.length / 3
  const src = s.indices ?? Uint32Array.from({ length: count }, (_, i) => i)
  if (s.indices && count < src.length / 4) return { surface: { ...s, indices: src }, from: Uint32Array.from({ length: count }, (_, i) => i) }
  // Exact enough for drawing: the same bits after rounding.
  const parts: [Float32Array, number, number][] = [[s.positions, 3, 1e4], [s.normals, 3, 200]]
  if (s.uvs) parts.push([s.uvs, 2, 1e5])
  if (s.colors) parts.push([s.colors, 3, 512])
  const width = parts.reduce((n, p) => n + p[1], 0)
  const q = new Int32Array(count * width)
  for (let i = 0; i < count; i++) {
    let c = i * width
    for (const [a, n, k] of parts) for (let j = 0; j < n; j++) q[c++] = Math.round(a[i * n + j] * k)
  }
  const size = 1 << Math.ceil(Math.log2(Math.max(8, count * 2)))
  const table = new Int32Array(size).fill(-1)
  const remap = new Uint32Array(count)
  const order: number[] = []
  for (let i = 0; i < count; i++) {
    let h = 2166136261
    for (let j = 0; j < width; j++) h = Math.imul(h ^ q[i * width + j], 16777619)
    h ^= h >>> 15
    for (let slot = h & (size - 1); ; slot = (slot + 1) & (size - 1)) {
      const k = table[slot]
      if (k < 0) {
        table[slot] = order.length
        remap[i] = order.length
        order.push(i)
        break
      }
      const a = order[k] * width, b = i * width
      let same = true
      for (let j = 0; same && j < width; j++) if (q[a + j] !== q[b + j]) same = false
      if (same) {
        remap[i] = k
        break
      }
    }
  }
  const from = Uint32Array.from(order)
  const indices: number[] = []
  for (let i = 0; i + 2 < src.length; i += 3) {
    const a = remap[src[i]], b = remap[src[i + 1]], c = remap[src[i + 2]]
    if (a !== b && b !== c && a !== c) indices.push(a, b, c)
  }
  return {
    surface: { positions: pick(s.positions, 3, from), normals: pick(s.normals, 3, from), ...(s.uvs ? { uvs: pick(s.uvs, 2, from) } : {}), ...(s.colors ? { colors: pick(s.colors, 3, from) } : {}), indices: Uint32Array.from(indices) },
    from
  }
}

/** The values of the points named, in order. */
export function pick(a: Float32Array, size: number, points: Uint32Array): Float32Array {
  const out = new Float32Array(points.length * size)
  for (let i = 0; i < points.length; i++) for (let j = 0; j < size; j++) out[i * size + j] = a[points[i] * size + j]
  return out
}

/** Only the points the triangles use. */
export function compactPoints(indices: Uint32Array, count: number): { indices: Uint32Array; from: Uint32Array } {
  const map = new Int32Array(count).fill(-1)
  const from: number[] = []
  const out = new Uint32Array(indices.length)
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i]
    if (map[v] < 0) {
      map[v] = from.length
      from.push(v)
    }
    out[i] = map[v]
  }
  return { indices: out, from: Uint32Array.from(from) }
}

export interface Pieces {
  count: number
  /** Which piece each point is in; -1 for a point no triangle uses. */
  of: Int32Array
  /** The usual length of a piece. */
  size: number
  /** Many small pieces, none of them the bulk of it. */
  many: boolean
}

/** The separate pieces of a surface (points in the same place hold together). */
export function piecesOf(s: Surface): Pieces {
  const n = s.positions.length / 3
  const root = MeshoptSimplifier.generatePositionRemap(s.positions, 3)
  const up = Int32Array.from({ length: n }, (_, i) => root[i])
  const find = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]]
    return i
  }
  for (let i = 0; i < s.indices.length; i += 3) {
    const a = find(s.indices[i])
    up[find(s.indices[i + 1])] = a
    up[find(s.indices[i + 2])] = a
  }
  const of = new Int32Array(n).fill(-1)
  const ids = new Map<number, number>()
  const box: number[][] = [], tris: number[] = []
  for (let i = 0; i < s.indices.length; i++) {
    const v = s.indices[i]
    if (of[v] < 0) {
      const r = find(v)
      let k = ids.get(r)
      if (k === undefined) {
        ids.set(r, (k = box.length))
        box.push([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity])
        tris.push(0)
      }
      of[v] = k
      for (let c = 0; c < 3; c++) {
        box[k][c] = Math.min(box[k][c], s.positions[v * 3 + c])
        box[k][c + 3] = Math.max(box[k][c + 3], s.positions[v * 3 + c])
      }
    }
    if (i % 3 === 0) tris[of[v]]++
  }
  const sizes = box.map((b) => Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]))
  // The size of the piece the middle triangle is in: stray crumbs don't count.
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b])
  const half = s.indices.length / 6
  let sum = 0, size = sizes[order[order.length - 1]] ?? 0
  for (const i of order) if ((sum += tris[i]) >= half) {
    size = sizes[i]
    break
  }
  return { count: box.length, of, size, many: box.length >= 30 && Math.max(...tris) < (s.indices.length / 3) * 0.1 }
}

/** An even but unordered place in 0..1 for a piece, the same every time. */
function lot(i: number): number {
  let h = Math.imul(i + 1, 0x9e3779b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296
}

/** Keeps `share` of the pieces of a step, each thickened to cover for those gone. */
function thin(s: Surface, base: LodStep, pieces: Pieces, share: number): LodStep {
  const kept: number[] = []
  for (let i = 0; i < base.indices.length; i += 3) if (lot(pieces.of[base.indices[i]]) < share) kept.push(base.indices[i], base.indices[i + 1], base.indices[i + 2])
  const indices = Uint32Array.from(kept)
  // How thick each piece is: twice its volume over its surface, the radius of a strand.
  const vol = new Float64Array(pieces.count), skin = new Float64Array(pieces.count)
  const p = s.positions
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3, k = pieces.of[indices[i]]
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2]
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    skin[k] += Math.hypot(nx, ny, nz) / 2
    vol[k] += (p[a] * nx + p[a + 1] * ny + p[a + 2] * nz) / 6
  }
  const grow = Math.min(3, share ** -0.8) - 1
  let thick = 0, some = 0
  for (let k = 0; k < pieces.count; k++) if (skin[k] > 0) {
    thick += (2 * Math.abs(vol[k])) / skin[k]
    some++
  }
  thick /= some || 1
  const positions = Float32Array.from(p)
  const done = new Uint8Array(p.length / 3)
  for (const v of indices) {
    if (done[v]) continue
    done[v] = 1
    const k = pieces.of[v]
    const by = skin[k] > 0 ? Math.min(pieces.size * 0.1, (2 * Math.abs(vol[k])) / skin[k]) * grow : 0
    for (let c = 0; c < 3; c++) positions[v * 3 + c] += s.normals[v * 3 + c] * by
  }
  return { triangles: indices.length / 3, error: base.error + (1.5 * thick) / share, indices, positions, base }
}

function run(s: Surface, from: Uint32Array, triangles: number, care: SimplifyCare): LodStep {
  const n = s.positions.length / 3
  // Bends in the shading count against a cut as well as distance does.
  const sets: [Float32Array, number, number][] = [[s.normals, 3, care.strands ? 0.02 : 0.35]]
  if (care.uvs && s.uvs) sets.push([s.uvs, 2, 1])
  if (care.colors && s.colors) sets.push([s.colors, 3, 0.5])
  const stride = sets.reduce((k, x) => k + x[1], 0)
  const attrs = new Float32Array(n * stride)
  for (let i = 0; i < n; i++) {
    let c = i * stride
    for (const [a, k] of sets) for (let j = 0; j < k; j++) attrs[c++] = a[i * k + j]
  }
  const weights = sets.flatMap(([, k, w]) => Array.from({ length: k }, () => w))
  const cut = (flags: ('ErrorAbsolute' | 'Permissive')[]): [Uint32Array, number] =>
    MeshoptSimplifier.simplifyWithAttributes(from, s.positions, 3, attrs, stride, weights, null, triangles * 3, 1e9, flags)
  let [indices, error] = cut(['ErrorAbsolute'])
  // Hard edges hold it back: let them go where there are no texture seams to keep.
  if (indices.length > triangles * 3 * 1.15 && !care.uvs) [indices, error] = cut(['ErrorAbsolute', 'Permissive'])
  return { triangles: indices.length / 3, error, indices }
}

/** Halves the surface again and again, down to about `least` triangles. The first step is the surface itself. */
export function lodChain(s: Surface, care: SimplifyCare = {}, pieces: Pieces | null = null, least = 40): LodStep[] {
  // Below about eight triangles a strand is a flat sliver: better to have fewer strands.
  if (pieces?.many) care = { ...care, strands: true }
  const out = halve(s, care, pieces?.many ? Math.max(least, pieces.count * 8) : least)
  if (!pieces?.many) return out
  const base = out[out.length - 1]
  for (let share = 0.5; pieces.count * share >= 12 && base.triangles * share >= least; share /= 2) {
    const next = thin(s, base, pieces, share)
    if (next.triangles < 4) break
    next.error = Math.max(next.error, out[out.length - 1].error * 1.01)
    out.push(next)
  }
  return out
}

function halve(s: Surface, care: SimplifyCare, least: number): LodStep[] {
  const out: LodStep[] = [{ triangles: s.indices.length / 3, error: 0, indices: s.indices }]
  for (;;) {
    const last = out[out.length - 1]
    const want = Math.floor(last.triangles / 2)
    if (want < least) return out
    const next = run(s, last.indices, want, care)
    if (next.triangles > last.triangles * 0.85 || next.triangles < 4) return out
    // Each cut starts from the one before, so what it is off adds up.
    next.error = Math.max(last.error * 1.01, last.error * 0.5 + next.error, 1e-9)
    out.push(next)
  }
}

/** The most of a budget one part of many pieces (a head of hair) may take when it isn't alone. */
export const MANY_SHARE = 0.28

/** Small things show sooner that they are off: an eye needs more truth than a coat. */
export function sizeCare(pieces: Pieces, largest: number): number {
  return Math.min(pieces.many ? 3 : 8, Math.sqrt(Math.max(1, largest / Math.max(1e-6, pieces.size))))
}

/** Exactly how many triangles a chain has when it may be off by `error`. */
function trianglesAt(chain: LodStep[], error: number): number {
  let i = 0
  while (i + 1 < chain.length && chain[i + 1].error <= error) i++
  if (i + 1 >= chain.length) return chain[chain.length - 1].triangles
  const a = chain[i], b = chain[i + 1]
  const lo = Math.max(a.error, b.error * 0.05)
  const t = error <= lo ? 0 : Math.log(error / lo) / Math.log(b.error / lo)
  return Math.round(a.triangles * Math.pow(b.triangles / a.triangles, Math.min(1, t)))
}

/**
 * Splits `total` triangles between chains so each is off by the same distance
 * divided by its `care` (2 = twice as true as the others). `most` holds a part to a share of the total.
 */
export function shareBudget(chains: LodStep[][], total: number, care: number[] = [], most: (number | undefined)[] = []): number[] {
  const over = (v: number[]): number => v.findIndex((n, i) => most[i] !== undefined && n > most[i]! * total)
  const first = share(chains, total, care)
  const k = over(first)
  if (k < 0) return first
  // Hold that part to its limit and let the others share what is left.
  const held = Math.floor(most[k]! * total)
  const rest = chains.map((_, i) => i).filter((i) => i !== k)
  const left = shareBudget(rest.map((i) => chains[i]), total - held, rest.map((i) => care[i] ?? 1), rest.map((i) => (most[i] === undefined ? undefined : (most[i]! * total) / (total - held))))
  const out = new Array<number>(chains.length)
  out[k] = held
  rest.forEach((i, n) => (out[i] = left[n]))
  return out
}

function share(chains: LodStep[][], total: number, care: number[]): number[] {
  const at = (e: number): number[] => chains.map((c, i) => trianglesAt(c, e / (care[i] ?? 1)))
  const sum = (v: number[]): number => v.reduce((a, b) => a + b, 0)
  if (sum(at(0)) <= total) return at(0)
  let lo = 1e-9, hi = Math.max(1e-6, ...chains.map((c, i) => c[c.length - 1].error * (care[i] ?? 1))) * 1.01
  for (let i = 0; i < 60; i++) {
    const mid = Math.sqrt(lo * hi)
    if (sum(at(mid)) > total) lo = mid
    else hi = mid
  }
  return at(hi)
}

/** The surface at a number of triangles, cut from the nearest heavier step of its chain. */
export function cutTo(s: Surface, chain: LodStep[], triangles: number, care: SimplifyCare = {}, pieces: Pieces | null = null): LodStep {
  let i = 0
  while (i + 1 < chain.length && chain[i + 1].triangles >= triangles) i++
  const from = chain[i]
  if (from.triangles <= triangles * 1.02) return from
  const base = from.base ?? (chain[i + 1]?.base ? from : undefined)
  if (base && pieces) return thin(s, base, pieces, triangles / base.triangles)
  if (pieces?.many) care = { ...care, strands: true }
  // The lightest there is.
  if (i + 1 >= chain.length) return from
  const r = run(s, from.indices, triangles, care)
  return { ...r, error: from.error * 0.5 + r.error }
}
