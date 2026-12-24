// How far a point is from a bone by way of the body, not through the air. A
// coat's side hangs a hand's breadth from the arm, but to get there through
// the coat you go up over the shoulder, so the arm shouldn't move it. The
// body is a grid of cells: every cell shut in by surface is solid, so nested
// clothes and hollow sleeves count as one mass, open collars and hems too.
// Bones also differ in how much body is around them: the side of a chest is
// far from the spine and still the spine's, so distances count in girths.

import { Vector3 } from 'three'
import { segmentDistance, WEIGHT_STRIDE, type BoneSegment, type Girth } from './rig'

export interface BodyPart {
  /** xyz, in the rig's space. */
  points: Float32Array
  /** Triangles; without them, every three points make one. */
  indices?: ArrayLike<number> | null
}

/** Crossing a cell of air costs this many cells of body. */
const AIR = 16
/** And a cell of surface this many: where a sleeve rests against the side, the way between them goes through two. */
const SKIN = 2
const MAX_CELLS = 4_000_000
/** Nothing leans on a bone farther than this share of the body's length. */
const REACH = 0.4

export class BodyGrid {
  readonly cell: number
  /** The body's longest side. */
  readonly size: number
  /** Cells along each axis, and the corner the first one starts at. */
  readonly n: [number, number, number]
  readonly low: Vector3
  /** 1 where the body is, 2 on its surface. */
  readonly solid: Uint8Array
  private readonly known = new Map<string, Float32Array>()
  private readonly reach: number
  /** Points spread over all the parts. */
  private readonly sample: Float32Array

  constructor(parts: BodyPart[], across = 300) {
    const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity), v = new Vector3()
    for (const p of parts) for (let i = 0; i < p.points.length; i += 3) {
      v.fromArray(p.points, i)
      lo.min(v)
      hi.max(v)
    }
    const size = hi.clone().sub(lo)
    let cell = Math.max(size.x, size.y, size.z, 1e-3) / across
    const count = (c: number): [number, number, number] => [Math.ceil(size.x / c) + 5, Math.ceil(size.y / c) + 5, Math.ceil(size.z / c) + 5]
    while (count(cell).reduce((a, b) => a * b) > MAX_CELLS) cell *= 1.15
    this.cell = cell
    this.n = count(cell)
    this.low = lo.subScalar(cell * 2)
    this.size = Math.max(size.x, size.y, size.z)
    this.reach = this.size * REACH
    const total = parts.reduce((s, p) => s + p.points.length / 3, 0)
    const every = Math.max(1, total / 12000)
    const some: number[] = []
    for (const p of parts) for (let i = 0; i < p.points.length / 3; i += every) {
      const k = Math.floor(i) * 3
      some.push(p.points[k], p.points[k + 1], p.points[k + 2])
    }
    this.sample = Float32Array.from(some)
    const [nx, ny, nz] = this.n
    const skin = new Uint8Array(nx * ny * nz)
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), q = new Vector3()
    for (const p of parts) {
      const count = p.indices ? p.indices.length : p.points.length / 3
      for (let t = 0; t + 2 < count; t += 3) {
        const at = (k: number): number => (p.indices ? p.indices[t + k] : t + k) * 3
        a.fromArray(p.points, at(0))
        b.fromArray(p.points, at(1)).sub(a)
        c.fromArray(p.points, at(2)).sub(a)
        const steps = Math.max(1, Math.ceil(Math.max(b.length(), c.length(), q.copy(b).sub(c).length()) / (cell * 0.6)))
        for (let i = 0; i <= steps; i++) for (let j = 0; j <= steps - i; j++) skin[this.at(q.copy(a).addScaledVector(b, i / steps).addScaledVector(c, j / steps))] = 1
      }
    }
    // The outside: what a flood from the corner reaches.
    const out = new Uint8Array(skin.length)
    const stack = [0]
    out[0] = 1
    while (stack.length) {
      const i = stack.pop()!
      const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0
      const go = (j: number): void => {
        if (!out[j] && !skin[j]) {
          out[j] = 1
          stack.push(j)
        }
      }
      if (x > 0) go(i - 1)
      if (x < nx - 1) go(i + 1)
      if (y > 0) go(i - nx)
      if (y < ny - 1) go(i + nx)
      if (z > 0) go(i - nx * ny)
      if (z < nz - 1) go(i + nx * ny)
    }
    // Clothes are open at the ends: a cell with surface five of the six ways is inside too.
    const ways = new Uint8Array(skin.length)
    const sweep = (count: number, step: number, starts: (f: (s: number) => void) => void): void =>
      starts((s) => {
        for (const back of [false, true]) {
          let hit = 0
          for (let k = 0; k < count; k++) {
            const i = s + (back ? count - 1 - k : k) * step
            if (skin[i]) hit = 1
            else ways[i] += hit
          }
        }
      })
    sweep(nx, 1, (f) => { for (let i = 0; i < ny * nz; i++) f(i * nx) })
    sweep(ny, nx, (f) => { for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) f(z * nx * ny + x) })
    sweep(nz, nx * ny, (f) => { for (let i = 0; i < nx * ny; i++) f(i) })
    this.solid = Uint8Array.from(out, (v, i) => (skin[i] ? 2 : !v || ways[i] >= 5 ? 1 : 0))
  }

  /** The cell a point is in. */
  at(p: Vector3): number {
    const [nx, ny, nz] = this.n
    const x = Math.max(0, Math.min(nx - 1, Math.floor((p.x - this.low.x) / this.cell)))
    const y = Math.max(0, Math.min(ny - 1, Math.floor((p.y - this.low.y) / this.cell)))
    const z = Math.max(0, Math.min(nz - 1, Math.floor((p.z - this.low.z) / this.cell)))
    return (z * ny + y) * nx + x
  }

  /** The way from a bone to every cell, in the units of the points. */
  from(s: BoneSegment): Float32Array {
    const key = [s.head.x, s.head.y, s.head.z, s.tail.x, s.tail.y, s.tail.z].map((v) => v.toFixed(3)).join()
    const old = this.known.get(key)
    if (old) return old
    const [nx, ny, nz] = this.n
    const { solid } = this
    // Whole-number costs (10 a step, 14 and 17 on the slant) and a ring of buckets: no heap needed.
    const far = 0x7fffffff
    const d = new Int32Array(solid.length).fill(far)
    const ring = 17 * AIR + 1
    const buckets: number[][] = Array.from({ length: ring }, () => [])
    const steps = Math.max(1, Math.ceil(s.head.distanceTo(s.tail) / (this.cell * 0.5)))
    const p = new Vector3()
    for (let i = 0; i <= steps; i++) {
      const c = this.at(p.copy(s.head).lerp(s.tail, i / steps))
      if (d[c]) {
        d[c] = 0
        buckets[0].push(c)
      }
    }
    const moves: [number, number, number, number][] = []
    for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
      const k = Math.abs(x) + Math.abs(y) + Math.abs(z)
      if (k) moves.push([x, y, z, k === 1 ? 10 : k === 2 ? 14 : 17])
    }
    let empty = 0
    const last = (this.reach / this.cell) * 10
    for (let cost = 0; empty < ring && cost <= last; cost++) {
      const b = buckets[cost % ring]
      if (!b.length) {
        empty++
        continue
      }
      empty = 0
      for (let q = 0; q < b.length; q++) {
        const i = b[q]
        if (d[i] !== cost) continue
        const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / (nx * ny)) | 0
        for (const [mx, my, mz, c] of moves) {
          const X = x + mx, Y = y + my, Z = z + mz
          if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue
          const j = (Z * ny + Y) * nx + X
          const to = cost + c * (solid[j] === 1 ? 1 : solid[j] ? SKIN : AIR)
          if (to < d[j]) {
            d[j] = to
            buckets[to % ring].push(j)
          }
        }
      }
      b.length = 0
    }
    const out = new Float32Array(d.length)
    for (let i = 0; i < d.length; i++) out[i] = d[i] >= last ? Infinity : (d[i] / 10) * this.cell
    this.known.set(key, out)
    return out
  }

  /**
   * How much longer the way through the body is than the straight line, for
   * each point and each of the bones: [point * bones + bone]. The bone a point
   * reaches best has none.
   */
  detours(points: Float32Array, bones: BoneSegment[]): Float32Array {
    const n = points.length / 3, m = bones.length
    const extra = new Float32Array(n * m)
    const p = new Vector3(), ab = new Vector3(), ap = new Vector3()
    bones.forEach((s, k) => {
      const way = this.from(s)
      ab.copy(s.tail).sub(s.head)
      const l2 = ab.lengthSq()
      for (let i = 0; i < n; i++) {
        p.fromArray(points, i * 3)
        ap.copy(p).sub(s.head)
        const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ap.dot(ab) / l2)) : 0
        const line = ap.addScaledVector(ab, -t).length()
        // Steps on a grid run a little long, so only a real way round counts.
        const go = way[this.at(p)] - (SKIN - 1) * this.cell
        extra[i * m + k] = go < Infinity ? Math.max(0, go - line * 1.12 - this.cell * 2.5) : this.reach * 2
      }
    })
    for (let i = 0; i < n; i++) {
      let least = Infinity
      for (let k = 0; k < m; k++) least = Math.min(least, extra[i * m + k])
      for (let k = 0; k < m; k++) extra[i * m + k] -= least
    }
    return extra
  }

  /** How thick the body is around each bone: the usual distance of the surface that is nearest to it. */
  girths(bones: BoneSegment[]): Girth[] {
    const pts = this.sample, n = pts.length / 3, m = bones.length
    const extra = this.detours(pts, bones)
    const d = new Float32Array(n * m)
    const p = new Vector3(), ab = new Vector3(), ap = new Vector3()
    for (let i = 0; i < n; i++) for (let k = 0; k < m; k++) d[i * m + k] = segmentDistance(p.fromArray(pts, i * 3), bones[k], ab, ap) + extra[i * m + k] * 2
    let out = new Array<number>(m).fill(1)
    for (let pass = 0; pass < 3; pass++) {
      const own: number[][] = bones.map(() => [])
      for (let i = 0; i < n; i++) {
        let best = 0
        for (let k = 1; k < m; k++) if (d[i * m + k] / out[k] < d[i * m + best] / out[best]) best = k
        own[best].push(d[i * m + best])
      }
      const mid = own.map((l) => (l.length >= 8 ? l.sort((a, b) => a - b)[l.length >> 1] : 0))
      const known = mid.filter((v) => v > 0)
      if (!known.length) break
      const usual = known.sort((a, b) => a - b)[known.length >> 1]
      out = mid.map((v) => Math.max(usual * 0.3, Math.min(usual * 3, v || usual)))
    }
    // Past its end a bone hands over to the next one, so there it counts in the thinner of the two.
    const end = (p: Vector3, k: number): number => {
      let g = out[k]
      bones.forEach((b, j) => {
        if (j !== k && Math.min(b.head.distanceTo(p), b.tail.distanceTo(p)) < out[k] * 1.5) g = Math.min(g, out[j])
      })
      return g
    }
    return bones.map((b, k) => ({ side: out[k], head: end(b.head, k), tail: end(b.tail, k) }))
  }
}

/**
 * Evens weights out over the surface: each point goes halfway to the average
 * of its neighbours, `times` over. Points in the same place stay together.
 * `amount` per point (0..1) limits it to a brush.
 */
export function smoothWeights(weights: Float32Array, points: Float32Array, indices: ArrayLike<number> | null, times = 3, amount?: Float32Array): Float32Array {
  const n = points.length / 3
  // One of each place.
  const place = new Int32Array(n)
  const seen = new Map<string, number>()
  const first: number[] = []
  for (let i = 0; i < n; i++) {
    const key = `${Math.round(points[i * 3] * 1e3)},${Math.round(points[i * 3 + 1] * 1e3)},${Math.round(points[i * 3 + 2] * 1e3)}`
    let k = seen.get(key)
    if (k === undefined) {
      seen.set(key, (k = first.length))
      first.push(i)
    }
    place[i] = k
  }
  const m = first.length
  const count = indices ? indices.length : n
  const start = new Uint32Array(m + 1)
  const corner = (c: number): number => place[indices ? indices[c] : c]
  for (let c = 0; c < count; c++) start[corner(c) + 1] += 2
  for (let i = 0; i < m; i++) start[i + 1] += start[i]
  const next = new Uint32Array(start[m]), fill = start.slice()
  for (let t = 0; t + 2 < count; t += 3) for (let k = 0; k < 3; k++) {
    const v = corner(t + k)
    next[fill[v]++] = corner(t + ((k + 1) % 3))
    next[fill[v]++] = corner(t + ((k + 2) % 3))
  }
  // Every bone's share as a plane of its own; the four largest are kept at the end.
  let bones = 0
  for (let i = 0; i < n * WEIGHT_STRIDE; i += WEIGHT_STRIDE) for (let k = 0; k < 4; k++) if (weights[i + 4 + k] > 0) bones = Math.max(bones, weights[i + k] + 1)
  const slot = new Int32Array(bones).fill(-1), used: number[] = []
  for (let i = 0; i < n * WEIGHT_STRIDE; i += WEIGHT_STRIDE) for (let k = 0; k < 4; k++) if (weights[i + 4 + k] > 0 && slot[weights[i + k]] < 0) slot[weights[i + k]] = used.push(weights[i + k]) - 1
  const w = used.length
  let cur = new Float32Array(m * w), out2 = new Float32Array(m * w)
  first.forEach((i, v) => {
    for (let k = 0; k < 4; k++) if (weights[i * WEIGHT_STRIDE + 4 + k] > 0) cur[v * w + slot[weights[i * WEIGHT_STRIDE + k]]] += weights[i * WEIGHT_STRIDE + 4 + k]
  })
  for (let pass = 0; pass < times; pass++) {
    for (let i = 0; i < m; i++) {
      const near = fill[i] - start[i]
      const a = near ? (amount ? amount[first[i]] : 1) : 0
      for (let k = 0; k < w; k++) out2[i * w + k] = cur[i * w + k] * (1 - a / 2)
      if (!a) continue
      const share = a / 2 / near
      for (let e = start[i]; e < fill[i]; e++) {
        const j = next[e] * w
        for (let k = 0; k < w; k++) out2[i * w + k] += cur[j + k] * share
      }
    }
    ;[cur, out2] = [out2, cur]
  }
  const done = new Float32Array(m * WEIGHT_STRIDE)
  const sum = new Map<number, number>()
  for (let i = 0; i < m; i++) {
    sum.clear()
    for (let k = 0; k < w; k++) if (cur[i * w + k] > 0.01) sum.set(used[k], cur[i * w + k])
    putWeights(done, i, sum)
  }
  const out = new Float32Array(weights.length)
  for (let i = 0; i < n; i++) out.set(done.subarray(place[i] * WEIGHT_STRIDE, (place[i] + 1) * WEIGHT_STRIDE), i * WEIGHT_STRIDE)
  return out
}

/** Rounds of smoothing that even weights out over about `distance` on this mesh. */
export function smoothRounds(points: Float32Array, indices: ArrayLike<number> | null, distance: number): number {
  const tris = Math.floor((indices ? indices.length : points.length / 3) / 3)
  const step = Math.max(1, Math.floor(tris / 2000))
  let sum = 0, count = 0
  for (let t = 0; t < tris; t += step) {
    const a = (indices ? indices[t * 3] : t * 3) * 3, b = (indices ? indices[t * 3 + 1] : t * 3 + 1) * 3
    sum += Math.hypot(points[a] - points[b], points[a + 1] - points[b + 1], points[a + 2] - points[b + 2])
    count++
  }
  const edge = count ? sum / count : 0
  // Spreading goes with the square root of the rounds.
  return edge > 0 ? Math.max(2, Math.min(60, Math.round((distance / edge) ** 2))) : 0
}

/** Writes a point's weights: the four largest, adding up to one. */
export function putWeights(out: Float32Array, i: number, sum: Map<number, number>): void {
  const top = [...sum].filter(([, w]) => w > 1e-4).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4)
  const total = top.reduce((s, [, w]) => s + w, 0)
  for (let k = 0; k < 4; k++) {
    out[i * WEIGHT_STRIDE + k] = top[k]?.[0] ?? 0
    out[i * WEIGHT_STRIDE + 4 + k] = top[k] && total > 0 ? top[k][1] / total : 0
  }
}

export type WeightBrush = 'add' | 'subtract' | 'smooth' | 'set'

/**
 * One dab of a weight brush on a bone: `amount` (0..1) per point. The other
 * bones of a point give or take what is left in the shares they had; a point
 * with only this bone can't lose it.
 */
export function dabWeights(weights: Float32Array, bone: number, amount: Float32Array, mode: Exclude<WeightBrush, 'smooth'>, value = 1): void {
  const sum = new Map<number, number>()
  for (let i = 0; i < amount.length; i++) {
    const a = amount[i]
    if (!a) continue
    sum.clear()
    for (let k = 0; k < 4; k++) if (weights[i * WEIGHT_STRIDE + 4 + k] > 0) sum.set(weights[i * WEIGHT_STRIDE + k], weights[i * WEIGHT_STRIDE + 4 + k])
    const was = sum.get(bone) ?? 0
    const now = Math.max(0, Math.min(1, mode === 'add' ? was + a : mode === 'subtract' ? was - a : was + (value - was) * a))
    const others = [...sum].filter(([b]) => b !== bone).reduce((s, [, w]) => s + w, 0)
    if (others <= 0 && now < was) continue
    for (const [b, w] of sum) if (b !== bone) sum.set(b, others > 0 ? (w / others) * (1 - now) : 0)
    sum.set(bone, others > 0 ? now : 1)
    putWeights(weights, i, sum)
  }
}
