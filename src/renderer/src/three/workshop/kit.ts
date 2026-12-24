// The workshop's parts kit: what a build script (build_3d) can call. A script
// makes solid parts from outlines and profiles, places and copies them, and
// adds each with a name and a material.
//
// One rule for every shape: x is right, y is up, z is toward the viewer. Flat
// things lie facing the viewer and are z thick; round things turn about z.
// Lengths are in whatever unit the script likes; angles are degrees.
//
// Pure geometry, no app: it runs in a worker (kit-worker.ts) and in tests.

import { CatmullRomCurve3, Color, Euler, Matrix4, Quaternion, ShapeUtils, Vector2, Vector3 } from 'three'
import type { ManifoldToplevel } from 'manifold-3d'
import { formMesh, sd, type Distance, type FormOptions } from './form'
import { creasedNormals, fromManifold, toManifold, transformMesh, type TriMesh } from '../mesh-ops'

/** A corner of an outline or profile. The third number rounds it. */
export type P2 = [number, number, number?]
export type P3 = [number, number, number]

/** A font's letters as outlines 100 units tall, y down (host.ts makes them). */
export interface KitFont {
  glyphs: Record<string, { advance: number; path: (string | number)[][] }>
  /** Kerning by letter pair. */
  kern: Record<string, number>
  /** Height of a capital. */
  cap: number
}

export interface SizeDef { name: string; value: number; min: number; max: number; step: number }

/** One object to make. Arrays are in script units, fitted to a unit box; size scales them back. */
export interface BuiltObject {
  name: string
  /** Set when one add() made several objects: they go in a group of this name. */
  group?: string
  look: unknown
  /** Index into Built.meshes. */
  mesh: number
  position: P3
  /** Radians, three.js order XYZ. */
  rotation: P3
  size: P3
}

export interface Built {
  objects: BuiltObject[]
  meshes: { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array; /** Linear RGB per point, when the part is painted. */ colors?: Float32Array; /** Script units per unit of uv. */ cloth: number }[]
  sizes: SizeDef[]
  min: P3
  max: P3
  triangles: number
  notes: string[]
  /** Parts that touch nothing else. */
  loose: string[]
}

const RAD = Math.PI / 180
const DEFAULT_CREASE = 35
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

// ── Outlines ───────────────────────────────────────────────────────────────

/** Corners with a radius become arcs. Radii that don't fit are made smaller. */
function rounded(points: P2[], closed: boolean, all = 0): [number, number][] {
  need(Array.isArray(points) && points.length >= 2, 'An outline needs a list of [x, y] points.')
  for (const p of points) need(Array.isArray(p) && isNum(p[0]) && isNum(p[1]), `An outline point must be [x, y] or [x, y, round], not ${JSON.stringify(p)}.`)
  const n = points.length
  const out: [number, number][] = []
  for (let i = 0; i < n; i++) {
    const p = points[i], r = p[2] ?? all
    if (!(r > 0) || (!closed && (i === 0 || i === n - 1))) {
      out.push([p[0], p[1]])
      continue
    }
    const a = points[(i + n - 1) % n], b = points[(i + 1) % n]
    let ax = a[0] - p[0], ay = a[1] - p[1], bx = b[0] - p[0], by = b[1] - p[1]
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by)
    if (la < 1e-9 || lb < 1e-9) continue
    ax /= la; ay /= la; bx /= lb; by /= lb
    const half = Math.acos(Math.max(-1, Math.min(1, ax * bx + ay * by))) / 2
    if (half > Math.PI / 2 - 0.01 || half < 0.01) {
      out.push([p[0], p[1]])
      continue
    }
    const back = Math.min(r / Math.tan(half), la * 0.499, lb * 0.499), rr = back * Math.tan(half)
    const far = rr / Math.sin(half), mx = ax + bx, my = ay + by, lm = Math.hypot(mx, my)
    const cx = p[0] + (mx / lm) * far, cy = p[1] + (my / lm) * far
    const from = Math.atan2(p[1] + ay * back - cy, p[0] + ax * back - cx)
    let turn = Math.atan2(p[1] + by * back - cy, p[0] + bx * back - cx) - from
    while (turn > Math.PI) turn -= 2 * Math.PI
    while (turn < -Math.PI) turn += 2 * Math.PI
    const steps = Math.max(2, Math.ceil(Math.abs(turn) / (10 * RAD)))
    for (let k = 0; k <= steps; k++) out.push([cx + rr * Math.cos(from + (turn * k) / steps), cy + rr * Math.sin(from + (turn * k) / steps)])
  }
  const clean = out.filter((p, i) => i === 0 || Math.hypot(p[0] - out[i - 1][0], p[1] - out[i - 1][1]) > 1e-7)
  if (closed) while (clean.length > 1 && Math.hypot(clean[0][0] - clean[clean.length - 1][0], clean[0][1] - clean[clean.length - 1][1]) < 1e-7) clean.pop()
  return clean
}

const area2 = (p: [number, number][]): number => p.reduce((s, a, i) => { const b = p[(i + 1) % p.length]; return s + a[0] * b[1] - b[0] * a[1] }, 0) / 2
const wound = (p: [number, number][], ccw: boolean): [number, number][] => (area2(p) > 0 === ccw ? p : [...p].reverse())

/** The outline moved `d` toward its left side (into the material), corner by corner; null when it would fold over itself. */
function inset(p: [number, number][], d: number): [number, number][] | null {
  const n = p.length
  if (!d) return p
  const out: [number, number][] = p.map((q, i) => {
    const a = p[(i + n - 1) % n], b = p[(i + 1) % n]
    const l1 = Math.hypot(q[0] - a[0], q[1] - a[1]) || 1, l2 = Math.hypot(b[0] - q[0], b[1] - q[1]) || 1
    const n1x = -(q[1] - a[1]) / l1, n1y = (q[0] - a[0]) / l1, n2x = -(b[1] - q[1]) / l2, n2y = (b[0] - q[0]) / l2
    const k = d / Math.max(0.2, 1 + n1x * n2x + n1y * n2y)
    return [q[0] + (n1x + n2x) * k, q[1] + (n1y + n2y) * k]
  })
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    if ((p[j][0] - p[i][0]) * (out[j][0] - out[i][0]) + (p[j][1] - p[i][1]) * (out[j][1] - out[i][1]) < 0) return null
  }
  return out
}

const circle = (r: number, seg = 72, x = 0, y = 0): P2[] => Array.from({ length: seg }, (_, i) => [x + r * Math.cos((i / seg) * 2 * Math.PI), y + r * Math.sin((i / seg) * 2 * Math.PI)])
const rect = (w: number, h: number, round = 0, x = 0, y = 0): P2[] => [[x - w / 2, y - h / 2, round], [x + w / 2, y - h / 2, round], [x + w / 2, y + h / 2, round], [x - w / 2, y + h / 2, round]]
const polygon = (r: number, sides: number, round = 0, start = 90): P2[] =>
  Array.from({ length: sides }, (_, i) => [r * Math.cos(start * RAD + (i / sides) * 2 * Math.PI), r * Math.sin(start * RAD + (i / sides) * 2 * Math.PI), round])
const slot = (length: number, width: number): P2[] => rect(length, width, width / 2 - 1e-4)
const arc = (r: number, from: number, to: number, seg = 24, x = 0, y = 0): P2[] => Array.from({ length: seg + 1 }, (_, i) => { const a = (from + ((to - from) * i) / seg) * RAD; return [x + r * Math.cos(a), y + r * Math.sin(a)] })
/** A smooth line through points, flat or in space. */
const curve = <T extends number[]>(points: T[], seg = 8, closed = false): T[] => {
  const c = new CatmullRomCurve3(points.map((p) => new Vector3(p[0], p[1], p[2] ?? 0)), closed, 'centripetal')
  const n = seg * (closed ? points.length : points.length - 1)
  return Array.from({ length: closed ? n : n + 1 }, (_, i) => c.getPoint(i / n)).map((v) => (points[0].length > 2 ? [v.x, v.y, v.z] : [v.x, v.y]) as T)
}
/** A point at a radius and an angle. */
const polar = (r: number, deg: number, z = 0): P3 => [r * Math.cos(deg * RAD), r * Math.sin(deg * RAD), z]

// ── Meshes ─────────────────────────────────────────────────────────────────

interface Geo extends TriMesh { crease: number; /** Painted colour, linear RGB per point. */ col?: Float32Array }

/** What a paint function may give: a colour ("#c04030") or [r, g, b] from 0 to 1, both as seen on screen. */
type Paint = string | [number, number, number]
const inks = new Map<string, Color>()
function ink(c: Paint): Color {
  if (typeof c === 'string') {
    let hit = inks.get(c)
    if (!hit) {
      need(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c), `A painted colour is "#rrggbb" or [r, g, b] from 0 to 1, not "${c.slice(0, 40)}".`)
      inks.set(c, (hit = new Color(c)))
    }
    return hit
  }
  need(Array.isArray(c) && c.length === 3 && c.every(isNum), 'A painted colour is "#rrggbb" or [r, g, b] from 0 to 1.')
  return new Color().setRGB(...(c.map((v) => Math.min(1, Math.max(0, v))) as [number, number, number]), 'srgb')
}

/** Collects points and faces. uv is in script units, so cloth lies at its true size. */
class Maker {
  pos: number[] = []
  tri: number[] = []
  uv: number[] = []
  at(x: number, y: number, z: number): number {
    need(isNum(x) && isNum(y) && isNum(z), 'A point came out as not a number: check the script\'s sums.')
    return this.pos.push(x, y, z) / 3 - 1
  }
  face(a: number, b: number, c: number, ua: number[], ub: number[], uc: number[]): void {
    if (a === b || b === c || a === c) return
    this.tri.push(a, b, c)
    this.uv.push(ua[0], ua[1], ub[0], ub[1], uc[0], uc[1])
  }
  quad(a: number, b: number, c: number, d: number, ua: number[], ub: number[], uc: number[], ud: number[]): void {
    this.face(a, b, c, ua, ub, uc)
    this.face(a, c, d, ua, uc, ud)
  }
  /** A flat lid over outlines whose points are already in, by index. */
  lid(outer: [number, number][], holes: [number, number][][], ids: number[], flip = false): void {
    const all = [outer, ...holes].flat()
    for (const [a, b, c] of ShapeUtils.triangulateShape(outer.map((p) => new Vector2(...p)), holes.map((h) => h.map((p) => new Vector2(...p))))) {
      const up = (all[b][0] - all[a][0]) * (all[c][1] - all[a][1]) - (all[b][1] - all[a][1]) * (all[c][0] - all[a][0]) > 0
      if (up !== flip) this.face(ids[a], ids[b], ids[c], all[a], all[b], all[c])
      else this.face(ids[a], ids[c], ids[b], all[a], all[c], all[b])
    }
  }
  /** `closed` shapes are turned right side out. */
  done(crease = DEFAULT_CREASE, closed = true): Part {
    need(this.tri.length, 'A shape came out empty.')
    const g: Geo = { pos: new Float32Array(this.pos), tri: new Uint32Array(this.tri), uv: new Float32Array(this.uv), crease }
    if (closed && volume(g) < 0) flip(g)
    return new Part(g)
  }
}

function volume(m: TriMesh): number {
  let v = 0
  const p = m.pos
  for (let t = 0; t < m.tri.length; t += 3) {
    const a = m.tri[t] * 3, b = m.tri[t + 1] * 3, c = m.tri[t + 2] * 3
    v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) + p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])
  }
  return v / 6
}

function flip(m: TriMesh): void {
  for (let t = 0; t < m.tri.length; t += 3) {
    ;[m.tri[t + 1], m.tri[t + 2]] = [m.tri[t + 2], m.tri[t + 1]]
    for (const k of [0, 1]) [m.uv[t * 2 + 2 + k], m.uv[t * 2 + 4 + k]] = [m.uv[t * 2 + 4 + k], m.uv[t * 2 + 2 + k]]
  }
}

function merged(list: Geo[]): Geo {
  let nv = 0, nt = 0
  for (const m of list) { nv += m.pos.length; nt += m.tri.length }
  const out: Geo = { pos: new Float32Array(nv), tri: new Uint32Array(nt), uv: new Float32Array(nt * 2), crease: list[0].crease, ...(list.some((m) => m.col) ? { col: new Float32Array(nv).fill(1) } : {}) }
  let v = 0, t = 0
  for (const m of list) {
    out.pos.set(m.pos, v)
    if (m.col) out.col!.set(m.col, v)
    out.uv.set(m.uv, t * 2)
    for (let i = 0; i < m.tri.length; i++) out.tri[t + i] = m.tri[i] + v / 3
    v += m.pos.length
    t += m.tri.length
  }
  return out
}

// ── Parts ──────────────────────────────────────────────────────────────────

type Many = Part | Parts | Many[]

/** The same surface with every edge longer than `edge` halved, again and again. Neighbours split a shared edge at the same point, so it stays closed. */
function halved(g: Geo, edge: number): Geo {
  const pos = Array.from(g.pos)
  let tri = Array.from(g.tri), uv = Array.from(g.uv)
  for (let round = 0; round < 12; round++) {
    const mid = new Map<string, number>()
    const between = (a: number, b: number): number => {
      const far = Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2])
      if (far <= edge) return -1
      const key = a < b ? `${a}_${b}` : `${b}_${a}`
      let m = mid.get(key)
      if (m === undefined) mid.set(key, (m = pos.push((pos[a * 3] + pos[b * 3]) / 2, (pos[a * 3 + 1] + pos[b * 3 + 1]) / 2, (pos[a * 3 + 2] + pos[b * 3 + 2]) / 2) / 3 - 1))
      return m
    }
    const T: number[] = [], U: number[] = []
    for (let t = 0; t < tri.length; t += 3) {
      const v = [tri[t], tri[t + 1], tri[t + 2]], w = [0, 1, 2].map((k) => [uv[(t + k) * 2], uv[(t + k) * 2 + 1]])
      const m = [between(v[0], v[1]), between(v[1], v[2]), between(v[2], v[0])], half = m.map((_, k) => [(w[k][0] + w[(k + 1) % 3][0]) / 2, (w[k][1] + w[(k + 1) % 3][1]) / 2])
      const face = (...c: [number, number[]][]): void => { for (const [i, q] of c) { T.push(i); U.push(q[0], q[1]) } }
      const n = m.filter((i) => i >= 0).length
      if (n === 0) face([v[0], w[0]], [v[1], w[1]], [v[2], w[2]])
      else if (n === 3) {
        for (let k = 0; k < 3; k++) face([v[k], w[k]], [m[k], half[k]], [m[(k + 2) % 3], half[(k + 2) % 3]])
        face([m[0], half[0]], [m[1], half[1]], [m[2], half[2]])
      } else {
        // Turned so that the first edge is halved, and with two, the last one too.
        const k = n === 1 ? m.findIndex((i) => i >= 0) : (m.findIndex((i) => i < 0) + 2) % 3, l = (k + 1) % 3, o = (k + 2) % 3
        face([v[k], w[k]], [m[k], half[k]], n === 1 ? [v[o], w[o]] : [m[o], half[o]])
        if (n === 1) face([m[k], half[k]], [v[l], w[l]], [v[o], w[o]])
        else face([m[k], half[k]], [v[l], w[l]], [v[o], w[o]], [m[k], half[k]], [v[o], w[o]], [m[o], half[o]])
      }
    }
    need(T.length <= 6e6, 'That is too fine: more than 2,000,000 triangles in one part.')
    tri = T
    uv = U
    if (!mid.size) break
  }
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri), uv: new Float32Array(uv), crease: g.crease }
}

const flat = (list: Many): Part[] => {
  if (list instanceof Part) return [list]
  if (list instanceof Parts) return list.list
  need(Array.isArray(list), `A part was expected, not ${list === undefined ? 'undefined (does a function forget to return it?)' : typeof list}.`)
  return list.flatMap(flat)
}

let solids: ManifoldToplevel | null = null
/** Hands the kit the solid-geometry library cut(), join() and common() need. */
export function setSolids(lib: ManifoldToplevel | null): void {
  solids = lib
}

/** A shape and where it stands. Every method gives a new part and leaves this one alone. */
export class Part {
  constructor(readonly geo: Geo, readonly m: Matrix4 = new Matrix4()) {}

  private by(m: Matrix4): Part {
    return new Part(this.geo, m.multiply(this.m))
  }
  move(x: number, y = 0, z = 0): Part {
    need(isNum(x) && isNum(y) && isNum(z), 'move takes numbers: move(x, y, z).')
    return this.by(new Matrix4().makeTranslation(x, y, z))
  }
  /** Turns about the script's origin, degrees: first about x, then y, then z. */
  rotate(x: number, y = 0, z = 0): Part {
    need(isNum(x) && isNum(y) && isNum(z), 'rotate takes degrees: rotate(x, y, z).')
    return this.by(new Matrix4().makeRotationFromEuler(new Euler(x * RAD, y * RAD, z * RAD, 'ZYX')))
  }
  scale(x: number, y = x, z = x): Part {
    need(x && y && z, 'scale needs numbers that are not 0.')
    return this.by(new Matrix4().makeScale(x, y, z))
  }
  mirror(axis: 'x' | 'y' | 'z' = 'x'): Part {
    return this.by(new Matrix4().makeScale(axis === 'x' ? -1 : 1, axis === 'y' ? -1 : 1, axis === 'z' ? -1 : 1))
  }
  /** Turns the part so that its front (+z) looks along a direction. */
  aim(to: P3): Part {
    const d = new Vector3(...to)
    need(d.lengthSq() > 0, 'aim needs a direction: aim([x, y, z]).')
    return this.by(new Matrix4().makeRotationFromQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 0, 1), d.normalize())))
  }
  /** Moves every point: fn(x, y, z) gives the new [x, y, z]. */
  map(fn: (x: number, y: number, z: number) => P3): Part {
    const g = this.baked()
    const pos = g.pos.slice()
    for (let i = 0; i < pos.length; i += 3) {
      const p = fn(pos[i], pos[i + 1], pos[i + 2])
      need(Array.isArray(p) && p.length === 3 && p.every(isNum), 'map\'s function must return [x, y, z].')
      pos.set(p, i)
    }
    return new Part({ ...g, pos })
  }
  /** More points: every edge is halved until none is longer than `edge`. A bend needs points to bend. */
  fine(edge: number): Part {
    need(isNum(edge) && edge > 0, 'fine takes the longest edge to leave: fine(1).')
    return new Part(halved(this.baked(), edge))
  }
  /** Bends a part that lies flat round a drum about z: x runs round it, y along it, z out from it. */
  wrap(r: number): Part {
    return this.map((x, y, z) => [(r + z) * Math.cos(x / r), (r + z) * Math.sin(x / r), y])
  }
  /** Edges that turn by less than this many degrees are shaded round (35 at first; 0 shows every facet). */
  smooth(angle: number): Part {
    return new Part({ ...this.geo, crease: angle }, this.m)
  }
  /** Colours the surface point by point: fn([x, y, z], [nx, ny, nz], old) gives "#rrggbb" or [r, g, b] (0 to 1). It needs points where the colour changes: see fine. */
  paint(fn: (p: P3, n: P3, old: [number, number, number]) => Paint): Part {
    const g = this.baked(), n = g.pos.length / 3, nrm = new Float32Array(n * 3), col = new Float32Array(n * 3), c = new Color()
    for (let t = 0; t < g.tri.length; t += 3) {
      const [i, j, k] = [g.tri[t] * 3, g.tri[t + 1] * 3, g.tri[t + 2] * 3], p = g.pos
      const ax = p[j] - p[i], ay = p[j + 1] - p[i + 1], az = p[j + 2] - p[i + 2], bx = p[k] - p[i], by = p[k + 1] - p[i + 1], bz = p[k + 2] - p[i + 2]
      const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx
      for (const v of [i, j, k]) { nrm[v] += x; nrm[v + 1] += y; nrm[v + 2] += z }
    }
    for (let i = 0; i < n * 3; i += 3) {
      const l = Math.hypot(nrm[i], nrm[i + 1], nrm[i + 2]) || 1
      const old: [number, number, number] = [1, 1, 1]
      if (g.col) c.setRGB(g.col[i], g.col[i + 1], g.col[i + 2]).getRGB(c, 'srgb'), old.splice(0, 3, c.r, c.g, c.b)
      const q = ink(fn([g.pos[i], g.pos[i + 1], g.pos[i + 2]], [nrm[i] / l, nrm[i + 1] / l, nrm[i + 2] / l], old))
      col[i] = q.r; col[i + 1] = q.g; col[i + 2] = q.b
    }
    return new Part({ ...g, col })
  }
  /** Two parts from one, by face: fn(normal, middle) true goes in the first. For a second material on some faces. */
  split(fn: (normal: P3, middle: P3) => boolean): [Part, Part] {
    const g = this.baked()
    const pick: number[][] = [[], []]
    const v = (i: number): Vector3 => new Vector3().fromArray(g.pos, g.tri[i] * 3)
    for (let t = 0; t < g.tri.length; t += 3) {
      const a = v(t), b = v(t + 1), c = v(t + 2)
      const n = b.clone().sub(a).cross(c.clone().sub(a)).normalize()
      pick[fn([n.x, n.y, n.z], [(a.x + b.x + c.x) / 3, (a.y + b.y + c.y) / 3, (a.z + b.z + c.z) / 3]) ? 0 : 1].push(t)
    }
    need(pick[0].length && pick[1].length, 'split put every face on one side.')
    return pick.map((ts) => {
      const old = new Map<number, number>(), pos: number[] = [], tri: number[] = [], uv: number[] = [], col: number[] = []
      for (const t of ts) for (let k = 0; k < 3; k++) {
        const i = g.tri[t + k]
        if (!old.has(i)) {
          old.set(i, pos.push(g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2]) / 3 - 1)
          if (g.col) col.push(g.col[i * 3], g.col[i * 3 + 1], g.col[i * 3 + 2])
        }
        tri.push(old.get(i)!)
        uv.push(g.uv[(t + k) * 2], g.uv[(t + k) * 2 + 1])
      }
      return new Part({ pos: new Float32Array(pos), tri: new Uint32Array(tri), uv: new Float32Array(uv), crease: g.crease, ...(g.col ? { col: new Float32Array(col) } : {}) })
    }) as [Part, Part]
  }
  cut(...tools: Many[]): Part {
    return solid('subtract', [this, ...tools])
  }
  join(...others: Many[]): Part {
    return solid('add', [this, ...others])
  }
  common(...others: Many[]): Part {
    return solid('intersect', [this, ...others])
  }
  bounds(): { min: P3; max: P3 } {
    const lo: P3 = [Infinity, Infinity, Infinity], hi: P3 = [-Infinity, -Infinity, -Infinity], p = this.baked().pos
    for (let i = 0; i < p.length; i++) {
      lo[i % 3] = Math.min(lo[i % 3], p[i])
      hi[i % 3] = Math.max(hi[i % 3], p[i])
    }
    return { min: lo, max: hi }
  }
  /** The triangles where they stand. */
  baked(): Geo {
    return { ...transformMesh(this.geo, this.m), nrm: undefined, crease: this.geo.crease, ...(this.geo.col ? { col: this.geo.col } : {}) }
  }
}

/** Several parts that move together. */
export class Parts {
  constructor(readonly list: Part[]) {}
  private each(fn: (p: Part) => Part): Parts {
    return new Parts(this.list.map(fn))
  }
  move(x: number, y = 0, z = 0): Parts { return this.each((p) => p.move(x, y, z)) }
  rotate(x: number, y = 0, z = 0): Parts { return this.each((p) => p.rotate(x, y, z)) }
  scale(x: number, y = x, z = x): Parts { return this.each((p) => p.scale(x, y, z)) }
  mirror(axis: 'x' | 'y' | 'z' = 'x'): Parts { return this.each((p) => p.mirror(axis)) }
  aim(to: P3): Parts { return this.each((p) => p.aim(to)) }
  map(fn: (x: number, y: number, z: number) => P3): Parts { return this.each((p) => p.map(fn)) }
  fine(edge: number): Parts { return this.each((p) => p.fine(edge)) }
  wrap(r: number): Parts { return this.each((p) => p.wrap(r)) }
  paint(fn: (p: P3, n: P3, old: [number, number, number]) => Paint): Parts { return this.each((p) => p.paint(fn)) }
  smooth(angle: number): Parts { return this.each((p) => p.smooth(angle)) }
  bounds(): { min: P3; max: P3 } { return merge(this).bounds() }
  [Symbol.iterator](): Iterator<Part> { return this.list[Symbol.iterator]() }
}

/** One part from several, without working out where they cross. */
const merge = (...list: Many[]): Part => new Part(merged(flat(list).map((p) => p.baked())))
/** Several parts, still separate, that move and copy together. */
const group = (...list: Many[]): Parts => new Parts(flat(list))

function solid(op: 'add' | 'subtract' | 'intersect', list: Many[]): Part {
  const parts = flat(list)
  need(solids, 'Cutting and joining isn\'t ready.')
  const crease = parts[0].geo.crease
  const made = parts.map((p, i) => {
    try {
      const s = toManifold(solids!, p.baked(), crease)
      need(!s.isEmpty(), 'empty')
      return s
    } catch {
      throw new Error(`cut, join and common need closed solids; shape ${i + 1} of ${parts.length} isn't one (a sheet needs thick, and a shape must not cross itself).`)
    }
  })
  const M = solids.Manifold
  const out = op === 'add' ? M.union(made) : op === 'subtract' ? M.difference(made) : M.intersection(made)
  const mesh = fromManifold(out)
  out.delete()
  for (const s of made) s.delete()
  need(mesh.tri.length, op === 'intersect' ? 'The shapes have nothing in common.' : 'Nothing is left after the cut.')
  // Shading is worked out again: big faces must win over the small ones round a bevel.
  return new Part({ ...mesh, nrm: undefined, crease })
}
const cut = (part: Many, ...tools: Many[]): Part => solid('subtract', [part, ...tools])
const join = (...list: Many[]): Part => solid('add', list)
const common = (...list: Many[]): Part => solid('intersect', list)

// ── Shapes ─────────────────────────────────────────────────────────────────

interface PlateOptions { thick?: number; holes?: P2[][]; bevel?: number | [number, number]; steps?: number }

/** A flat piece from an outline, with holes and rounded edges. It is centred on z = 0. */
function plate(outline: P2[], o: PlateOptions = {}): Part {
  const thick = o.thick ?? 1, steps = o.steps ?? 3
  need(thick > 0, 'plate needs thick above 0.')
  const loops = [wound(rounded(outline, true), true), ...(o.holes ?? []).map((h) => wound(rounded(h, true), false))]
  need(loops.every((l) => l.length >= 3), 'An outline needs at least 3 points.')
  const wish = Array.isArray(o.bevel) ? o.bevel : [o.bevel ?? 0, o.bevel ?? 0]
  // Front, back. An edge too big for the outline is made smaller.
  const bev = wish.map((b) => {
    let d = Math.min(Math.max(0, b), thick * 0.499)
    while (d > 1e-6 && loops.some((l) => !inset(l, d))) d *= 0.75
    return d > 1e-6 ? d : 0
  })
  const levels: [number, number][] = []
  const edge = (b: number, front: boolean): [number, number][] =>
    b ? Array.from({ length: steps + 1 }, (_, k) => { const a = (k / steps) * (Math.PI / 2); const z = thick / 2 - b * (1 - Math.sin(a)); return [b * (1 - Math.cos(a)), front ? z : -z] }) : [[0, front ? thick / 2 : -thick / 2]]
  levels.push(...edge(bev[1], false).reverse(), ...edge(bev[0], true))
  const mk = new Maker()
  const ids = levels.map(([d, z]) => loops.map((l) => inset(l, d)!.map((p) => mk.at(p[0], p[1], z))))
  loops.forEach((l, li) => {
    let run = 0
    for (let i = 0; i < l.length; i++) {
      const j = (i + 1) % l.length, step = Math.hypot(l[j][0] - l[i][0], l[j][1] - l[i][1])
      for (let k = 0; k + 1 < levels.length; k++) {
        const a = ids[k][li], b = ids[k + 1][li], z0 = levels[k][1] - levels[k][0], z1 = levels[k + 1][1] + levels[k + 1][0]
        mk.quad(a[i], a[j], b[j], b[i], [run, z0], [run + step, z0], [run + step, z1], [run, z1])
      }
      run += step
    }
  })
  const top = levels.length - 1
  const rings = (d: number): [number, number][][] => loops.map((l) => inset(l, d)!)
  const front = rings(levels[top][0]), back = rings(levels[0][0])
  mk.lid(front[0], front.slice(1), ids[top].flat())
  mk.lid(back[0], back.slice(1), ids[0].flat(), true)
  return mk.done()
}

const box = (w: number, h: number, d: number, o: { bevel?: number; round?: number; steps?: number } = {}): Part => plate(rect(w, h, o.round ?? 0), { thick: d, bevel: o.bevel, steps: o.steps })

type Ring = { r: number | ((rad: number) => number); z: number }

/** Rings about z joined into a solid; radii may change with the angle. */
function rings(list: Ring[], angles: number[], crease = DEFAULT_CREASE, loop = false): Part {
  const mk = new Maker(), n = angles.length
  const rad = (r: Ring, a: number): number => (typeof r.r === 'function' ? r.r(a) : r.r)
  const wide = Math.max(...list.map((r) => Math.max(...angles.map((a) => rad(r, a)))))
  let along = 0
  const v: number[] = []
  const rows = list.map((r, i) => {
    if (i) along += Math.hypot(rad(r, 0) - rad(list[i - 1], 0), r.z - list[i - 1].z)
    v.push(along)
    if (r.r === 0) { const c = mk.at(0, 0, r.z); return angles.map(() => c) }
    return angles.map((a) => mk.at(rad(r, a) * Math.cos(a), rad(r, a) * Math.sin(a), r.z))
  })
  for (let k = 0; k + 1 < list.length + (loop ? 1 : 0); k++) {
    const a = rows[k], b = rows[(k + 1) % rows.length], v0 = v[k], v1 = k + 1 < rows.length ? v[k + 1] : v0 + Math.hypot(rad(list[0], 0) - rad(list[k], 0), list[0].z - list[k].z)
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, u0 = angles[i] * wide, u1 = (j ? angles[j] : angles[0] + 2 * Math.PI) * wide
      mk.quad(a[i], a[j], b[j], b[i], [u0, v0], [u1, v0], [u1, v1], [u0, v1])
    }
  }
  return mk.done(crease)
}
const around = (seg: number): number[] => Array.from({ length: seg }, (_, i) => (i / seg) * 2 * Math.PI)

/**
 * A profile turned about z: points are [radius, z] or [radius, z, round].
 * Closed off to the axis at both ends; `loop: true` joins the last point to
 * the first instead (a ring, a tyre). `bevel` rounds every corner that names
 * no radius. from/to make a slice.
 */
function turn(profile: P2[], o: { seg?: number; bevel?: number; loop?: boolean; from?: number; to?: number } = {}): Part {
  const seg = Math.max(3, Math.round(o.seg ?? 96)), p = rounded(profile, !!o.loop, o.bevel ?? 0)
  for (const q of p) need(q[0] >= -1e-6, 'A turned profile\'s radius can\'t be below 0: points are [radius, z].')
  if (!o.loop) {
    if (p[0][0] > 1e-6) p.unshift([0, p[0][1]])
    if (p[p.length - 1][0] > 1e-6) p.push([0, p[p.length - 1][1]])
  }
  const span = (o.to ?? 360) - (o.from ?? 0)
  if (Math.abs(span) >= 360) return rings(p.map(([r, z]) => ({ r: r < 1e-6 ? 0 : r, z })), around(seg), DEFAULT_CREASE, o.loop)
  const mk = new Maker(), n = Math.max(1, Math.round((seg * Math.abs(span)) / 360)), wide = Math.max(...p.map((q) => q[0]))
  const loop = area2(p) > 0 ? p : [...p].reverse()
  const rows = Array.from({ length: n + 1 }, (_, i) => {
    const a = ((o.from ?? 0) + (span * i) / n) * RAD
    return loop.map(([r, z]) => mk.at(r * Math.cos(a), r * Math.sin(a), z))
  })
  let v = 0
  for (let k = 0; k < loop.length; k++) {
    const l = (k + 1) % loop.length, dv = Math.hypot(loop[l][0] - loop[k][0], loop[l][1] - loop[k][1])
    if (loop[k][0] > 1e-6 || loop[l][0] > 1e-6) for (let i = 0; i < n; i++) {
      const u = (j: number): number => ((span * RAD * j) / n) * wide
      mk.quad(rows[i][k], rows[i + 1][k], rows[i + 1][l], rows[i][l], [u(i), v], [u(i + 1), v], [u(i + 1), v + dv], [u(i), v + dv])
    }
    v += dv
  }
  mk.lid(loop, [], rows[0], false)
  mk.lid(loop, [], rows[n], true)
  const g = welded(mk)
  return g
}

/** Points in the same place become one, so the solid is closed (on the axis of a slice). */
function welded(mk: Maker): Part {
  const seen = new Map<string, number>(), to: number[] = [], pos: number[] = []
  for (let i = 0; i < mk.pos.length; i += 3) {
    const key = [0, 1, 2].map((k) => Math.round(mk.pos[i + k] * 1e5)).join()
    let id = seen.get(key)
    if (id === undefined) seen.set(key, (id = pos.push(mk.pos[i], mk.pos[i + 1], mk.pos[i + 2]) / 3 - 1))
    to.push(id)
  }
  const out = new Maker()
  out.pos = pos
  for (let t = 0; t < mk.tri.length; t += 3) out.face(to[mk.tri[t]], to[mk.tri[t + 1]], to[mk.tri[t + 2]], mk.uv.slice(t * 2, t * 2 + 2), mk.uv.slice(t * 2 + 2, t * 2 + 4), mk.uv.slice(t * 2 + 4, t * 2 + 6))
  return out.done()
}

const rod = (r: number, length: number, o: { bevel?: number; seg?: number } = {}): Part => {
  const b = Math.min(o.bevel ?? 0, r * 0.95, length * 0.49)
  return turn([[r, -length / 2, b], [r, length / 2, b]].flatMap((p, i) => (i ? [p, [0, length / 2]] : [[0, -length / 2], p])) as P2[], { seg: o.seg ?? 64 })
}
const tube = (r: number, inner: number, length: number, o: { bevel?: number; seg?: number } = {}): Part => {
  need(inner < r, 'tube needs an inner radius smaller than the outer: tube(r, inner, length).')
  const b = Math.min(o.bevel ?? 0, (r - inner) * 0.49, length * 0.49)
  return turn([[inner, -length / 2, b], [r, -length / 2, b], [r, length / 2, b], [inner, length / 2, b]], { seg: o.seg ?? 96, loop: true })
}
const ball = (r: number, o: { seg?: number } = {}): Part => {
  const n = Math.max(8, Math.round((o.seg ?? 64) / 2))
  return turn(Array.from({ length: n + 1 }, (_, i) => { const a = (i / n) * Math.PI; return [i % n ? r * Math.sin(a) : 0, -r * Math.cos(a)] }), { seg: o.seg ?? 64 })
}

/** Rings of points joined in order, each ring the same number of points. */
function loft(list: P3[][], o: { closed?: boolean; caps?: boolean; crease?: number } = {}): Part {
  need(Array.isArray(list) && list.length >= 2 && list[0].length >= 3 && list.every((r) => r.length === list[0].length), 'loft needs at least 2 rings with the same number of points each.')
  const mk = new Maker(), n = list[0].length
  const ids = list.map((r) => r.map((p) => mk.at(...p)))
  const gap = (a: P3, b: P3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  const us = [0], widest = list.reduce((a, b) => (len(a) >= len(b) ? a : b))
  function len(r: P3[]): number { return r.reduce((s, p, i) => s + gap(p, r[(i + 1) % n]), 0) }
  for (let i = 0; i < n; i++) us.push(us[i] + gap(widest[i], widest[(i + 1) % n]))
  let v = 0
  for (let k = 0; k + 1 < list.length + (o.closed ? 1 : 0); k++) {
    const l = (k + 1) % list.length, dv = list[k].reduce((s, p, i) => s + gap(p, list[l][i]), 0) / n
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      mk.quad(ids[k][i], ids[k][j], ids[l][j], ids[l][i], [us[i], v], [us[i + 1], v], [us[i + 1], v + dv], [us[i], v + dv])
    }
    v += dv
  }
  if (!o.closed && o.caps !== false) for (const end of [0, list.length - 1]) {
    // Flattened on the plane the end lies in.
    const r = list[end].map((p) => new Vector3(...p)), normal = new Vector3()
    for (let i = 0; i < n; i++) normal.add(r[i].clone().sub(r[0]).cross(r[(i + 1) % n].clone().sub(r[0])))
    if (normal.lengthSq() < 1e-18) continue
    normal.normalize()
    const x = r.map((p) => p.clone().sub(r[0])).reduce((a, b) => (a.lengthSq() > b.lengthSq() ? a : b)).projectOnPlane(normal).normalize(), y = normal.clone().cross(x)
    mk.lid(r.map((p) => [p.clone().sub(r[0]).dot(x), p.clone().sub(r[0]).dot(y)]), [], ids[end], end === 0)
  }
  return mk.done(o.crease)
}

interface SweepOptions { closed?: boolean; smooth?: boolean; steps?: number; seg?: number; twist?: number; scale?: (t: number) => number; up?: P3 }

/** A cross-section carried along a line in space: a radius, or an outline ([x, y] across the line, y toward `up`). */
function sweep(path: P3[], section: number | P2[], o: SweepOptions = {}): Part {
  need(Array.isArray(path) && path.length >= 2, 'sweep needs a path of at least 2 [x, y, z] points.')
  const pts = (o.smooth === false || path.length < 3 ? path : curve(path, o.steps ?? 8, o.closed)).map((p) => new Vector3(p[0], p[1], p[2] ?? 0))
  const shape = typeof section === 'number' ? (circle(section, o.seg ?? 16) as [number, number][]) : wound(rounded(section, true), true)
  const n = pts.length, tan = pts.map((_, i) => {
    const a = pts[o.closed ? (i + n - 1) % n : Math.max(0, i - 1)], b = pts[o.closed ? (i + 1) % n : Math.min(n - 1, i + 1)]
    return b.clone().sub(a).normalize()
  })
  // The frame is carried along without twisting; with `up` it always stands to it.
  let y = new Vector3(...(o.up ?? (Math.abs(tan[0].y) > 0.9 ? [0, 0, 1] : [0, 1, 0]))).projectOnPlane(tan[0])
  need(y.lengthSq() > 1e-12, 'sweep: up runs along the path.')
  y.normalize()
  const ys = [y]
  for (let i = 1; i < n; i++) {
    y = o.up ? new Vector3(...o.up).projectOnPlane(tan[i]) : y.clone().applyQuaternion(new Quaternion().setFromUnitVectors(tan[i - 1], tan[i])).projectOnPlane(tan[i])
    if (y.lengthSq() < 1e-12) y = ys[i - 1].clone().projectOnPlane(tan[i])
    ys.push(y.normalize())
  }
  let slip = 0
  if (o.closed && !o.up) {
    const end = ys[n - 1].clone().applyQuaternion(new Quaternion().setFromUnitVectors(tan[n - 1], tan[0]))
    slip = Math.atan2(end.clone().cross(ys[0]).dot(tan[0]), end.dot(ys[0]))
  }
  return loft(pts.map((p, i) => {
    const t = i / (o.closed ? n : n - 1), a = t * ((o.twist ?? 0) * RAD + slip), k = o.scale ? o.scale(t) : 1
    const u = ys[i].clone().applyAxisAngle(tan[i], a), x = u.clone().cross(tan[i])
    return shape.map(([sx, sy]) => { const q = p.clone().addScaledVector(x, sx * k).addScaledVector(u, sy * k); return [q.x, q.y, q.z] as P3 })
  }), { closed: o.closed })
}

interface SheetOptions { nu?: number; nv?: number; u?: [number, number]; v?: [number, number]; loopU?: boolean; loopV?: boolean; thick?: number }

/** A surface from a function: fn(u, v) gives [x, y, z]. `thick` gives it a back and edges. */
function sheet(fn: (u: number, v: number) => P3, o: SheetOptions = {}): Part {
  const nu = Math.max(1, Math.round(o.nu ?? 48)), nv = Math.max(1, Math.round(o.nv ?? 24)), [u0, u1] = o.u ?? [0, 1], [v0, v1] = o.v ?? [0, 1]
  const cu = o.loopU ? nu : nu + 1, cv = o.loopV ? nv : nv + 1
  const mk = new Maker()
  const P: Vector3[][] = Array.from({ length: cv }, (_, j) => Array.from({ length: cu }, (_, i) => {
    const p = fn(u0 + ((u1 - u0) * i) / nu, v0 + ((v1 - v0) * j) / nv)
    need(Array.isArray(p) && p.length === 3 && p.every(isNum), 'sheet\'s function must return [x, y, z].')
    return new Vector3(...p)
  }))
  const at = (i: number, j: number): Vector3 => P[j % cv][i % cu]
  // uv follows the lengths on the surface, averaged, so cloth isn't stretched much anywhere.
  const run = (count: number, other: number, step: (i: number, k: number) => number): number[] => {
    const out = [0]
    for (let i = 0; i < count; i++) out.push(out[i] + Array.from({ length: other }, (_, k) => step(i, k)).reduce((a, b) => a + b, 0) / other)
    return out
  }
  const us = run(nu, cv, (i, k) => at(i, k).distanceTo(at(i + 1, k))), vs = run(nv, cu, (j, k) => at(k, j).distanceTo(at(k, j + 1)))
  const layer = (offset: number): number[][] => P.map((row, j) => row.map((p, i) => {
    if (!offset) return mk.at(p.x, p.y, p.z)
    const a = o.loopU ? at(i + cu - 1, j) : at(Math.max(0, i - 1), j), b = o.loopU ? at(i + 1, j) : at(Math.min(cu - 1, i + 1), j)
    const c = o.loopV ? at(i, j + cv - 1) : at(i, Math.max(0, j - 1)), d = o.loopV ? at(i, j + 1) : at(i, Math.min(cv - 1, j + 1))
    const n = b.clone().sub(a).cross(d.clone().sub(c)).normalize()
    return mk.at(p.x + n.x * offset, p.y + n.y * offset, p.z + n.z * offset)
  }))
  const skin = (g: number[][], back: boolean): void => {
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const a = g[j][i], b = g[j][(i + 1) % cu], c = g[(j + 1) % cv][(i + 1) % cu], d = g[(j + 1) % cv][i]
      const ua = [us[i], vs[j]], ub = [us[i + 1], vs[j]], uc = [us[i + 1], vs[j + 1]], ud = [us[i], vs[j + 1]]
      if (back) mk.quad(a, d, c, b, ua, ud, uc, ub)
      else mk.quad(a, b, c, d, ua, ub, uc, ud)
    }
  }
  const t = o.thick ?? 0, front = layer(0)
  skin(front, false)
  if (!t) return mk.done(DEFAULT_CREASE, !!(o.loopU && o.loopV))
  const back = layer(-t)
  skin(back, true)
  const wall = (a: number, b: number, c: number, d: number, s: number, e: number): void => mk.quad(a, b, c, d, [s, 0], [e, 0], [e, t], [s, t])
  if (!o.loopV) for (let i = 0; i < nu; i++) {
    const k = (i + 1) % cu
    wall(back[0][i], back[0][k], front[0][k], front[0][i], us[i], us[i + 1])
    wall(front[nv][i], front[nv][k], back[nv][k], back[nv][i], us[i], us[i + 1])
  }
  if (!o.loopU) for (let j = 0; j < nv; j++) {
    const k = (j + 1) % cv
    wall(front[j][0], front[k][0], back[k][0], back[j][0], vs[j], vs[j + 1])
    wall(back[j][nu], back[k][nu], front[k][nu], front[j][nu], vs[j], vs[j + 1])
  }
  return mk.done()
}

/** A solid from a distance: fn(x, y, z) is below 0 inside. sd has shapes and ways to blend them. */
function form(fn: Distance, o: FormOptions): Part {
  need(typeof fn === 'function' && o && typeof o === 'object', 'form takes a distance and a box: form((x, y, z) => sd.ball(x, y, z, 10), { min: [-11, -11, -11], max: [11, 11, 11], cell: 1 }).')
  // A wide crease for when the exact shading is lost (cut, map, many copies): a fillet is a few cells round.
  return new Part({ ...formMesh(fn, o), crease: 50 })
}

/** Any mesh: points, and faces as lists of point numbers, counter-clockwise from outside. */
function mesh(points: P3[], faces: number[][], o: { colors?: Paint[]; uv?: [number, number][] } = {}): Part {
  const mk = new Maker()
  for (const p of points) mk.at(...p)
  for (const f of faces) {
    need(f.length >= 3 && f.every((i) => points[i]), 'mesh: a face names a point that isn\'t there.')
    // The face's own flat layout: the two axes it faces least.
    const a = new Vector3(...points[f[0]]), n = new Vector3(...points[f[1]]).sub(a).cross(new Vector3(...points[f[2]]).sub(a)), k = [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)]
    const [x, y] = k[2] >= k[0] && k[2] >= k[1] ? [0, 1] : k[0] > k[1] ? [2, 1] : [0, 2]
    const uv = (i: number): number[] => o.uv?.[i] ?? [points[i][x], points[i][y]]
    for (let i = 1; i + 1 < f.length; i++) mk.face(f[0], f[i], f[i + 1], uv(f[0]), uv(f[i]), uv(f[i + 1]))
  }
  const made = mk.done(DEFAULT_CREASE, false)
  if (!o.colors) return made
  need(o.colors.length === points.length, 'mesh: colors needs one colour for every point.')
  const col = new Float32Array(points.length * 3)
  o.colors.forEach((c, i) => { const q = ink(c); col[i * 3] = q.r; col[i * 3 + 1] = q.g; col[i * 3 + 2] = q.b })
  return new Part({ ...made.geo, col })
}

// ── Hardware ───────────────────────────────────────────────────────────────

const flats = (af: number, sides = 6) => (a: number): number => { const s = (2 * Math.PI) / sides, t = ((a % s) + s) % s; return af / 2 / Math.cos(t - s / 2) }

type Drive = 'hex' | 'torx' | 'slot' | 'none'
interface BoltOptions { d?: number; length?: number; head?: 'cap' | 'button' | 'hex' | 'flat' | 'flange'; drive?: Drive; thread?: boolean; seg?: number }

/** A bolt: its head stands on z = 0 toward the viewer, its shaft goes back. Sizes follow the shaft's diameter d. */
function bolt(o: BoltOptions = {}): Part {
  const d = o.d ?? 6, length = o.length ?? d * 2, head = o.head ?? 'cap', drive = o.drive ?? (head === 'hex' || head === 'flange' ? 'none' : 'hex')
  need(['cap', 'button', 'hex', 'flat', 'flange'].includes(head), `bolt heads are cap, button, hex, flat and flange, not "${head}".`)
  const s = d / 2, c = d * 0.07
  const seg = Math.max(24, Math.round((o.seg ?? 48) / 12) * 12)
  const angles = around(seg)
  const list: Ring[] = [{ r: 0, z: -length }, { r: s - c, z: -length }, { r: s, z: -length + c }, { r: s, z: 0 }]
  let top: number, topR: number
  if (head === 'cap') {
    top = d; topR = d * 0.75 - c
    list.push({ r: d * 0.75 - c * 0.6, z: 0 }, { r: d * 0.75, z: c * 0.6 }, { r: d * 0.75, z: top - c }, { r: d * 0.75 - c * 0.3, z: top - c * 0.3 }, { r: topR, z: top })
  } else if (head === 'button') {
    top = d * 0.55; topR = d * 0.5
    list.push({ r: d * 0.92, z: 0 }, { r: d * 0.95, z: c * 0.5 }, { r: d * 0.95, z: d * 0.1 })
    for (let i = 1; i <= 6; i++) { const a = (i / 6) * 58 * RAD; list.push({ r: topR + (d * 0.45 * (Math.cos(a) - Math.cos(58 * RAD))) / (1 - Math.cos(58 * RAD)), z: d * 0.1 + (d * 0.45 * Math.sin(a)) / Math.sin(58 * RAD) }) }
  } else if (head === 'flat') {
    top = d * 0.5; topR = d
    list.push({ r: d * 0.97, z: top - d * 0.06 }, { r: d, z: top - d * 0.03 }, { r: topR, z: top })
  } else {
    const af = d * 1.65, hex = flats(af), base = head === 'flange' ? d * 0.18 : 0
    top = d * 0.68 + base; topR = af / 2 * 0.95
    if (head === 'flange') list.push({ r: d * 1.1, z: 0 }, { r: d * 1.12, z: base * 0.35 }, { r: d * 0.97, z: base })
    // The corners of a hex head are turned off to a cone.
    list.push({ r: (a) => Math.min(hex(a), af * 0.565), z: base }, { r: hex, z: base + d * 0.05 })
    for (let i = 0; i <= 3; i++) { const cone = af * 0.578 - (af * 0.578 - topR) * (i / 3); list.push({ r: (a) => Math.min(hex(a), cone), z: top - d * 0.09 * (1 - i / 3) }) }
  }
  if (drive !== 'none') {
    const R = Math.min(topR * 0.72, d * 0.48), deep = Math.min(top * 0.62, d * 0.5)
    const hole: (a: number) => number = drive === 'hex' ? flats(R * 1.72) : drive === 'torx' ? (a) => R * (0.87 + 0.13 * Math.cos(6 * a)) : (a) => Math.min((R * 0.2) / Math.max(1e-6, Math.abs(Math.sin(a))), (R * 1.15) / Math.max(1e-6, Math.abs(Math.cos(a))))
    if (drive === 'slot') { const k = Math.atan2(0.2, 1.15); angles.push(k, Math.PI - k, Math.PI + k, 2 * Math.PI - k); angles.sort((a, b) => a - b) }
    list.push({ r: (a) => hole(a) + c * 0.5, z: top }, { r: hole, z: top - c * 0.5 }, { r: hole, z: top - deep }, { r: 0, z: top - deep * 1.08 })
  } else list.push({ r: 0, z: top })
  const body = rings(list, [...new Set(angles)], 30)
  return o.thread ? merge(body, thread(s * 1.02, length * 0.75, { pitch: d * 0.17 }).move(0, 0, -length * 0.625 + c)) : body
}
const nut = (o: { d?: number; thick?: number } = {}): Part => {
  const d = o.d ?? 6
  return plate(polygon((d * 1.65) / 2 / Math.cos(30 * RAD), 6, d * 0.06), { thick: o.thick ?? d * 0.8, holes: [circle(d / 2, 36)], bevel: d * 0.07 })
}
const washer = (o: { d?: number; r?: number; thick?: number } = {}): Part => { const d = o.d ?? 6, t = o.thick ?? d * 0.16; return tube(o.r ?? d * 1.05, d * 0.53, t, { bevel: t * 0.25, seg: 48 }) }
const rivet = (o: { d?: number; high?: number } = {}): Part => {
  const r = (o.d ?? 6) / 2, h = o.high ?? r * 0.6
  return turn([[0, -h * 0.3], [r, -h * 0.3], ...Array.from({ length: 9 }, (_, i): P2 => { const a = (i / 8) * (Math.PI / 2); return [i === 8 ? 0 : r * Math.cos(a), h * Math.sin(a)] })], { seg: 32 })
}

const tri = (x: number): number => Math.abs(2 * (x - Math.floor(x)) - 1)
/** A grip: a rod along z covered in small pyramids, or straight ridges. */
function knurl(r: number, length: number, o: { count?: number; depth?: number; straight?: boolean } = {}): Part {
  const count = Math.round(o.count ?? 48), pitch = (2 * Math.PI * r) / count, depth = o.depth ?? pitch * 0.32, rows = o.straight ? 1 : Math.max(2, Math.round((length / pitch) * 4))
  const at = (a: number, z: number): number => { const t = (a / (2 * Math.PI)) * count; return r - depth * (o.straight ? tri(t) : Math.max(tri(t + z / pitch), tri(t - z / pitch))) }
  const list: Ring[] = [{ r: 0, z: -length / 2 }, { r: r - depth, z: -length / 2 }]
  for (let i = 0; i <= rows; i++) { const z = -length / 2 + (length * i) / rows; list.push({ r: (a) => at(a, z), z: z + (i === 0 ? depth * 0.6 : i === rows ? -depth * 0.6 : 0) }) }
  list.push({ r: r - depth, z: length / 2 }, { r: 0, z: length / 2 })
  return rings(list, around(count * 4), 20)
}
/** A screw thread on a rod along z. */
function thread(r: number, length: number, o: { pitch?: number; depth?: number; seg?: number } = {}): Part {
  const pitch = o.pitch ?? r * 0.35, depth = o.depth ?? pitch * 0.55, rows = Math.max(4, Math.round((length / pitch) * 6))
  const list: Ring[] = [{ r: 0, z: -length / 2 }, { r: r - depth, z: -length / 2 }]
  for (let i = 1; i < rows; i++) { const z = -length / 2 + (length * i) / rows; list.push({ r: (a) => r - depth * tri(z / pitch - a / (2 * Math.PI)), z }) }
  list.push({ r: r - depth, z: length / 2 }, { r: 0, z: length / 2 })
  return rings(list, around(o.seg ?? 48), 30)
}
const spring = (r: number, wire: number, length: number, turns = 8): Part =>
  sweep(Array.from({ length: Math.round(turns * 28) + 1 }, (_, i, l = Math.round(turns * 28)) => polar(r, (i / l) * turns * 360, -length / 2 + (length * i) / l)), wire, { smooth: false, seg: 12 })
function gear(teeth: number, o: { r?: number; thick?: number; hole?: number; depth?: number; bevel?: number } = {}): Part {
  const r = o.r ?? 20, depth = o.depth ?? (r * 4) / teeth, thick = o.thick ?? r * 0.25, step = 360 / teeth
  const pts: P2[] = []
  for (let i = 0; i < teeth; i++) for (const [k, q] of [[-0.27, r - depth], [-0.13, r], [0.13, r], [0.27, r - depth]]) { const p = polar(q, (i + k) * step); pts.push([p[0], p[1], depth * 0.08]) }
  return plate(pts, { thick, holes: o.hole ? [circle(o.hole)] : [], bevel: o.bevel ?? thick * 0.05 })
}

// ── Letters ────────────────────────────────────────────────────────────────

interface TextOptions { size?: number; depth?: number; font?: string; spacing?: number; align?: 'left' | 'center' | 'right'; bevel?: number; circle?: { r: number; at?: number; flip?: boolean } }

function glyphLoops(path: (string | number)[][]): [number, number][][] {
  const loops: [number, number][][] = []
  let now: [number, number][] = [], x = 0, y = 0
  const to = (px: number, py: number): void => { now.push([px, -py]); x = px; y = py }
  for (const [c, ...n] of path as [string, ...number[]][]) {
    if (c === 'M') { if (now.length) loops.push(now); now = []; to(n[0], n[1]) }
    else if (c === 'L') to(n[0], n[1])
    else if (c === 'Q') { const [x0, y0] = [x, y]; for (let i = 1; i <= 6; i++) { const t = i / 6, s = 1 - t; to(s * s * x0 + 2 * s * t * n[0] + t * t * n[2], s * s * y0 + 2 * s * t * n[1] + t * t * n[3]) } }
    else if (c === 'C') { const [x0, y0] = [x, y]; for (let i = 1; i <= 8; i++) { const t = i / 8, s = 1 - t; to(s ** 3 * x0 + 3 * s * s * t * n[0] + 3 * s * t * t * n[2] + t ** 3 * n[4], s ** 3 * y0 + 3 * s * s * t * n[1] + 3 * s * t * t * n[3] + t ** 3 * n[5]) } }
  }
  if (now.length) loops.push(now)
  return loops.map((l) => rounded(l, true)).filter((l) => l.length >= 3 && Math.abs(area2(l)) > 1e-3)
}

const inside = (p: [number, number], l: [number, number][]): boolean => {
  let odd = false
  for (let i = 0, j = l.length - 1; i < l.length; j = i++) if (l[i][1] > p[1] !== l[j][1] > p[1] && p[0] < ((l[j][0] - l[i][0]) * (p[1] - l[i][1])) / (l[j][1] - l[i][1]) + l[i][0]) odd = !odd
  return odd
}

function letters(fonts: Record<string, KitFont>) {
  const shapes = new Map<string, { outer: [number, number][]; holes: [number, number][][] }[]>()
  const glyph = (name: string, f: KitFont, ch: string): { outer: [number, number][]; holes: [number, number][][] }[] => {
    const key = `${name}|${ch}`
    if (!shapes.has(key)) {
      const loops = glyphLoops(f.glyphs[ch].path).sort((a, b) => Math.abs(area2(b)) - Math.abs(area2(a)))
      const out: { outer: [number, number][]; holes: [number, number][][]; up: boolean }[] = []
      for (const l of loops) {
        const up = area2(l) > 0, home = [...out].reverse().find((o) => o.up !== up && inside(l[0], o.outer) && !o.holes.some((h) => inside(l[0], h)))
        if (home) home.holes.push(l)
        else out.push({ outer: l, holes: [], up })
      }
      shapes.set(key, out)
    }
    return shapes.get(key)!
  }
  /** Lettering that stands on z = 0, `depth` thick, centred on the origin: raised print, or a tool to cut with. `circle` lays it round z. */
  return function text(what: string | number, o: TextOptions = {}): Part {
    const name = o.font ?? 'default', f = fonts[name]
    need(f, `There is no font "${name}". Name it in the tool's fonts; there are: ${Object.keys(fonts).join(', ')}.`)
    const size = o.size ?? 10, k = size / f.cap, depth = o.depth ?? size * 0.05, chars = [...String(what)]
    need(chars.some((c) => c.trim()), 'text needs some letters.')
    const xs: number[] = []
    let x = 0
    chars.forEach((c, i) => {
      need(f.glyphs[c], `The font has no "${c}".`)
      xs.push(x)
      x += f.glyphs[c].advance * k + (o.spacing ?? 0) * size + (i + 1 < chars.length ? (f.kern[c + chars[i + 1]] ?? 0) * k : 0)
    })
    x -= (o.spacing ?? 0) * size
    const from = o.align === 'left' ? 0 : o.align === 'right' ? -x : -x / 2
    const out: Part[] = []
    chars.forEach((c, i) => {
      for (const s of glyph(name, f, c)) {
        const wide = f.glyphs[c].advance * k, middle = from + xs[i] + wide / 2
        const put = (p: [number, number]): P2 => [p[0] * k - wide / 2, p[1] * k - size / 2]
        const part = plate(s.outer.map(put), { thick: depth, holes: s.holes.map((h) => h.map(put)), bevel: o.bevel ? [o.bevel, 0] : 0, steps: 2 }).move(0, 0, depth / 2)
        if (!o.circle) out.push(part.move(middle))
        else {
          const { r, at = 90, flip: under } = o.circle
          const a = at + (under ? 1 : -1) * (middle / r / RAD)
          out.push(under ? part.move(0, -r).rotate(0, 0, a + 90) : part.move(0, r).rotate(0, 0, a - 90))
        }
      }
    })
    return merge(out)
  }
}

// ── Copies ─────────────────────────────────────────────────────────────────

/** `n` copies round z. The part given is the first; `r` moves it out along x to begin with. */
function ring(part: Many, n: number, o: { r?: number; start?: number; spread?: number } = {}): Parts {
  need(n >= 1, 'ring needs a number of copies: ring(part, n).')
  const spread = o.spread ?? 360, step = Math.abs(spread) >= 360 ? spread / n : n > 1 ? spread / (n - 1) : 0
  return new Parts(Array.from({ length: Math.round(n) }, (_, i) => flat(part).map((p) => p.move(o.r ?? 0).rotate(0, 0, (o.start ?? 0) + i * step))).flat())
}
/** `n` copies in a line, `step` apart, centred. */
function row(part: Many, n: number, step: P3): Parts {
  need(Array.isArray(step), 'row takes the step between copies: row(part, n, [x, y, z]).')
  return new Parts(Array.from({ length: Math.round(n) }, (_, i) => flat(part).map((p) => p.move(...(step.map((s) => s * (i - (n - 1) / 2)) as P3)))).flat())
}

// ── Running a script ───────────────────────────────────────────────────────

export interface KitJob {
  sizes?: Record<string, number>
  seed?: number
  fonts?: Record<string, KitFont>
  /** Most triangles in all. */
  limit?: number
}

/** Past this many copies one add() makes one object. */
const MOST_COPIES = 24

/** Everything a script can call. `finish` gives what it built. */
export function makeKit(job: KitJob = {}): { kit: Record<string, unknown>; finish: () => Built } {
  let state = ((job.seed ?? 1) * 2654435761 + 12345) >>> 0
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  let framed: { min: P3; max: P3 } | null = null
  const added: { name: string; look: unknown; parts: Part[] }[] = [], sizes: SizeDef[] = [], notes: string[] = []
  const kit = {
    // Outlines
    rect, circle, polygon, slot, arc, curve, polar,
    // Shapes
    plate, box, rod, tube, ball, turn, sweep, loft, sheet, mesh, text: letters(job.fonts ?? {}),
    // Hardware
    bolt, nut, washer, rivet, knurl, thread, spring, gear,
    // Putting together
    ring, row, group, merge, cut, join, common,
    // Blended solids
    form, sd,
    /** A number the user can change later with a slider. */
    size(name: string, value: number, o: { min?: number; max?: number; step?: number } = {}): number {
      need(typeof name === 'string' && isNum(value), 'size takes a name and a number: size("spokes", 10).')
      const whole = Number.isInteger(value) && (o.step === undefined || Number.isInteger(o.step))
      const def = { name, min: o.min ?? (whole ? Math.min(1, value) : value * 0.4), max: o.max ?? (value ? value * 2 : 1), step: o.step ?? (whole ? 1 : +(Math.abs(value || 1) / 100).toPrecision(1)) }
      const given = job.sizes?.[name]
      const v = isNum(given) ? Math.min(def.max, Math.max(def.min, given)) : value
      if (!sizes.some((s) => s.name === name)) sizes.push({ ...def, value: v })
      return v
    },
    /** Random, but the same for the same seed. */
    rand: (a = 1, b?: number): number => (b === undefined ? random() * a : a + random() * (b - a)),
    pick: <T>(list: T[]): T => list[Math.floor(random() * list.length)],
    chance: (p = 0.5): boolean => random() < p,
    /** The box the script works in, whatever its parts fill: scripts that name the same box line up when built at the same place and size. */
    frame(min: P3, max: P3): void {
      need([min, max].every((p) => Array.isArray(p) && p.length === 3 && p.every(isNum)) && min.every((v, i) => v < max[i]), 'frame takes two corners: frame([x, y, z], [x, y, z]), the lower one first.')
      framed = { min: [...min], max: [...max] }
    },
    log: (...what: unknown[]): void => { if (notes.length < 40) notes.push(what.map((w) => (typeof w === 'string' ? w : JSON.stringify(w))).join(' ').slice(0, 300)) },
    /** Puts a part, or copies of one, into the picture. */
    add(part: Many, name: string, look?: unknown): void {
      need(typeof name === 'string' && name.trim(), 'add needs a name: add(part, "Hub", "titanium").')
      const parts = flat(part)
      need(parts.length, `"${name}" has no parts in it.`)
      added.push({ name: name.trim().slice(0, 80), look, parts })
    }
  }
  const finish = (): Built => {
    need(added.length, 'The script added nothing: finish with add(part, "Name", "material").')
    const limit = job.limit ?? 3_000_000
    const out: Built = { objects: [], meshes: [], sizes, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], triangles: 0, notes, loose: [] }
    const known = new Map<Geo, { mesh: number; centre: Vector3; size: Vector3 }>()
    const boxes: { name: string; lo: Vector3; hi: Vector3 }[] = []
    const store = (g: Geo): { mesh: number; centre: Vector3; size: Vector3 } => {
      const hit = known.get(g)
      if (hit) return hit
      const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity), v = new Vector3()
      for (let i = 0; i < g.pos.length; i += 3) { v.fromArray(g.pos, i); lo.min(v); hi.max(v) }
      const centre = lo.clone().add(hi).multiplyScalar(0.5), size = hi.clone().sub(lo).max(new Vector3(1e-6, 1e-6, 1e-6))
      const cloth = Math.max(size.x, size.y, size.z)
      const nrm = g.nrm ?? creasedNormals(g, g.crease)
      // Corners that agree on place, normal and uv are one vertex.
      const seen = new Map<string, number>(), P: number[] = [], N: number[] = [], U: number[] = [], C: number[] = [], I = new Uint32Array(g.tri.length)
      for (let c = 0; c < g.tri.length; c++) {
        const i = g.tri[c], key = `${i}|${Math.round(nrm[c * 3] * 500)}|${Math.round(nrm[c * 3 + 1] * 500)}|${Math.round(nrm[c * 3 + 2] * 500)}|${g.uv[c * 2].toFixed(4)}|${g.uv[c * 2 + 1].toFixed(4)}`
        let id = seen.get(key)
        if (id === undefined) {
          id = P.push((g.pos[i * 3] - centre.x) / size.x, (g.pos[i * 3 + 1] - centre.y) / size.y, (g.pos[i * 3 + 2] - centre.z) / size.z) / 3 - 1
          // The unit box squashes the shape: normals go the other way, so that scaling back sets them right.
          const n = new Vector3(nrm[c * 3] * size.x, nrm[c * 3 + 1] * size.y, nrm[c * 3 + 2] * size.z).normalize()
          N.push(n.x, n.y, n.z)
          U.push(g.uv[c * 2] / cloth, g.uv[c * 2 + 1] / cloth)
          if (g.col) C.push(g.col[i * 3], g.col[i * 3 + 1], g.col[i * 3 + 2])
          seen.set(key, id)
        }
        I[c] = id
      }
      out.meshes.push({ positions: new Float32Array(P), normals: new Float32Array(N), uvs: new Float32Array(U), indices: I, ...(g.col ? { colors: new Float32Array(C) } : {}), cloth })
      const made = { mesh: out.meshes.length - 1, centre, size }
      known.set(g, made)
      return made
    }
    for (const a of added) {
      out.triangles += a.parts.reduce((s, p) => s + p.geo.tri.length / 3, 0)
      need(out.triangles <= limit, `That is more than ${limit.toLocaleString('en')} triangles (${a.name} went over). Use fewer segments or copies.`)
      const parts = a.parts.length > MOST_COPIES ? [merge(a.parts)] : a.parts
      parts.forEach((p, i) => {
        const at = new Vector3(), q = new Quaternion(), k = new Vector3()
        p.m.decompose(at, q, k)
        // Copies share their mesh while they are only moved, turned and scaled evenly.
        const even = p.m.determinant() > 0 && Math.max(k.x, k.y, k.z) - Math.min(k.x, k.y, k.z) < 1e-5 * k.x
        const use = even ? p : new Part(p.baked())
        if (!even) { at.set(0, 0, 0); q.identity(); k.set(1, 1, 1) }
        const g = store(use.geo), centre = g.centre.clone().applyMatrix4(use.m), e = new Euler().setFromQuaternion(q), s = g.size.clone().multiplyScalar(k.x)
        out.objects.push({
          name: parts.length > 1 ? `${a.name} ${i + 1}` : a.name, ...(parts.length > 1 ? { group: a.name } : {}), look: a.look, mesh: g.mesh,
          position: [centre.x, centre.y, centre.z], rotation: [e.x, e.y, e.z], size: [s.x, s.y, s.z]
        })
        const b = p.bounds(), lo = new Vector3(...b.min), hi = new Vector3(...b.max)
        boxes.push({ name: a.name, lo, hi })
        out.min = [Math.min(out.min[0], lo.x), Math.min(out.min[1], lo.y), Math.min(out.min[2], lo.z)]
        out.max = [Math.max(out.max[0], hi.x), Math.max(out.max[1], hi.y), Math.max(out.max[2], hi.z)]
      })
    }
    // Parts in the air: everything should touch the biggest cluster, by its box.
    const slack = 0.002 * Math.max(out.max[0] - out.min[0], out.max[1] - out.min[1], out.max[2] - out.min[2])
    const team = boxes.map((_, i) => i)
    const lead = (i: number): number => { while (team[i] !== i) i = team[i] = team[team[i]]; return i }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      if ((['x', 'y', 'z'] as const).every((k) => a.lo[k] <= b.hi[k] + slack && b.lo[k] <= a.hi[k] + slack)) team[lead(i)] = lead(j)
    }
    const count = new Map<number, number>()
    boxes.forEach((_, i) => count.set(lead(i), (count.get(lead(i)) ?? 0) + 1))
    const main = [...count].sort((a, b) => b[1] - a[1])[0][0]
    if (framed) { out.min = framed.min; out.max = framed.max }
    out.loose = [...new Set(boxes.filter((_, i) => lead(i) !== main).map((b) => b.name))]
    return out
  }
  return { kit, finish }
}

/** The names a script can use, for the worker to hand it. */
export const KIT_NAMES = Object.keys(makeKit().kit)
