// Edit mode: operations on a polygon mesh and a selection of its vertices and
// faces, as Blender's edit mode does them. Each operation takes the mesh and
// selection and returns new ones, so a list of them runs as one undo step.
// Coordinates are the object's own, in pixels, with y up and z toward the
// viewer.

import { Matrix4, Quaternion, Vector3 } from 'three'
import {
  catmullClark, cleanFaces, compact, creaseKey, creaseMap, creasesFrom, faceCentre, faceNormals, faceStarts, polyBounds, polyEdges, polyFromFaces,
  remapCreases, trisToQuads, vertexCount,
  type PolyEdges,
  type PolyMesh
} from './poly'

export interface EditSelection {
  /** Selected vertices. */
  verts: Set<number>
  /** Selected faces: those whose every corner is selected, unless picked as faces. */
  faces: Set<number>
}

export type Facing = 'up' | 'down' | 'left' | 'right' | 'front' | 'back'
export type Axis = 'x' | 'y' | 'z'
type V3 = { x?: number; y?: number; z?: number } | [number, number, number]

/** One edit, as the MCP tool and the panel send it. */
export type EditOp =
  | {
      op: 'select'
      all?: boolean
      none?: boolean
      invert?: boolean
      faces?: number[]
      verts?: number[]
      facing?: Facing
      normal?: V3
      within?: number
      region?: { x?: [number, number]; y?: [number, number]; z?: [number, number] }
      grow?: number
      shrink?: number
      extend?: boolean
      /** The loop of quads through a face that crosses its edge nearest `point`, or runs along `along`; `edges` picks the edge loop along that edge instead. */
      loop?: { face: number; point?: V3; along?: Axis | V3; edges?: boolean }
    }
  /** The model's flat layout, a place for each face corner: from the UV panel only. */
  | { op: 'place_uv'; uv: Float32Array }
  | { op: 'move'; by?: V3; along?: 'normal'; distance?: number; proportional?: number; symmetry?: Axis }
  | { op: 'scale'; by: number | V3; about?: 'selection' | 'object'; proportional?: number; symmetry?: Axis }
  | { op: 'rotate'; x?: number; y?: number; z?: number; around?: V3 | Axis; degrees?: number; about?: 'selection' | 'object'; proportional?: number; symmetry?: Axis }
  | { op: 'extrude'; distance?: number; individual?: boolean }
  | { op: 'inset'; thickness?: number; depth?: number; individual?: boolean }
  | { op: 'loop_cut'; around?: Axis; at?: number; cuts?: number; face?: number; point?: V3; along?: Axis | V3 }
  | { op: 'knife'; axis?: Axis; at?: number }
  | { op: 'bridge' }
  | { op: 'bevel'; width?: number; segments?: number }
  | { op: 'merge'; at?: 'center' | 'first'; distance?: number }
  | { op: 'fill' }
  | { op: 'delete'; what?: 'faces' | 'verts' }
  | { op: 'flip' }
  | { op: 'smooth'; iterations?: number; factor?: number }
  | { op: 'subdivide'; levels?: number; smooth?: boolean }
  | { op: 'triangulate' }
  | { op: 'quads'; angle?: number }
  | { op: 'shade'; smooth?: number | boolean }
  | { op: 'symmetrize'; axis?: Axis; keep?: '+' | '-' }
  /** Sets how sharp edges stay: those with both ends picked, or bent more than `angle`, or open ones. */
  | { op: 'crease'; weight?: number; angle?: number; border?: boolean }

export interface EditState {
  mesh: PolyMesh
  sel: EditSelection
  notes: string[]
}

const DEG = Math.PI / 180
const AXES: Record<Axis, Vector3> = { x: new Vector3(1, 0, 0), y: new Vector3(0, 1, 0), z: new Vector3(0, 0, 1) }
const FACING: Record<Facing, Vector3> = {
  up: new Vector3(0, 1, 0), down: new Vector3(0, -1, 0), right: new Vector3(1, 0, 0), left: new Vector3(-1, 0, 0),
  front: new Vector3(0, 0, 1), back: new Vector3(0, 0, -1)
}

export class EditError extends Error {}
const bad = (msg: string): never => {
  throw new EditError(msg)
}

function vec(v: V3 | undefined, fallback = 0): Vector3 {
  if (!v) return new Vector3(fallback, fallback, fallback)
  if (Array.isArray(v)) return new Vector3(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0)
  return new Vector3(v.x ?? 0, v.y ?? 0, v.z ?? 0)
}

const at = (m: PolyMesh, v: number, out = new Vector3()): Vector3 => out.set(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
const put = (pos: Float32Array, v: number, p: Vector3): void => {
  pos[v * 3] = p.x
  pos[v * 3 + 1] = p.y
  pos[v * 3 + 2] = p.z
}

export function emptySelection(): EditSelection {
  return { verts: new Set(), faces: new Set() }
}

export function selectAll(m: PolyMesh): EditSelection {
  return { verts: new Set(Array.from({ length: vertexCount(m) }, (_, i) => i)), faces: new Set(Array.from({ length: m.counts.length }, (_, i) => i)) }
}

/** Faces whose every corner is selected. */
export function facesOfVerts(m: PolyMesh, verts: Set<number>, starts = faceStarts(m)): Set<number> {
  const out = new Set<number>()
  for (let f = 0; f < m.counts.length; f++) {
    let all = true
    for (let c = starts[f]; c < starts[f + 1] && all; c++) if (!verts.has(m.verts[c])) all = false
    if (all) out.add(f)
  }
  return out
}

function vertsOfFaces(m: PolyMesh, faces: Set<number>, starts = faceStarts(m)): Set<number> {
  const out = new Set<number>()
  for (const f of faces) for (let c = starts[f]; c < starts[f + 1]; c++) out.add(m.verts[c])
  return out
}

/** Selected faces, or every face when nothing is selected and `orAll`. */
function pickedFaces(s: EditState, orAll: boolean, what: string): Set<number> {
  if (s.sel.faces.size) return s.sel.faces
  if (orAll && !s.sel.verts.size) return new Set(Array.from({ length: s.mesh.counts.length }, (_, i) => i))
  return bad(`${what} needs selected faces: select some first (select { facing, region, faces }).`)
}

function pickedVerts(s: EditState, orAll: boolean, what: string): Set<number> {
  if (s.sel.verts.size) return s.sel.verts
  if (orAll) return new Set(Array.from({ length: vertexCount(s.mesh) }, (_, i) => i))
  return bad(`${what} needs a selection: select some vertices or faces first.`)
}

// ── Selecting ──────────────────────────────────────────────────────────────

function runSelect(s: EditState, o: Extract<EditOp, { op: 'select' }>): EditSelection {
  const m = s.mesh
  const starts = faceStarts(m)
  const nv = vertexCount(m)
  let faces = new Set<number>(), verts = new Set<number>()
  const base = o.extend ? { faces: new Set(s.sel.faces), verts: new Set(s.sel.verts) } : null
  const filtering = o.facing || o.normal || o.region
  if (o.none) return emptySelection()
  if (o.all) return selectAll(m)
  if (o.invert) {
    for (let v = 0; v < nv; v++) if (!s.sel.verts.has(v)) verts.add(v)
    return { verts, faces: facesOfVerts(m, verts, starts) }
  }
  if (o.loop) {
    const f = o.loop.face
    if (!Number.isInteger(f) || f < 0 || f >= m.counts.length) bad(`Select loop: there is no face ${f}.`)
    const e = polyEdges(m, starts)
    const edge = faceEdgeNear(m, starts, e, f, o.loop.point, o.loop.along, !!o.loop.edges)
    if (o.loop.edges) for (const v of edgeLoop(m, e, edge)) verts.add(v)
    else {
      const ring = quadRing(m, starts, e, edge).ringFaces
      if (!ring.size) ring.add(f)
      for (const x of ring) faces.add(x)
    }
  }
  if (o.faces?.length) for (const f of o.faces) if (Number.isInteger(f) && f >= 0 && f < m.counts.length) faces.add(f)
  if (o.verts?.length) for (const v of o.verts) if (Number.isInteger(v) && v >= 0 && v < nv) verts.add(v)
  if (filtering) {
    const fn = faceNormals(m, starts)
    const dir = o.facing ? FACING[o.facing] : o.normal ? vec(o.normal).normalize() : null
    const cos = Math.cos(Math.max(0, Math.min(180, o.within ?? (o.facing || o.normal ? 30 : 180))) * DEG)
    const { min, max } = polyBounds(m)
    const span = max.clone().sub(min).max(new Vector3(1e-6, 1e-6, 1e-6))
    const c = new Vector3()
    const inside = (p: Vector3): boolean => {
      if (!o.region) return true
      for (const a of ['x', 'y', 'z'] as const) {
        const r = o.region[a]
        if (!r) continue
        const t = (p[a] - min[a]) / span[a]
        if (t < Math.min(r[0], r[1]) - 1e-6 || t > Math.max(r[0], r[1]) + 1e-6) return false
      }
      return true
    }
    // Picking from faces already chosen narrows them; otherwise all faces are candidates.
    const pool = faces.size ? [...faces] : Array.from({ length: m.counts.length }, (_, i) => i)
    faces = new Set()
    for (const f of pool) {
      if (dir) {
        const l = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2])
        if (!l || (fn[f * 3] * dir.x + fn[f * 3 + 1] * dir.y + fn[f * 3 + 2] * dir.z) / l < cos - 1e-6) continue
      }
      if (!inside(faceCentre(m, f, starts, c))) continue
      faces.add(f)
    }
    // Vertices by region alone, for a region with no facing.
    if (!dir && o.region && !o.faces?.length) {
      const p = new Vector3()
      for (let v = 0; v < nv; v++) if (inside(at(m, v, p))) verts.add(v)
    }
  }
  for (const v of vertsOfFaces(m, faces, starts)) verts.add(v)
  if (!faces.size && verts.size) faces = facesOfVerts(m, verts, starts)
  let out: EditSelection = { verts, faces }
  if (base) {
    const pickedFaces = out.faces.size > 0
    for (const v of base.verts) out.verts.add(v)
    for (const f of base.faces) out.faces.add(f)
    // Faces picked as faces add as faces; vertices picked add whatever faces they complete.
    if (!pickedFaces) for (const f of facesOfVerts(m, out.verts, starts)) out.faces.add(f)
  }
  if (!o.faces && !o.verts && !o.loop && !filtering && !o.grow && !o.shrink) out = { verts: new Set(s.sel.verts), faces: new Set(s.sel.faces) }
  for (let i = 0; i < (o.grow ?? 0); i++) out = grow(m, out, starts)
  for (let i = 0; i < (o.shrink ?? 0); i++) out = shrink(m, out, starts)
  return out
}

/** Adds every face touching the selection. */
function grow(m: PolyMesh, sel: EditSelection, starts: Uint32Array): EditSelection {
  const faces = new Set(sel.faces)
  for (let f = 0; f < m.counts.length; f++) {
    for (let c = starts[f]; c < starts[f + 1]; c++) if (sel.verts.has(m.verts[c])) { faces.add(f); break }
  }
  return { faces, verts: vertsOfFaces(m, faces, starts) }
}

/** Drops vertices on the selection's border. */
function shrink(m: PolyMesh, sel: EditSelection, starts: Uint32Array): EditSelection {
  const border = new Set<number>()
  for (let f = 0; f < m.counts.length; f++) {
    if (sel.faces.has(f)) continue
    for (let c = starts[f]; c < starts[f + 1]; c++) border.add(m.verts[c])
  }
  const verts = new Set([...sel.verts].filter((v) => !border.has(v)))
  return { verts, faces: facesOfVerts(m, verts, starts) }
}

// ── Moving ─────────────────────────────────────────────────────────────────

/** How much each vertex follows the selection: 1 selected, falling smoothly to 0 at `radius` from it. */
function weights(m: PolyMesh, sel: Set<number>, radius: number | undefined): Float32Array {
  const nv = vertexCount(m)
  const w = new Float32Array(nv)
  for (const v of sel) w[v] = 1
  if (!radius || radius <= 0 || !sel.size) return w
  const pts = [...sel].map((v) => at(m, v))
  const p = new Vector3()
  for (let v = 0; v < nv; v++) {
    if (w[v]) continue
    at(m, v, p)
    let d = Infinity
    for (const q of pts) d = Math.min(d, p.distanceToSquared(q))
    d = Math.sqrt(d)
    if (d >= radius) continue
    const t = d / radius
    w[v] = 1 - t * t * (3 - 2 * t)
  }
  return w
}

const mirrorOf = (p: Vector3, axis: Axis): Vector3 => {
  const q = p.clone()
  q[axis] = -q[axis]
  return q
}

/** Selection grown with the vertices mirrored across `axis`, by position. */
function mirrored(m: PolyMesh, sel: Set<number>, axis: Axis): Set<number> {
  const out = new Set<number>()
  const { min, max } = polyBounds(m)
  const tol = Math.max(1e-4, max.distanceTo(min) * 1e-4)
  const grid = new Map<string, number[]>()
  const key = (p: Vector3): string => `${Math.round(p.x / tol / 4)},${Math.round(p.y / tol / 4)},${Math.round(p.z / tol / 4)}`
  const p = new Vector3()
  for (let v = 0; v < vertexCount(m); v++) {
    const k = key(at(m, v, p))
    const list = grid.get(k)
    if (list) list.push(v)
    else grid.set(k, [v])
  }
  for (const v of sel) {
    const q = mirrorOf(at(m, v, p), axis)
    for (const u of grid.get(key(q)) ?? []) if (at(m, u).distanceTo(q) < tol * 4) out.add(u)
  }
  return out
}

/** Moves each vertex part way to where `f` puts it, by its weight; with symmetry, the mirror side follows the mirrored change. */
function transformVerts(s: EditState, f: (p: Vector3) => Vector3, radius: number | undefined, symmetry: Axis | undefined, what: string): void {
  const m = s.mesh
  const sel = pickedVerts(s, false, what)
  const w = weights(m, sel, radius)
  const mw = symmetry ? weights(m, mirrored(m, sel, symmetry), radius) : null
  const pos = m.pos.slice()
  const p = new Vector3()
  for (let v = 0; v < vertexCount(m); v++) {
    const a = w[v], b = mw ? mw[v] : 0
    if (!a && !b) continue
    at(m, v, p)
    const direct = a ? f(p.clone()).sub(p).multiplyScalar(a) : new Vector3()
    // The mirror side: mirror, change, mirror back.
    const mirror = b && symmetry ? mirrorOf(f(mirrorOf(p, symmetry)), symmetry).sub(p).multiplyScalar(b) : new Vector3()
    let d: Vector3
    if (a && b && symmetry && Math.abs(p[symmetry]) < 1e-4) {
      // On the mirror plane both halves pull: their sideways parts cancel, so it stays on the plane.
      d = direct.add(mirror).multiplyScalar(0.5)
      d[symmetry] = 0
    } else d = a >= b ? direct : mirror
    put(pos, v, p.add(d))
  }
  s.mesh = { ...m, pos }
}

export function selectionCentre(m: PolyMesh, sel: Set<number>): Vector3 {
  const c = new Vector3()
  for (const v of sel) c.add(at(m, v))
  return c.multiplyScalar(1 / Math.max(1, sel.size))
}

/** Area-weighted average normal of faces. */
export function regionNormal(m: PolyMesh, faces: Iterable<number>, starts: Uint32Array, fn = faceNormals(m, starts)): Vector3 {
  const n = new Vector3()
  for (const f of faces) n.add(new Vector3(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]))
  return n.lengthSq() > 1e-18 ? n.normalize() : new Vector3(0, 1, 0)
}

// ── Extrude and inset ──────────────────────────────────────────────────────

interface Region {
  faces: number[]
  /** Region border, as directed sides u→v of region faces, with their face. */
  border: { u: number; v: number; f: number; c: number }[]
}

/** Splits faces into connected regions (sharing an edge), each with its border sides. */
function regions(m: PolyMesh, faces: Set<number>, individual: boolean, starts: Uint32Array): Region[] {
  const e = polyEdges(m, starts)
  const other = (edge: number, f: number): number => (e.f0[edge] === f ? e.f1[edge] : e.f0[edge])
  const seen = new Set<number>()
  const out: Region[] = []
  for (const f0 of faces) {
    if (seen.has(f0)) continue
    const list: number[] = []
    const stack = [f0]
    seen.add(f0)
    while (stack.length) {
      const f = stack.pop()!
      list.push(f)
      if (individual) continue
      for (let c = starts[f]; c < starts[f + 1]; c++) {
        const g = other(e.side[c], f)
        if (g >= 0 && faces.has(g) && !seen.has(g)) {
          seen.add(g)
          stack.push(g)
        }
      }
    }
    const inRegion = new Set(list)
    const border: Region['border'] = []
    for (const f of list) {
      const s = starts[f], end = starts[f + 1]
      for (let c = s; c < end; c++) {
        const g = other(e.side[c], f)
        if (g >= 0 && inRegion.has(g)) continue
        border.push({ u: m.verts[c], v: m.verts[c + 1 < end ? c + 1 : s], f, c })
      }
    }
    out.push({ faces: list, border })
  }
  return out
}

/**
 * Pulls the region's border vertices apart from their neighbours: they get
 * copies the region uses, joined to the originals by a band of quads.
 * Returns the copy of each border vertex.
 */
function splitBorder(m: PolyMesh, region: Region, starts: Uint32Array, faces: number[][], faceUv: number[][] | null): Map<number, number> {
  const copy = new Map<number, number>()
  const pos: number[] = Array.from(m.pos)
  const extra: number[] = []
  for (const b of region.border) {
    for (const v of [b.u, b.v]) {
      if (copy.has(v)) continue
      copy.set(v, pos.length / 3 + extra.length / 3)
      extra.push(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
    }
  }
  // Region faces use the copies.
  for (const f of region.faces) {
    const ring = faces[f]
    for (let k = 0; k < ring.length; k++) {
      const c = copy.get(ring[k])
      if (c !== undefined) ring[k] = c
    }
  }
  // The band: u, v, v', u' keeps the side's direction, so it faces out.
  for (const b of region.border) {
    faces.push([b.u, b.v, copy.get(b.v)!, copy.get(b.u)!])
    if (faceUv && m.uv) {
      const s = starts[b.f], end = starts[b.f + 1]
      const c2 = b.c + 1 < end ? b.c + 1 : s
      const u1 = [m.uv[b.c * 2], m.uv[b.c * 2 + 1]], u2 = [m.uv[c2 * 2], m.uv[c2 * 2 + 1]]
      faceUv.push([...u1, ...u2, ...u2, ...u1])
    }
  }
  const all = new Float32Array(pos.length + extra.length)
  all.set(pos)
  all.set(extra, pos.length)
  m.pos = all
  if (m.crease) {
    // A creased edge on the border is creased on both sides of the band.
    const ends: number[] = Array.from(m.crease.e), w: number[] = Array.from(m.crease.w)
    for (let i = 0; i < m.crease.w.length; i++) {
      const a = m.crease.e[i * 2], b = m.crease.e[i * 2 + 1]
      const a2 = copy.get(a), b2 = copy.get(b)
      if (a2 === undefined && b2 === undefined) continue
      ends.push(a2 ?? a, b2 ?? b)
      w.push(m.crease.w[i])
    }
    m.crease = { e: Uint32Array.from(ends), w: Float32Array.from(w) }
  }
  return copy
}

/** Creases after edges were cut: a cut edge passes its crease on to its pieces. */
function cutCreases(m: PolyMesh, cuts: Map<string, { a: number; vs: number[] }>): PolyMesh['crease'] {
  if (!m.crease) return undefined
  const ends: number[] = [], w: number[] = []
  for (let i = 0; i < m.crease.w.length; i++) {
    const a = m.crease.e[i * 2], b = m.crease.e[i * 2 + 1]
    const cut = cuts.get(a < b ? `${a},${b}` : `${b},${a}`)
    const chain = cut ? [cut.a, ...cut.vs, cut.a === a ? b : a] : [a, b]
    for (let k = 0; k + 1 < chain.length; k++) {
      ends.push(chain[k], chain[k + 1])
      w.push(m.crease.w[i])
    }
  }
  return { e: Uint32Array.from(ends), w: Float32Array.from(w) }
}

function facesOf(m: PolyMesh, starts: Uint32Array): { faces: number[][]; faceUv: number[][] | null } {
  const faces: number[][] = []
  const faceUv: number[][] | null = m.uv ? [] : null
  for (let f = 0; f < m.counts.length; f++) {
    faces.push(Array.from(m.verts.subarray(starts[f], starts[f + 1])))
    if (faceUv) faceUv.push(Array.from(m.uv!.subarray(starts[f] * 2, starts[f + 1] * 2)))
  }
  return { faces, faceUv }
}

function rebuild(m: PolyMesh, faces: number[][], faceUv: number[][] | null): PolyMesh {
  const nv = m.pos.length / 3
  const out = polyFromFaces(m.pos, faces, {
    ...(m.smooth !== undefined ? { smooth: m.smooth } : {}),
    ...(m.mask ? { mask: padMask(m.mask, nv) } : {}),
    ...(m.crease ? { crease: m.crease } : {})
  })
  if (faceUv) out.uv = Float32Array.from(faceUv.flat())
  return out
}

function padMask(mask: Float32Array, n: number): Float32Array {
  if (mask.length === n) return mask
  const out = new Float32Array(n)
  out.set(mask.subarray(0, Math.min(n, mask.length)))
  return out
}

function runExtrude(s: EditState, o: Extract<EditOp, { op: 'extrude' }>): void {
  const sel = pickedFaces(s, false, 'Extrude')
  const m: PolyMesh = { ...s.mesh, pos: s.mesh.pos.slice() }
  const starts = faceStarts(m)
  const fn = faceNormals(m, starts)
  const dist = o.distance ?? 20
  const { faces, faceUv } = facesOf(m, starts)
  const moved = new Map<number, Vector3>()
  for (const r of regions(m, sel, !!o.individual, starts)) {
    const n = regionNormal(m, r.faces, starts, fn)
    splitBorder(m, r, starts, faces, faceUv)
    for (const f of r.faces) for (const v of faces[f]) if (!moved.has(v)) moved.set(v, n.clone().multiplyScalar(dist))
  }
  // An extrusion of the whole closed surface has no border: it just moves out.
  for (const [v, d] of moved) put(m.pos, v, at(m, v).add(d))
  s.mesh = rebuild(m, faces, faceUv)
  s.sel = { faces: new Set(sel), verts: new Set(moved.keys()) }
}

function runInset(s: EditState, o: Extract<EditOp, { op: 'inset' }>): void {
  const sel = pickedFaces(s, false, 'Inset')
  const m: PolyMesh = { ...s.mesh, pos: s.mesh.pos.slice() }
  const starts = faceStarts(m)
  const fn = faceNormals(m, starts)
  const t = o.thickness ?? 10
  const { faces, faceUv } = facesOf(m, starts)
  const inner = new Set<number>()
  for (const r of regions(m, sel, !!o.individual, starts)) {
    // Inward direction at each border vertex, from the two border sides that meet there.
    const sides = new Map<number, Vector3[]>()
    for (const b of r.border) {
      const n = new Vector3(fn[b.f * 3], fn[b.f * 3 + 1], fn[b.f * 3 + 2]).normalize()
      const d = at(m, b.v).sub(at(m, b.u)).normalize()
      const inward = n.cross(d).normalize()
      for (const v of [b.u, b.v]) {
        const list = sides.get(v)
        if (list) list.push(inward)
        else sides.set(v, [inward])
      }
    }
    const copy = splitBorder(m, r, starts, faces, faceUv)
    for (const [v, list] of sides) {
      const dir = list.reduce((a, b) => a.add(b), new Vector3())
      if (dir.lengthSq() < 1e-12) continue
      dir.normalize()
      const k = Math.max(0.25, Math.min(...list.map((p) => p.dot(dir))))
      put(m.pos, copy.get(v)!, at(m, v).addScaledVector(dir, t / k))
    }
    const n = regionNormal(m, r.faces, starts, fn)
    for (const f of r.faces) for (const v of faces[f]) inner.add(v)
    if (o.depth) for (const v of inner) put(m.pos, v, at(m, v).addScaledVector(n, o.depth))
  }
  s.mesh = rebuild(m, faces, faceUv)
  s.sel = { faces: new Set(sel), verts: inner }
}

// ── Bevel ──────────────────────────────────────────────────────────────────

/**
 * Bevels the picked edges (both ends picked): each becomes a strip `width` wide, flat for one segment
 * and rounded for more. Faces beside it are cut back along their other edges, and where three or more
 * bevelled edges meet, the corner is capped.
 */
function runBevel(s: EditState, o: Extract<EditOp, { op: 'bevel' }>): void {
  const m = s.mesh
  const picked = pickedVerts(s, false, 'Bevel')
  const e = polyEdges(m)
  const bev = new Uint8Array(e.count)
  let any = 0
  for (let i = 0; i < e.count; i++) {
    if (e.f1[i] < 0 || !picked.has(e.a[i]) || !picked.has(e.b[i])) continue
    bev[i] = 1
    any++
  }
  if (!any) bad('Bevel needs picked edges: pick both ends of each edge (or the faces around it).')
  const { pos, faces, strip, caps, narrowed, width } = bevelEdges(m, bev, o.width ?? 8, o.segments ?? 1)
  const out = compact(cleanFaces(polyFromFaces(pos, faces, { ...(m.smooth !== undefined ? { smooth: m.smooth } : {}), ...(m.crease ? { crease: m.crease } : {}) })))
  // compact keeps the order of the points that stay, and faces keep theirs: the strips are where they were put.
  s.mesh = out
  const sel = new Set([...strip, ...caps])
  s.sel = { faces: sel, verts: vertsOfFaces(out, sel) }
  s.notes.push(
    `Bevelled ${any} edge${any === 1 ? '' : 's'}${narrowed ? `, ${Math.round(width * 10) / 10} px wide so the cuts fit the shortest edges` : ''}${m.uv ? '; texture coordinates were dropped' : ''}.`
  )
}

/** What a bevel makes, before unused points are dropped: the old faces first, then a strip per edge, then the corners. */
export interface Bevelled {
  pos: number[]
  faces: number[][]
  strip: number[]
  caps: number[]
  /** The old point each point came from, and the old face each face lies on or beside. */
  vertFrom: number[]
  faceFrom: number[]
  narrowed: boolean
  width: number
}

/** Rounds or cuts the edges `bev` marks (numbered as polyEdges does; open edges must be 0). */
export function bevelEdges(m: PolyMesh, bev: Uint8Array, wide: number, segments: number): Bevelled {
  let width = Math.max(1e-3, wide)
  const segs = Math.max(1, Math.min(16, Math.round(segments)))
  const starts = faceStarts(m)
  const e = polyEdges(m, starts)
  const nv = vertexCount(m)
  const touched = new Uint8Array(nv)
  for (let i = 0; i < e.count; i++) if (bev[i]) touched[e.a[i]] = touched[e.b[i]] = 1
  const pos = Array.from(m.pos)
  const P = (v: number): Vector3 => new Vector3(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2])
  const vertFrom = Array.from({ length: nv }, (_, i) => i), faceFrom: number[] = []
  const add = (p: Vector3, v: number): number => {
    pos.push(p.x, p.y, p.z)
    vertFrom.push(v)
    return pos.length / 3 - 1
  }
  /** Whether the edge from a face's corner to its next one is bevelled. */
  const isBev = (f: number, j: number): boolean => bev[e.side[starts[f] + j]] === 1
  const edgeLen = (a: number, b: number): number => P(a).distanceTo(P(b))

  // A corner both of whose edges are bevelled moves to where the two lines, each `width` further into
  // the face, meet. "by" is that move for a width of 1, "along" how much of each edge it takes: nothing
  // on a round rim, all of it at a right angle, less than nothing at an inward corner.
  const normals: Vector3[] = []
  const faceNormal = (f: number): Vector3 => {
    if (normals[f]) return normals[f]
    const N = new Vector3(), s0 = starts[f], n = m.counts[f], o = P(m.verts[s0])
    for (let j = 1; j + 1 < n; j++) N.add(P(m.verts[s0 + j]).sub(o).cross(P(m.verts[s0 + j + 1]).sub(o)))
    return (normals[f] = N.normalize())
  }
  const corner = (f: number, u: number, v: number, w: number): { by: Vector3; along: number } => {
    const N = faceNormal(f), a = P(v).sub(P(u)).normalize(), b = P(w).sub(P(v)).normalize()
    const by = N.clone().cross(a).add(N.clone().cross(b)), turn = Math.max(0.2, 1 + a.dot(b))
    return { by: by.divideScalar(turn), along: N.dot(a.clone().cross(b)) / turn }
  }

  // How far each plain edge's new point slides from a touched end: the width over the sine of the
  // angle to the bevelled edge beside it, averaged over the faces on either side.
  const slideSum = new Map<number, { d: number; n: number }>()
  const noteSlide = (v: number, u: number, d: number): void => {
    const k = v * nv + u
    const x = slideSum.get(k)
    if (x) {
      x.d += d
      x.n++
    } else slideSum.set(k, { d, n: 1 })
  }
  for (let f = 0; f < m.counts.length; f++) {
    const s0 = starts[f], n = m.counts[f]
    for (let j = 0; j < n; j++) {
      const v = m.verts[s0 + j]
      if (!touched[v]) continue
      const u = m.verts[s0 + ((j + n - 1) % n)], w = m.verts[s0 + ((j + 1) % n)]
      const bu = isBev(f, (j + n - 1) % n), bw = isBev(f, j)
      const du = P(u).sub(P(v)).normalize(), dw = P(w).sub(P(v)).normalize()
      const sin = Math.max(0.2, du.clone().cross(dw).length())
      if (bw && !bu) noteSlide(v, u, 1 / sin)
      if (bu && !bw) noteSlide(v, w, 1 / sin)
    }
  }
  // Like Blender's Clamp Overlap, but even: if any cut would run past the middle of an edge,
  // the whole bevel narrows by the same amount, so short edges don't pinch.
  let fit = 1
  for (let f = 0; f < m.counts.length; f++) {
    const s0 = starts[f], n = m.counts[f]
    for (let j = 0; j < n; j++) {
      const v = m.verts[s0 + j]
      if (!touched[v]) continue
      const u = m.verts[s0 + ((j + n - 1) % n)], w = m.verts[s0 + ((j + 1) % n)]
      const bu = isBev(f, (j + n - 1) % n), bw = isBev(f, j)
      const per = (x: number): number => {
        const y = slideSum.get(v * nv + x)
        return y ? y.d / y.n : 1
      }
      const limit = (x: number): number => edgeLen(v, x) * (touched[x] ? 0.45 : 0.9)
      if (bu && bw) {
        const need = corner(f, u, v, w).along
        if (need > 1e-6) fit = Math.min(fit, (Math.min(edgeLen(v, u), edgeLen(v, w)) * 0.45) / (need * width))
      } else {
        if (!bu) fit = Math.min(fit, limit(u) / (per(u) * width))
        if (!bw) fit = Math.min(fit, limit(w) / (per(w) * width))
      }
    }
  }
  const narrowed = fit < 0.999
  width *= Math.min(1, fit)
  const slideVert = new Map<number, number>()
  const slide = (v: number, u: number): number => {
    const k = v * nv + u
    let id = slideVert.get(k)
    if (id !== undefined) return id
    const x = slideSum.get(k)
    const len = edgeLen(v, u)
    const d = Math.min(len * (touched[u] ? 0.45 : 0.9), (x ? x.d / x.n : 1) * width)
    id = add(P(v).add(P(u).sub(P(v)).normalize().multiplyScalar(d)), v)
    slideVert.set(k, id)
    return id
  }
  // Where the two offset lines meet inside a face whose both edges at a corner are bevelled.
  const inner = new Map<number, number>()
  const innerAt = (f: number, j: number): number => {
    const k = starts[f] + j
    let id = inner.get(k)
    if (id !== undefined) return id
    const s0 = starts[f], n = m.counts[f]
    const v = m.verts[s0 + j], u = m.verts[s0 + ((j + n - 1) % n)], w = m.verts[s0 + ((j + 1) % n)]
    id = add(P(v).addScaledVector(corner(f, u, v, w).by, width), v)
    inner.set(k, id)
    return id
  }
  // Each face corner at a touched point becomes one or two new points.
  const cornerPts = (f: number, j: number): number[] => {
    const s0 = starts[f], n = m.counts[f]
    const v = m.verts[s0 + j], u = m.verts[s0 + ((j + n - 1) % n)], w = m.verts[s0 + ((j + 1) % n)]
    const bu = isBev(f, (j + n - 1) % n), bw = isBev(f, j)
    if (bu && bw) return [innerAt(f, j)]
    if (bw) return [slide(v, u)]
    if (bu) return [slide(v, w)]
    return [slide(v, u), slide(v, w)]
  }
  const faceCorner = (f: number, v: number): number => {
    for (let j = 0; j < m.counts[f]; j++) if (m.verts[starts[f] + j] === v) return j
    return -1
  }
  const faces: number[][] = []
  for (let f = 0; f < m.counts.length; f++) {
    const ring: number[] = []
    for (let j = 0; j < m.counts[f]; j++) {
      const v = m.verts[starts[f] + j]
      if (touched[v]) ring.push(...cornerPts(f, j))
      else ring.push(v)
    }
    faces.push(ring)
    faceFrom.push(f)
  }
  // The strip across each bevelled edge, from the face that runs a→b to the one that runs b→a.
  // A rounded profile is a quadratic curve bending toward the old edge.
  const profile = new Map<number, number[]>()
  const runsAB = (f: number, a: number, b: number): boolean => {
    const j = faceCorner(f, a), n = m.counts[f]
    return j >= 0 && m.verts[starts[f] + ((j + 1) % n)] === b
  }
  const strip: number[] = []
  for (let i = 0; i < e.count; i++) {
    if (!bev[i]) continue
    const a = e.a[i], b = e.b[i]
    let f1 = e.f0[i], f2 = e.f1[i]
    if (!runsAB(f1, a, b)) [f1, f2] = [f2, f1]
    const ends = [a, b].map((v) => {
      const p1 = cornerPts(f1, faceCorner(f1, v))[0]
      const p2 = cornerPts(f2, faceCorner(f2, v))[0]
      const row = [p1]
      // The curve bends toward the old edge line, level with the ends: a round cross-section of the edge.
      const A = P(p1), B = P(p2)
      const pa = P(a), dir = P(b).sub(pa).normalize()
      const half = A.clone().add(B).multiplyScalar(0.5)
      const C = pa.clone().addScaledVector(dir, half.clone().sub(pa).dot(dir))
      for (let t = 1; t < segs; t++) {
        const x = t / segs
        row.push(add(A.clone().multiplyScalar((1 - x) * (1 - x)).addScaledVector(C, 2 * x * (1 - x)).addScaledVector(B, x * x), v))
      }
      row.push(p2)
      profile.set(i * 2 + (v === a ? 0 : 1), row)
      return row
    })
    const [ra, rb] = ends
    for (let t = 0; t < segs; t++) {
      strip.push(faces.length)
      faceFrom.push(f1)
      faces.push([rb[t], ra[t], ra[t + 1], rb[t + 1]])
    }
  }
  // Caps: around each touched point, the new points in order; three or more distinct need a face.
  /** The face on the other side of an edge, when it runs from `w` to `v`. */
  const across = (id: number, g: number, w: number, v: number): number => {
    const h = e.f0[id] === g ? e.f1[id] : e.f0[id]
    return h >= 0 && runsAB(h, w, v) ? h : -1
  }
  const caps: number[] = []
  /** Puts a cap's curve into the face beside it, in place of the straight side they share. False when they don't lie in one plane. */
  const intoSide = (ring: number[], beside: number[]): boolean => {
    const n = ring.length
    for (const g of beside) {
      const face = faces[g]
      for (let k = 0; k < face.length; k++) {
        const i = ring.indexOf(face[(k + 1) % face.length])
        if (i < 0 || ring[(i + 1) % n] !== face[k]) continue
        const N = faceNormal(g), at = P(face[k]), mids = Array.from({ length: n - 2 }, (_, t) => ring[(i + 2 + t) % n])
        if (mids.some((x) => Math.abs(P(x).sub(at).dot(N)) > width * 1e-3)) return false
        face.splice(k + 1, 0, ...mids)
        return true
      }
    }
    return false
  }
  const done = new Set<number>()
  for (let f = 0; f < m.counts.length; f++) {
    for (let j = 0; j < m.counts[f]; j++) {
      const v = m.verts[starts[f] + j]
      if (!touched[v] || done.has(v)) continue
      done.add(v)
      const loop: number[] = [], round: number[] = []
      let g = f, closed = false, cuts = 0
      for (let guard = 0; guard < 64; guard++) {
        const k = faceCorner(g, v), n = m.counts[g]
        loop.push(...cornerPts(g, k))
        round.push(g)
        const w = m.verts[starts[g] + ((k + 1) % n)]
        const id = e.side[starts[g] + k]
        if (bev[id]) {
          cuts++
          const row = profile.get(id * 2 + (v === e.a[id] ? 0 : 1))!
          // Each row runs from the face going a→b to the other one: forward when we leave that face.
          const forward = runsAB(g, e.a[id], e.b[id])
          const mids = row.slice(1, -1)
          loop.push(...(forward ? mids : mids.reverse()))
        }
        const h = across(id, g, w, v)
        if (h < 0) break
        if (h === f) {
          closed = true
          break
        }
        g = h
      }
      if (!closed) continue
      const ring = loop.filter((x, i) => x !== loop[(i + 1) % loop.length])
      if (new Set(ring).size < 3) continue
      ring.reverse()
      // Where one rounded edge ends at a flat side, the side itself takes the curve.
      if (cuts === 1 && ring.length === segs + 1 && intoSide(ring, round)) continue
      if (segs > 1 && ring.length > 4) {
        // A rounded corner: rings on the ball that best fits the rim, closing at a pole. The ball's
        // centre lies inward from the old corner; its radius is the rim's mean distance from it.
        const pts = ring.map(P)
        const c = pts.reduce((acc, x) => acc.add(x), new Vector3()).multiplyScalar(1 / pts.length)
        const V = P(v)
        // The rim's own normal (Newell), turned toward the old corner: the corner bulges that way.
        const N = new Vector3()
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i], b = pts[(i + 1) % pts.length]
          N.x += (a.y - b.y) * (a.z + b.z)
          N.y += (a.z - b.z) * (a.x + b.x)
          N.z += (a.x - b.x) * (a.y + b.y)
        }
        if (N.lengthSq() < 1e-18) N.copy(V).sub(c)
        N.normalize()
        if (V.clone().sub(c).dot(N) < 0) N.negate()
        const height = V.clone().sub(c).dot(N)
        const reach = pts.reduce((acc, x) => acc + x.distanceTo(c), 0) / pts.length
        // The ball's centre lies behind the rim, away from the corner; far away means a flat cap.
        let best = { err: Infinity, O: c.clone().addScaledVector(N, -reach * 1e3), R: reach * 1e3 }
        for (let i = 0; i <= 96; i++) {
          const O = c.clone().addScaledVector(N, (-reach * 4 * i) / 96)
          const d = pts.map((x) => x.distanceTo(O))
          const R = d.reduce((a, b) => a + b, 0) / d.length
          const err = d.reduce((a, b) => a + (b - R) * (b - R), 0)
          if (err < best.err - 1e-12) best = { err, O, R }
        }
        const { O, R } = best
        // Never past the old corner.
        const lift = Math.max(0, Math.min(R - O.clone().sub(c).dot(N) * -1, Math.max(0, height)))
        const pole = c.clone().addScaledVector(N, lift)
        const top = R + O.clone().sub(c).dot(N)
        const ratio = top > 1e-9 ? Math.min(1, lift / top) : 0
        const rings = Math.max(1, Math.floor(segs / 2))
        let prev = ring
        for (let k = 1; k < rings; k++) {
          const t = k / rings
          // Toward the pole, then out onto the ball (less where the pole was held back at the corner).
          const next = pts.map((x) => {
            const q = x.clone().lerp(pole, t)
            const onBall = q.clone().sub(O).setLength(R).add(O)
            return add(q.addScaledVector(onBall.sub(q), ratio), v)
          })
          for (let i = 0; i < ring.length; i++) {
            const j = (i + 1) % ring.length
            caps.push(faces.length)
            faceFrom.push(f)
            faces.push([prev[i], prev[j], next[j], next[i]])
          }
          prev = next
        }
        const mid = add(pole, v)
        for (let i = 0; i < ring.length; i++) {
          caps.push(faces.length)
          faceFrom.push(f)
          faces.push([prev[i], prev[(i + 1) % ring.length], mid])
        }
      } else {
        caps.push(faces.length)
        faceFrom.push(f)
        faces.push(ring)
      }
    }
  }
  return { pos, faces, strip, caps, vertFrom, faceFrom, narrowed, width }
}

// ── Cuts ───────────────────────────────────────────────────────────────────

/** Inserts points into faces along their sides: `cuts` maps an edge (by its two vertices) to new vertices from a to b. */
function insertOnEdges(faces: number[][], faceUv: number[][] | null, cuts: Map<string, { a: number; vs: number[]; ts: number[] }>): void {
  for (let f = 0; f < faces.length; f++) {
    const ring = faces[f]
    const uv = faceUv?.[f]
    const out: number[] = [], outUv: number[] = []
    for (let k = 0; k < ring.length; k++) {
      const u = ring[k], v = ring[(k + 1) % ring.length]
      out.push(u)
      if (uv) outUv.push(uv[k * 2], uv[k * 2 + 1])
      const cut = cuts.get(u < v ? `${u},${v}` : `${v},${u}`)
      if (!cut) continue
      const forward = cut.a === u
      const order = cut.vs.map((x, i) => ({ x, t: cut.ts[i] }))
      if (!forward) order.reverse()
      for (const { x, t } of order) {
        out.push(x)
        if (uv) {
          const tt = forward ? t : 1 - t
          const k2 = (k + 1) % ring.length
          outUv.push(uv[k * 2] + (uv[k2 * 2] - uv[k * 2]) * tt, uv[k * 2 + 1] + (uv[k2 * 2 + 1] - uv[k * 2 + 1]) * tt)
        }
      }
    }
    faces[f] = out
    if (faceUv && uv) faceUv[f] = outUv
  }
}

/** Splits a face along the chord between two of its corners (by position in the ring). */
function splitFace(ring: number[], i: number, j: number): [number[], number[]] {
  const a = Math.min(i, j), b = Math.max(i, j)
  return [ring.slice(a, b + 1), [...ring.slice(b), ...ring.slice(0, a + 1)]]
}

function runKnife(s: EditState, o: Extract<EditOp, { op: 'knife' }>): void {
  const axis = o.axis ?? 'x'
  const m: PolyMesh = { ...s.mesh }
  const { min, max } = polyBounds(m)
  const plane = min[axis] + (max[axis] - min[axis]) * (o.at ?? 0.5)
  s.mesh = cutPlane(m, axis, plane)
  s.sel = emptySelection()
}

/** Cuts every face the plane `axis = value` passes through. */
function cutPlane(m: PolyMesh, axis: Axis, value: number): PolyMesh {
  const ai = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
  const starts = faceStarts(m)
  const e = polyEdges(m, starts)
  const nv = vertexCount(m)
  const { min, max } = polyBounds(m)
  const eps = Math.max(1e-5, max.distanceTo(min) * 1e-6)
  const side = (v: number): number => {
    const d = m.pos[v * 3 + ai] - value
    return Math.abs(d) <= eps ? 0 : Math.sign(d)
  }
  const pos = Array.from(m.pos)
  const cuts = new Map<string, { a: number; vs: number[]; ts: number[] }>()
  const onPlane = new Set<number>()
  for (let v = 0; v < nv; v++) if (side(v) === 0) onPlane.add(v)
  for (let i = 0; i < e.count; i++) {
    const a = e.a[i], b = e.b[i]
    const sa = side(a), sb = side(b)
    if (sa === 0 || sb === 0 || sa === sb) continue
    const t = (value - m.pos[a * 3 + ai]) / (m.pos[b * 3 + ai] - m.pos[a * 3 + ai])
    const id = pos.length / 3
    for (let k = 0; k < 3; k++) pos.push(m.pos[a * 3 + k] + (m.pos[b * 3 + k] - m.pos[a * 3 + k]) * t)
    onPlane.add(id)
    cuts.set(`${a},${b}`, { a, vs: [id], ts: [t] })
  }
  const grown: PolyMesh = { ...m, pos: Float32Array.from(pos), crease: cutCreases(m, cuts) }
  const { faces, faceUv } = facesOf(m, starts)
  insertOnEdges(faces, faceUv, cuts)
  const outFaces: number[][] = [], outUv: number[][] | null = faceUv ? [] : null
  faces.forEach((ring, f) => {
    const hits: number[] = []
    ring.forEach((v, k) => {
      if (onPlane.has(v)) hits.push(k)
    })
    if (hits.length === 2 && (hits[1] - hits[0]) % ring.length !== 1 && (hits[0] + ring.length - hits[1]) % ring.length !== 1) {
      const [p, q] = splitFace(ring, hits[0], hits[1])
      outFaces.push(p, q)
      if (outUv && faceUv) {
        const uv = faceUv[f]
        const [pu, qu] = splitFace(ring.map((_, k) => k), hits[0], hits[1])
        outUv.push(pu.flatMap((k) => [uv[k * 2], uv[k * 2 + 1]]), qu.flatMap((k) => [uv[k * 2], uv[k * 2 + 1]]))
      }
    } else {
      outFaces.push(ring)
      if (outUv && faceUv) outUv.push(faceUv[f])
    }
  })
  return rebuild(grown, outFaces, outUv)
}

/**
 * The edge of face `f` nearest `point` (true space). Without a point, the edge a loop running along `along`
 * goes through: one lying that way from the centre (a face loop crosses it), or with `parallel` one
 * pointing that way (an edge loop runs along it).
 */
function faceEdgeNear(m: PolyMesh, starts: Uint32Array, e: PolyEdges, f: number, point?: V3, along?: Axis | V3, parallel = false): number {
  if (!Number.isInteger(f) || f < 0 || f >= m.counts.length) bad(`There is no face ${f}.`)
  const s0 = starts[f], n = starts[f + 1] - s0
  const c = faceCentre(m, f, starts, new Vector3())
  const p = point !== undefined ? vec(point) : null
  const dir = p ? null : typeof along === 'string' ? AXES[along].clone() : along !== undefined ? vec(along).normalize() : AXES.x.clone()
  let best = e.side[s0], bestScore = Infinity
  for (let j = 0; j < n; j++) {
    const a = at(m, m.verts[s0 + j]), b = at(m, m.verts[s0 + ((j + 1) % n)])
    const mid = a.clone().add(b).multiplyScalar(0.5)
    let score: number
    if (p) {
      // Distance from the point to the edge segment.
      const ab = b.clone().sub(a)
      const t = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / Math.max(1e-12, ab.lengthSq())))
      score = a.clone().addScaledVector(ab, t).distanceTo(p)
    } else score = -Math.abs((parallel ? b.clone().sub(a) : mid.sub(c)).normalize().dot(dir!))
    if (score < bestScore) {
      bestScore = score
      best = e.side[s0 + j]
    }
  }
  return best
}

/** The ring of quads crossing `start`, walked both ways: the faces, and each crossed edge with the end on one side. */
function quadRing(m: PolyMesh, starts: Uint32Array, e: PolyEdges, start: number): { ringEdges: { edge: number; a: number }[]; ringFaces: Set<number> } {
  const ringEdges: { edge: number; a: number }[] = [{ edge: start, a: e.a[start] }]
  const ringFaces = new Set<number>()
  const walk = (startFace: number): void => {
    let edge = start
    let a = e.a[start]
    let f = startFace
    for (let guard = 0; guard < 100000 && f >= 0; guard++) {
      if (ringFaces.has(f) || m.counts[f] !== 4) return
      const s0 = starts[f]
      let k = -1
      for (let j = 0; j < 4; j++) if (e.side[s0 + j] === edge) k = j
      if (k < 0) return
      ringFaces.add(f)
      const p = m.verts[s0 + k]
      const r = m.verts[s0 + ((k + 2) % 4)], sv = m.verts[s0 + ((k + 3) % 4)]
      // p pairs with s, q with r: the far side runs s→r for an edge running p→q.
      const sideA = a === p ? sv : r
      const next = e.side[s0 + ((k + 2) % 4)]
      if (next === start) return
      ringEdges.push({ edge: next, a: sideA })
      edge = next
      a = sideA
      f = e.f0[next] === f ? e.f1[next] : e.f0[next]
    }
  }
  walk(e.f0[start])
  if (e.f1[start] >= 0) walk(e.f1[start])
  return { ringEdges, ringFaces }
}

/** The points of the edge loop through `start`, continued straight through points with four edges. */
function edgeLoop(m: PolyMesh, e: PolyEdges, start: number): Set<number> {
  const out = new Set<number>([e.a[start], e.b[start]])
  // Edges and faces around each point.
  const nv = vertexCount(m)
  const vEdges: number[][] = Array.from({ length: nv }, () => [])
  for (let i = 0; i < e.count; i++) {
    vEdges[e.a[i]].push(i)
    vEdges[e.b[i]].push(i)
  }
  const shares = (x: number, y: number): boolean => {
    const fx = [e.f0[x], e.f1[x]], fy = [e.f0[y], e.f1[y]]
    return fx.some((f) => f >= 0 && fy.includes(f))
  }
  const go = (from: number, v: number, edge: number): void => {
    for (let guard = 0; guard < 100000; guard++) {
      const around = vEdges[v]
      if (around.length !== 4) return
      // Straight on: the edge that shares no face with the one we came along.
      const next = around.find((x) => x !== edge && !shares(x, edge))
      if (next === undefined) return
      const w = e.a[next] === v ? e.b[next] : e.a[next]
      if (out.has(w)) {
        out.add(w)
        return
      }
      out.add(w)
      from = v
      v = w
      edge = next
    }
    void from
  }
  go(e.a[start], e.b[start], start)
  go(e.b[start], e.a[start], start)
  return out
}

function runLoopCut(s: EditState, o: Extract<EditOp, { op: 'loop_cut' }>): void {
  const m = s.mesh
  const axis = o.around ?? 'y'
  const cutsN = Math.max(1, Math.min(32, Math.round(o.cuts ?? 1)))
  const starts = faceStarts(m)
  const e = polyEdges(m, starts)
  const { min, max } = polyBounds(m)
  const plane = min[axis] + (max[axis] - min[axis]) * (o.at ?? 0.5)
  // Start from the edge closest to the plane that runs along the axis and crosses it,
  // or from the edge of the given face nearest the given point (the one under the pointer).
  let best = o.face !== undefined ? faceEdgeNear(m, starts, e, o.face, o.point, o.along) : -1
  let bestScore = best >= 0 ? -1 : Infinity
  const ax = AXES[axis]
  for (let i = 0; i < e.count && bestScore >= 0; i++) {
    const a = at(m, e.a[i]), b = at(m, e.b[i])
    const lo = Math.min(a[axis], b[axis]), hi = Math.max(a[axis], b[axis])
    if (plane < lo - 1e-6 || plane > hi + 1e-6) continue
    const d = b.clone().sub(a)
    const len = d.length()
    if (!len) continue
    const along = Math.abs(d.dot(ax)) / len
    if (along < 0.5) continue
    const mid = (lo + hi) / 2
    const score = Math.abs(mid - plane) / Math.max(1e-6, hi - lo) + (1 - along)
    if (score < bestScore) {
      bestScore = score
      best = i
    }
  }
  if (best < 0) bad(`Loop cut: no edges run along ${axis} across ${Math.round((o.at ?? 0.5) * 100)}% of the model.`)
  const { ringEdges, ringFaces } = quadRing(m, starts, e, best)
  // New vertices on each ring edge, at the plane for one cut, evenly spaced for more.
  const pos = Array.from(m.pos)
  const cuts = new Map<string, { a: number; vs: number[]; ts: number[] }>()
  for (const { edge, a } of ringEdges) {
    const b = e.a[edge] === a ? e.b[edge] : e.a[edge]
    const pa = at(m, a), pb = at(m, b)
    const ts: number[] = []
    if (cutsN === 1 && o.at !== undefined && o.face === undefined && Math.abs(pb[axis] - pa[axis]) > 1e-9) ts.push(Math.min(0.98, Math.max(0.02, (plane - pa[axis]) / (pb[axis] - pa[axis]))))
    else for (let i = 1; i <= cutsN; i++) ts.push(i / (cutsN + 1))
    const vs: number[] = []
    for (const t of ts) {
      vs.push(pos.length / 3)
      pos.push(pa.x + (pb.x - pa.x) * t, pa.y + (pb.y - pa.y) * t, pa.z + (pb.z - pa.z) * t)
    }
    cuts.set(`${Math.min(a, b)},${Math.max(a, b)}`, { a, vs, ts })
  }
  const { faces, faceUv } = facesOf(m, starts)
  insertOnEdges(faces, faceUv, cuts)
  // Each ring quad now has `cuts` extra points on two opposite sides: split it into strips.
  const outFaces: number[][] = [], outUv: number[][] | null = faceUv ? [] : null
  const cutVerts = new Set<number>()
  for (const c of cuts.values()) for (const v of c.vs) cutVerts.add(v)
  faces.forEach((ring, f) => {
    if (!ringFaces.has(f)) {
      outFaces.push(ring)
      if (outUv && faceUv) outUv.push(faceUv[f])
      return
    }
    // The ring has 4 + 2n corners: corner, n cuts, corner, corner, n cuts, corner.
    let k0 = -1
    for (let k = 0; k < ring.length; k++) if (!cutVerts.has(ring[k]) && cutVerts.has(ring[(k + 1) % ring.length])) { k0 = k; break }
    const n = cutsN
    const L = ring.length
    const idx = (k: number): number => (k0 + k + L) % L
    // Side A: idx(0), cuts idx(1..n), idx(n+1); then idx(n+2), side B back: cuts idx(n+3..2n+2), idx(2n+3) = idx(-1).
    const sideA = Array.from({ length: n + 2 }, (_, i) => idx(i))
    const sideB = Array.from({ length: n + 2 }, (_, i) => idx(L - 1 - i))
    for (let i = 0; i <= n; i++) {
      const quad = [sideA[i], sideA[i + 1], sideB[i + 1], sideB[i]]
      outFaces.push(quad.map((k) => ring[k]))
      if (outUv && faceUv) outUv.push(quad.flatMap((k) => [faceUv[f][k * 2], faceUv[f][k * 2 + 1]]))
    }
  })
  s.mesh = rebuild({ ...m, pos: Float32Array.from(pos), crease: cutCreases(m, cuts) }, outFaces, outUv)
  s.sel = { verts: cutVerts, faces: new Set() }
}

// ── Holes: fill and bridge ─────────────────────────────────────────────────

/** Open-edge loops, each in the order a face filling it would run. */
function holeLoops(m: PolyMesh, starts: Uint32Array): number[][] {
  const e = polyEdges(m, starts)
  const next = new Map<number, number>()
  for (let f = 0; f < m.counts.length; f++) {
    const s = starts[f], end = starts[f + 1]
    for (let c = s; c < end; c++) {
      if (e.f1[e.side[c]] !== -1) continue
      const u = m.verts[c], v = m.verts[c + 1 < end ? c + 1 : s]
      // The face runs u→v, so the hole runs v→u.
      next.set(v, u)
    }
  }
  const loops: number[][] = []
  const done = new Set<number>()
  for (const startV of next.keys()) {
    if (done.has(startV)) continue
    const loop: number[] = []
    let v: number | undefined = startV
    while (v !== undefined && !done.has(v)) {
      done.add(v)
      loop.push(v)
      v = next.get(v)
    }
    if (v === startV && loop.length >= 3) loops.push(loop)
  }
  return loops
}

function runFill(s: EditState): void {
  const m = s.mesh
  const starts = faceStarts(m)
  const sel = s.sel.verts
  const loops = holeLoops(m, starts).filter((l) => !sel.size || l.every((v) => sel.has(v)))
  if (!loops.length) bad('Fill: no open holes among the selected vertices.')
  const { faces, faceUv } = facesOf(m, starts)
  const first = faces.length
  for (const l of loops) {
    faces.push(l)
    faceUv?.push(l.flatMap(() => [0, 0]))
  }
  s.mesh = rebuild(m, faces, faceUv)
  s.sel = { faces: new Set(loops.map((_, i) => first + i)), verts: new Set(loops.flat()) }
  s.notes.push(`Filled ${loops.length} hole${loops.length === 1 ? '' : 's'}.`)
}

function deleteFaces(m: PolyMesh, drop: Set<number>): PolyMesh {
  const starts = faceStarts(m)
  const { faces, faceUv } = facesOf(m, starts)
  const keep = faces.map((_, f) => !drop.has(f))
  return cleanFaces(rebuild(m, faces.filter((_, f) => keep[f]), faceUv ? faceUv.filter((_, f) => keep[f]) : null))
}

function runBridge(s: EditState): void {
  let m = s.mesh
  let sel = s.sel.verts
  if (s.sel.faces.size) {
    // Faces picked: they go, and the holes they leave are joined.
    const verts = vertsOfFaces(m, s.sel.faces)
    const pts = [...verts].map((v) => at(m, v))
    m = deleteFaces(m, s.sel.faces)
    sel = new Set<number>()
    for (let v = 0; v < vertexCount(m); v++) if (pts.some((p) => p.distanceToSquared(at(m, v)) < 1e-10)) sel.add(v)
  }
  const starts = faceStarts(m)
  const loops = holeLoops(m, starts).filter((l) => l.every((v) => sel.has(v)))
  if (loops.length !== 2) bad(`Bridge needs exactly two open loops in the selection; there ${loops.length === 1 ? 'is 1' : `are ${loops.length}`}.`)
  const [A, B] = loops
  if (A.length !== B.length) bad(`Bridge: the two loops have ${A.length} and ${B.length} vertices; they need the same number.`)
  const n = A.length
  // Pair a_i with b_(k - i), picking k for the shortest connections.
  let bestK = 0, best = Infinity
  for (let k = 0; k < n; k++) {
    let d = 0
    for (let i = 0; i < n; i++) d += at(m, A[i]).distanceTo(at(m, B[(k - i + n * 2) % n]))
    if (d < best) {
      best = d
      bestK = k
    }
  }
  const { faces, faceUv } = facesOf(m, starts)
  const first = faces.length
  for (let i = 0; i < n; i++) {
    const a0 = A[i], a1 = A[(i + 1) % n]
    const b0 = B[(bestK - i + n * 2) % n], b1 = B[(bestK - i - 1 + n * 2) % n]
    // The new side runs the way the hole does, against the face already on that edge.
    faces.push([a0, a1, b1, b0])
    faceUv?.push([0, 0, 0, 0, 0, 0, 0, 0])
  }
  s.mesh = rebuild(m, faces, faceUv)
  s.sel = { faces: new Set(Array.from({ length: n }, (_, i) => first + i)), verts: new Set([...A, ...B]) }
}

// ── Merge, delete, flip, smooth ────────────────────────────────────────────

function runMerge(s: EditState, o: Extract<EditOp, { op: 'merge' }>): void {
  const m = s.mesh
  const nv = vertexCount(m)
  const target = new Int32Array(nv).map((_, i) => i)
  const pos = m.pos.slice()
  let merged = 0
  if (o.distance !== undefined) {
    // Weld: vertices closer than the distance join, within the selection (or everywhere).
    const pool = s.sel.verts.size ? [...s.sel.verts] : Array.from({ length: nv }, (_, i) => i)
    const d = Math.max(1e-6, o.distance)
    const grid = new Map<string, number[]>()
    const p = new Vector3()
    for (const v of pool) {
      at(m, v, p)
      const key = `${Math.floor(p.x / d)},${Math.floor(p.y / d)},${Math.floor(p.z / d)}`
      ;(grid.get(key) ?? grid.set(key, []).get(key)!).push(v)
    }
    const find = (v: number): number => (target[v] === v ? v : (target[v] = find(target[v])))
    for (const v of pool) {
      at(m, v, p)
      const cx = Math.floor(p.x / d), cy = Math.floor(p.y / d), cz = Math.floor(p.z / d)
      for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
        for (const u of grid.get(`${cx + x},${cy + y},${cz + z}`) ?? []) {
          if (u <= v || at(m, u).distanceTo(p) > d) continue
          const ru = find(u), rv = find(v)
          if (ru !== rv) {
            target[Math.max(ru, rv)] = Math.min(ru, rv)
            merged++
          }
        }
      }
    }
    for (let v = 0; v < nv; v++) target[v] = find(v)
  } else {
    const sel = [...pickedVerts(s, false, 'Merge')].sort((a, b) => a - b)
    if (sel.length < 2) bad('Merge needs two or more selected vertices.')
    const into = sel[0]
    const c = o.at === 'first' ? at(m, into) : selectionCentre(m, new Set(sel))
    put(pos, into, c)
    for (const v of sel.slice(1)) target[v] = into
    merged = sel.length - 1
  }
  const verts = m.verts.map((v) => target[v])
  const before = { ...m, pos, verts, crease: remapCreases(m.crease, target) }
  // Remember where the kept vertex is, to select it after renumbering.
  const keep = new Vector3()
  const kept = o.distance === undefined ? at(before, target[[...s.sel.verts][0]], keep) : null
  s.mesh = cleanFaces(before)
  s.notes.push(`Merged ${merged} vertex${merged === 1 ? '' : 'es'}.`)
  s.sel = emptySelection()
  if (kept) for (let v = 0; v < vertexCount(s.mesh); v++) if (at(s.mesh, v).distanceToSquared(kept) < 1e-10) s.sel.verts.add(v)
}

function runDelete(s: EditState, o: Extract<EditOp, { op: 'delete' }>): void {
  const m = s.mesh
  const starts = faceStarts(m)
  let drop: Set<number>
  if ((o.what ?? (s.sel.faces.size ? 'faces' : 'verts')) === 'faces') drop = pickedFaces(s, false, 'Delete')
  else {
    const sel = pickedVerts(s, false, 'Delete')
    drop = new Set()
    for (let f = 0; f < m.counts.length; f++) for (let c = starts[f]; c < starts[f + 1]; c++) if (sel.has(m.verts[c])) { drop.add(f); break }
  }
  if (drop.size >= m.counts.length) bad('Delete would remove every face. Delete the object instead.')
  s.mesh = deleteFaces(m, drop)
  s.notes.push(`Deleted ${drop.size} face${drop.size === 1 ? '' : 's'}.`)
  s.sel = emptySelection()
}

function runFlip(s: EditState): void {
  const m = s.mesh
  const faces = pickedFaces(s, true, 'Flip')
  const starts = faceStarts(m)
  const verts = m.verts.slice()
  const uv = m.uv?.slice()
  for (const f of faces) {
    const a = starts[f], b = starts[f + 1]
    // Keep the first corner, reverse the rest: the same face, the other way round.
    const ring = Array.from(m.verts.subarray(a, b))
    const ringUv = m.uv ? Array.from({ length: b - a }, (_, k) => [m.uv![(a + k) * 2], m.uv![(a + k) * 2 + 1]]) : null
    for (let k = 0; k < b - a; k++) {
      const j = k === 0 ? 0 : b - a - k
      verts[a + k] = ring[j]
      if (uv && ringUv) {
        uv[(a + k) * 2] = ringUv[j][0]
        uv[(a + k) * 2 + 1] = ringUv[j][1]
      }
    }
  }
  s.mesh = { ...m, verts, ...(uv ? { uv } : {}) }
}

function neighbours(m: PolyMesh): number[][] {
  const e = polyEdges(m)
  const out: number[][] = Array.from({ length: vertexCount(m) }, () => [])
  for (let i = 0; i < e.count; i++) {
    out[e.a[i]].push(e.b[i])
    out[e.b[i]].push(e.a[i])
  }
  return out
}

function runSmooth(s: EditState, o: Extract<EditOp, { op: 'smooth' }>): void {
  const m = s.mesh
  const sel = pickedVerts(s, true, 'Smooth')
  const nb = neighbours(m)
  const e = polyEdges(m)
  const open = new Set<number>()
  for (let i = 0; i < e.count; i++) if (e.f1[i] === -1) open.add(e.a[i]), open.add(e.b[i])
  const k = Math.max(0, Math.min(1, o.factor ?? 0.5))
  let pos = m.pos.slice()
  for (let it = 0; it < Math.max(1, Math.min(100, o.iterations ?? 3)); it++) {
    const next = pos.slice()
    for (const v of sel) {
      if (open.has(v) || !nb[v].length) continue
      for (let c = 0; c < 3; c++) {
        let avg = 0
        for (const u of nb[v]) avg += pos[u * 3 + c]
        avg /= nb[v].length
        next[v * 3 + c] = pos[v * 3 + c] + (avg - pos[v * 3 + c]) * k
      }
    }
    pos = next
  }
  s.mesh = { ...m, pos }
}

function runSymmetrize(s: EditState, o: Extract<EditOp, { op: 'symmetrize' }>): void {
  const axis = o.axis ?? 'x'
  const ai = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
  const keepSign = o.keep === '-' ? -1 : 1
  let m = cutPlane(s.mesh, axis, 0)
  const starts = faceStarts(m)
  const c = new Vector3()
  const drop = new Set<number>()
  for (let f = 0; f < m.counts.length; f++) if (faceCentre(m, f, starts, c).getComponent(ai) * keepSign < 0) drop.add(f)
  if (drop.size === m.counts.length) bad(`Symmetrize: nothing on the ${keepSign > 0 ? '+' : '-'}${axis} side to keep.`)
  m = deleteFaces(m, drop)
  const nv = vertexCount(m)
  const { min, max } = polyBounds(m)
  const eps = Math.max(1e-5, max.distanceTo(min) * 1e-5)
  // Copies of every vertex off the plane, mirrored; vertices on the plane are shared.
  const twin = new Int32Array(nv)
  const pos = Array.from(m.pos)
  for (let v = 0; v < nv; v++) {
    const x = m.pos[v * 3 + ai]
    if (Math.abs(x) <= eps) {
      pos[v * 3 + ai] = 0
      twin[v] = v
      continue
    }
    twin[v] = pos.length / 3
    const p = [m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2]]
    p[ai] = -p[ai]
    pos.push(...p)
  }
  const st = faceStarts(m)
  const { faces, faceUv } = facesOf(m, st)
  const n = faces.length
  for (let f = 0; f < n; f++) {
    // Mirrored faces run the other way round to keep pointing out.
    faces.push(faces[f].map((v) => twin[v]).reverse())
    if (faceUv) {
      const uv = faceUv[f]
      const k = uv.length / 2
      faceUv.push(Array.from({ length: k }, (_, i) => [uv[(k - 1 - i) * 2], uv[(k - 1 - i) * 2 + 1]]).flat())
    }
  }
  const crease = m.crease && {
    e: Uint32Array.from([...m.crease.e, ...Array.from(m.crease.e, (v) => twin[v])]),
    w: Float32Array.from([...m.crease.w, ...m.crease.w])
  }
  s.mesh = cleanFaces(rebuild({ ...m, pos: Float32Array.from(pos), crease }, faces, faceUv))
  s.sel = emptySelection()
}

function runCrease(s: EditState, o: Extract<EditOp, { op: 'crease' }>): void {
  const m = s.mesh
  const w = Math.max(0, Math.min(1, o.weight ?? 1))
  const starts = faceStarts(m)
  const e = polyEdges(m, starts)
  const nv = vertexCount(m)
  const sel = s.sel.verts.size ? s.sel.verts : s.sel.faces.size ? vertsOfFaces(m, s.sel.faces, starts) : null
  if (!sel && o.angle === undefined && !o.border) bad('Crease needs picked edges (pick both ends of each), or angle or border to find them.')
  const fn = o.angle !== undefined ? faceNormals(m, starts) : null
  const cos = Math.cos(Math.max(0, Math.min(180, o.angle ?? 0)) * DEG)
  const map = creaseMap(m)
  let n = 0
  for (let i = 0; i < e.count; i++) {
    const a = e.a[i], b = e.b[i]
    if (sel && !(sel.has(a) && sel.has(b))) continue
    if (fn || o.border) {
      let hit = !!o.border && e.f1[i] < 0
      if (fn && !hit && e.f1[i] >= 0) {
        const f = e.f0[i] * 3, g = e.f1[i] * 3
        const dot = fn[f] * fn[g] + fn[f + 1] * fn[g + 1] + fn[f + 2] * fn[g + 2]
        hit = dot < cos * (Math.hypot(fn[f], fn[f + 1], fn[f + 2]) * Math.hypot(fn[g], fn[g + 1], fn[g + 2]))
      }
      if (!hit) continue
    }
    if (w > 0) map.set(creaseKey(nv, a, b), w)
    else map.delete(creaseKey(nv, a, b))
    n++
  }
  if (!n) bad(sel ? 'No edge has both ends picked.' : 'No edges matched.')
  s.mesh = { ...m, crease: creasesFrom(map, nv) }
  s.notes.push(w > 0 ? `Creased ${n} edge${n === 1 ? '' : 's'} at ${Math.round(w * 100)}%.` : `Took the crease off ${n} edge${n === 1 ? '' : 's'}.`)
}

// ── Running a list ─────────────────────────────────────────────────────────

const OPS = new Set([
  'select', 'move', 'scale', 'rotate', 'extrude', 'inset', 'loop_cut', 'knife', 'bridge', 'bevel', 'merge', 'fill', 'delete', 'flip', 'smooth',
  'subdivide', 'triangulate', 'quads', 'shade', 'symmetrize', 'crease'
])
export const EDIT_OPS = [...OPS]

export function runEdit(s: EditState, o: EditOp): void {
  // Normals kept from the surface a mesh was cut from hold only while its faces stay as they are.
  if (o.op !== 'select' && o.op !== 'place_uv' && s.mesh.nrm) {
    s.mesh = { ...s.mesh }
    delete s.mesh.nrm
  }
  const m = s.mesh
  switch (o.op) {
    case 'select':
      s.sel = runSelect(s, o)
      return
    case 'place_uv':
      if (o.uv.length !== m.verts.length * 2) bad('The layout is for another shape.')
      s.mesh = { ...m, uv: o.uv }
      return
    case 'move': {
      let d: Vector3
      if (o.along === 'normal') {
        const starts = faceStarts(m)
        const faces = s.sel.faces.size ? s.sel.faces : facesOfVerts(m, pickedVerts(s, false, 'Move'), starts)
        d = regionNormal(m, faces, starts).multiplyScalar(o.distance ?? 10)
      } else d = vec(o.by)
      transformVerts(s, (p) => p.add(d), o.proportional, o.symmetry, 'Move')
      return
    }
    case 'scale': {
      const by = o.by
      const k = typeof by === 'number' ? new Vector3(by, by, by) : Array.isArray(by) ? new Vector3(by[0] ?? 1, by[1] ?? 1, by[2] ?? 1) : new Vector3(by?.x ?? 1, by?.y ?? 1, by?.z ?? 1)
      const c = o.about === 'object' ? new Vector3() : selectionCentre(m, pickedVerts(s, false, 'Scale'))
      transformVerts(s, (p) => p.sub(c).multiply(k).add(c), o.proportional, o.symmetry, 'Scale')
      return
    }
    case 'rotate': {
      // Either turns about x, y and z in degrees, or `degrees` about any `around` direction.
      const q =
        o.around !== undefined && o.degrees !== undefined
          ? new Quaternion().setFromAxisAngle(typeof o.around === 'string' ? AXES[o.around].clone() : vec(o.around).normalize(), o.degrees * DEG)
          : new Quaternion()
              .setFromAxisAngle(AXES.z, (o.z ?? 0) * DEG)
              .multiply(new Quaternion().setFromAxisAngle(AXES.y, (o.y ?? 0) * DEG))
              .multiply(new Quaternion().setFromAxisAngle(AXES.x, (o.x ?? 0) * DEG))
      const rot = new Matrix4().makeRotationFromQuaternion(q)
      const c = o.about === 'object' ? new Vector3() : selectionCentre(m, pickedVerts(s, false, 'Rotate'))
      transformVerts(s, (p) => p.sub(c).applyMatrix4(rot).add(c), o.proportional, o.symmetry, 'Rotate')
      return
    }
    case 'extrude':
      return runExtrude(s, o)
    case 'inset':
      return runInset(s, o)
    case 'loop_cut':
      return runLoopCut(s, o)
    case 'knife':
      return runKnife(s, o)
    case 'bridge':
      return runBridge(s)
    case 'bevel':
      return runBevel(s, o)
    case 'merge':
      return runMerge(s, o)
    case 'fill':
      return runFill(s)
    case 'delete':
      return runDelete(s, o)
    case 'flip':
      return runFlip(s)
    case 'smooth':
      return runSmooth(s, o)
    case 'subdivide': {
      const levels = Math.max(1, Math.min(4, Math.round(o.levels ?? 1)))
      if (m.counts.length * 4 ** levels > 400_000) bad(`Subdivide: ${levels} levels would make over 400k faces.`)
      s.mesh = catmullClark(m, levels, o.smooth !== false)
      s.sel = emptySelection()
      return
    }
    case 'triangulate': {
      const starts = faceStarts(m)
      const faces: number[][] = []
      const uv: number[] = []
      for (let f = 0; f < m.counts.length; f++) {
        const a = starts[f], n = m.counts[f]
        for (let k = 1; k + 1 < n; k++) {
          faces.push([m.verts[a], m.verts[a + k], m.verts[a + k + 1]])
          if (m.uv) for (const c of [a, a + k, a + k + 1]) uv.push(m.uv[c * 2], m.uv[c * 2 + 1])
        }
      }
      s.mesh = polyFromFaces(m.pos, faces, { ...(m.mask ? { mask: m.mask } : {}), ...(m.crease ? { crease: m.crease } : {}), ...(m.smooth !== undefined ? { smooth: m.smooth } : {}), ...(m.uv ? { uv: Float32Array.from(uv) } : {}) })
      s.sel = emptySelection()
      return
    }
    case 'quads':
      s.mesh = trisToQuads(m, o.angle ?? 2)
      s.sel = emptySelection()
      return
    case 'shade':
      s.mesh = { ...m, smooth: o.smooth === true ? 180 : o.smooth === false ? 0 : Math.max(0, Math.min(180, o.smooth ?? 30)) }
      return
    case 'symmetrize':
      return runSymmetrize(s, o)
    case 'crease':
      return runCrease(s, o)
    default:
      bad(`Unknown edit "${(o as { op: string }).op}". Edits: ${EDIT_OPS.join(', ')}.`)
  }
}

/** Runs a list of edits in order. Throws EditError naming the step that failed. */
export function runEdits(mesh: PolyMesh, ops: EditOp[], sel = emptySelection()): EditState {
  const s: EditState = { mesh, sel, notes: [] }
  ops.forEach((o, i) => {
    try {
      runEdit(s, o)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new EditError(`Step ${i + 1} (${o.op}): ${msg}`)
    }
  })
  return s
}
