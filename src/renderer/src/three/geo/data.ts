// What flows along a geometry graph's wires: a set of up to four things — a
// mesh, curves, loose points and copies (instances) — each with values of its
// own per point, edge, face, corner, curve or copy (attributes). Sets are
// never changed once made: every step gives a new one that shares whatever
// arrays stayed the same, so results can be kept and used again.
//
// Pixels, x right, y up, z toward the viewer. No DOM and no app parts: the
// worker, the tests and the app all load this.

import { Matrix4, Vector3 } from 'three'
import { faceNormals, faceStarts, polyEdges, triangulate, vertexFaces, vertexNormals, type PolyEdges, type PolyMesh } from '../poly'

export type Domain = 'point' | 'edge' | 'face' | 'corner' | 'curve' | 'instance'
export type NumKind = 'float' | 'int' | 'bool' | 'vector' | 'color' | 'rotation'
export const WIDTH: Record<NumKind, number> = { float: 1, int: 1, bool: 1, vector: 3, color: 3, rotation: 4 }

export interface Attr {
  domain: Domain
  kind: NumKind
  data: Float32Array
}
export type Attrs = Map<string, Attr>

/** Polygons. Built-in attributes: `uv` (corner, vector), `material` and `smooth` (face), `crease` (edge). */
export interface GeoMesh {
  pos: Float32Array
  counts: Uint32Array
  verts: Uint32Array
  attrs: Attrs
}

/** Lines through points. Built-in: `radius`, `tilt` (point), `type` (curve: 0 straight, 1 smooth, 2 Bézier), `resolution` (curve), `in`/`out` handles (point). */
export interface GeoCurves {
  pos: Float32Array
  counts: Uint32Array
  closed: Uint8Array
  attrs: Attrs
}

/** Loose points. Built-in: `radius`. */
export interface GeoPoints {
  pos: Float32Array
  attrs: Attrs
}

/** Copies: each shows one of `refs` through its matrix. Built-in: `color` tints a copy. */
export interface GeoInstances {
  refs: GeoSet[]
  ref: Uint32Array
  /** Column-major 4x4 per copy. */
  mat: Float32Array
  attrs: Attrs
}

export interface GeoSet {
  mesh?: GeoMesh
  curves?: GeoCurves
  points?: GeoPoints
  instances?: GeoInstances
}

export type Comp = 'mesh' | 'curves' | 'points' | 'instances'
export const COMPS: Comp[] = ['mesh', 'curves', 'points', 'instances']

/** Values an attribute has where it was never set. */
export const DEFAULT_VALUE: Record<string, number> = { smooth: 30, radius: 1, resolution: 12 }

/** A limit that keeps a runaway number from taking the computer down. */
export const LIMITS = { points: 2_000_000, faces: 2_000_000, instances: 1_000_000 }
export function guard(n: number, what: keyof typeof LIMITS): number {
  if (!Number.isFinite(n)) throw new Error(`The number of ${what === 'instances' ? 'copies' : what} isn't a number.`)
  if (n > LIMITS[what]) throw new Error(`${Math.round(n).toLocaleString('en')} ${what === 'instances' ? 'copies' : what} are too many: ${LIMITS[what].toLocaleString('en')} at most.`)
  return Math.max(0, Math.round(n))
}

// ── Sizes and structure ────────────────────────────────────────────────────

export const meshPoints = (m: GeoMesh): number => m.pos.length / 3
export const meshFaces = (m: GeoMesh): number => m.counts.length

export function domainSize(set: GeoSet, comp: Comp, domain: Domain): number {
  if (comp === 'mesh') {
    const m = set.mesh
    if (!m) return 0
    return domain === 'point' ? m.pos.length / 3 : domain === 'face' ? m.counts.length : domain === 'corner' ? m.verts.length : domain === 'edge' ? edgesOf(m).count : 0
  }
  if (comp === 'curves') return !set.curves ? 0 : domain === 'curve' ? set.curves.counts.length : domain === 'point' ? set.curves.pos.length / 3 : 0
  if (comp === 'points') return domain === 'point' ? (set.points?.pos.length ?? 0) / 3 : 0
  return domain === 'instance' ? set.instances?.ref.length ?? 0 : 0
}

/** The values a component keeps, whichever it is. */
export function compAttrs(set: GeoSet, comp: Comp): Attrs | undefined {
  return set[comp]?.attrs
}

interface Structure {
  starts?: Uint32Array
  edges?: PolyEdges
  faces?: ReturnType<typeof vertexFaces>
  fn?: Float32Array
  vn?: Float32Array
  tris?: { corners: Uint32Array; face: Uint32Array }
  faceOf?: Uint32Array
  centres?: Float32Array
  islands?: { of: Uint32Array; count: number }
  curveStarts?: Uint32Array
  curveOf?: Uint32Array
}
// Kept beside the immutable arrays they are worked out from.
const structures = new WeakMap<object, Structure>()
const struct = (o: object): Structure => {
  let s = structures.get(o)
  if (!s) structures.set(o, (s = {}))
  return s
}
const asPoly = (m: GeoMesh): PolyMesh => m as unknown as PolyMesh

export const startsOf = (m: GeoMesh): Uint32Array => (struct(m.counts).starts ??= faceStarts(asPoly(m)))
export const edgesOf = (m: GeoMesh): PolyEdges => (struct(m.verts).edges ??= polyEdges(asPoly(m), startsOf(m)))
export const facesAt = (m: GeoMesh): ReturnType<typeof vertexFaces> => (struct(m.verts).faces ??= vertexFaces(asPoly(m), startsOf(m)))
/** Not normalised: twice the face's area long. */
export const faceNormalsOf = (m: GeoMesh): Float32Array => (struct(m).fn ??= faceNormals(asPoly(m), startsOf(m)))
export const vertexNormalsOf = (m: GeoMesh): Float32Array => (struct(m).vn ??= vertexNormals(asPoly(m), startsOf(m), faceNormalsOf(m)))
export const trianglesOf = (m: GeoMesh): { corners: Uint32Array; face: Uint32Array } => (struct(m).tris ??= triangulate(asPoly(m), startsOf(m)))

/** The face each corner belongs to. */
export function faceOfCorner(m: GeoMesh): Uint32Array {
  const s = struct(m.counts)
  if (!s.faceOf) {
    const out = (s.faceOf = new Uint32Array(m.verts.length))
    for (let f = 0, c = 0; f < m.counts.length; f++) for (let k = 0; k < m.counts[f]; k++) out[c++] = f
  }
  return s.faceOf
}

export function faceCentresOf(m: GeoMesh): Float32Array {
  return (struct(m).centres ??= adapt({ mesh: m }, 'mesh', m.pos, 3, 'point', 'face', false))
}

export function curveStartsOf(c: GeoCurves): Uint32Array {
  const s = struct(c.counts)
  if (!s.curveStarts) {
    const out = (s.curveStarts = new Uint32Array(c.counts.length + 1))
    for (let i = 0; i < c.counts.length; i++) out[i + 1] = out[i] + c.counts[i]
  }
  return s.curveStarts
}

export function curveOfPoint(c: GeoCurves): Uint32Array {
  const s = struct(c.counts)
  if (!s.curveOf) {
    const out = (s.curveOf = new Uint32Array(c.pos.length / 3))
    for (let i = 0, p = 0; i < c.counts.length; i++) for (let k = 0; k < c.counts[i]; k++) out[p++] = i
  }
  return s.curveOf
}

/** Which separate piece each point is part of. */
export function islandsOf(m: GeoMesh): { of: Uint32Array; count: number } {
  const s = struct(m.verts)
  if (!s.islands) {
    const n = meshPoints(m), root = new Uint32Array(n)
    for (let i = 0; i < n; i++) root[i] = i
    const find = (i: number): number => {
      while (root[i] !== i) {
        root[i] = root[root[i]]
        i = root[i]
      }
      return i
    }
    const st = startsOf(m)
    for (let f = 0; f < m.counts.length; f++) {
      if (!m.counts[f]) continue
      const a = find(m.verts[st[f]])
      for (let c = st[f] + 1; c < st[f + 1]; c++) root[find(m.verts[c])] = a
    }
    const name = new Int32Array(n).fill(-1), of = new Uint32Array(n)
    let count = 0
    for (let i = 0; i < n; i++) {
      const r = find(i)
      if (name[r] < 0) name[r] = count++
      of[i] = name[r]
    }
    s.islands = { of, count }
  }
  return s.islands
}

// ── Moving values from one place to another ────────────────────────────────

/**
 * Values asked for somewhere other than where they are kept: a face gets the
 * average of its points, a point that of the faces round it. Yes/no values
 * take "all of them" going up (a face is picked when all its points are) and
 * "any of them" going down.
 */
export function adapt(set: GeoSet, comp: Comp, d: Float32Array, w: number, from: Domain, to: Domain, bool: boolean): Float32Array {
  if (from === to) return d
  if (comp === 'curves') {
    const c = set.curves!, starts = curveStartsOf(c)
    if (from === 'curve' && to === 'point') {
      const of = curveOfPoint(c), out = new Float32Array(of.length * w)
      for (let i = 0; i < of.length; i++) for (let k = 0; k < w; k++) out[i * w + k] = d[of[i] * w + k]
      return out
    }
    if (from === 'point' && to === 'curve') {
      const out = new Float32Array(c.counts.length * w)
      for (let i = 0; i < c.counts.length; i++) {
        const n = c.counts[i] || 1
        for (let p = starts[i]; p < starts[i + 1]; p++) for (let k = 0; k < w; k++) out[i * w + k] += d[p * w + k] / n
        if (bool) out[i] = out[i] > 0.9999 ? 1 : 0
      }
      return out
    }
    throw new Error(`Curves have no values per ${to}.`)
  }
  if (comp !== 'mesh') throw new Error(`${comp === 'points' ? 'Loose points' : 'Copies'} have no values per ${to}.`)
  const m = set.mesh!, starts = startsOf(m)
  const mean = (n: number, each: (add: (target: number, source: number) => void) => void, all: boolean): Float32Array => {
    const out = new Float32Array(n * w), cnt = new Uint32Array(n)
    if (bool) {
      if (all) out.fill(1)
      each((t, s) => {
        cnt[t]++
        if (all ? !d[s] : d[s]) out[t] = all ? 0 : 1
      })
      if (all) for (let i = 0; i < n; i++) if (!cnt[i]) out[i] = 0
      return out
    }
    each((t, s) => {
      cnt[t]++
      for (let k = 0; k < w; k++) out[t * w + k] += d[s * w + k]
    })
    for (let i = 0; i < n; i++) if (cnt[i] > 1) for (let k = 0; k < w; k++) out[i * w + k] /= cnt[i]
    return out
  }
  const corners = (fn: (c: number, f: number) => void): void => {
    for (let f = 0; f < m.counts.length; f++) for (let c = starts[f]; c < starts[f + 1]; c++) fn(c, f)
  }
  const nv = meshPoints(m), nf = m.counts.length, nc = m.verts.length
  const pick = (n: number, at: (i: number) => number): Float32Array => {
    const out = new Float32Array(n * w)
    for (let i = 0; i < n; i++) {
      const s = at(i) * w
      for (let k = 0; k < w; k++) out[i * w + k] = d[s + k]
    }
    return out
  }
  if (from === 'point') {
    if (to === 'corner') return pick(nc, (c) => m.verts[c])
    if (to === 'face') return mean(nf, (add) => corners((c, f) => add(f, m.verts[c])), true)
    if (to === 'edge') {
      const e = edgesOf(m)
      return mean(e.count, (add) => {
        for (let i = 0; i < e.count; i++) {
          add(i, e.a[i])
          add(i, e.b[i])
        }
      }, true)
    }
  } else if (from === 'face') {
    const of = faceOfCorner(m)
    if (to === 'corner') return pick(nc, (c) => of[c])
    if (to === 'point') return mean(nv, (add) => corners((c, f) => add(m.verts[c], f)), false)
    if (to === 'edge') {
      const e = edgesOf(m)
      return mean(e.count, (add) => corners((c, f) => add(e.side[c], f)), false)
    }
  } else if (from === 'corner') {
    if (to === 'point') return mean(nv, (add) => corners((c) => add(m.verts[c], c)), true)
    if (to === 'face') return mean(nf, (add) => corners((c, f) => add(f, c)), true)
    if (to === 'edge') {
      const e = edgesOf(m)
      return mean(e.count, (add) => corners((c) => add(e.side[c], c)), true)
    }
  } else if (from === 'edge') {
    const e = edgesOf(m)
    if (to === 'corner') return pick(nc, (c) => e.side[c])
    if (to === 'point') {
      return mean(nv, (add) => {
        for (let i = 0; i < e.count; i++) {
          add(e.a[i], i)
          add(e.b[i], i)
        }
      }, false)
    }
    if (to === 'face') return mean(nf, (add) => corners((c, f) => add(f, e.side[c])), true)
  }
  throw new Error(`Can't turn values per ${from} into values per ${to}.`)
}

// ── Making and joining ─────────────────────────────────────────────────────

export const emptyMesh = (): GeoMesh => ({ pos: new Float32Array(0), counts: new Uint32Array(0), verts: new Uint32Array(0), attrs: new Map() })

export function meshOf(pos: ArrayLike<number>, faces: number[][], uv?: number[]): GeoMesh {
  const counts = new Uint32Array(faces.length)
  let n = 0
  for (let i = 0; i < faces.length; i++) n += counts[i] = faces[i].length
  const verts = new Uint32Array(n)
  let k = 0
  for (const f of faces) for (const v of f) verts[k++] = v
  const attrs: Attrs = new Map()
  if (uv) attrs.set('uv', { domain: 'corner', kind: 'vector', data: uvOf(uv) })
  return { pos: Float32Array.from(pos), counts, verts, attrs }
}

/** Two numbers a corner to the three an attribute keeps. */
export function uvOf(uv: ArrayLike<number>): Float32Array {
  const n = uv.length / 2, out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    out[i * 3] = uv[i * 2]
    out[i * 3 + 1] = uv[i * 2 + 1]
  }
  return out
}

/** Values by element number; -1 gives the attribute's default. */
export function gather(name: string, a: Attr, from: ArrayLike<number>): Attr {
  const w = WIDTH[a.kind], out = new Float32Array(from.length * w), d = a.data, def = DEFAULT_VALUE[name] ?? 0
  for (let i = 0; i < from.length; i++) {
    const s = from[i]
    if (s < 0) out.fill(def, i * w, i * w + w)
    else for (let k = 0; k < w; k++) out[i * w + k] = d[s * w + k]
  }
  if (a.kind === 'rotation') for (let i = 0; i < from.length; i++) if (from[i] < 0) out[i * 4 + 3] = 1
  return { ...a, data: out }
}

/**
 * A mesh cut, copied or stitched from another: where each new point, face and
 * corner came from says what values it has. Values per edge follow edges
 * whose two ends came from the ends of an old one.
 */
export function rebuild(
  src: GeoMesh,
  next: { pos: Float32Array; counts: Uint32Array; verts: Uint32Array; vertFrom: ArrayLike<number>; faceFrom: ArrayLike<number>; cornerFrom: ArrayLike<number> }
): GeoMesh {
  const attrs: Attrs = new Map()
  const out: GeoMesh = { pos: next.pos, counts: next.counts, verts: next.verts, attrs }
  for (const [name, a] of src.attrs) {
    if (a.domain === 'point') attrs.set(name, gather(name, a, next.vertFrom))
    else if (a.domain === 'face') attrs.set(name, gather(name, a, next.faceFrom))
    else if (a.domain === 'corner') attrs.set(name, gather(name, a, next.cornerFrom))
    else if (a.domain === 'edge') {
      const was = edgesOf(src), now = edgesOf(out), from = new Int32Array(now.count)
      for (let i = 0; i < now.count; i++) {
        const x = next.vertFrom[now.a[i]], y = next.vertFrom[now.b[i]]
        from[i] = x < 0 || y < 0 || x === y ? -1 : was.find(x, y)
      }
      attrs.set(name, gather(name, a, from))
    }
  }
  return out
}

/** A list of numbers that grows without copying itself every time. */
export class Nums {
  d: Float32Array | Uint32Array
  n = 0
  constructor(private make: Float32ArrayConstructor | Uint32ArrayConstructor, size = 1024) {
    this.d = new make(size)
  }
  push(...v: number[]): void {
    if (this.n + v.length > this.d.length) {
      const next = new this.make(Math.max(this.d.length * 2, this.n + v.length))
      next.set(this.d)
      this.d = next
    }
    for (const x of v) this.d[this.n++] = x
  }
  done<T extends Float32Array | Uint32Array>(): T {
    return this.d.slice(0, this.n) as T
  }
}

/** The faces (and points nothing else uses, when `loose`) that stay, renumbered. */
export function keepParts(m: GeoMesh, face: (f: number) => boolean, point?: (v: number) => boolean): GeoMesh {
  const starts = startsOf(m), nv = meshPoints(m)
  const faceFrom: number[] = []
  let nc = 0
  const used = new Uint8Array(nv)
  for (let f = 0; f < m.counts.length; f++) {
    if (!face(f)) continue
    faceFrom.push(f)
    nc += m.counts[f]
    for (let c = starts[f]; c < starts[f + 1]; c++) used[m.verts[c]] = 1
  }
  if (point) for (let v = 0; v < nv; v++) if (!used[v] && point(v)) used[v] = 1
  const map = new Int32Array(nv).fill(-1), vertFrom: number[] = []
  for (let v = 0; v < nv; v++) if (used[v]) {
    map[v] = vertFrom.length
    vertFrom.push(v)
  }
  const pos = new Float32Array(vertFrom.length * 3), counts = new Uint32Array(faceFrom.length), verts = new Uint32Array(nc), cornerFrom = new Uint32Array(nc)
  vertFrom.forEach((v, i) => {
    pos[i * 3] = m.pos[v * 3]
    pos[i * 3 + 1] = m.pos[v * 3 + 1]
    pos[i * 3 + 2] = m.pos[v * 3 + 2]
  })
  let k = 0
  faceFrom.forEach((f, i) => {
    counts[i] = m.counts[f]
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      verts[k] = map[m.verts[c]]
      cornerFrom[k++] = c
    }
  })
  return rebuild(m, { pos, counts, verts, vertFrom, faceFrom, cornerFrom })
}

export function keepCurves(c: GeoCurves, keep: (i: number) => boolean): GeoCurves {
  const starts = curveStartsOf(c), curves: number[] = [], points: number[] = []
  for (let i = 0; i < c.counts.length; i++) {
    if (!keep(i)) continue
    curves.push(i)
    for (let p = starts[i]; p < starts[i + 1]; p++) points.push(p)
  }
  return pickCurves(c, curves, points, Uint32Array.from(curves, (i) => c.counts[i]), Uint8Array.from(curves, (i) => c.closed[i]))
}

/** Curves made of an old one's points, by number. */
export function pickCurves(c: GeoCurves, curveFrom: ArrayLike<number>, pointFrom: ArrayLike<number>, counts: Uint32Array, closed: Uint8Array): GeoCurves {
  const pos = new Float32Array(pointFrom.length * 3)
  for (let i = 0; i < pointFrom.length; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = c.pos[pointFrom[i] * 3 + k]
  const attrs: Attrs = new Map()
  for (const [name, a] of c.attrs) attrs.set(name, gather(name, a, a.domain === 'curve' ? curveFrom : pointFrom))
  return { pos, counts, closed, attrs }
}

export function pickPoints(p: GeoPoints, from: ArrayLike<number>): GeoPoints {
  const pos = new Float32Array(from.length * 3)
  for (let i = 0; i < from.length; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = p.pos[from[i] * 3 + k]
  const attrs: Attrs = new Map()
  for (const [name, a] of p.attrs) attrs.set(name, gather(name, a, from))
  return { pos, attrs }
}

export function pickInstances(s: GeoInstances, from: ArrayLike<number>): GeoInstances {
  const mat = new Float32Array(from.length * 16), ref = new Uint32Array(from.length)
  for (let i = 0; i < from.length; i++) {
    ref[i] = s.ref[from[i]]
    for (let k = 0; k < 16; k++) mat[i * 16 + k] = s.mat[from[i] * 16 + k]
  }
  const attrs: Attrs = new Map()
  for (const [name, a] of s.attrs) attrs.set(name, gather(name, a, from))
  return { refs: s.refs, ref, mat, attrs }
}

/** Turns numbers of one kind into another, as a wire between the two does. */
export function castData(d: Float32Array, from: NumKind, to: NumKind): Float32Array {
  if (from === to) return d
  const wf = WIDTH[from], wt = WIDTH[to], n = d.length / wf, out = new Float32Array(n * wt)
  for (let i = 0; i < n; i++) {
    const s = i * wf, t = i * wt
    if (to === 'rotation') {
      const [x, y, z] = wf === 3 ? [d[s], d[s + 1], d[s + 2]] : [0, d[s], 0]
      const q = eulerQuat(x, y, z)
      for (let k = 0; k < 4; k++) out[t + k] = q[k]
      continue
    }
    if (from === 'rotation') {
      const e = quatEuler(d[s], d[s + 1], d[s + 2], d[s + 3])
      if (wt === 3) for (let k = 0; k < 3; k++) out[t + k] = e[k]
      else out[t] = e[1]
      continue
    }
    if (wt === 3) {
      if (wf === 3) for (let k = 0; k < 3; k++) out[t + k] = d[s + k]
      else out[t] = out[t + 1] = out[t + 2] = d[s]
      continue
    }
    const v = wf === 1 ? d[s] : from === 'color' ? 0.2126 * d[s] + 0.7152 * d[s + 1] + 0.0722 * d[s + 2] : (d[s] + d[s + 1] + d[s + 2]) / 3
    out[t] = to === 'int' ? Math.round(v) : to === 'bool' ? (v > 0 ? 1 : 0) : v
  }
  return out
}

const RAD = Math.PI / 180
/** Turns about x, then y, then z of the turned object (three.js XYZ order), degrees. */
export function eulerQuat(x: number, y: number, z: number): [number, number, number, number] {
  const c1 = Math.cos((x * RAD) / 2), c2 = Math.cos((y * RAD) / 2), c3 = Math.cos((z * RAD) / 2)
  const s1 = Math.sin((x * RAD) / 2), s2 = Math.sin((y * RAD) / 2), s3 = Math.sin((z * RAD) / 2)
  return [s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3]
}
export function quatEuler(x: number, y: number, z: number, w: number): [number, number, number] {
  const m13 = 2 * (x * z + w * y), m23 = 2 * (y * z - w * x), m33 = 1 - 2 * (x * x + y * y)
  const m12 = 2 * (x * y - w * z), m11 = 1 - 2 * (y * y + z * z), m32 = 2 * (y * z + w * x), m22 = 1 - 2 * (x * x + z * z)
  const ey = Math.asin(Math.max(-1, Math.min(1, m13)))
  return Math.abs(m13) < 0.9999999
    ? [Math.atan2(-m23, m33) / RAD, ey / RAD, Math.atan2(-m12, m11) / RAD]
    : [Math.atan2(m32, m22) / RAD, ey / RAD, 0]
}

function joinAttrs(parts: { attrs: Attrs; size: (d: Domain) => number; to: (a: Attr, d: Domain) => Float32Array }[]): Attrs {
  const out: Attrs = new Map()
  for (const p of parts) for (const [name, a] of p.attrs) if (!out.has(name)) out.set(name, { domain: a.domain, kind: a.kind, data: new Float32Array(0) })
  for (const [name, head] of out) {
    const w = WIDTH[head.kind]
    let n = 0
    for (const p of parts) n += p.size(head.domain)
    const data = new Float32Array(n * w)
    let at = 0
    for (const p of parts) {
      const a = p.attrs.get(name), size = p.size(head.domain)
      if (a) data.set(castData(a.domain === head.domain ? a.data : p.to(a, head.domain), a.kind, head.kind), at)
      else if (head.kind === 'rotation') for (let i = 0; i < size; i++) data[at + i * 4 + 3] = 1
      else if (DEFAULT_VALUE[name]) data.fill(DEFAULT_VALUE[name], at, at + size * w)
      // Copies without a colour of their own keep the look they have.
      else if (name === 'color') data.fill(1, at, at + size * w)
      at += size * w
    }
    out.set(name, { ...head, data })
  }
  return out
}

function concat<T extends Float32Array | Uint32Array | Uint8Array>(list: T[], shift?: number[]): T {
  let n = 0
  for (const a of list) n += a.length
  const out = new (list[0].constructor as new (n: number) => T)(n)
  let at = 0
  list.forEach((a, i) => {
    out.set(a as never, at)
    const add = shift?.[i]
    if (add) for (let k = at; k < at + a.length; k++) out[k] += add
    at += a.length
  })
  return out
}

const running = (n: number[]): number[] => {
  let s = 0
  return n.map((x) => (s += x) - x)
}

export function joinMeshes(list: GeoMesh[]): GeoMesh | undefined {
  const l = list.filter((m) => m.pos.length)
  if (l.length < 2) return l[0]
  guard(l.reduce((n, m) => n + m.counts.length, 0), 'faces')
  return {
    pos: concat(l.map((m) => m.pos)), counts: concat(l.map((m) => m.counts)), verts: concat(l.map((m) => m.verts), running(l.map(meshPoints))),
    attrs: joinAttrs(l.map((m) => ({ attrs: m.attrs, size: (d) => domainSize({ mesh: m }, 'mesh', d), to: (a, d) => adapt({ mesh: m }, 'mesh', a.data, WIDTH[a.kind], a.domain, d, a.kind === 'bool') })))
  }
}

export function joinCurves(list: GeoCurves[]): GeoCurves | undefined {
  const l = list.filter((c) => c.pos.length)
  if (l.length < 2) return l[0]
  return {
    pos: concat(l.map((c) => c.pos)), counts: concat(l.map((c) => c.counts)), closed: concat(l.map((c) => c.closed)),
    attrs: joinAttrs(l.map((c) => ({ attrs: c.attrs, size: (d) => domainSize({ curves: c }, 'curves', d), to: (a, d) => adapt({ curves: c }, 'curves', a.data, WIDTH[a.kind], a.domain, d, a.kind === 'bool') })))
  }
}

export function joinPoints(list: GeoPoints[]): GeoPoints | undefined {
  const l = list.filter((p) => p.pos.length)
  if (l.length < 2) return l[0]
  return { pos: concat(l.map((p) => p.pos)), attrs: joinAttrs(l.map((p) => ({ attrs: p.attrs, size: () => p.pos.length / 3, to: (a) => a.data }))) }
}

export function joinInstances(list: GeoInstances[]): GeoInstances | undefined {
  const l = list.filter((s) => s.ref.length)
  if (l.length < 2) return l[0]
  guard(l.reduce((n, s) => n + s.ref.length, 0), 'instances')
  // The same thing copied by several parts is kept once.
  const refs: GeoSet[] = []
  const at = new Map<GeoSet, number>()
  const ref = concat(l.map((s) => {
    const map = s.refs.map((r) => {
      let i = at.get(r)
      if (i === undefined) {
        at.set(r, (i = refs.length))
        refs.push(r)
      }
      return i
    })
    return s.ref.map((r) => map[r])
  }))
  return { refs, ref, mat: concat(l.map((s) => s.mat)), attrs: joinAttrs(l.map((s) => ({ attrs: s.attrs, size: () => s.ref.length, to: (a) => a.data }))) }
}

export function joinSets(list: GeoSet[]): GeoSet {
  if (list.length === 1) return list[0]
  const has = <T>(k: Comp): T[] => list.flatMap((s) => (s[k] ? [s[k] as T] : []))
  return tidy({ mesh: joinMeshes(has('mesh')), curves: joinCurves(has('curves')), points: joinPoints(has('points')), instances: joinInstances(has('instances')) })
}

/** Without the parts that hold nothing. */
export function tidy(s: GeoSet): GeoSet {
  const out: GeoSet = {}
  if (s.mesh?.pos.length) out.mesh = s.mesh
  if (s.curves?.pos.length) out.curves = s.curves
  if (s.points?.pos.length) out.points = s.points
  if (s.instances?.ref.length) out.instances = s.instances
  return out
}

export function withAttr<T extends { attrs: Attrs }>(o: T, name: string, a: Attr | null): T {
  const attrs = new Map(o.attrs)
  if (a) attrs.set(name, a)
  else attrs.delete(name)
  return { ...o, attrs }
}

/** The same mesh with its points somewhere else. */
export const movedMesh = (m: GeoMesh, pos: Float32Array): GeoMesh => ({ pos, counts: m.counts, verts: m.verts, attrs: m.attrs })

export function flipFaces(m: GeoMesh, pick?: (f: number) => boolean): GeoMesh {
  const starts = startsOf(m), verts = m.verts.slice(), cornerFrom = new Uint32Array(verts.length)
  for (let f = 0; f < m.counts.length; f++) {
    const s = starts[f], n = m.counts[f], on = !pick || pick(f)
    // The first corner stays first.
    for (let k = 0; k < n; k++) {
      const from = on ? s + ((n - k) % n) : s + k
      verts[s + k] = m.verts[from]
      cornerFrom[s + k] = from
    }
  }
  return rebuild(m, { pos: m.pos, counts: m.counts, verts, vertFrom: count(meshPoints(m)), faceFrom: count(m.counts.length), cornerFrom })
}

/** 0, 1, 2, ... */
export function count(n: number): Uint32Array {
  const out = new Uint32Array(n)
  for (let i = 0; i < n; i++) out[i] = i
  return out
}

export function movePoints(pos: Float32Array, m: Matrix4): Float32Array {
  const e = m.elements, out = new Float32Array(pos.length)
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2]
    out[i] = e[0] * x + e[4] * y + e[8] * z + e[12]
    out[i + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]
    out[i + 2] = e[2] * x + e[6] * y + e[10] * z + e[14]
  }
  return out
}

function moveCurves(c: GeoCurves, m: Matrix4): GeoCurves {
  const attrs = new Map(c.attrs)
  // Handles are offsets from their point: they turn and scale, but don't shift.
  const turn = m.clone().setPosition(0, 0, 0)
  for (const h of ['in', 'out']) {
    const a = attrs.get(h)
    if (a) attrs.set(h, { ...a, data: movePoints(a.data, turn) })
  }
  return { ...c, pos: movePoints(c.pos, m), attrs }
}

export function transformSet(s: GeoSet, m: Matrix4): GeoSet {
  const out: GeoSet = {}
  if (s.mesh) {
    const moved = movedMesh(s.mesh, movePoints(s.mesh.pos, m))
    // Mirrored: the faces would point inwards.
    out.mesh = m.determinant() < 0 ? flipFaces(moved) : moved
  }
  if (s.curves) out.curves = moveCurves(s.curves, m)
  if (s.points) out.points = { pos: movePoints(s.points.pos, m), attrs: s.points.attrs }
  if (s.instances) {
    const mat = new Float32Array(s.instances.mat.length), one = new Matrix4()
    for (let i = 0; i < s.instances.ref.length; i++) one.fromArray(s.instances.mat, i * 16).premultiply(m).toArray(mat, i * 16)
    out.instances = { ...s.instances, mat }
  }
  return out
}

/** The box round a set, copies included. */
export function bounds(s: GeoSet): { min: Vector3; max: Vector3 } | null {
  const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)
  const take = (pos: Float32Array): void => {
    for (let i = 0; i < pos.length; i += 3) {
      if (pos[i] < min.x) min.x = pos[i]
      if (pos[i] > max.x) max.x = pos[i]
      if (pos[i + 1] < min.y) min.y = pos[i + 1]
      if (pos[i + 1] > max.y) max.y = pos[i + 1]
      if (pos[i + 2] < min.z) min.z = pos[i + 2]
      if (pos[i + 2] > max.z) max.z = pos[i + 2]
    }
  }
  if (s.mesh) take(s.mesh.pos)
  if (s.curves) take(s.curves.pos)
  if (s.points) take(s.points.pos)
  if (s.instances) {
    const boxes = s.instances.refs.map(bounds), corner = new Vector3(), m = new Matrix4()
    for (let i = 0; i < s.instances.ref.length; i++) {
      const b = boxes[s.instances.ref[i]]
      if (!b) continue
      m.fromArray(s.instances.mat, i * 16)
      for (let k = 0; k < 8; k++) {
        corner.set(k & 1 ? b.max.x : b.min.x, k & 2 ? b.max.y : b.min.y, k & 4 ? b.max.z : b.min.z).applyMatrix4(m)
        min.min(corner)
        max.max(corner)
      }
    }
  }
  return min.x <= max.x ? { min, max } : null
}

/** Every copy turned into real geometry, copies of copies too, down to `depth` levels. */
export function realize(s: GeoSet, depth = 32): GeoSet {
  if (!s.instances || depth <= 0) return s
  const parts: GeoSet[] = [tidy({ mesh: s.mesh, curves: s.curves, points: s.points })]
  const inst = s.instances, refs = inst.refs.map((r) => realize(r, depth - 1)), m = new Matrix4()
  let faces = 0, points = 0
  for (let i = 0; i < inst.ref.length; i++) {
    faces += refs[inst.ref[i]].mesh?.counts.length ?? 0
    points += (refs[inst.ref[i]].mesh?.pos.length ?? 0) / 3
  }
  guard(faces, 'faces')
  guard(points, 'points')
  for (let i = 0; i < inst.ref.length; i++) {
    const one = transformSet(refs[inst.ref[i]], m.fromArray(inst.mat, i * 16))
    // What the copy knows, its geometry knows from here on.
    for (const comp of ['mesh', 'curves', 'points'] as const) {
      const c = one[comp]
      if (!c || !inst.attrs.size) continue
      const n = c.pos.length / 3, attrs = new Map(c.attrs)
      for (const [name, a] of inst.attrs) {
        const was = attrs.get(name)
        if (was && name !== 'color') continue
        const w = WIDTH[a.kind], data = new Float32Array(n * w)
        for (let p = 0; p < n; p++) for (let k = 0; k < w; k++) data[p * w + k] = a.data[i * w + k]
        if (was && was.domain === 'point' && was.kind === a.kind) for (let p = 0; p < data.length; p++) data[p] *= was.data[p]
        else if (was) continue
        attrs.set(name, { domain: 'point', kind: a.kind, data })
      }
      one[comp] = { ...c, attrs } as never
    }
    parts.push(one)
  }
  return joinSets(parts)
}

// ── Counting, for answers and the editor ───────────────────────────────────

export interface SetCounts { points: number; faces: number; curves: number; curvePoints: number; loose: number; copies: number }
export function countSet(s: GeoSet): SetCounts {
  return {
    points: (s.mesh?.pos.length ?? 0) / 3, faces: s.mesh?.counts.length ?? 0, curves: s.curves?.counts.length ?? 0,
    curvePoints: (s.curves?.pos.length ?? 0) / 3, loose: (s.points?.pos.length ?? 0) / 3, copies: s.instances?.ref.length ?? 0
  }
}

/** Roughly what a set takes in memory, arrays shared with others included. */
export function setBytes(s: GeoSet, seen = new Set<object>()): number {
  let n = 0
  const add = (a?: ArrayBufferView): void => {
    if (!a || seen.has(a.buffer)) return
    seen.add(a.buffer)
    n += a.byteLength
  }
  for (const c of COMPS) {
    const p = s[c]
    if (!p) continue
    for (const v of Object.values(p)) if (ArrayBuffer.isView(v)) add(v)
    for (const a of p.attrs.values()) add(a.data)
  }
  for (const r of s.instances?.refs ?? []) n += setBytes(r, seen)
  return n
}
