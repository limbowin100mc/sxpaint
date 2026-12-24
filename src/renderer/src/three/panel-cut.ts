// Cuts a panel (a door, a hood, a lid) out of a body. An outline, seen from one
// side, is laid on the surface facing it. The body is trimmed back on one side
// of that line and the panel on the other, so an even gap stays between them,
// measured along the surface however it slopes. Both edges are rounded over and
// turned in, the panel gets real thickness and an inner side.
//
// The surface near the line is cut finer first, and every face keeps the
// shading normals of the surface it came from, so reflections run across the
// gap as if it had never been cut.
//
// Everything here is in the body's own pixels, y up.

import { Vector3 } from 'three'
import { joinPoly, offsetNormals, thicken, weldPoints } from './loft'
import { cleanFaces, creaseKey, creasesFrom, faceNormals, faceStarts, polyEdges, renderArrays, triangulate, vertexCount, vertexNormals, type PolyMesh } from './poly'

export interface PanelCut {
  /** The closed line, in order. Only its place seen along `dir` counts. */
  outline: Vector3[]
  /** Toward the side it is seen from. */
  dir: Vector3
  /** Pixels between the panel and the body. */
  gap: number
  /** Radius both edges are rounded over with. */
  edge: number
  /** The panel's thickness. */
  thickness: number
  /** How far the body turns in around the opening. */
  lip: number
  /** The body's own thickness, when it is a sheet that should get an inner side. */
  body?: number
  /** Depth of a closed bay behind the opening. */
  bay?: number
  /** Longest edge near the line, pixels. */
  cell: number
}

/** What a face of the panel is part of. */
export const PART = { outer: 0, rim: 1, inner: 2 } as const

export interface PanelResult {
  panel: PolyMesh
  /** PART per face of the panel. */
  parts: Uint8Array
  body: PolyMesh
  /** The body before it got its inner side, when it is a sheet: the next cut goes into this. */
  shell?: Shell
  bay: PolyMesh | null
  /** The panel's outer edge at the gap, for placing a hinge. */
  rim: Vector3[]
  notes: string[]
}

/** A sheet with openings cut in it, that hasn't got its inner side yet. */
export interface Shell {
  skin: PolyMesh
  /** The rounded edges and walls round its openings. */
  walls: PolyMesh[]
  /** Where the wall under a point of an opening's edge ends (the point's key): the inner side joins there. */
  ends: Map<string, Vector3>
}

export class PanelError extends Error {}

const at = (x: number, y: number, z: number): string => `${Math.fround(x)},${Math.fround(y)},${Math.fround(z)}`

type V2 = [number, number]

/** Signed distance to a closed line in the plane (inside is negative) and the direction it grows in. */
export class Outline {
  readonly pts: V2[]
  readonly min: V2 = [Infinity, Infinity]
  readonly max: V2 = [-Infinity, -Infinity]
  constructor(pts: V2[]) {
    this.pts = pts.filter((p, i) => {
      const q = pts[(i + 1) % pts.length]
      return Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-6
    })
    for (const p of this.pts) for (const k of [0, 1] as const) {
      this.min[k] = Math.min(this.min[k], p[k])
      this.max[k] = Math.max(this.max[k], p[k])
    }
  }
  length(): number {
    return this.pts.reduce((s, p, i) => {
      const q = this.pts[(i + 1) % this.pts.length]
      return s + Math.hypot(p[0] - q[0], p[1] - q[1])
    }, 0)
  }
  at(x: number, y: number): { d: number; gx: number; gy: number } {
    let best = Infinity, bx = 0, by = 0, nx = 0, ny = 0, inside = false
    const p = this.pts, n = p.length
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = p[j][0], ay = p[j][1], ex = p[i][0] - ax, ey = p[i][1] - ay
      if (p[i][1] > y !== ay > y && x < (ex * (y - ay)) / ey + ax) inside = !inside
      const t = Math.max(0, Math.min(1, ((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey)))
      const qx = ax + ex * t, qy = ay + ey * t
      const d = (x - qx) ** 2 + (y - qy) ** 2
      if (d < best) {
        best = d
        bx = qx
        by = qy
        const l = Math.hypot(ex, ey)
        nx = ey / l
        ny = -ex / l
      }
    }
    const d = Math.sqrt(best)
    const s = inside ? -1 : 1
    if (d > 1e-7) return { d: d * s, gx: ((x - bx) / d) * s, gy: ((y - by) / d) * s }
    // On the line itself: square to it, away from the inside.
    const turn = this.contains(x + nx * 1e-3, y + ny * 1e-3) ? -1 : 1
    return { d: 0, gx: nx * turn, gy: ny * turn }
  }
  contains(x: number, y: number): boolean {
    let inside = false
    const p = this.pts
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) if (p[i][1] > y !== p[j][1] > y && x < ((p[i][0] - p[j][0]) * (y - p[j][1])) / (p[i][1] - p[j][1]) + p[j][0]) inside = !inside
    return inside
  }
}

/** Faces with a shading normal per corner, gathered as they are made. */
class Builder {
  pos: number[] = []
  counts: number[] = []
  verts: number[] = []
  nrm: number[] = []
  parts: number[] = []
  add(p: Vector3): number {
    this.pos.push(p.x, p.y, p.z)
    return this.pos.length / 3 - 1
  }
  face(ring: number[], normals: Vector3[], part = 0): void {
    // Corners that fell together: a wall next to an edge that isn't rounded.
    const keep = ring.map((_, i) => i).filter((i) => ring[i] !== ring[(i + 1) % ring.length])
    if (keep.length < 3) return
    this.counts.push(keep.length)
    this.parts.push(part)
    for (const i of keep) {
      this.verts.push(ring[i])
      this.nrm.push(normals[i].x, normals[i].y, normals[i].z)
    }
  }
  mesh(smooth: number, crease?: PolyMesh['crease']): PolyMesh {
    return cleanFaces({
      pos: Float32Array.from(this.pos), counts: Uint32Array.from(this.counts), verts: Uint32Array.from(this.verts), nrm: Float32Array.from(this.nrm), smooth,
      ...(crease ? { crease } : {})
    })
  }
}

const pairKey = (a: number, b: number): number => (a < b ? a * 67108864 + b : b * 67108864 + a)

/** Cuts a panel out of `m`, or, when the body is a sheet cut before, out of `prior`. */
export function cutPanel(m: PolyMesh, o: PanelCut, prior?: Shell): PanelResult {
  if (prior) m = prior.skin
  const notes: string[] = []
  const dir = o.dir.clone().normalize()
  const ax = (Math.abs(dir.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, -1)).cross(dir).normalize()
  const ay = dir.clone().cross(ax)
  const line = new Outline(o.outline.map((p): V2 => [p.dot(ax), p.dot(ay)]))
  if (line.pts.length < 3) throw new PanelError('The outline needs at least 3 different points, seen from the side it cuts from.')
  const half = o.gap / 2, level = half + o.edge
  const span = Math.min(line.max[0] - line.min[0], line.max[1] - line.min[1])
  if (span <= level * 2.5) throw new PanelError(`The outline is only ${Math.round(span * 10) / 10} px across: too small for a ${o.gap} px gap with ${o.edge} px edges.`)

  // ── Points: where they are (shared), and how they shade (split at sharp edges) ──
  const drawn = renderArrays(m)
  const P: number[] = Array.from(m.pos)
  const N: number[] = Array.from(vertexNormals(m))
  const src: number[] = Array.from(drawn.source)
  const S: number[] = Array.from(drawn.normals)
  for (let i = 0; i < N.length; i += 3) {
    const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1
    N[i] /= l
    N[i + 1] /= l
    N[i + 2] /= l
  }
  /** Distance to the line along the surface, not as seen: a sloping face is longer than it looks. */
  const measure = (x: number, y: number, z: number, nx: number, ny: number, nz: number): { f: number; tx: number; ty: number; tz: number } => {
    const a = x * ax.x + y * ax.y + z * ax.z, b = x * ay.x + y * ay.y + z * ay.z
    const d = line.at(a, b)
    const gx = d.gx * ax.x + d.gy * ay.x, gy = d.gx * ax.y + d.gy * ay.y, gz = d.gx * ax.z + d.gy * ay.z
    const k = gx * nx + gy * ny + gz * nz
    const tx = gx - k * nx, ty = gy - k * ny, tz = gz - k * nz
    const l = Math.max(0.25, Math.hypot(tx, ty, tz))
    return { f: d.d / l, tx: tx / l, ty: ty / l, tz: tz / l }
  }
  const fOf: (number | undefined)[] = []
  const f = (v: number): number => (fOf[v] ??= measure(P[v * 3], P[v * 3 + 1], P[v * 3 + 2], N[v * 3], N[v * 3 + 1], N[v * 3 + 2]).f)

  // ── The side of the body the outline lies on ──
  const starts = faceStarts(m), fn = faceNormals(m, starts)
  const tris = triangulate(m, starts)
  const nf = m.counts.length
  const flat = (v: number): V2 => [P[v * 3] * ax.x + P[v * 3 + 1] * ax.y + P[v * 3 + 2] * ax.z, P[v * 3] * ay.x + P[v * 3 + 1] * ay.y + P[v * 3 + 2] * ay.z]
  const toward = (v: number): number => P[v * 3] * dir.x + P[v * 3 + 1] * dir.y + P[v * 3 + 2] * dir.z
  const reach = new Float32Array(nf).fill(Infinity)
  const size = new Float32Array(nf)
  for (let i = 0; i < nf; i++) {
    const l = Math.hypot(fn[i * 3], fn[i * 3 + 1], fn[i * 3 + 2])
    if (!l || (fn[i * 3] * dir.x + fn[i * 3 + 1] * dir.y + fn[i * 3 + 2] * dir.z) / l < 0.08) continue
    let x = 0, y = 0
    const n = m.counts[i]
    const ring: V2[] = []
    for (let c = starts[i]; c < starts[i + 1]; c++) ring.push(flat(m.verts[c]))
    for (const p of ring) {
      x += p[0] / n
      y += p[1] / n
    }
    for (const p of ring) size[i] = Math.max(size[i], Math.hypot(p[0] - x, p[1] - y))
    if (x < line.min[0] - size[i] - level * 4 || x > line.max[0] + size[i] + level * 4 || y < line.min[1] - size[i] - level * 4 || y > line.max[1] + size[i] + level * 4) continue
    reach[i] = line.at(x, y).d
  }
  const margin = level * 4 + 1e-3
  const near = (i: number): boolean => reach[i] < size[i] + margin
  const front = new Set<number>()
  const steps = 14
  // The triangles worth testing, laid flat: three points and how far each is toward the eye.
  const laid: { g: number; q: Float64Array; x0: number; x1: number; y0: number; y1: number }[] = []
  for (let t = 0; t < tris.face.length; t++) {
    const g = tris.face[t]
    if (!near(g)) continue
    const q = new Float64Array(9)
    for (let k = 0; k < 3; k++) {
      const v = m.verts[tris.corners[t * 3 + k]]
      q.set(flat(v), k * 3)
      q[k * 3 + 2] = toward(v)
    }
    laid.push({ g, q, x0: Math.min(q[0], q[3], q[6]), x1: Math.max(q[0], q[3], q[6]), y0: Math.min(q[1], q[4], q[7]), y1: Math.max(q[1], q[4], q[7]) })
  }
  for (let i = 0; i < steps; i++) for (let j = 0; j < steps; j++) {
    const x = line.min[0] + ((line.max[0] - line.min[0]) * (i + 0.5)) / steps, y = line.min[1] + ((line.max[1] - line.min[1]) * (j + 0.5)) / steps
    if (!line.contains(x, y)) continue
    let best = -Infinity, hit = -1
    for (const { g, q, x0, x1, y0, y1 } of laid) {
      if (x < x0 - 1e-6 || x > x1 + 1e-6 || y < y0 - 1e-6 || y > y1 + 1e-6) continue
      const det = (q[4] - q[7]) * (q[0] - q[6]) + (q[6] - q[3]) * (q[1] - q[7])
      if (Math.abs(det) < 1e-12) continue
      const u = ((q[4] - q[7]) * (x - q[6]) + (q[6] - q[3]) * (y - q[7])) / det
      const v = ((q[7] - q[1]) * (x - q[6]) + (q[0] - q[6]) * (y - q[7])) / det
      if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue
      const h = q[2] * u + q[5] * v + q[8] * (1 - u - v)
      if (h > best) {
        best = h
        hit = g
      }
    }
    if (hit >= 0) front.add(hit)
  }
  if (!front.size) throw new PanelError('The outline doesn\'t lie over any surface facing that way. Check from, and that the outline is on the body.')
  const byEdge = new Map<number, number[]>()
  for (let i = 0; i < nf; i++) if (near(i)) for (let c = starts[i]; c < starts[i + 1]; c++) {
    const k = pairKey(m.verts[c], m.verts[c + 1 < starts[i + 1] ? c + 1 : starts[i]])
    const list = byEdge.get(k)
    if (list) list.push(i)
    else byEdge.set(k, [i])
  }
  const layer = new Set(front)
  for (const i of layer) for (let c = starts[i]; c < starts[i + 1]; c++) {
    for (const g of byEdge.get(pairKey(m.verts[c], m.verts[c + 1 < starts[i + 1] ? c + 1 : starts[i]])) ?? []) layer.add(g)
  }

  // ── Cut finer along the line ──
  const band = (i: number): boolean => layer.has(i) && Math.abs(reach[i]) < size[i] + margin
  let T: [number, number, number][] = []
  for (let t = 0; t < tris.face.length; t++) if (band(tris.face[t])) T.push([0, 1, 2].map((k) => drawn.corner[tris.corners[t * 3 + k]]) as [number, number, number])
  // Here a point faces the way the surface being cut does; the far side of a sharp edge has no say.
  const facing = (list: Iterable<number>): void => {
    const sums = new Map<number, Vector3>()
    for (const s of new Set(list)) {
      const n = sums.get(src[s])
      if (n) n.add(new Vector3(S[s * 3], S[s * 3 + 1], S[s * 3 + 2]))
      else sums.set(src[s], new Vector3(S[s * 3], S[s * 3 + 1], S[s * 3 + 2]))
    }
    for (const [v, n] of sums) if (n.lengthSq() > 1e-9) n.normalize().toArray(N, v * 3)
  }
  facing(T.flat())
  /** Points put on an edge: the point, and how far along from the lower-numbered end. */
  const splits = new Map<number, { v: number; t: number }>()
  const shades = new Map<number, number>()
  const lerp = (a: number[], i: number, j: number, t: number): Vector3 => new Vector3(a[i * 3] + (a[j * 3] - a[i * 3]) * t, a[i * 3 + 1] + (a[j * 3 + 1] - a[i * 3 + 1]) * t, a[i * 3 + 2] + (a[j * 3 + 2] - a[i * 3 + 2]) * t)
  /** A place on the curve an edge stands for: it leaves both ends square to their normals, so cutting finer doesn't leave flats. */
  const along = (a: number, b: number, na: Vector3, nb: Vector3, t: number): Vector3 => {
    const e = new Vector3(P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2])
    const p = lerp(P, a, b, t), l = e.length()
    const ka = e.dot(na), kb = e.dot(nb)
    // Normals that lean this far along the edge aren't a gentle curve's.
    if (Math.abs(ka) > l * 0.35 || Math.abs(kb) > l * 0.35) return p
    return p.addScaledVector(na, -ka * t * (1 - t) ** 2).addScaledVector(nb, kb * t * t * (1 - t))
  }
  const way = (list: number[], i: number): Vector3 => new Vector3(list[i * 3], list[i * 3 + 1], list[i * 3 + 2])
  const splitEdge = (a: number, b: number, t: number, na: Vector3, nb: Vector3): number => {
    const k = pairKey(a, b), known = splits.get(k)
    if (known) return known.v
    const p = along(a, b, na, nb, t), n = na.clone().lerp(nb, t).normalize()
    const v = P.length / 3
    P.push(p.x, p.y, p.z)
    N.push(n.x, n.y, n.z)
    splits.set(k, { v, t: a < b ? t : 1 - t })
    return v
  }
  /** The shading point on a split edge, between two shading points. */
  const splitShade = (a: number, b: number): number => {
    const k = pairKey(a, b), known = shades.get(k)
    if (known !== undefined) return known
    const e = splits.get(pairKey(src[a], src[b]))!
    const n = lerp(S, a, b, src[a] < src[b] ? e.t : 1 - e.t).normalize()
    const s = src.length
    src.push(e.v)
    S.push(n.x, n.y, n.z)
    shades.set(k, s)
    return s
  }
  const length = (a: number, b: number): number => Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2])
  for (let round = 0; round < 16; round++) {
    const marked = new Set<number>()
    /** The way each marked edge's ends face, over the faces beside it. */
    const ways = new Map<number, [Vector3, Vector3]>()
    for (const t of T) {
      const v = t.map((s) => src[s]), q = v.map(flat)
      const x = (q[0][0] + q[1][0] + q[2][0]) / 3, y = (q[0][1] + q[1][1] + q[2][1]) / 3
      const r = Math.max(...q.map((p) => Math.hypot(p[0] - x, p[1] - y)))
      if (Math.abs(line.at(x, y).d) > r + level * 1.5) continue
      for (let k = 0; k < 3; k++) if (length(v[k], v[(k + 1) % 3]) > o.cell) marked.add(pairKey(v[k], v[(k + 1) % 3]))
    }
    if (!marked.size) break
    if (T.length > 400_000) throw new PanelError('That outline needs too many small faces. Use a larger cell size, or a simpler body.')
    const next: typeof T = []
    for (const t of T) for (let k = 0; k < 3; k++) {
      const [a, b] = src[t[k]] < src[t[(k + 1) % 3]] ? [t[k], t[(k + 1) % 3]] : [t[(k + 1) % 3], t[k]]
      const key = pairKey(src[a], src[b])
      if (!marked.has(key)) continue
      const w = ways.get(key)
      if (w) {
        w[0].add(way(S, a))
        w[1].add(way(S, b))
      } else ways.set(key, [way(S, a), way(S, b)])
    }
    for (const [key, w] of ways) {
      const a = Math.floor(key / 67108864), b = key % 67108864
      splitEdge(a, b, 0.5, w[0].normalize(), w[1].normalize())
    }
    for (const t of T) {
      const mid = [0, 1, 2].map((k) => {
        const a = t[k], b = t[(k + 1) % 3]
        if (!marked.has(pairKey(src[a], src[b]))) return -1
        return splitShade(a, b)
      })
      const n = mid.filter((x) => x >= 0).length
      if (!n) next.push(t)
      else if (n === 3) next.push([t[0], mid[0], mid[2]], [mid[0], t[1], mid[1]], [mid[2], mid[1], t[2]], [mid[0], mid[1], mid[2]])
      else if (n === 1) {
        const k = mid.findIndex((x) => x >= 0)
        next.push([t[k], mid[k], t[(k + 2) % 3]], [mid[k], t[(k + 1) % 3], t[(k + 2) % 3]])
      } else {
        // Two sides cut: the corner between them comes off, the rest is a quad.
        const k = mid.findIndex((x) => x < 0)
        const a = t[k], b = t[(k + 1) % 3], c = t[(k + 2) % 3], bc = mid[(k + 1) % 3], ca = mid[(k + 2) % 3]
        next.push([bc, c, ca], [a, b, bc], [a, bc, ca])
      }
    }
    T = next
  }
  facing(T.flat())

  // ── Trim both sides back from the line ──
  const tiny = o.cell * 1e-4
  const root = (sa: number, sb: number, want: number): number => {
    let lo = 0, hi = 1
    const a = src[sa], b = src[sb], up = f(b) > f(a), na = way(S, sa), nb = way(S, sb)
    for (let i = 0; i < 40; i++) {
      const t = (lo + hi) / 2
      const p = along(a, b, na, nb, t), n = lerp(S, sa, sb, t).normalize()
      if (measure(p.x, p.y, p.z, n.x, n.y, n.z).f > want === up) hi = t
      else lo = t
    }
    return (lo + hi) / 2
  }
  /** Splits triangles where the distance passes `want`: those below it, and those above. */
  const trim = (list: typeof T, want: number): { below: typeof T; above: typeof T } => {
    const below: typeof T = [], above: typeof T = []
    const side = (s: number): number => {
      const d = f(src[s]) - want
      return Math.abs(d) <= tiny ? 0 : d < 0 ? -1 : 1
    }
    for (const t of list) {
      const s = t.map(side)
      if (s.every((x) => x <= 0)) {
        below.push(t)
        continue
      }
      if (s.every((x) => x >= 0)) {
        above.push(t)
        continue
      }
      const lowRing: number[] = [], highRing: number[] = []
      for (let k = 0; k < 3; k++) {
        const a = t[k], b = t[(k + 1) % 3], sa = s[k], sb = s[(k + 1) % 3]
        if (sa <= 0) lowRing.push(a)
        if (sa >= 0) highRing.push(a)
        if (sa * sb < 0) {
          const va = src[a], vb = src[b]
          if (!splits.has(pairKey(va, vb))) {
            const [x, y] = va < vb ? [a, b] : [b, a]
            const t = root(x, y, want), v = splitEdge(src[x], src[y], t, way(S, x), way(S, y))
            lerp(S, x, y, t).normalize().toArray(N, v * 3)
            fOf[v] = want
          }
          const c = splitShade(a, b)
          lowRing.push(c)
          highRing.push(c)
        }
      }
      for (const [ring, into] of [[lowRing, below], [highRing, above]] as const) for (let k = 1; k + 1 < ring.length; k++) into.push([ring[0], ring[k], ring[k + 1]])
    }
    return { below, above }
  }
  const first = trim(T, -level)
  const second = trim(first.above, level)

  /** An untouched face, with the points its neighbours' cuts left on its sides. */
  const ringOf = (i: number): number[] => {
    const out: number[] = []
    const chain = (a: number, b: number): void => {
      if (!splits.has(pairKey(src[a], src[b]))) return
      const c = splitShade(a, b)
      chain(a, c)
      out.push(c)
      chain(c, b)
    }
    for (let c = starts[i]; c < starts[i + 1]; c++) {
      const a = drawn.corner[c], b = drawn.corner[c + 1 < starts[i + 1] ? c + 1 : starts[i]]
      out.push(a)
      chain(a, b)
    }
    return out
  }
  const panelRings: number[][] = first.below.map((t) => [...t]), bodyRings: number[][] = second.above.map((t) => [...t])
  for (let i = 0; i < nf; i++) {
    if (band(i)) continue
    if (layer.has(i) && reach[i] < 0) panelRings.push(ringOf(i))
    else bodyRings.push(ringOf(i))
  }
  if (!panelRings.length) throw new PanelError('Nothing of the body lies inside the outline.')
  if (!bodyRings.length) throw new PanelError('The outline takes in the whole body: there would be nothing left around the panel.')

  // ── Edges ──
  const point = (v: number): Vector3 => new Vector3(P[v * 3], P[v * 3 + 1], P[v * 3 + 2])
  const normal = (v: number): Vector3 => new Vector3(N[v * 3], N[v * 3 + 1], N[v * 3 + 2])
  const shade = (s: number): Vector3 => new Vector3(S[s * 3], S[s * 3 + 1], S[s * 3 + 2])
  const borderOf = (rings: number[][]): [number, number][] => {
    const seen = new Map<number, [number, number] | null>()
    for (const r of rings) r.forEach((a, k) => {
      const u = src[a], v = src[r[(k + 1) % r.length]]
      if (u === v) return
      const key = pairKey(u, v)
      seen.set(key, seen.has(key) ? null : [u, v])
    })
    return [...seen.values()].filter((e): e is [number, number] => !!e)
  }
  interface Side {
    /** Along the surface, off the edge into the gap. */
    out: Vector3
    r: number
  }
  /** How the surface goes on past each border point: toward the gap where it was cut, square off its own edge elsewhere. */
  const sidesOf = (border: [number, number][], want: number): Map<number, Side> => {
    const out = new Map<number, Side>()
    const cut = (v: number): boolean => Math.abs(f(v) - want) <= tiny * 2
    for (const [u, v] of border) {
      if (!cut(u) || !cut(v)) continue
      for (const w of [u, v]) {
        if (out.has(w)) continue
        const p = point(w), n = normal(w)
        const t = measure(p.x, p.y, p.z, n.x, n.y, n.z)
        out.set(w, { out: new Vector3(t.tx, t.ty, t.tz).normalize().multiplyScalar(want < 0 ? 1 : -1), r: o.edge })
      }
    }
    const plain = new Map<number, Vector3>()
    for (const [u, v] of border) for (const w of [u, v]) {
      if (out.has(w)) continue
      const d = point(v).sub(point(u)).cross(normal(w)).normalize()
      const known = plain.get(w)
      if (known) known.add(d)
      else plain.set(w, d)
    }
    for (const [w, d] of plain) out.set(w, { out: d.normalize(), r: 0 })
    return out
  }

  // Two steps, shaded round: each bends enough for the reflection check to know it as an edge.
  const ARC = o.edge > 0 ? 2 : 0
  interface Rim {
    /** Points of the edge's profile, from the surface inward, and the way each faces. */
    ring: number[]
    faces: Vector3[]
    end: Vector3
  }
  const buildRims = (b: Builder, id: (v: number) => number, sides: Map<number, Side>, depth: number): Map<number, Rim> => {
    const out = new Map<number, Rim>()
    for (const [v, s] of sides) {
      const p = point(v), n = normal(v)
      const ring = [id(v)], faces = [s.r > 0 ? n.clone() : s.out.clone()]
      for (let k = 1; k <= ARC; k++) {
        const a = (k / ARC) * (Math.PI / 2)
        ring.push(s.r > 0 ? b.add(p.clone().addScaledVector(s.out, s.r * Math.sin(a)).addScaledVector(n, -s.r * (1 - Math.cos(a)))) : id(v))
        faces.push(s.r > 0 ? n.clone().multiplyScalar(Math.cos(a)).addScaledVector(s.out, Math.sin(a)) : s.out.clone())
      }
      const end = p.clone().addScaledVector(s.out, s.r).addScaledVector(n, -Math.max(depth, s.r * 1.05))
      ring.push(b.add(end))
      faces.push(s.out.clone())
      out.set(v, { ring, faces, end })
    }
    return out
  }
  const wall = (b: Builder, border: [number, number][], rims: Map<number, Rim>, part: number, only?: (u: number, v: number) => boolean): void => {
    for (const [u, v] of border) {
      if (only && !only(u, v)) continue
      const p = rims.get(u)!, q = rims.get(v)!
      for (let k = 0; k + 1 < p.ring.length; k++) b.face([q.ring[k], p.ring[k], p.ring[k + 1], q.ring[k + 1]], [q.faces[k], p.faces[k], p.faces[k + 1], q.faces[k + 1]], part)
    }
  }
  const ids = (b: Builder): ((v: number) => number) => {
    const map = new Map<number, number>()
    return (v) => {
      let i = map.get(v)
      if (i === undefined) map.set(v, (i = b.add(point(v))))
      return i
    }
  }
  /** The back of a sheet: the same faces, turned over, `depth` behind; along the border it meets the walls. */
  const back = (b: Builder, rings: number[][], rims: Map<number, Rim>, depth: number, part: number): void => {
    const map = new Map<number, number>()
    const id = (v: number): number => {
      let i = map.get(v)
      if (i === undefined) {
        const rim = rims.get(v)
        map.set(v, (i = rim ? rim.ring[rim.ring.length - 1] : b.add(point(v).addScaledVector(normal(v), -depth))))
      }
      return i
    }
    for (const r of rings) {
      const turned = r.slice().reverse()
      b.face(turned.map((s) => id(src[s])), turned.map((s) => shade(s).negate()), part)
    }
  }

  // The panel.
  const pb = new Builder(), pid = ids(pb)
  for (const r of panelRings) pb.face(r.map((s) => pid(src[s])), r.map(shade), PART.outer)
  const pBorder = borderOf(panelRings), pSides = sidesOf(pBorder, -level)
  const pRims = buildRims(pb, pid, pSides, o.thickness)
  wall(pb, pBorder, pRims, PART.rim)
  back(pb, panelRings, pRims, o.thickness, PART.inner)

  // The body.
  const bb = new Builder(), bid = ids(bb)
  for (const r of bodyRings) bb.face(r.map((s) => bid(src[s])), r.map(shade))
  const bBorder = borderOf(bodyRings), bSides = sidesOf(bBorder, level)
  const isCut = (u: number, v: number): boolean => Math.abs(f(u) - level) <= tiny * 2 && Math.abs(f(v) - level) <= tiny * 2
  const sheet = o.body ?? 0
  // A sheet's walls are kept apart from its skin, so another panel can be cut before it gets its inner side.
  const wb = sheet ? new Builder() : bb
  const cutSides = new Map([...bSides].filter(([v]) => Math.abs(f(v) - level) <= tiny * 2))
  const bRims = buildRims(wb, sheet ? ids(wb) : bid, cutSides, sheet || o.lip)
  wall(wb, bBorder, bRims, 0, isCut)

  // Creases stay on the edges that are left, cut ones on their pieces.
  const crease = new Map<number, number>()
  const count = bb.pos.length / 3
  if (m.crease) {
    const nv = vertexCount(m)
    const put = (a: number, b: number, w: number): void => {
      const s = splits.get(pairKey(a, b))
      if (s) {
        put(a, s.v, w)
        put(s.v, b, w)
      } else if (bodyHas.has(a) && bodyHas.has(b)) crease.set(creaseKey(count, bid(a), bid(b)), w)
    }
    const bodyHas = new Set(bodyRings.flat().map((s) => src[s]))
    for (let i = 0; i < m.crease.w.length; i++) if (m.crease.e[i * 2] < nv && m.crease.e[i * 2 + 1] < nv) put(m.crease.e[i * 2], m.crease.e[i * 2 + 1], m.crease.w[i])
  }

  // The bay: walls straight back from the opening's edge to a flat floor.
  let bay: PolyMesh | null = null
  const cutBorder = bBorder.filter(([u, v]) => isCut(u, v))
  if (o.bay) {
    const loops = loopsOf(cutBorder)
    if (!loops.length) notes.push('The opening runs off the edge of the body, so no bay was made behind it.')
    else {
      const b = new Builder()
      let floor = Infinity
      for (const l of loops) for (const v of l) floor = Math.min(floor, bRims.get(v)!.end.dot(dir))
      floor -= o.bay
      for (const l of loops) {
        const top = l.map((v) => bRims.get(v)!.end), low = top.map((p) => p.clone().addScaledVector(dir, floor - p.dot(dir)))
        const ti = top.map((p) => b.add(p)), li = low.map((p) => b.add(p))
        const face = l.map((v) => {
          const t = bSides.get(v)!.out
          return t.clone().addScaledVector(dir, -t.dot(dir)).normalize()
        })
        l.forEach((_, i) => {
          const j = (i + 1) % l.length
          b.face([ti[j], ti[i], li[i], li[j]], [face[j], face[i], face[i], face[j]])
        })
        // The loop runs with the body, so round the hole it goes the other way.
        b.face(li.slice().reverse(), li.map(() => dir))
      }
      // Solid, so it also has an outside, seen from under the body or through a wheel arch.
      bay = thicken(b.mesh(40), Math.min(sheet || o.thickness, o.gap))
    }
  }
  const rim = [...pSides.entries()].map(([v, s]) => point(v).addScaledVector(s.out, s.r))
  const panel = pb.mesh(40)
  if (panel.counts.length !== pb.parts.length) throw new PanelError('The panel came out broken: some of its faces have no size.')
  const body = bb.mesh(m.smooth ?? 40, creasesFrom(crease, count))
  const parts = Uint8Array.from(pb.parts)
  if (!sheet) return { panel, parts, body, bay, rim, notes }
  const ends = new Map(prior?.ends)
  for (const [v, r] of bRims) ends.set(at(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]), r.end)
  const shell: Shell = { skin: body, walls: [...(prior?.walls ?? []), wb.mesh(40)], ends }
  return { panel, parts, body: closeShell(shell, sheet), shell, bay, rim, notes }
}

/** The same sheet, moved. */
export function moveShell(s: Shell, by: Vector3): Shell {
  if (by.lengthSq() === 0) return s
  const d = by.toArray()
  const move = (m: PolyMesh): PolyMesh => ({ ...m, pos: m.pos.map((x, i) => x + d[i % 3]) })
  // The keys are the points' own places, so they move by the same sums.
  const ends = new Map([...s.ends].map(([k, e]) => {
    const [x, y, z] = k.split(',').map(Number)
    return [at(x + d[0], y + d[1], z + d[2]), e.clone().add(by)]
  }))
  return { skin: move(s.skin), walls: s.walls.map(move), ends }
}

/** A cut sheet with its inner side, `t` behind the outer one, joined to the walls of its openings. */
export function closeShell(s: Shell, t: number): PolyMesh {
  const m = s.skin, starts = faceStarts(m), nv = vertexCount(m), off = offsetNormals(m)
  // Where the skin is smooth, straight back from the way it shades, as the openings' walls go:
  // the faces' own directions wobble where small ones meet large ones.
  const sum = new Float64Array(nv * 3), corners = new Uint32Array(nv)
  m.verts.forEach((v, c) => {
    corners[v]++
    for (let k = 0; k < 3; k++) sum[v * 3 + k] += m.nrm![c * 3 + k]
  })
  for (let v = 0; v < nv; v++) {
    const l = Math.hypot(sum[v * 3], sum[v * 3 + 1], sum[v * 3 + 2])
    if (l > corners[v] * 0.995) for (let k = 0; k < 3; k++) off[v * 3 + k] = sum[v * 3 + k] / l
  }
  const b = new Builder()
  const p = (v: number): Vector3 => new Vector3(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
  for (let v = 0; v < nv; v++) b.add(p(v))
  const ended = new Uint8Array(nv)
  for (let v = 0; v < nv; v++) {
    const end = s.ends.get(at(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2]))
    if (end) ended[v] = 1
    b.add(end ?? p(v).addScaledVector(new Vector3(off[v * 3], off[v * 3 + 1], off[v * 3 + 2]), -t))
  }
  const e = polyEdges(m, starts)
  for (let i = 0; i < m.counts.length; i++) {
    const ring: number[] = [], n: Vector3[] = []
    for (let c = starts[i]; c < starts[i + 1]; c++) {
      ring.push(m.verts[c])
      n.push(new Vector3(m.nrm![c * 3], m.nrm![c * 3 + 1], m.nrm![c * 3 + 2]))
      const u = m.verts[c], v = m.verts[c + 1 < starts[i + 1] ? c + 1 : starts[i]]
      // The body's own edges get a plain wall.
      if (e.f1[e.side[c]] === -1 && !(ended[u] && ended[v])) {
        const out = p(v).sub(p(u)).cross(new Vector3(off[u * 3] + off[v * 3], off[u * 3 + 1] + off[v * 3 + 1], off[u * 3 + 2] + off[v * 3 + 2])).normalize()
        b.face([v, u, u + nv, v + nv], [out, out, out, out])
      }
    }
    b.face(ring, n)
    b.face(ring.slice().reverse().map((v) => v + nv), n.slice().reverse().map((x) => x.clone().negate()))
  }
  const crease = m.crease && { e: Uint32Array.from([...m.crease.e, ...m.crease.e.map((v) => v + nv)]), w: Float32Array.from([...m.crease.w, ...m.crease.w]) }
  return weldPoints(joinPoly([b.mesh(m.smooth ?? 40, crease), ...s.walls]), 1e-4)
}

/** Border edges joined into closed loops, each in the edges' own direction. */
function loopsOf(edges: [number, number][]): number[][] {
  const next = new Map(edges)
  const out: number[][] = []
  while (next.size) {
    const start = next.keys().next().value!
    const loop: number[] = []
    let v: number | undefined = start
    while (v !== undefined && next.has(v)) {
      loop.push(v)
      const n: number = next.get(v)!
      next.delete(v)
      v = n
    }
    if (v === start && loop.length > 2) out.push(loop)
  }
  return out
}

/** The faces of a mesh `keep` picks, on their own. */
export function pickFaces(m: PolyMesh, keep: (face: number) => boolean): PolyMesh {
  const starts = faceStarts(m)
  const counts: number[] = [], verts: number[] = [], nrm: number[] = []
  for (let i = 0; i < m.counts.length; i++) {
    if (!keep(i)) continue
    counts.push(m.counts[i])
    for (let c = starts[i]; c < starts[i + 1]; c++) {
      verts.push(m.verts[c])
      if (m.nrm) nrm.push(m.nrm[c * 3], m.nrm[c * 3 + 1], m.nrm[c * 3 + 2])
    }
  }
  return cleanFaces({ pos: m.pos, counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), smooth: m.smooth, ...(m.nrm ? { nrm: Float32Array.from(nrm) } : {}) })
}
