// A smooth surface through curves. Section curves are drawn one after another
// (across a car's body, say), each through the same feature points; the surface
// runs through every one of them with its curvature carried on across them, so
// reflections don't break. A point can be a sharp corner, a whole curve can be a
// sharp line, and either can be rounded by a set amount. Guide curves running
// the other way pull the surface between the sections.
//
// Everything is one tensor-product cubic spline: the points of all sections
// share one spacing, so blending sections can't put a kink where neither has one.
//
// Points are doc pixels (y down, z toward the viewer); the mesh is y up.

import { creaseKey, creasesFrom, cleanFaces, faceNormals, faceStarts, polyEdges, polyFromFaces, vertexCount, type CreaseMap, type PolyMesh } from './poly'
import type { LoftData, SurfaceCurve, SurfacePoint } from './types'

// ── Splines as weights ─────────────────────────────────────────────────────

/** Inverts a small dense matrix in place (n × n, row by row), with partial pivoting. */
function invert(a: Float64Array, n: number): Float64Array {
  const inv = new Float64Array(n * n)
  for (let i = 0; i < n; i++) inv[i * n + i] = 1
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r * n + c]) > Math.abs(a[p * n + c])) p = r
    if (Math.abs(a[p * n + c]) < 1e-14) throw new Error('Two of the surface\'s points lie on top of each other.')
    if (p !== c) for (let k = 0; k < n; k++) {
      ;[a[p * n + k], a[c * n + k]] = [a[c * n + k], a[p * n + k]]
      ;[inv[p * n + k], inv[c * n + k]] = [inv[c * n + k], inv[p * n + k]]
    }
    const d = 1 / a[c * n + c]
    for (let k = 0; k < n; k++) {
      a[c * n + k] *= d
      inv[c * n + k] *= d
    }
    for (let r = 0; r < n; r++) {
      const f = a[r * n + c]
      if (r === c || !f) continue
      for (let k = 0; k < n; k++) {
        a[r * n + k] -= f * a[c * n + k]
        inv[r * n + k] -= f * inv[c * n + k]
      }
    }
  }
  return inv
}

/** A run of points a single smooth spline goes through: its knots, which points they are, and the second derivatives as weights on them. */
interface Run {
  s: number[]
  ids: number[]
  /** m × m: row i gives the second derivative at knot i from the run's points. */
  dd: Float64Array
}

/** The run's second derivatives. Ends curve on as the points beside them do ("not a knot"); a ring closes on itself. */
function makeRun(s: number[], ids: number[], ring: boolean): Run {
  const m = s.length
  if (ring) {
    // s has one knot more than ids: the way back to the start.
    const n = ids.length
    const h = Array.from({ length: n }, (_, i) => s[i + 1] - s[i])
    const A = new Float64Array(n * n), R = new Float64Array(n * n)
    for (let i = 0; i < n; i++) {
      const p = (i + n - 1) % n, q = (i + 1) % n
      A[i * n + p] += h[p] / 6
      A[i * n + i] += (h[p] + h[i]) / 3
      A[i * n + q] += h[i] / 6
      R[i * n + p] += 1 / h[p]
      R[i * n + i] -= 1 / h[p] + 1 / h[i]
      R[i * n + q] += 1 / h[i]
    }
    return { s, ids, dd: multiply(invert(A, n), R, n) }
  }
  const dd = new Float64Array(m * m)
  if (m < 3) return { s, ids, dd }
  const h = Array.from({ length: m - 1 }, (_, i) => s[i + 1] - s[i])
  const A = new Float64Array(m * m), R = new Float64Array(m * m)
  for (let i = 1; i < m - 1; i++) {
    A[i * m + i - 1] = h[i - 1] / 6
    A[i * m + i] = (h[i - 1] + h[i]) / 3
    A[i * m + i + 1] = h[i] / 6
    R[i * m + i - 1] = 1 / h[i - 1]
    R[i * m + i] = -(1 / h[i - 1] + 1 / h[i])
    R[i * m + i + 1] = 1 / h[i]
  }
  if (m === 3) {
    // Three points: one parabola.
    A[0] = 1
    A[1] = -1
    A[2 * m + 2] = 1
    A[2 * m + 1] = -1
  } else {
    A[0] = h[1]
    A[1] = -(h[0] + h[1])
    A[2] = h[0]
    const e = m - 1
    A[e * m + e] = h[e - 2]
    A[e * m + e - 1] = -(h[e - 1] + h[e - 2])
    A[e * m + e - 2] = h[e - 1]
  }
  return { s, ids, dd: multiply(invert(A, m), R, m) }
}

function multiply(a: Float64Array, b: Float64Array, n: number): Float64Array {
  const out = new Float64Array(n * n)
  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) {
    const v = a[i * n + k]
    if (v) for (let j = 0; j < n; j++) out[i * n + j] += v * b[k * n + j]
  }
  return out
}

/** Weights on the points for the run's value (order 0), slope (1) or bend (2) at `x`. */
function runRow(run: Run, x: number, order: 0 | 1 | 2, n: number): Float64Array {
  const { s, ids, dd } = run
  let i = 0
  while (i < s.length - 2 && x > s[i + 1]) i++
  const h = s[i + 1] - s[i], b = (x - s[i]) / h, a = 1 - b
  const m = ids.length, j = (i + 1) % m
  const row = new Float64Array(n)
  let ya: number, yb: number, ma: number, mb: number
  if (order === 0) {
    ya = a
    yb = b
    ma = ((a * a * a - a) * h * h) / 6
    mb = ((b * b * b - b) * h * h) / 6
  } else if (order === 1) {
    ya = -1 / h
    yb = 1 / h
    ma = (-(3 * a * a - 1) * h) / 6
    mb = ((3 * b * b - 1) * h) / 6
  } else {
    ya = yb = 0
    ma = a
    mb = b
  }
  row[ids[i]] += ya
  row[ids[j]] += yb
  for (let k = 0; k < m; k++) row[ids[k]] += ma * dd[i * m + k] + mb * dd[j * m + k]
  return row
}

/** How a line through points behaves at each of them. */
export interface LinePoint {
  sharp?: boolean
  /** Half width of the rounding of a sharp point, in knot units (pixels along the line). */
  round?: number
}

/**
 * The spline through points at `knots`, as weights: for each sample, how much of
 * each point it takes. `knots` has one more entry than there are points when the
 * line is a ring (its length all the way round). Sharp points break the
 * smoothness; a rounded one is bridged by a blend that keeps direction and
 * curvature on both sides.
 */
export function splineRows(knots: number[], ring: boolean, at: LinePoint[], samples: number[]): Float64Array[] {
  const n = at.length
  const breaks = at.map((p, i) => (p.sharp ? i : -1)).filter((i) => i >= 0 && (ring || (i > 0 && i < n - 1)))
  const total = ring ? knots[n] : 0
  const runs: { run: Run; from: number; to: number }[] = []
  const add = (s: number[], ids: number[], closed = false): void => {
    runs.push({ run: makeRun(s, ids, closed), from: s[0], to: s[s.length - 1] })
  }
  if (ring && !breaks.length) add(knots.slice(), Array.from({ length: n }, (_, i) => i), true)
  else if (ring) {
    breaks.forEach((b, k) => {
      const e = k + 1 < breaks.length ? breaks[k + 1] : breaks[0] + n
      const s: number[] = [], ids: number[] = []
      for (let i = b; i <= e; i++) {
        s.push(knots[i % n] + (i >= n ? total : 0))
        ids.push(i % n)
      }
      add(s, ids)
    })
  } else {
    const stops = [0, ...breaks, n - 1]
    for (let k = 0; k + 1 < stops.length; k++) {
      const s: number[] = [], ids: number[] = []
      for (let i = stops[k]; i <= stops[k + 1]; i++) {
        s.push(knots[i])
        ids.push(i)
      }
      add(s, ids)
    }
  }
  const row = (x: number, order: 0 | 1 | 2, before: boolean): Float64Array => {
    for (const shift of ring ? [0, total] : [0]) {
      for (const r of before ? [...runs].reverse() : runs) if (x + shift >= r.from - 1e-9 && x + shift <= r.to + 1e-9) return runRow(r.run, x + shift, order, n)
    }
    const r = x < runs[0].from ? runs[0] : runs[runs.length - 1]
    return runRow(r.run, Math.max(r.from, Math.min(r.to, x)), order, n)
  }
  const gap = (i: number): [number, number] => [
    i > 0 ? knots[i] - knots[i - 1] : ring ? total - knots[n - 1] : 0,
    i + 1 < n ? knots[i + 1] - knots[i] : ring ? total - knots[i] : 0
  ]
  const rounded = breaks.filter((i) => (at[i].round ?? 0) > 1e-6).map((i) => {
    const [a, b] = gap(i)
    return { x: knots[i], w: Math.min(at[i].round!, a * 0.45, b * 0.45) }
  })
  return samples.map((x) => {
    for (const r of rounded) {
      for (const shift of ring ? [0, -total, total] : [0]) {
        const u = x + shift - (r.x - r.w), L = 2 * r.w
        if (u <= 0 || u >= L) continue
        const wrap = (v: number): number => (ring ? ((v % total) + total) % total : v)
        const a = wrap(r.x - r.w), b = wrap(r.x + r.w)
        const t = u / L, t3 = t * t * t, t4 = t3 * t, t5 = t4 * t, t2 = t * t
        const w = [
          1 - 10 * t3 + 15 * t4 - 6 * t5, (t - 6 * t3 + 8 * t4 - 3 * t5) * L, ((t2 - 3 * t3 + 3 * t4 - t5) / 2) * L * L,
          10 * t3 - 15 * t4 + 6 * t5, (-4 * t3 + 7 * t4 - 3 * t5) * L, ((t3 - 2 * t4 + t5) / 2) * L * L
        ]
        const rows = [row(a, 0, true), row(a, 1, true), row(a, 2, true), row(b, 0, false), row(b, 1, false), row(b, 2, false)]
        const out = new Float64Array(n)
        rows.forEach((q, k) => {
          for (let i = 0; i < n; i++) out[i] += q[i] * w[k]
        })
        return out
      }
    }
    return row(x, 0, false)
  })
}

// ── Sections ───────────────────────────────────────────────────────────────

type P3 = [number, number, number]
interface Section {
  p: P3[]
  at: LinePoint[]
  sharp?: boolean
  round?: number
}

const dist = (a: P3, b: P3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])

function toSection(c: SurfaceCurve): Section {
  return {
    p: c.points.map((q): P3 => [q.x, q.y, q.z ?? 0]),
    at: c.points.map((q) => ({ sharp: q.sharp, round: q.round })),
    sharp: c.sharp, round: c.round
  }
}

const chords = (p: P3[], ring: boolean): number[] => {
  const out = [0]
  for (let i = 1; i < p.length; i++) out.push(out[i - 1] + dist(p[i - 1], p[i]))
  if (ring) out.push(out[p.length - 1] + dist(p[p.length - 1], p[0]))
  return out
}

/** Points along a curve by the fractions of its length given, from its own smooth line. */
function pointsAlong(c: Section, ring: boolean, wanted: number[]): P3[] {
  const k = chords(c.p, ring).map((v, i) => v + i * 1e-6)
  const N = Math.max(64, c.p.length * 12)
  const xs = Array.from({ length: N + 1 }, (_, i) => (k[k.length - 1] * i) / N)
  const pts = splineRows(k, ring, c.at.map((a) => ({ sharp: a.sharp })), xs).map((r) => blend(r, c.p))
  const len = chords(pts, false)
  return wanted.map((f) => {
    const want = f * len[N]
    let i = 0
    while (i < N - 1 && len[i + 1] < want) i++
    const t = (want - len[i]) / Math.max(1e-9, len[i + 1] - len[i])
    return [0, 1, 2].map((a) => pts[i][a] + (pts[i + 1][a] - pts[i][a]) * t) as P3
  })
}

function blend(row: Float64Array, p: P3[]): P3 {
  const o: P3 = [0, 0, 0]
  for (let i = 0; i < p.length; i++) {
    const w = row[i]
    if (!w) continue
    o[0] += w * p[i][0]
    o[1] += w * p[i][1]
    o[2] += w * p[i][2]
  }
  return o
}

/** Gives every section the same number of points: those with fewer are re-spaced along their own line, corner to corner. */
function matchSections(list: Section[], ring: boolean): Section[] {
  const n = Math.max(...list.map((s) => s.p.length))
  if (list.every((s) => s.p.length === n)) return list
  const model = list.find((s) => s.p.length === n)!
  const corners = (s: Section): number[] => s.at.map((a, i) => (a.sharp && (ring || (i > 0 && i < s.p.length - 1)) ? i : -1)).filter((i) => i >= 0)
  const want = corners(model)
  return list.map((s, j) => {
    if (s.p.length === n) return s
    const mine = corners(s)
    if (mine.length && mine.length !== want.length) throw new Error(`Curve ${j + 1} has ${mine.length} sharp point${mine.length === 1 ? '' : 's'} and ${s.p.length} points, but another has ${want.length} and ${n}. Give every curve the same number of points, or the same sharp ones.`)
    // Fractions of the model's length, with its corners moved onto this curve's.
    const mk = chords(model.p, ring), sk = chords(s.p, ring)
    const total = mk[mk.length - 1] || 1, own = sk[sk.length - 1] || 1
    const f = mk.slice(0, n).map((v) => v / total)
    if (mine.length) {
      const from = [0, ...want.map((i) => f[i]), 1], to = [0, ...mine.map((i) => sk[i] / own), 1]
      for (let i = 0; i < n; i++) {
        let k = 0
        while (k < from.length - 2 && f[i] > from[k + 1] + 1e-9) k++
        f[i] = to[k] + ((f[i] - from[k]) / Math.max(1e-9, from[k + 1] - from[k])) * (to[k + 1] - to[k])
      }
    }
    return { ...s, p: pointsAlong(s, ring, f), at: Array.from({ length: n }, (_, i) => (mine.length && want.includes(i) ? { ...s.at[mine[want.indexOf(i)]] } : {})) }
  })
}

/** Knots shared by lines through matching points: the average length of each step, so every line runs evenly. */
function sharedKnots(lines: P3[][], ring: boolean): number[] {
  const n = lines[0].length
  const all = lines.map((l) => chords(l, ring))
  const out = [0]
  const longest = Math.max(...all.map((a) => a[a.length - 1]), 1e-3)
  for (let i = 1; i < all[0].length; i++) {
    let step = 0
    for (const a of all) step += a[i] - a[i - 1]
    step /= lines.length
    if (step < longest * 1e-6) throw new Error(`Points ${i} and ${(i % n) + 1} of the curves lie on top of each other in every curve.`)
    out.push(out[i - 1] + step)
  }
  return out
}

/** Sample places along knots: about `step` apart, on every knot, and closer together inside roundings. */
export function sampleKnots(knots: number[], ring: boolean, at: LinePoint[], step: number, straight: boolean[]): { xs: number[]; index: number[] } {
  const xs: number[] = [], index: number[] = []
  const n = at.length
  for (let i = 0; i + 1 < knots.length; i++) {
    const a = knots[i], b = knots[i + 1], L = b - a
    index.push(xs.length)
    const j = (i + 1) % n
    const inner = (k: number): boolean => ring || (k > 0 && k < n - 1)
    const ra = at[i].sharp && inner(i) ? Math.min(at[i].round ?? 0, L * 0.45) : 0
    const rb = at[j].sharp && inner(j) ? Math.min(at[j].round ?? 0, L * 0.45) : 0
    const cut = (from: number, to: number, pieces: number): void => {
      for (let k = 0; k < pieces; k++) xs.push(from + ((to - from) * k) / pieces)
    }
    const fine = (r: number): number => Math.max(5, Math.min(12, Math.ceil((r / step) * 1.5) + 3))
    if (ra) cut(a, a + ra, fine(ra))
    const mid = L - ra - rb
    cut(a + ra, b - rb, Math.max(1, Math.min(400, Math.max(straight[i] ? 1 : 2, Math.round(mid / step)))))
    if (rb) cut(b - rb, b, fine(rb))
  }
  if (!ring) {
    index.push(xs.length)
    xs.push(knots[knots.length - 1])
  }
  return { xs, index }
}

// ── The surface ────────────────────────────────────────────────────────────

const AXIS = { x: 0, y: 1, z: 2 } as const

/** Mirrors sections across a plane: joined smoothly when they start (or one lies) on it. `apart` when they don't touch it. */
function mirrorSections(list: Section[], d: LoftData, guides: Section[]): { list: Section[]; guides: Section[]; apart: boolean } {
  const a = AXIS[d.mirror!]
  const plane = d.mirrorAt ?? 0
  const reach = Math.max(...list.flatMap((s) => s.p.map((p) => Math.abs(p[a] - plane))), 1)
  const tol = Math.max(0.5, reach * 0.002)
  const on = (p: P3): boolean => Math.abs(p[a] - plane) <= tol
  const flip = (p: P3): P3 => p.map((v, i) => (i === a ? 2 * plane - v : v)) as P3
  const snap = (p: P3): P3 => p.map((v, i) => (i === a ? plane : v)) as P3
  const both = guides.flatMap((g) => (g.p.every(on) ? [{ ...g, p: g.p.map(snap) }] : [g, { ...g, p: g.p.map(flip) }]))
  if (!d.closed && list.every((s) => on(s.p[0]))) {
    return {
      apart: false, guides: both,
      list: list.map((s) => ({ ...s, p: [...s.p.slice(1).reverse().map(flip), snap(s.p[0]), ...s.p.slice(1)], at: [...s.at.slice(1).reverse(), s.at[0], ...s.at.slice(1)] }))
    }
  }
  if (!d.closed && list.every((s) => on(s.p[s.p.length - 1]))) {
    return {
      apart: false, guides: both,
      list: list.map((s) => {
        const p = s.p.slice(0, -1), at = s.at.slice(0, -1), e = s.p.length - 1
        return { ...s, p: [...p, snap(s.p[e]), ...p.slice().reverse().map(flip)], at: [...at, s.at[e], ...at.slice().reverse()] }
      })
    }
  }
  const turned = (s: Section): Section => ({ ...s, p: s.p.map(flip) })
  if (!d.loop && list[0].p.every(on)) {
    const rest = list.slice(1)
    return { apart: false, guides: both, list: [...rest.slice().reverse().map(turned), { ...list[0], p: list[0].p.map(snap) }, ...rest] }
  }
  if (!d.loop && list[list.length - 1].p.every(on)) {
    const rest = list.slice(0, -1), end = list[list.length - 1]
    return { apart: false, guides: both, list: [...rest, { ...end, p: end.p.map(snap) }, ...rest.slice().reverse().map(turned)] }
  }
  return { apart: true, guides, list }
}

export interface LoftResult {
  mesh: PolyMesh
  notes: string[]
}

/** The surface's own skin, one sheet, before thickness. */
export function loftSkin(d: LoftData): LoftResult {
  const notes: string[] = []
  if (!Array.isArray(d.curves) || d.curves.length < 2) throw new Error('A surface needs at least 2 curves.')
  if (d.loop && d.curves.length < 3) throw new Error('A surface that loops round needs at least 3 curves.')
  const ring = !!d.closed
  d.curves.forEach((c, i) => {
    if (c.points.length < (ring ? 3 : 2)) throw new Error(`Curve ${i + 1} needs at least ${ring ? 3 : 2} points.`)
  })
  let list = matchSections(d.curves.map(toSection), ring)
  let guides = (d.guides ?? []).map(toSection)
  if (guides.some((g) => g.p.length < 2)) throw new Error('A guide curve needs at least 2 points.')
  let apart = false
  if (d.mirror) ({ list, guides, apart } = mirrorSections(list, d, guides))
  const loop = !!d.loop
  const n = list[0].p.length, m = list.length

  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (const s of list) for (const p of s.p) {
    lo = lo.map((v, i) => Math.min(v, p[i]))
    hi = hi.map((v, i) => Math.max(v, p[i]))
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
  let step = d.detail && d.detail > 0 ? d.detail : Math.max(1, diag / 150)

  // Along the curves (u), then from curve to curve (v).
  const ku = sharedKnots(list.map((s) => s.p), ring)
  const kv = sharedKnots(Array.from({ length: n }, (_, i) => list.map((s) => s.p[i])), loop)
  step = Math.max(step, Math.sqrt((ku[ku.length - 1] * kv[kv.length - 1]) / 250_000))
  const uAt = Array.from({ length: n }, (_, i): LinePoint => {
    const marked = list.map((s) => s.at[i]).filter((a) => a?.sharp)
    return marked.length ? { sharp: true, round: Math.max(...marked.map((a) => a.round ?? 0)) } : {}
  })
  const vAt = list.map((s): LinePoint => ({ sharp: s.sharp || d.straight, round: s.sharp ? s.round : 0 }))
  const alone = (at: LinePoint[], closed: boolean): boolean[] =>
    // A span between two sharp points (or ends) is straight: it needs no pieces of its own.
    at.map((_, i) => {
      const j = (i + 1) % at.length
      const stop = (k: number): boolean => !!at[k].sharp || (!closed && (k === 0 || k === at.length - 1))
      return stop(i) && stop(j)
    })
  const us = sampleKnots(ku, ring, uAt, step, alone(uAt, ring))
  const vs = sampleKnots(kv, loop, vAt, step, m === 2 || d.straight ? vAt.map(() => !guides.length && alone(uAt, ring).every(Boolean)) : alone(vAt, loop).map((v) => v && !guides.length))
  const nu = us.xs.length, nv = vs.xs.length

  const lines = list.map((s) => splineRows(ku, ring, s.at, us.xs).map((r) => blend(r, s.p)))
  const rows = splineRows(kv, loop, vAt, vs.xs)
  // grid[v][u]
  const grid: P3[][] = rows.map((r) => Array.from({ length: nu }, (_, u) => blend(r, lines.map((l) => l[u]))))

  if (guides.length) applyGuides(grid, lines, guides, ku, us.xs, kv, vs, loop, ring, notes)

  // Faces.
  const pos: number[] = []
  for (const line of grid) for (const p of line) pos.push(p[0], -p[1], p[2])
  const id = (v: number, u: number): number => (v % nv) * nu + (u % nu)
  const faces: number[][] = []
  const U = ring ? nu : nu - 1, V = loop ? nv : nv - 1
  for (let v = 0; v < V; v++) for (let u = 0; u < U; u++) faces.push([id(v, u), id(v, u + 1), id(v + 1, u + 1), id(v + 1, u)])
  const count = pos.length / 3
  const crease: CreaseMap = new Map()
  uAt.forEach((a, i) => {
    if (!a.sharp || (!ring && (i === 0 || i === n - 1))) return
    const u = us.index[i]
    for (let j = 0; j < (loop ? m : m - 1); j++) {
      const p = list[j].at[i], q = list[(j + 1) % m].at[i]
      // Hard where either end is: a line that fades out keeps its own bend until it has none.
      if (!((p.sharp && !p.round) || (q.sharp && !q.round))) continue
      const end = j + 1 < vs.index.length ? vs.index[j + 1] : nv
      for (let v = vs.index[j]; v < end; v++) crease.set(creaseKey(count, id(v, u), id(v + 1, u)), 1)
    }
  })
  vAt.forEach((a, j) => {
    if (!a.sharp || a.round || (!loop && (j === 0 || j === m - 1))) return
    const v = vs.index[j]
    for (let u = 0; u < U; u++) crease.set(creaseKey(count, id(v, u), id(v, u + 1)), 1)
  })
  if (d.caps && ring && !loop) {
    for (const v of [0, nv - 1]) {
      const edge = Array.from({ length: nu }, (_, u) => id(v, u))
      faces.push(v ? edge : edge.slice().reverse())
      for (let u = 0; u < nu; u++) crease.set(creaseKey(count, edge[u], edge[(u + 1) % nu]), 1)
    }
  }
  let mesh = polyFromFaces(pos, faces, { smooth: 80, crease: creasesFrom(crease, count) })
  mesh = weldPoints(mesh, Math.max(1e-3, step * 1e-3))
  if (facesIn(mesh) !== !!d.flip) mesh = flipAll(mesh)
  if (d.mirror && apart) {
    mesh = mirroredCopy(mesh, AXIS[d.mirror], d.mirror === 'y' ? -(d.mirrorAt ?? 0) : (d.mirrorAt ?? 0))
    notes.push('The curves don\'t reach the mirror plane, so the other side is a separate copy.')
  }
  if (!mesh.counts.length) throw new Error('Those curves make no surface: they lie on top of each other.')
  return { mesh, notes }
}

/** Pulls the surface onto guide curves between the sections, which stay where they are. */
function applyGuides(
  grid: P3[][], lines: P3[][], guides: Section[], ku: number[], xs: number[], kv: number[], vs: { xs: number[]; index: number[] }, loop: boolean, ring: boolean, notes: string[]
): void {
  const m = lines.length, nv = grid.length, nu = xs.length
  const span = ku[ku.length - 1]
  const pulls: { u: number[]; d: P3[] }[] = []
  const smoothRows = splineRows(kv, loop, lines.map(() => ({})), vs.xs)
  guides.forEach((g, gi) => {
    // The guide's own fine line.
    const gk = chords(g.p, false).map((v, i) => v + i * 1e-6)
    const N = Math.max(200, g.p.length * 24)
    const gx = Array.from({ length: N + 1 }, (_, i) => (gk[gk.length - 1] * i) / N)
    const gp = splineRows(gk, false, g.at, gx).map((r) => blend(r, g.p))
    // Where it meets each section: the closest places on both.
    const meet = lines.map((l) => {
      let best = Infinity, u = 0, t = 0
      for (let i = 0; i <= N; i++) for (let k = 0; k < nu; k++) {
        const e = dist(gp[i], l[k])
        if (e < best) {
          best = e
          u = k
          t = i
        }
      }
      return { u, t, miss: best }
    })
    const far = Math.max(...meet.map((x) => x.miss))
    if (far > span * 0.05) notes.push(`Guide ${gi + 1} passes ${Math.round(far)} px from a curve; it should touch each one.`)
    const back = meet[m - 1].t < meet[0].t
    for (let j = 1; j < m; j++) if (back ? meet[j].t >= meet[j - 1].t : meet[j].t <= meet[j - 1].t) throw new Error(`Guide ${gi + 1} doesn't cross the curves one after another. A guide runs from the first curve to the last.`)
    const uAt = smoothRows.map((r) => r.reduce((s, w, j) => s + w * xs[meet[j].u], 0))
    const tAt = smoothRows.map((r) => r.reduce((s, w, j) => s + w * meet[j].t, 0))
    const onGuide = (t: number): P3 => {
      const c = Math.max(0, Math.min(N - 1e-6, t)), i = Math.floor(c), f = c - i
      return [0, 1, 2].map((a) => gp[i][a] + (gp[i + 1][a] - gp[i][a]) * f) as P3
    }
    const onGrid = (v: number, x: number): P3 => {
      let k = 0
      while (k < nu - 2 && xs[k + 1] < x) k++
      const f = Math.max(0, Math.min(1, (x - xs[k]) / Math.max(1e-9, xs[k + 1] - xs[k])))
      return [0, 1, 2].map((a) => grid[v][k][a] + (grid[v][k + 1][a] - grid[v][k][a]) * f) as P3
    }
    const raw = Array.from({ length: nv }, (_, v) => {
      const a = onGuide(tAt[v]), b = onGrid(v, uAt[v])
      return [a[0] - b[0], a[1] - b[1], a[2] - b[2]] as P3
    })
    // What is left over at the sections themselves is taken out: they always hold.
    const left = lines.map((_, j) => raw[vs.index[j]])
    pulls.push({ u: uAt, d: raw.map((p, v) => {
      const e = blend(smoothRows[v], left)
      return [p[0] - e[0], p[1] - e[1], p[2] - e[2]] as P3
    }) })
  })
  const ease = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)
  for (let v = 0; v < nv; v++) {
    const list = pulls.map((p) => ({ u: p.u[v], d: p.d[v] })).sort((a, b) => a.u - b.u)
    for (let k = 0; k < nu; k++) {
      const x = xs[k]
      let a = list[0], b = list[0], f = 0
      if (ring && list.length > 1 && (x < list[0].u || x > list[list.length - 1].u)) {
        a = list[list.length - 1]
        b = list[0]
        const gap = span - a.u + b.u
        f = ((x < b.u ? x + span : x) - a.u) / Math.max(1e-9, gap)
      } else if (x >= list[list.length - 1].u) a = b = list[list.length - 1]
      else if (x > list[0].u) {
        const i = list.findIndex((p) => p.u >= x)
        a = list[i - 1]
        b = list[i]
        f = (x - a.u) / Math.max(1e-9, b.u - a.u)
      }
      const w = ease(Math.max(0, Math.min(1, f)))
      for (let c = 0; c < 3; c++) grid[v][k][c] += a.d[c] * (1 - w) + b.d[c] * w
    }
  }
}

// ── Mesh helpers ───────────────────────────────────────────────────────────

/** Joins points closer than `eps` and drops faces that close up. */
export function weldPoints(m: PolyMesh, eps: number): PolyMesh {
  const nv = vertexCount(m)
  const to = new Int32Array(nv)
  const p = m.pos
  // Kept points by grid cell, chained; a cell is twice eps, so only the nearer half of the neighbours can hold a match.
  const mask = (1 << Math.max(8, Math.ceil(Math.log2(nv + 1)) + 1)) - 1
  const head = new Int32Array(mask + 1).fill(-1), chain = new Int32Array(nv).fill(-1)
  const hash = (x: number, y: number, z: number): number => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask
  const size = eps * 2
  for (let v = 0; v < nv; v++) {
    const x = p[v * 3] / size, y = p[v * 3 + 1] / size, z = p[v * 3 + 2] / size
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
    const dx = x - cx < 0.5 ? -1 : 1, dy = y - cy < 0.5 ? -1 : 1, dz = z - cz < 0.5 ? -1 : 1
    let hit = -1
    for (let k = 0; k < 8 && hit < 0; k++) {
      for (let u = head[hash(cx + (k & 1 ? dx : 0), cy + (k & 2 ? dy : 0), cz + (k & 4 ? dz : 0))]; u >= 0; u = chain[u]) {
        if (Math.hypot(p[u * 3] - p[v * 3], p[u * 3 + 1] - p[v * 3 + 1], p[u * 3 + 2] - p[v * 3 + 2]) <= eps) {
          hit = u
          break
        }
      }
    }
    to[v] = hit < 0 ? v : hit
    if (hit < 0) {
      const h = hash(cx, cy, cz)
      chain[v] = head[h]
      head[h] = v
    }
  }
  if (to.every((v, i) => v === i)) return cleanFaces(m)
  const map = new Map<number, number>()
  const c = m.crease
  if (c) for (let i = 0; i < c.w.length; i++) {
    const a = to[c.e[i * 2]], b = to[c.e[i * 2 + 1]]
    if (a !== b) map.set(creaseKey(nv, a, b), c.w[i])
  }
  return cleanFaces({ ...m, verts: m.verts.map((v) => to[v]), crease: creasesFrom(map, nv) })
}

/** Whether most of the surface faces its own middle. */
function facesIn(m: PolyMesh): boolean {
  const starts = faceStarts(m), fn = faceNormals(m, starts)
  const c = [0, 0, 0]
  let area = 0
  const mid = new Float64Array(m.counts.length * 3)
  for (let f = 0; f < m.counts.length; f++) {
    const w = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2])
    for (let k = starts[f]; k < starts[f + 1]; k++) for (let a = 0; a < 3; a++) mid[f * 3 + a] += m.pos[m.verts[k] * 3 + a] / m.counts[f]
    for (let a = 0; a < 3; a++) c[a] += mid[f * 3 + a] * w
    area += w
  }
  let out = 0
  for (let f = 0; f < m.counts.length; f++) for (let a = 0; a < 3; a++) out += fn[f * 3 + a] * (mid[f * 3 + a] - c[a] / (area || 1))
  if (Math.abs(out) > 1e-6 * area * Math.sqrt(area || 1)) return out < 0
  // A flat sheet has no inside: face the viewer, or up.
  let z = 0, y = 0
  for (let f = 0; f < m.counts.length; f++) {
    z += fn[f * 3 + 2]
    y += fn[f * 3 + 1]
  }
  return Math.abs(z) > 1e-6 * area ? z < 0 : y < 0
}

export function flipAll(m: PolyMesh): PolyMesh {
  const verts = new Uint32Array(m.verts.length)
  const nrm = m.nrm ? new Float32Array(m.nrm.length) : undefined
  let s = 0
  for (const n of m.counts) {
    for (let k = 0; k < n; k++) {
      verts[s + k] = m.verts[s + n - 1 - k]
      if (nrm) for (let a = 0; a < 3; a++) nrm[(s + k) * 3 + a] = -m.nrm![(s + n - 1 - k) * 3 + a]
    }
    s += n
  }
  return { pos: m.pos, counts: m.counts, verts, ...(nrm ? { nrm } : {}), ...(m.crease ? { crease: m.crease } : {}), ...(m.smooth !== undefined ? { smooth: m.smooth } : {}) }
}

/** The mesh and its mirror image across the plane where `axis` (0 x, 1 y, 2 z) is `at`. */
export function mirroredCopy(m: PolyMesh, axis: number, at: number): PolyMesh {
  const other = m.pos.slice()
  for (let i = axis; i < other.length; i += 3) other[i] = 2 * at - other[i]
  return joinPoly([m, flipAll({ ...m, pos: other, nrm: undefined })])
}

/** Several meshes as one. Kept normals survive only when all have them. */
export function joinPoly(list: PolyMesh[]): PolyMesh {
  const all = list.every((m) => m.nrm)
  const pos: number[] = [], counts: number[] = [], verts: number[] = [], e: number[] = [], w: number[] = [], nrm: number[] = []
  const put = (to: number[], from: ArrayLike<number>, by = 0): void => {
    for (let i = 0; i < from.length; i++) to.push(from[i] + by)
  }
  for (const m of list) {
    const base = pos.length / 3
    put(pos, m.pos)
    put(counts, m.counts)
    put(verts, m.verts, base)
    if (m.crease) {
      put(e, m.crease.e, base)
      put(w, m.crease.w)
    }
    if (all) put(nrm, m.nrm!)
  }
  return {
    pos: Float32Array.from(pos), counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), smooth: list[0].smooth,
    ...(w.length ? { crease: { e: Uint32Array.from(e), w: Float32Array.from(w) } } : {}), ...(all ? { nrm: Float32Array.from(nrm) } : {})
  }
}

/** Unit normals to push each point along so that walls keep an even thickness, creases included. */
export function offsetNormals(m: PolyMesh): Float32Array {
  const starts = faceStarts(m), fn = faceNormals(m, starts), nv = vertexCount(m)
  const out = new Float32Array(nv * 3), near: number[][] = Array.from({ length: nv }, () => [])
  const p = m.pos
  for (let f = 0; f < m.counts.length; f++) {
    const fl = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2])
    if (!fl) continue
    const s = starts[f], n = m.counts[f]
    for (let i = 0; i < n; i++) {
      // Each face counts by its angle at the point: by size, one large face would outvote the rest.
      const v = m.verts[s + i], a = m.verts[s + ((i + n - 1) % n)], b = m.verts[s + ((i + 1) % n)]
      const ax = p[a * 3] - p[v * 3], ay = p[a * 3 + 1] - p[v * 3 + 1], az = p[a * 3 + 2] - p[v * 3 + 2]
      const bx = p[b * 3] - p[v * 3], by = p[b * 3 + 1] - p[v * 3 + 1], bz = p[b * 3 + 2] - p[v * 3 + 2]
      const w = Math.atan2(Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx), ax * bx + ay * by + az * bz) / fl
      near[v].push(f)
      for (let k = 0; k < 3; k++) out[v * 3 + k] += fn[f * 3 + k] * w
    }
  }
  for (let v = 0; v < nv; v++) {
    const l = Math.hypot(out[v * 3], out[v * 3 + 1], out[v * 3 + 2]) || 1
    for (let a = 0; a < 3; a++) out[v * 3 + a] /= l
    let k = 1
    for (const f of near[v]) {
      const fl = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2])
      if (fl) k = Math.min(k, (fn[f * 3] * out[v * 3] + fn[f * 3 + 1] * out[v * 3 + 1] + fn[f * 3 + 2] * out[v * 3 + 2]) / fl)
    }
    for (let a = 0; a < 3; a++) out[v * 3 + a] /= Math.max(0.4, k)
  }
  return out
}

/** A sheet given real thickness: an inner side `t` behind the outer one, and walls along the open edges. */
export function thicken(m: PolyMesh, t: number): PolyMesh {
  if (!(Math.abs(t) > 1e-6)) return m
  const off = offsetNormals(m), nv = vertexCount(m)
  const inner = m.pos.slice()
  for (let i = 0; i < inner.length; i++) inner[i] -= off[i] * t
  const both = joinPoly([{ ...m, nrm: undefined, uv: undefined }, flipAll({ ...m, pos: inner, nrm: undefined })])
  const e = polyEdges(m), starts = faceStarts(m)
  const faces: number[][] = []
  for (let f = 0; f < m.counts.length; f++) for (let c = starts[f]; c < starts[f + 1]; c++) {
    if (e.f1[e.side[c]] !== -1) continue
    const a = m.verts[c], b = m.verts[c + 1 < starts[f + 1] ? c + 1 : starts[f]]
    faces.push([b, a, a + nv, b + nv])
  }
  const walls = polyFromFaces([], faces)
  const counts = new Uint32Array(both.counts.length + walls.counts.length), verts = new Uint32Array(both.verts.length + walls.verts.length)
  counts.set(both.counts)
  counts.set(walls.counts, both.counts.length)
  verts.set(both.verts)
  verts.set(walls.verts, both.verts.length)
  const out: PolyMesh = { ...both, counts, verts }
  return t < 0 ? flipAll(out) : out
}

/** The whole surface as a mesh: skin, then thickness. */
export function loftMesh(d: LoftData): LoftResult {
  const r = loftSkin(d)
  return d.thickness ? { ...r, mesh: thicken(r.mesh, d.thickness) } : r
}

/** Moves and scales a surface's points: p × k + by, axis by axis. */
export function mapSurface(d: LoftData, k: { x: number; y: number; z: number }, by: { x: number; y: number; z: number }): LoftData {
  const f = (p: SurfacePoint): SurfacePoint => ({ ...p, x: p.x * k.x + by.x, y: p.y * k.y + by.y, z: (p.z ?? 0) * k.z + by.z })
  const curve = (c: SurfaceCurve): SurfaceCurve => ({ ...c, points: c.points.map(f) })
  return {
    ...d, curves: d.curves.map(curve),
    ...(d.cuts ? { cuts: d.cuts.map((c) => ({ ...c, outline: c.outline.map((p) => ({ x: p.x * k.x + by.x, y: p.y * k.y + by.y, z: p.z * k.z + by.z })) })) } : {}), ...(d.guides ? { guides: d.guides.map(curve) } : {}),
    ...(d.mirror ? { mirrorAt: (d.mirrorAt ?? 0) * k[d.mirror] + by[d.mirror] } : {})
  }
}
