// Forms: solids given by a distance (below 0 inside, above 0 outside) instead
// of by outlines. Distances can be blended, so parts run into each other with
// true round fillets, as cast, moulded and machined things do. The surface is
// found on a grid: one point per cell the surface passes through, pulled onto
// the surface, and joined up to its neighbours. Shading comes from the
// distance itself, so edges finer than the grid still shade cleanly.
//
// Pure sums, no app parts: the script worker and the tests both load it.

import { MeshoptSimplifier } from 'meshoptimizer'

/** Resolves once the reducer is ready; forms made before that keep every triangle. */
export const formReady = async (): Promise<void> => { await MeshoptSimplifier.ready; reducer = true }
let reducer = false

export type P3 = [number, number, number]
export type Distance = (x: number, y: number, z: number) => number

/** Where the cloth or grain lies: u and v in script units, and which sheet of it the spot belongs to. */
export type Lay = (p: P3, n: P3, sheet?: number) => [number, number, number?]

export interface FormOptions {
  /** The box to look in. */
  min?: P3
  max?: P3
  /** Or round the z axis: one of `around` equal sectors is worked out, centred on +x, and repeated. */
  around?: number
  r?: [number, number]
  z?: [number, number]
  /** Grid step in script units: smaller is finer. */
  cell?: number
  /** How far the surface may stray, in script units, where fewer triangles will do: a hundredth of a cell at first, 0 keeps them all. */
  tolerance?: number
  lay?: Lay
}

export interface FormMesh { pos: Float32Array; tri: Uint32Array; uv: Float32Array; nrm: Float32Array }

const MOST_NODES = 24_000_000

// ── Distances ──────────────────────────────────────────────────────────────

const hyp = Math.hypot
/** Either: joined, with a fillet of radius r where they meet. */
const blend = (a: number, b: number, r = 0): number => (r > 0 ? Math.max(r, Math.min(a, b)) - hyp(Math.max(0, r - a), Math.max(0, r - b)) : Math.min(a, b))
/** Only where both are, the edge between them rounded by r. */
const both = (a: number, b: number, r = 0): number => (r > 0 ? Math.min(-r, Math.max(a, b)) + hyp(Math.max(0, r + a), Math.max(0, r + b)) : Math.max(a, b))
/** The first without the second. */
const carve = (a: number, b: number, r = 0): number => both(a, -b, r)
/** Only where both are, the edge between them cut flat, c wide on each side. */
const chamfer = (a: number, b: number, c: number): number => Math.max(a, b, (a + b + c) * Math.SQRT1_2)

export const sd = {
  blend, both, carve, chamfer,
  ball: (x: number, y: number, z: number, r: number): number => hyp(x, y, z) - r,
  /** Half sizes, and the radius of its edges. */
  box: (x: number, y: number, z: number, w: number, h: number, d: number, r = 0): number => {
    const a = Math.abs(x) - w + r, b = Math.abs(y) - h + r, c = Math.abs(z) - d + r
    return hyp(Math.max(0, a), Math.max(0, b), Math.max(0, c)) + Math.min(0, Math.max(a, b, c)) - r
  },
  /** In two directions only: for sections. */
  rect: (x: number, y: number, w: number, h: number, r = 0): number => {
    const a = Math.abs(x) - w + r, b = Math.abs(y) - h + r
    return hyp(Math.max(0, a), Math.max(0, b)) + Math.min(0, Math.max(a, b)) - r
  },
  /** A round bar from a to b, thinning from ra to rb. */
  bar: (x: number, y: number, z: number, a: P3, b: P3, ra: number, rb = ra): number => {
    const ex = b[0] - a[0], ey = b[1] - a[1], ez = b[2] - a[2], px = x - a[0], py = y - a[1], pz = z - a[2]
    const t = Math.max(0, Math.min(1, (px * ex + py * ey + pz * ez) / (ex * ex + ey * ey + ez * ez || 1)))
    return hyp(px - ex * t, py - ey * t, pz - ez * t) - (ra + (rb - ra) * t)
  },
  /** A disc or rod about z: radius, half its length, edge radius. */
  rod: (x: number, y: number, z: number, r: number, h: number, edge = 0): number => both(hyp(x, y) - r, Math.abs(z) - h, edge),
  ring: (x: number, y: number, z: number, r: number, thick: number): number => hyp(hyp(x, y) - r, z) - thick
}

// ── The surface ────────────────────────────────────────────────────────────

/** Flat on the side it faces most, when a script doesn't say. */
const flatLay: Lay = (p, n, sheet) => {
  const k = sheet ?? (Math.abs(n[2]) >= Math.max(Math.abs(n[0]), Math.abs(n[1])) ? 0 : Math.abs(n[0]) > Math.abs(n[1]) ? 1 : 2)
  return k === 0 ? [p[0], p[1], 0] : k === 1 ? [p[1], p[2], 1] : [p[0], p[2], 2]
}

export function formMesh(fn: Distance, o: FormOptions): FormMesh {
  const n = o.around ? Math.round(o.around) : 0
  const cell = o.cell ?? 2
  if (!(cell > 0)) throw new Error('form: cell must be above 0.')
  if (n && !(o.r && o.z)) throw new Error('form: `around` needs the reach out and along the axis: form(fn, { around: 5, r: [30, 240], z: [0, 100] }).')
  if (!n && !(o.min && o.max)) throw new Error('form needs the box to look in: form(fn, { min: [-50, -50, 0], max: [50, 50, 20], cell: 1 }).')
  const sector = n ? (2 * Math.PI) / n : 0
  // The grid's three directions: x, y, z, or outward, round and along z.
  const lo: P3 = n ? [Math.max(o.r![0], cell / 4), -sector / 2, o.z![0]] : [...o.min!], hi: P3 = n ? [o.r![1], sector / 2, o.z![1]] : [...o.max!]
  // Round the axis the step is right three quarters of the way out.
  const step = [cell, n ? cell / (lo[0] + (hi[0] - lo[0]) * 0.75) : cell, cell]
  const N = [0, 1, 2].map((k) => Math.max(2, Math.ceil((hi[k] - lo[k]) / step[k]))) as P3
  if (!N.every(Number.isFinite) || [0, 1, 2].some((k) => !(hi[k] > lo[k]))) throw new Error('form: the box is empty or endless.')
  const size = [0, 1, 2].map((k) => (hi[k] - lo[k]) / N[k])
  const [nx, ny, nz] = N, X = nx + 1, Y = n ? ny : ny + 1, Z = nz + 1
  if (X * Y * Z > MOST_NODES) throw new Error(`form: a cell of ${cell} makes ${Math.round((X * Y * Z) / 1e6)} million grid points in that box, ${MOST_NODES / 1e6} million at most. Use a bigger cell or a smaller box.`)
  const place = (i: number, j: number, k: number): P3 => {
    const a = lo[0] + i * size[0], b = lo[1] + j * size[1], c = lo[2] + k * size[2]
    return n ? [a * Math.cos(b), a * Math.sin(b), c] : [a, b, c]
  }

  const field = new Float32Array(X * Y * Z), node = (i: number, j: number, k: number): number => (k * Y + (n ? (j + ny) % ny : j)) * X + i
  const cosOf = Array.from({ length: Y }, (_, j) => Math.cos(lo[1] + j * size[1])), sinOf = Array.from({ length: Y }, (_, j) => Math.sin(lo[1] + j * size[1]))
  let inside = 0
  // Blocks the surface is nowhere near are filled from their middle: most of the box.
  const B = 6, skip = new Float32Array(Math.ceil(X / B) * Math.ceil(Y / B) * Math.ceil(Z / B)), bx = Math.ceil(X / B), by = Math.ceil(Y / B), half = (B - 1) / 2
  for (let k = 0, b = 0; k < Z; k += B) for (let j = 0; j < Y; j += B) for (let i = 0; i < X; i += B, b++) {
    const c = place(i + half, j + half, k + half), wide = hyp(half * size[0], half * size[1] * (n ? lo[0] + (i + B) * size[0] : 1), half * size[2]), d = fn(...c)
    // Twice the reach, for distances that are off by a little.
    skip[b] = Math.abs(d) > wide * 2 ? d : 0
  }
  for (let k = 0, at = 0; k < Z; k++) for (let j = 0; j < Y; j++) for (let i = 0; i < X; i++, at++) {
    const known = skip[(Math.floor(k / B) * by + Math.floor(j / B)) * bx + Math.floor(i / B)]
    const a = lo[0] + i * size[0], c = lo[2] + k * size[2]
    let d = known || (n ? fn(a * cosOf[j], a * sinOf[j], c) : fn(a, lo[1] + j * size[1], c))
    if (Number.isNaN(d) || typeof d !== 'number') throw new Error('form: the distance came out as not a number: check the script\'s sums.')
    // The box's own walls close whatever runs out of it.
    if (i === 0 || i === nx || k === 0 || k === nz || (!n && (j === 0 || j === ny))) d = Math.max(d, cell * 1e-3)
    if (d < 0) inside++
    field[at] = d
  }
  if (!inside) throw new Error('form: nothing is inside: the distance is below 0 nowhere in the box (or the shape is thinner than a cell).')

  const slope = (p: P3): P3 => {
    const e = cell * 0.02
    return [
      (fn(p[0] + e, p[1], p[2]) - fn(p[0] - e, p[1], p[2])) / (2 * e), (fn(p[0], p[1] + e, p[2]) - fn(p[0], p[1] - e, p[2])) / (2 * e), (fn(p[0], p[1], p[2] + e) - fn(p[0], p[1], p[2] - e)) / (2 * e)
    ]
  }
  const id = new Int32Array(nx * ny * nz).fill(-1), cellAt = (i: number, j: number, k: number): number => (k * ny + j) * nx + i
  const P: P3[] = [], G: P3[] = [], corner = new Float64Array(8)
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let mask = 0
    for (let c = 0; c < 8; c++) {
      corner[c] = field[node(i + (c & 1), j + ((c >> 1) & 1), k + (c >> 2))]
      if (corner[c] < 0) mask |= 1 << c
    }
    if (mask === 0 || mask === 255) continue
    let sx = 0, sy = 0, sz = 0, hits = 0
    for (let a = 0; a < 8; a++) for (let bit = 1; bit < 8; bit <<= 1) {
      const b = a | bit
      if (b === a || corner[a] < 0 === corner[b] < 0) continue
      const t = corner[a] / (corner[a] - corner[b])
      sx += (a & 1) + (bit === 1 ? t : 0)
      sy += ((a >> 1) & 1) + (bit === 2 ? t : 0)
      sz += (a >> 2) + (bit === 4 ? t : 0)
      hits++
    }
    const from = place(i + sx / hits, j + sy / hits, k + sz / hits)
    let p = from, g: P3 = [0, 0, 1]
    const edge = i === 0 || i === nx - 1 || k === 0 || k === nz - 1 || (!n && (j === 0 || j === ny - 1))
    for (let s = 0; s < 4; s++) {
      const d = fn(...p), v = slope(p), l2 = v[0] * v[0] + v[1] * v[1] + v[2] * v[2]
      if (l2 > 1e-12) g = v
      if (edge || Math.abs(d) < cell * 1e-3 || l2 < 0.01) break
      const q: P3 = [p[0] - (v[0] * d) / l2, p[1] - (v[1] * d) / l2, p[2] - (v[2] * d) / l2]
      // Never out of its own neighbourhood: neighbours would change places.
      const far = hyp(q[0] - from[0], q[1] - from[1], q[2] - from[2]), most = cell * 0.6
      p = far > most ? [from[0] + ((q[0] - from[0]) * most) / far, from[1] + ((q[1] - from[1]) * most) / far, from[2] + ((q[2] - from[2]) * most) / far] : q
    }
    const l = hyp(...g) || 1
    id[cellAt(i, j, k)] = P.push(p) - 1
    G.push([g[0] / l, g[1] / l, g[2] / l])
  }

  // Corners: a point, and whether it is the one a sector back (the seam).
  let tri: number[] = [], back: number[] = []
  const quad = (c: [number, number, number][], flip: boolean): void => {
    const v = c.map(([i, j, k]) => { const over = j < 0; return { p: id[cellAt(i, over ? j + ny : j, k)], over: over ? 1 : 0 } })
    if (v.some((x) => x.p < 0)) return
    if (flip) v.reverse()
    const at = v.map((x) => (x.over ? turned(P[x.p], -sector) : P[x.p])), gap = (a: P3, b: P3): number => hyp(a[0] - b[0], a[1] - b[1], a[2] - b[2])
    for (const t of gap(at[0], at[2]) <= gap(at[1], at[3]) ? [[0, 1, 2], [0, 2, 3]] : [[0, 1, 3], [1, 2, 3]]) for (const q of t) { tri.push(v[q].p); back.push(v[q].over) }
  }
  const turned = (p: P3, a: number): P3 => { const c = Math.cos(a), s = Math.sin(a); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c, p[2]] }
  for (let k = 0; k < Z; k++) for (let j = 0; j < Y; j++) for (let i = 0; i < X; i++) {
    const a = field[node(i, j, k)] < 0
    // Round the axis every row has one before it.
    if (i < nx && (n || j > 0) && (n || j < ny) && k > 0 && k < nz && a !== field[node(i + 1, j, k)] < 0) quad([[i, j - 1, k - 1], [i, j, k - 1], [i, j, k], [i, j - 1, k]], !a)
    if (j < ny && i > 0 && i < nx && k > 0 && k < nz && a !== field[node(i, j + 1, k)] < 0) quad([[i - 1, j, k - 1], [i - 1, j, k], [i, j, k], [i, j, k - 1]], !a)
    if (k < nz && i > 0 && i < nx && (n || j > 0) && (n || j < ny) && a !== field[node(i, j, k + 1)] < 0) quad([[i - 1, j - 1, k], [i, j - 1, k], [i, j, k], [i - 1, j, k]], !a)
  }

  const loose = o.tolerance ?? cell * 0.01
  if (reducer && loose > 0) {
    // A point a sector back is a point of its own here. The strip's open sides stay as they are, so copies still meet.
    const own = new Map<number, number>(), ids: number[] = [], at: number[] = [], facing: number[] = []
    const index = new Uint32Array(tri.length)
    tri.forEach((p, c) => {
      const key = p * 2 + back[c]
      let v = own.get(key)
      if (v === undefined) {
        v = ids.push(key) - 1
        own.set(key, v)
        at.push(...(back[c] ? turned(P[p], -sector) : P[p]))
        facing.push(...(back[c] ? turned(G[p], -sector) : G[p]))
      }
      index[c] = v
    })
    const pos = new Float32Array(at), error = loose / MeshoptSimplifier.getScale(pos, 3)
    // Polish shows a turn of half a degree as a blotch in a reflection: shading counts far more than place.
    const weight = error / 0.008
    const [kept] = MeshoptSimplifier.simplifyWithAttributes(index, pos, 3, new Float32Array(facing), 3, [weight, weight, weight], null, 0, error, ['LockBorder'])
    tri = Array.from(kept, (v) => ids[v] >> 1)
    back = Array.from(kept, (v) => ids[v] & 1)
  }

  // Points no triangle uses any more go.
  const now = new Map<number, number>()
  tri = tri.map((p) => { let v = now.get(p); if (v === undefined) now.set(p, v = now.size); return v })
  const olds = [...now.keys()], keptP = olds.map((i) => P[i]), keptG = olds.map((i) => G[i])
  P.length = G.length = 0
  for (let i = 0; i < keptP.length; i++) { P.push(keptP[i]); G.push(keptG[i]) }

  const nt = tri.length / 3, copies = n || 1, nv = P.length, lay = o.lay ?? flatLay
  const out: FormMesh = { pos: new Float32Array(nv * copies * 3), tri: new Uint32Array(tri.length * copies), uv: new Float32Array(tri.length * copies * 2), nrm: new Float32Array(tri.length * copies * 3) }
  const uv = new Float32Array(tri.length * 2)
  for (let t = 0; t < nt; t++) {
    const p = [0, 1, 2].map((c) => (back[t * 3 + c] ? turned(P[tri[t * 3 + c]], -sector) : P[tri[t * 3 + c]])), g = [0, 1, 2].map((c) => (back[t * 3 + c] ? turned(G[tri[t * 3 + c]], -sector) : G[tri[t * 3 + c]]))
    const mean = (l: P3[]): P3 => [(l[0][0] + l[1][0] + l[2][0]) / 3, (l[0][1] + l[1][1] + l[2][1]) / 3, (l[0][2] + l[1][2] + l[2][2]) / 3]
    const m = mean(g), ml = hyp(...m) || 1, sheet = lay(mean(p), [m[0] / ml, m[1] / ml, m[2] / ml])[2]
    for (let c = 0; c < 3; c++) {
      const [u, v] = lay(p[c], g[c], sheet)
      if (!Number.isFinite(u) || !Number.isFinite(v)) throw new Error('form: lay must return [u, v, sheet] as numbers.')
      uv[(t * 3 + c) * 2] = u
      uv[(t * 3 + c) * 2 + 1] = v
    }
  }
  for (let c = 0; c < copies; c++) {
    const a = c * sector, cos = Math.cos(a), sin = Math.sin(a), vAt = c * nv * 3, tAt = c * tri.length
    P.forEach((p, i) => { out.pos[vAt + i * 3] = p[0] * cos - p[1] * sin; out.pos[vAt + i * 3 + 1] = p[0] * sin + p[1] * cos; out.pos[vAt + i * 3 + 2] = p[2] })
    out.uv.set(uv, tAt * 2)
    for (let i = 0; i < tri.length; i++) {
      const own = (c - back[i] + copies) % copies, g = G[tri[i]], b = own * sector, bc = Math.cos(b), bs = Math.sin(b)
      out.tri[tAt + i] = own * nv + tri[i]
      out.nrm[(tAt + i) * 3] = g[0] * bc - g[1] * bs
      out.nrm[(tAt + i) * 3 + 1] = g[0] * bs + g[1] * bc
      out.nrm[(tAt + i) * 3 + 2] = g[2]
    }
  }
  return out
}
