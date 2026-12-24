// Polygon meshes for edit mode and sculpting. A PolyMesh keeps one position
// per vertex and faces of any size (quads mostly), the way Blender's edit mode
// sees a model, so loops, extrusions and Catmull-Clark subdivision work on the
// shape as it was built rather than on its triangles. Texture coordinates live
// per face corner, so seams survive; a sculpt mask lives per vertex.
//
// Positions are in whatever space the caller works in: true pixels while
// editing, the object's unit frame (divided by its size) when stored.

import { BufferAttribute, BufferGeometry, Vector3 } from 'three'

export interface PolyMesh {
  /** xyz per vertex. */
  pos: Float32Array
  /** Corners per face. */
  counts: Uint32Array
  /** Vertex ids, face after face, counter-clockwise seen from outside. */
  verts: Uint32Array
  /** uv per face corner (two numbers per entry of `verts`). */
  uv?: Float32Array
  /** Sculpt mask per vertex, 0 free to 1 held. */
  mask?: Float32Array
  /** Faces meeting at less than this many degrees shade smooth. Default 30; 180 is smooth all over. */
  smooth?: number
  /** Edges that stay sharp when the mesh is subdivided. */
  crease?: Creases
  /**
   * Shading normal per face corner, unit length, kept from a finer or smoother
   * surface the mesh was cut from. Any edit that moves or rebuilds faces drops them.
   */
  nrm?: Float32Array
}

/** Crease weights on edges: two vertex ids per edge (in either order), and how sharp it is, 0 (smooth) to 1 (stays a hard edge). */
export interface Creases {
  e: Uint32Array
  w: Float32Array
}

export const vertexCount = (m: PolyMesh): number => m.pos.length / 3
export const faceCount = (m: PolyMesh): number => m.counts.length

/** Where each face's corners start in `verts`, with the total at the end. */
export function faceStarts(m: PolyMesh): Uint32Array {
  const s = new Uint32Array(m.counts.length + 1)
  for (let f = 0; f < m.counts.length; f++) s[f + 1] = s[f] + m.counts[f]
  return s
}

export function clonePoly(m: PolyMesh): PolyMesh {
  return {
    pos: m.pos.slice(),
    counts: m.counts.slice(),
    verts: m.verts.slice(),
    ...(m.uv ? { uv: m.uv.slice() } : {}),
    ...(m.mask ? { mask: m.mask.slice() } : {}),
    ...(m.crease ? { crease: { e: m.crease.e.slice(), w: m.crease.w.slice() } } : {}),
    ...(m.nrm ? { nrm: m.nrm.slice() } : {}),
    ...(m.smooth !== undefined ? { smooth: m.smooth } : {})
  }
}

// ── Creases ────────────────────────────────────────────────────────────────

/** Crease weight by edge, keyed by its two vertices; see `creaseKey`. */
export type CreaseMap = Map<number, number>
export const creaseKey = (nv: number, a: number, b: number): number => (a < b ? a * nv + b : b * nv + a)

export function creaseMap(m: PolyMesh): CreaseMap {
  const out: CreaseMap = new Map()
  if (!m.crease) return out
  const nv = vertexCount(m)
  for (let i = 0; i < m.crease.w.length; i++) {
    const a = m.crease.e[i * 2], b = m.crease.e[i * 2 + 1]
    if (a !== b && a < nv && b < nv && m.crease.w[i] > 0) out.set(creaseKey(nv, a, b), Math.min(1, m.crease.w[i]))
  }
  return out
}

/** The stored form of a crease map, or undefined when nothing is creased. */
export function creasesFrom(map: CreaseMap, nv: number): Creases | undefined {
  const e: number[] = [], w: number[] = []
  for (const [k, v] of map) {
    if (!(v > 0)) continue
    e.push(Math.floor(k / nv), k % nv)
    w.push(Math.min(1, v))
  }
  return w.length ? { e: Uint32Array.from(e), w: Float32Array.from(w) } : undefined
}

/** Creases after vertices were renumbered: `map` gives each old vertex's new id, or -1 when it is gone. */
export function remapCreases(c: Creases | undefined, map: ArrayLike<number>): Creases | undefined {
  if (!c) return undefined
  const e: number[] = [], w: number[] = []
  for (let i = 0; i < c.w.length; i++) {
    const a = map[c.e[i * 2]] ?? -1, b = map[c.e[i * 2 + 1]] ?? -1
    if (a < 0 || b < 0 || a === b) continue
    e.push(a, b)
    w.push(c.w[i])
  }
  return w.length ? { e: Uint32Array.from(e), w: Float32Array.from(w) } : undefined
}

/** Builds a mesh from plain face lists. */
export function polyFromFaces(pos: ArrayLike<number>, faces: number[][], extra: Partial<PolyMesh> = {}): PolyMesh {
  const counts = new Uint32Array(faces.length)
  let n = 0
  faces.forEach((f, i) => {
    counts[i] = f.length
    n += f.length
  })
  const verts = new Uint32Array(n)
  let k = 0
  for (const f of faces) for (const v of f) verts[k++] = v
  return { pos: Float32Array.from(pos), counts, verts, ...extra }
}

export function scalePoly(m: PolyMesh, sx: number, sy: number, sz: number): PolyMesh {
  const pos = m.pos.slice()
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] *= sx
    pos[i + 1] *= sy
    pos[i + 2] *= sz
  }
  if (!m.nrm) return { ...m, pos }
  // Normals stretch the other way.
  const nrm = new Float32Array(m.nrm.length)
  for (let i = 0; i < nrm.length; i += 3) {
    const x = m.nrm[i] / (sx || 1), y = m.nrm[i + 1] / (sy || 1), z = m.nrm[i + 2] / (sz || 1)
    const l = Math.hypot(x, y, z) || 1
    nrm[i] = x / l
    nrm[i + 1] = y / l
    nrm[i + 2] = z / l
  }
  return { ...m, pos, nrm }
}

export function polyBounds(m: PolyMesh): { min: Vector3; max: Vector3 } {
  const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)
  for (let i = 0; i < m.pos.length; i += 3) {
    min.x = Math.min(min.x, m.pos[i])
    min.y = Math.min(min.y, m.pos[i + 1])
    min.z = Math.min(min.z, m.pos[i + 2])
    max.x = Math.max(max.x, m.pos[i])
    max.y = Math.max(max.y, m.pos[i + 1])
    max.z = Math.max(max.z, m.pos[i + 2])
  }
  if (!m.pos.length) min.set(0, 0, 0), max.set(0, 0, 0)
  return { min, max }
}

// ── Normals and areas ──────────────────────────────────────────────────────

/** Face normals by Newell's method, unnormalised: the length is twice the face's area. */
export function faceNormals(m: PolyMesh, starts = faceStarts(m)): Float32Array {
  const out = new Float32Array(m.counts.length * 3)
  const p = m.pos
  for (let f = 0; f < m.counts.length; f++) {
    let x = 0, y = 0, z = 0
    const s = starts[f], e = starts[f + 1]
    for (let c = s; c < e; c++) {
      const a = m.verts[c] * 3, b = m.verts[c + 1 < e ? c + 1 : s] * 3
      x += (p[a + 1] - p[b + 1]) * (p[a + 2] + p[b + 2])
      y += (p[a + 2] - p[b + 2]) * (p[a] + p[b])
      z += (p[a] - p[b]) * (p[a + 1] + p[b + 1])
    }
    out[f * 3] = x
    out[f * 3 + 1] = y
    out[f * 3 + 2] = z
  }
  return out
}

export function faceCentre(m: PolyMesh, f: number, starts: Uint32Array, out = new Vector3()): Vector3 {
  out.set(0, 0, 0)
  const s = starts[f], e = starts[f + 1]
  for (let c = s; c < e; c++) {
    const v = m.verts[c] * 3
    out.x += m.pos[v]
    out.y += m.pos[v + 1]
    out.z += m.pos[v + 2]
  }
  return out.multiplyScalar(1 / Math.max(1, e - s))
}

/** Faces around each vertex, as compressed rows: faces of vertex v are list[start[v]..start[v+1]). */
export function vertexFaces(m: PolyMesh, starts = faceStarts(m)): { start: Uint32Array; list: Uint32Array; corner: Uint32Array } {
  const nv = vertexCount(m)
  const start = new Uint32Array(nv + 1)
  for (let c = 0; c < m.verts.length; c++) start[m.verts[c] + 1]++
  for (let i = 0; i < nv; i++) start[i + 1] += start[i]
  const fill = start.slice(0, nv)
  const list = new Uint32Array(m.verts.length)
  const corner = new Uint32Array(m.verts.length)
  for (let f = 0; f < m.counts.length; f++) {
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      const k = fill[m.verts[c]]++
      list[k] = f
      corner[k] = c
    }
  }
  return { start, list, corner }
}

/** Area-weighted vertex normals, normalised. */
export function vertexNormals(m: PolyMesh, starts = faceStarts(m), fn = faceNormals(m, starts)): Float32Array {
  const out = new Float32Array(m.pos.length)
  for (let f = 0; f < m.counts.length; f++) {
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      const v = m.verts[c] * 3
      out[v] += fn[f * 3]
      out[v + 1] += fn[f * 3 + 1]
      out[v + 2] += fn[f * 3 + 2]
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1
    out[i] /= l
    out[i + 1] /= l
    out[i + 2] /= l
  }
  return out
}

// ── Edges ──────────────────────────────────────────────────────────────────

export interface PolyEdges {
  /** Edge id for each corner: the side from that corner to the next one in its face. */
  side: Uint32Array
  a: Uint32Array
  b: Uint32Array
  /** Faces on each edge: f0 always, f1 or -1 on an open edge (-2 where more than two faces meet). */
  f0: Int32Array
  f1: Int32Array
  count: number
  /** Edge id between two vertices, or -1. */
  find(a: number, b: number): number
}

export function polyEdges(m: PolyMesh, starts = faceStarts(m)): PolyEdges {
  const nc = m.verts.length, side = new Uint32Array(nc)
  const a = new Uint32Array(nc), b = new Uint32Array(nc), f0 = new Int32Array(nc), f1 = new Int32Array(nc)
  let count = 0
  // Edges by their two points, in a table of numbers: far quicker than a Map when there are a million.
  const bits = Math.max(4, Math.ceil(Math.log2(nc * 2 + 1))), mask = 2 ** bits - 1, slots = new Int32Array(mask + 1)
  /** The slot of an edge: 0 when it isn't there, else its number and one. */
  const slotOf = (lo: number, hi: number): number => {
    let h = (Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b)) >>> 0
    h = (h ^ (h >>> 15)) & mask
    for (let id = slots[h]; id && (a[id - 1] !== lo || b[id - 1] !== hi); id = slots[h]) h = (h + 1) & mask
    return h
  }
  for (let f = 0; f < m.counts.length; f++) {
    const s = starts[f], e = starts[f + 1]
    for (let c = s; c < e; c++) {
      const u = m.verts[c], w = m.verts[c + 1 < e ? c + 1 : s]
      const lo = Math.min(u, w), hi = Math.max(u, w)
      const h = slotOf(lo, hi)
      let id = slots[h] - 1
      if (id < 0) {
        id = count++
        slots[h] = count
        a[id] = lo
        b[id] = hi
        f0[id] = f
        f1[id] = -1
      } else if (f1[id] === -1) f1[id] = f
      else f1[id] = -2
      side[c] = id
    }
  }
  return {
    side, a: a.slice(0, count), b: b.slice(0, count), f0: f0.slice(0, count), f1: f1.slice(0, count), count,
    find: (u, w) => slots[slotOf(Math.min(u, w), Math.max(u, w))] - 1
  }
}

// ── Triangles ──────────────────────────────────────────────────────────────

/**
 * Triangles for drawing: three corner indices (into `verts`) each, and the face
 * each came from. Quads split along their shorter diagonal; larger faces are
 * ear-clipped in their own plane, so a concave fill stays inside its outline.
 */
export function triangulate(m: PolyMesh, starts = faceStarts(m)): { corners: Uint32Array; face: Uint32Array } {
  const corners: number[] = []
  const face: number[] = []
  const p = m.pos
  const d2 = (i: number, j: number): number => {
    const a = m.verts[i] * 3, b = m.verts[j] * 3
    return (p[a] - p[b]) ** 2 + (p[a + 1] - p[b + 1]) ** 2 + (p[a + 2] - p[b + 2]) ** 2
  }
  const fn = faceNormals(m, starts)
  for (let f = 0; f < m.counts.length; f++) {
    const s = starts[f], n = m.counts[f]
    if (n < 3) continue
    if (n === 3) {
      corners.push(s, s + 1, s + 2)
      face.push(f)
      continue
    }
    if (n === 4) {
      if (d2(s, s + 2) <= d2(s + 1, s + 3)) corners.push(s, s + 1, s + 2, s, s + 2, s + 3)
      else corners.push(s + 1, s + 2, s + 3, s + 1, s + 3, s)
      face.push(f, f)
      continue
    }
    const tris = earClip(m, s, n, fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2])
    for (const c of tris) corners.push(c)
    for (let k = 0; k < tris.length / 3; k++) face.push(f)
  }
  return { corners: Uint32Array.from(corners), face: Uint32Array.from(face) }
}

function earClip(m: PolyMesh, s: number, n: number, nx: number, ny: number, nz: number): number[] {
  // Project onto the face's plane.
  const len = Math.hypot(nx, ny, nz) || 1
  nx /= len
  ny /= len
  nz /= len
  const ux = Math.abs(nx) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)
  const nrm = new Vector3(nx, ny, nz)
  const t1 = ux.clone().sub(nrm.clone().multiplyScalar(ux.dot(nrm))).normalize()
  const t2 = nrm.clone().cross(t1)
  const xs: number[] = [], ys: number[] = []
  for (let k = 0; k < n; k++) {
    const v = m.verts[s + k] * 3
    xs.push(m.pos[v] * t1.x + m.pos[v + 1] * t1.y + m.pos[v + 2] * t1.z)
    ys.push(m.pos[v] * t2.x + m.pos[v + 1] * t2.y + m.pos[v + 2] * t2.z)
  }
  const idx = Array.from({ length: n }, (_, k) => k)
  const out: number[] = []
  const cross = (a: number, b: number, c: number): number => (xs[b] - xs[a]) * (ys[c] - ys[a]) - (ys[b] - ys[a]) * (xs[c] - xs[a])
  const inside = (a: number, b: number, c: number, q: number): boolean =>
    cross(a, b, q) > 1e-9 && cross(b, c, q) > 1e-9 && cross(c, a, q) > 1e-9
  let guard = 0
  while (idx.length > 3 && guard++ < n * n) {
    let clipped = false
    for (let i = 0; i < idx.length; i++) {
      const a = idx[(i + idx.length - 1) % idx.length], b = idx[i], c = idx[(i + 1) % idx.length]
      if (cross(a, b, c) <= 1e-12) continue
      let ok = true
      for (const q of idx) if (q !== a && q !== b && q !== c && inside(a, b, c, q)) { ok = false; break }
      if (!ok) continue
      out.push(s + a, s + b, s + c)
      idx.splice(i, 1)
      clipped = true
      break
    }
    // A twisted outline: fall back to a fan for what's left.
    if (!clipped) {
      for (let i = 1; i + 1 < idx.length; i++) out.push(s + idx[0], s + idx[i], s + idx[i + 1])
      return out
    }
  }
  if (idx.length === 3) out.push(s + idx[0], s + idx[1], s + idx[2])
  return out
}

export interface RenderArrays {
  positions: Float32Array
  normals: Float32Array
  uvs?: Float32Array
  indices: Uint32Array
  /** Mesh vertex behind each drawn vertex. */
  source: Uint32Array
  /** Face behind each drawn triangle. */
  triFace: Uint32Array
  /** Drawn vertex behind each face corner. */
  corner: Int32Array
}

/**
 * For vertices on fully sharp edges: which side of those edges each corner is
 * on, as a number shared by the corners shading may run across. Null when the
 * mesh has none.
 */
function sharpSides(m: PolyMesh, starts: Uint32Array, vf: { start: Uint32Array; corner: Uint32Array }): Int32Array | null {
  if (!m.crease) return null
  const nv = vertexCount(m)
  const sharp = new Set<number>()
  const touched = new Uint8Array(nv)
  for (const [k, w] of creaseMap(m)) {
    if (w < 0.999) continue
    sharp.add(k)
    touched[Math.floor(k / nv)] = touched[k % nv] = 1
  }
  if (!sharp.size) return null
  const side = new Int32Array(m.verts.length).fill(-1)
  const faceOf = new Uint32Array(m.verts.length)
  for (let f = 0; f < m.counts.length; f++) for (let c = starts[f]; c < starts[f + 1]; c++) faceOf[c] = f
  for (let v = 0; v < nv; v++) {
    if (!touched[v]) continue
    const from = vf.start[v], to = vf.start[v + 1]
    // Corners sharing a soft edge at this vertex join up.
    const root = Array.from({ length: to - from }, (_, i) => i)
    const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])))
    const byEnd = new Map<number, number>()
    for (let k = from; k < to; k++) {
      const c = vf.corner[k], f = faceOf[c], s = starts[f], n = m.counts[f]
      for (const u of [m.verts[s + ((c - s + 1) % n)], m.verts[s + ((c - s + n - 1) % n)]]) {
        if (sharp.has(creaseKey(nv, v, u))) continue
        const other = byEnd.get(u)
        if (other === undefined) byEnd.set(u, k - from)
        else root[find(k - from)] = find(other)
      }
    }
    for (let k = from; k < to; k++) side[vf.corner[k]] = find(k - from)
  }
  return side
}

/**
 * Drawable arrays: vertices split where shading (faces meeting at more than the
 * mesh's smooth angle) or texture coordinates differ, shared where they don't.
 */
export function renderArrays(m: PolyMesh, smooth = m.smooth ?? 30): RenderArrays {
  const starts = faceStarts(m)
  const fn = faceNormals(m, starts)
  const vf = vertexFaces(m, starts)
  const { corners, face } = triangulate(m, starts)
  const cos = Math.cos((Math.min(180, Math.max(0, smooth)) * Math.PI) / 180)
  const flen = new Float32Array(m.counts.length)
  for (let f = 0; f < flen.length; f++) flen[f] = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]) || 1
  // One normal per face corner.
  const cn = new Float32Array(m.verts.length * 3)
  const kept = m.nrm && m.nrm.length === m.verts.length * 3 ? m.nrm : null
  const sides = kept ? null : sharpSides(m, starts, vf)
  const allSmooth = smooth >= 179.9 && !sides && !kept
  if (kept) cn.set(kept)
  const vn = allSmooth ? vertexNormals(m, starts, fn) : null
  for (let f = 0; f < m.counts.length && !kept; f++) {
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      const v = m.verts[c]
      if (vn) {
        cn[c * 3] = vn[v * 3]
        cn[c * 3 + 1] = vn[v * 3 + 1]
        cn[c * 3 + 2] = vn[v * 3 + 2]
        continue
      }
      let x = 0, y = 0, z = 0
      for (let k = vf.start[v]; k < vf.start[v + 1]; k++) {
        const o = vf.list[k]
        if (sides && sides[c] !== sides[vf.corner[k]]) continue
        const d = (fn[f * 3] * fn[o * 3] + fn[f * 3 + 1] * fn[o * 3 + 1] + fn[f * 3 + 2] * fn[o * 3 + 2]) / (flen[f] * flen[o])
        if (o !== f && d < cos - 1e-6) continue
        x += fn[o * 3]
        y += fn[o * 3 + 1]
        z += fn[o * 3 + 2]
      }
      const l = Math.hypot(x, y, z) || 1
      cn[c * 3] = x / l
      cn[c * 3 + 1] = y / l
      cn[c * 3 + 2] = z / l
    }
  }
  // Share drawn vertices between corners that agree.
  const keyOf = new Map<string, number>()
  const cornerOut = new Int32Array(m.verts.length).fill(-1)
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], src: number[] = []
  const q = (x: number): number => Math.round(x * 1e4)
  for (let c = 0; c < m.verts.length; c++) {
    const v = m.verts[c]
    const key = allSmooth && !m.uv ? `${v}` : `${v}|${q(cn[c * 3])},${q(cn[c * 3 + 1])},${q(cn[c * 3 + 2])}${m.uv ? `|${q(m.uv[c * 2])},${q(m.uv[c * 2 + 1])}` : ''}`
    let id = keyOf.get(key)
    if (id === undefined) {
      id = src.length
      keyOf.set(key, id)
      src.push(v)
      pos.push(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
      nor.push(cn[c * 3], cn[c * 3 + 1], cn[c * 3 + 2])
      if (m.uv) uv.push(m.uv[c * 2], m.uv[c * 2 + 1])
    }
    cornerOut[c] = id
  }
  const indices = new Uint32Array(corners.length)
  for (let i = 0; i < corners.length; i++) indices[i] = cornerOut[corners[i]]
  return {
    positions: Float32Array.from(pos),
    normals: Float32Array.from(nor),
    ...(m.uv ? { uvs: Float32Array.from(uv) } : {}),
    indices,
    source: Uint32Array.from(src),
    triFace: face,
    corner: cornerOut
  }
}

export function renderGeometry(m: PolyMesh, smooth?: number): BufferGeometry {
  const r = renderArrays(m, smooth)
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(r.positions, 3))
  g.setAttribute('normal', new BufferAttribute(r.normals, 3))
  if (r.uvs) g.setAttribute('uv', new BufferAttribute(r.uvs, 2))
  g.setIndex(new BufferAttribute(r.indices, 1))
  g.userData.source = r.source
  g.userData.triFace = r.triFace
  return g
}

// ── From triangles ─────────────────────────────────────────────────────────

/**
 * A mesh from a three.js geometry scaled by `scale`: corners at the same place
 * become one vertex, then flat pairs of triangles join into quads.
 */
export function polyFromGeometry(geo: BufferGeometry, scale = new Vector3(1, 1, 1), weld = 1e-3, quads = true): PolyMesh {
  const p = geo.getAttribute('position')
  const uvAttr = geo.getAttribute('uv')
  const index = geo.getIndex()
  const n = index ? index.count : p.count
  const at = (c: number): number => (index ? index.getX(c) : c)
  const ids = new Map<string, number>()
  const pos: number[] = []
  const vertOf = new Int32Array(p.count).fill(-1)
  const qz = (v: number): number => Math.round(v / weld)
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i) * scale.x, y = p.getY(i) * scale.y, z = p.getZ(i) * scale.z
    const key = `${qz(x)},${qz(y)},${qz(z)}`
    let id = ids.get(key)
    if (id === undefined) {
      id = pos.length / 3
      ids.set(key, id)
      pos.push(x, y, z)
    }
    vertOf[i] = id
  }
  const verts: number[] = []
  const uv: number[] = []
  for (let c = 0; c + 2 < n; c += 3) {
    const i0 = at(c), i1 = at(c + 1), i2 = at(c + 2)
    const a = vertOf[i0], b = vertOf[i1], d = vertOf[i2]
    if (a === b || b === d || a === d) continue
    verts.push(a, b, d)
    if (uvAttr) for (const i of [i0, i1, i2]) uv.push(uvAttr.getX(i), uvAttr.getY(i))
  }
  const m: PolyMesh = {
    pos: Float32Array.from(pos),
    counts: new Uint32Array(verts.length / 3).fill(3),
    verts: Uint32Array.from(verts),
    ...(uvAttr ? { uv: Float32Array.from(uv) } : {})
  }
  return quads ? trisToQuads(m) : m
}

/**
 * Flat fans, such as the end of a cylinder, become the one face they are: five
 * or more triangles round a point, all in a plane, with an edge all round.
 */
export function fansToFaces(m: PolyMesh): PolyMesh {
  const nv = vertexCount(m), nf = m.counts.length, starts = faceStarts(m), round = new Uint32Array(nv)
  for (let f = 0; f < nf; f++) if (m.counts[f] === 3) for (let k = 0; k < 3; k++) round[m.verts[starts[f] + k]]++
  if (!round.some((n) => n >= 5)) return m
  const e = polyEdges(m, starts), fn = faceNormals(m, starts), at = new Map<number, number[]>()
  for (let f = 0; f < nf; f++) for (let c = starts[f]; c < starts[f + 1]; c++) {
    const v = m.verts[c]
    if (round[v] < 5) continue
    const l = at.get(v)
    if (l) l.push(f)
    else at.set(v, [f])
  }
  const unit = (f: number): Vector3 => new Vector3(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]).normalize()
  const gone = new Uint8Array(nf), rings: number[][] = []
  for (const [v, faces] of at) {
    if (faces.length !== round[v] || faces.some((f) => gone[f] || m.counts[f] !== 3)) continue
    const n = unit(faces[0])
    if (faces.some((f) => unit(f).dot(n) < 0.99999)) continue
    // From each corner on the rim to the next, and what lies past that edge.
    const next = new Map<number, { to: number; c: number }>()
    let rim = true
    for (const f of faces) {
      const s = starts[f], k = [0, 1, 2].find((i) => m.verts[s + i] === v)!, a = s + ((k + 1) % 3), id = e.side[a], over = e.f0[id] === f ? e.f1[id] : e.f0[id]
      next.set(m.verts[a], { to: m.verts[s + ((k + 2) % 3)], c: a })
      if (over >= 0 && unit(over).dot(n) > 0.9994) rim = false
    }
    if (!rim || next.size !== faces.length) continue
    const ring: number[] = [], first = m.verts[starts[faces[0]] + ((m.verts.subarray(starts[faces[0]], starts[faces[0]] + 3).indexOf(v) + 1) % 3)]
    for (let x = next.get(first); x && ring.length < faces.length; x = next.get(x.to)) {
      ring.push(x.c)
      if (x.to === first) break
    }
    if (ring.length !== faces.length) continue
    for (const f of faces) gone[f] = 1
    rings.push(ring)
  }
  if (!rings.length) return m
  const counts: number[] = [], corners: number[] = []
  for (let f = 0; f < nf; f++) if (!gone[f]) {
    counts.push(m.counts[f])
    for (let c = starts[f]; c < starts[f + 1]; c++) corners.push(c)
  }
  for (const r of rings) {
    counts.push(r.length)
    corners.push(...r)
  }
  // Without the points in the middle.
  const to = new Int32Array(nv).fill(-1), pos: number[] = []
  const verts = Uint32Array.from(corners, (c) => {
    const v = m.verts[c]
    if (to[v] < 0) {
      to[v] = pos.length / 3
      pos.push(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
    }
    return to[v]
  })
  return { pos: Float32Array.from(pos), counts: Uint32Array.from(counts), verts, ...(m.uv ? { uv: Float32Array.from(corners.flatMap((c) => [m.uv![c * 2], m.uv![c * 2 + 1]])) } : {}) }
}

/**
 * Joins pairs of triangles into quads where they lie flat together (within
 * `angle` degrees), make a convex quad and agree on texture coordinates.
 * Squarer quads are joined first.
 */
export function trisToQuads(m: PolyMesh, angle = 2): PolyMesh {
  const starts = faceStarts(m)
  const e = polyEdges(m, starts)
  const fn = faceNormals(m, starts)
  const cos = Math.cos((angle * Math.PI) / 180)
  const p = m.pos
  const cand: { e: number; score: number }[] = []
  const vec = (a: number, b: number): Vector3 => new Vector3(p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1], p[b * 3 + 2] - p[a * 3 + 2])
  const quadOf = (edge: number): number[] | null => {
    const fa = e.f0[edge], fb = e.f1[edge]
    if (fb < 0 || m.counts[fa] !== 3 || m.counts[fb] !== 3) return null
    // Rotate face a so the shared edge is its first side.
    const sa = starts[fa], sb = starts[fb]
    let ka = -1
    for (let k = 0; k < 3; k++) if (e.side[sa + k] === edge) ka = k
    let kb = -1
    for (let k = 0; k < 3; k++) if (e.side[sb + k] === edge) kb = k
    if (ka < 0 || kb < 0) return null
    const u = m.verts[sa + ka], v = m.verts[sa + ((ka + 1) % 3)], c = m.verts[sa + ((ka + 2) % 3)]
    const d = m.verts[sb + ((kb + 2) % 3)]
    // Face b must run v→u along the edge, or the two disagree on which way is out.
    if (m.verts[sb + kb] !== v) return null
    return [u, d, v, c, sa + ka, sb + ((kb + 2) % 3), sa + ((ka + 1) % 3), sa + ((ka + 2) % 3)]
  }
  for (let i = 0; i < e.count; i++) {
    const fa = e.f0[i], fb = e.f1[i]
    if (fb < 0) continue
    const la = Math.hypot(fn[fa * 3], fn[fa * 3 + 1], fn[fa * 3 + 2]), lb = Math.hypot(fn[fb * 3], fn[fb * 3 + 1], fn[fb * 3 + 2])
    if (!la || !lb) continue
    const dot = (fn[fa * 3] * fn[fb * 3] + fn[fa * 3 + 1] * fn[fb * 3 + 1] + fn[fa * 3 + 2] * fn[fb * 3 + 2]) / (la * lb)
    if (dot < cos) continue
    const q = quadOf(i)
    if (!q) continue
    if (m.uv) {
      // The shared corners must carry the same uv in both triangles, or the edge is a seam.
      const cornerOf = (s: number, vert: number): number => {
        for (let k = 0; k < 3; k++) if (m.verts[s + k] === vert) return s + k
        return -1
      }
      let ok = true
      for (const vert of [q[0], q[2]]) {
        const ca = cornerOf(starts[fa], vert), cb = cornerOf(starts[fb], vert)
        if (ca < 0 || cb < 0 || Math.abs(m.uv[ca * 2] - m.uv[cb * 2]) > 1e-4 || Math.abs(m.uv[ca * 2 + 1] - m.uv[cb * 2 + 1]) > 1e-4) ok = false
      }
      if (!ok) continue
    }
    // Convex: every turn bends the same way as the normal.
    const ring = q.slice(0, 4)
    const nrm = new Vector3(fn[fa * 3], fn[fa * 3 + 1], fn[fa * 3 + 2])
    let convex = true
    let worst = 1
    for (let k = 0; k < 4; k++) {
      const a = ring[k], b = ring[(k + 1) % 4], c = ring[(k + 2) % 4]
      const ab = vec(a, b), bc = vec(b, c)
      if (ab.clone().cross(bc).dot(nrm) <= 1e-12) convex = false
      const cosAng = Math.abs(ab.normalize().dot(bc.normalize()))
      worst = Math.min(worst, 1 - cosAng)
    }
    if (!convex) continue
    cand.push({ e: i, score: worst })
  }
  cand.sort((x, y) => y.score - x.score)
  const used = new Uint8Array(m.counts.length)
  const faces: number[][] = []
  const faceUv: number[][] = []
  for (const { e: edge } of cand) {
    const fa = e.f0[edge], fb = e.f1[edge]
    if (used[fa] || used[fb]) continue
    const q = quadOf(edge)!
    used[fa] = used[fb] = 1
    faces.push(q.slice(0, 4))
    if (m.uv) faceUv.push(q.slice(4).flatMap((c) => [m.uv![c * 2], m.uv![c * 2 + 1]]))
  }
  for (let f = 0; f < m.counts.length; f++) {
    if (used[f]) continue
    const s = starts[f]
    faces.push(Array.from(m.verts.subarray(s, s + m.counts[f])))
    if (m.uv) faceUv.push(Array.from(m.uv.subarray(s * 2, (s + m.counts[f]) * 2)))
  }
  const out = polyFromFaces(m.pos, faces, { ...(m.mask ? { mask: m.mask.slice() } : {}), ...(m.crease ? { crease: m.crease } : {}), ...(m.smooth !== undefined ? { smooth: m.smooth } : {}) })
  if (m.uv) out.uv = Float32Array.from(faceUv.flat())
  return out
}

/** Drops vertices no face uses, renumbering the rest. */
export function compact(m: PolyMesh): PolyMesh {
  const nv = vertexCount(m)
  const map = new Int32Array(nv).fill(-1)
  let k = 0
  for (const v of m.verts) if (map[v] < 0) map[v] = k++
  if (k === nv) {
    // Already in use order? Keep the numbering as it is.
    let same = true
    for (let i = 0; i < nv && same; i++) if (map[i] !== i) same = false
    if (same) return m
  }
  // Keep the original order of the vertices that stay, so prefixes survive.
  k = 0
  for (let i = 0; i < nv; i++) map[i] = map[i] >= 0 ? k++ : -1
  const pos = new Float32Array(k * 3)
  const mask = m.mask ? new Float32Array(k) : undefined
  for (let i = 0; i < nv; i++) {
    const j = map[i]
    if (j < 0) continue
    pos[j * 3] = m.pos[i * 3]
    pos[j * 3 + 1] = m.pos[i * 3 + 1]
    pos[j * 3 + 2] = m.pos[i * 3 + 2]
    if (mask) mask[j] = m.mask![i]
  }
  const verts = new Uint32Array(m.verts.length)
  for (let c = 0; c < verts.length; c++) verts[c] = map[m.verts[c]]
  return { ...m, pos, verts, ...(mask ? { mask } : {}), ...(m.crease ? { crease: remapCreases(m.crease, map) } : {}) }
}

/** Removes repeated corners and faces left with fewer than three. */
export function cleanFaces(m: PolyMesh): PolyMesh {
  const starts = faceStarts(m)
  const counts: number[] = [], verts: number[] = [], uv: number[] = [], nrm: number[] = []
  for (let f = 0; f < m.counts.length; f++) {
    const s = starts[f], e = starts[f + 1]
    const ring: number[] = []
    for (let c = s; c < e; c++) {
      const v = m.verts[c]
      if (ring.length && m.verts[ring[ring.length - 1]] === v) continue
      ring.push(c)
    }
    while (ring.length > 1 && m.verts[ring[0]] === m.verts[ring[ring.length - 1]]) ring.pop()
    if (ring.length < 3) continue
    counts.push(ring.length)
    for (const c of ring) {
      verts.push(m.verts[c])
      if (m.uv) uv.push(m.uv[c * 2], m.uv[c * 2 + 1])
      if (m.nrm) nrm.push(m.nrm[c * 3], m.nrm[c * 3 + 1], m.nrm[c * 3 + 2])
    }
  }
  return compact({
    ...m, counts: Uint32Array.from(counts), verts: Uint32Array.from(verts),
    ...(m.uv ? { uv: Float32Array.from(uv) } : {}), ...(m.nrm ? { nrm: Float32Array.from(nrm) } : {})
  })
}

// ── Catmull-Clark ──────────────────────────────────────────────────────────

/**
 * Catmull-Clark subdivision: every face becomes quads and the surface moves
 * toward its smooth limit. The new mesh lists the old vertices first, then a
 * point per edge, then one per face, so a coarser level's vertices are always
 * a prefix of a finer one's. Open edges stay where they are, as curves.
 * Creased edges stay sharp: fully at weight 1, and for the first levels below
 * it, so a lighter crease ends as a tighter or looser rounding.
 */
export function catmullClark(m: PolyMesh, levels = 1, smooth = true): PolyMesh {
  let out = m
  for (let i = 0; i < levels; i++) out = ccStep(out, smooth)
  return out
}

/** Levels of subdivision a crease just under full weight stays sharp for. */
const CREASE_LEVELS = 4

/** One subdivision step; `smooth` false splits the faces without moving anything (a linear subdivide). */
function ccStep(m: PolyMesh, smooth = true): PolyMesh {
  const starts = faceStarts(m)
  const e = polyEdges(m, starts)
  const nv = vertexCount(m), ne = e.count, nf = m.counts.length
  const p = m.pos
  const fp = new Float32Array(nf * 3)
  for (let f = 0; f < nf; f++) {
    const s = starts[f], n = m.counts[f]
    for (let c = s; c < s + n; c++) {
      const v = m.verts[c] * 3
      fp[f * 3] += p[v] / n
      fp[f * 3 + 1] += p[v + 1] / n
      fp[f * 3 + 2] += p[v + 2] / n
    }
  }
  const boundary = new Uint8Array(ne)
  const ep = new Float32Array(ne * 3)
  // How sharp each edge is for this step: 1 keeps it, between 0 and 1 blends toward smooth.
  const creases = creaseMap(m)
  const weight = creases.size ? new Float32Array(ne) : null
  if (weight) for (let i = 0; i < ne; i++) weight[i] = creases.get(creaseKey(nv, e.a[i], e.b[i])) ?? 0
  const sharpness = (i: number): number => (boundary[i] ? 1 : weight ? (weight[i] >= 0.999 ? 1 : Math.min(1, weight[i] * CREASE_LEVELS)) : 0)
  for (let i = 0; i < ne; i++) {
    const a = e.a[i] * 3, b = e.b[i] * 3
    if (e.f1[i] < 0 || !smooth) {
      boundary[i] = e.f1[i] < 0 ? 1 : 0
      for (let k = 0; k < 3; k++) ep[i * 3 + k] = (p[a + k] + p[b + k]) / 2
    } else {
      const f0 = e.f0[i] * 3, f1 = e.f1[i] * 3
      const s = sharpness(i)
      for (let k = 0; k < 3; k++) {
        const soft = (p[a + k] + p[b + k] + fp[f0 + k] + fp[f1 + k]) / 4
        ep[i * 3 + k] = s ? soft + ((p[a + k] + p[b + k]) / 2 - soft) * s : soft
      }
    }
  }
  // Each old vertex moves by (F + 2R + (n-3)P) / n; on an open edge by (6P + its two open neighbours) / 8.
  const fsum = new Float32Array(nv * 3), fcnt = new Uint32Array(nv)
  const rsum = new Float32Array(nv * 3), rcnt = new Uint32Array(nv)
  const bsum = new Float32Array(nv * 3), bcnt = new Uint32Array(nv)
  // The sharp edges at each vertex (open ones included), when the mesh has creases.
  const csum = weight ? new Float32Array(nv * 3) : null, ccnt = new Uint32Array(weight ? nv : 0), cs = new Float32Array(weight ? nv : 0)
  for (let f = 0; f < nf; f++) {
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      const v = m.verts[c]
      for (let k = 0; k < 3; k++) fsum[v * 3 + k] += fp[f * 3 + k]
      fcnt[v]++
    }
  }
  for (let i = 0; i < ne; i++) {
    const a = e.a[i], b = e.b[i]
    for (const [v, o] of [[a, b], [b, a]]) {
      for (let k = 0; k < 3; k++) rsum[v * 3 + k] += (p[v * 3 + k] + p[o * 3 + k]) / 2
      rcnt[v]++
      if (boundary[i]) {
        for (let k = 0; k < 3; k++) bsum[v * 3 + k] += p[o * 3 + k]
        bcnt[v]++
      }
      if (csum) {
        const s = sharpness(i)
        if (!s) continue
        for (let k = 0; k < 3; k++) csum[v * 3 + k] += p[o * 3 + k]
        ccnt[v]++
        cs[v] += s
      }
    }
  }
  const total = nv + ne + nf
  const pos = new Float32Array(total * 3)
  for (let v = 0; v < nv && !smooth; v++) for (let k = 0; k < 3; k++) pos[v * 3 + k] = p[v * 3 + k]
  for (let v = 0; v < nv && smooth; v++) {
    if (bcnt[v] >= 2) {
      // Only the two open edges count; more means a non-manifold corner, which stays put.
      if (bcnt[v] === 2) for (let k = 0; k < 3; k++) pos[v * 3 + k] = (6 * p[v * 3 + k] + bsum[v * 3 + k]) / 8
      else for (let k = 0; k < 3; k++) pos[v * 3 + k] = p[v * 3 + k]
      continue
    }
    const n = fcnt[v]
    if (!n || rcnt[v] !== n) {
      for (let k = 0; k < 3; k++) pos[v * 3 + k] = p[v * 3 + k]
      continue
    }
    for (let k = 0; k < 3; k++) {
      const F = fsum[v * 3 + k] / n, R = rsum[v * 3 + k] / n
      pos[v * 3 + k] = (F + 2 * R + (n - 3) * p[v * 3 + k]) / n
    }
    // One sharp edge ends softly here, two run through as a curve, more make a corner that stays put.
    if (csum && ccnt[v] >= 2) {
      const s = cs[v] / ccnt[v]
      for (let k = 0; k < 3; k++) {
        const held = ccnt[v] === 2 ? (6 * p[v * 3 + k] + csum[v * 3 + k]) / 8 : p[v * 3 + k]
        pos[v * 3 + k] += (held - pos[v * 3 + k]) * s
      }
    }
  }
  // A crease that runs into an open edge holds its end.
  if (csum) for (let v = 0; v < nv && smooth; v++) {
    if (bcnt[v] !== 2 || ccnt[v] < 3) continue
    const s = Math.min(1, cs[v] - 2)
    for (let k = 0; k < 3; k++) pos[v * 3 + k] += (p[v * 3 + k] - pos[v * 3 + k]) * s
  }
  pos.set(ep, nv * 3)
  pos.set(fp, (nv + ne) * 3)
  // Faces: one quad per corner of every old face.
  const corners = m.verts.length
  const verts = new Uint32Array(corners * 4)
  const uv = m.uv ? new Float32Array(corners * 8) : undefined
  let k = 0
  for (let f = 0; f < nf; f++) {
    const s = starts[f], n = m.counts[f]
    let fu = 0, fv = 0
    if (m.uv) {
      for (let c = s; c < s + n; c++) {
        fu += m.uv[c * 2] / n
        fv += m.uv[c * 2 + 1] / n
      }
    }
    for (let j = 0; j < n; j++) {
      const c = s + j
      const prev = s + ((j + n - 1) % n), next = s + ((j + 1) % n)
      const eNext = e.side[c], ePrev = e.side[prev]
      verts[k * 4] = m.verts[c]
      verts[k * 4 + 1] = nv + eNext
      verts[k * 4 + 2] = nv + ne + f
      verts[k * 4 + 3] = nv + ePrev
      if (uv && m.uv) {
        const u = m.uv
        uv[k * 8] = u[c * 2]
        uv[k * 8 + 1] = u[c * 2 + 1]
        uv[k * 8 + 2] = (u[c * 2] + u[next * 2]) / 2
        uv[k * 8 + 3] = (u[c * 2 + 1] + u[next * 2 + 1]) / 2
        uv[k * 8 + 4] = fu
        uv[k * 8 + 5] = fv
        uv[k * 8 + 6] = (u[c * 2] + u[prev * 2]) / 2
        uv[k * 8 + 7] = (u[c * 2 + 1] + u[prev * 2 + 1]) / 2
      }
      k++
    }
  }
  let mask: Float32Array | undefined
  if (m.mask) {
    mask = new Float32Array(total)
    mask.set(m.mask)
    for (let i = 0; i < ne; i++) mask[nv + i] = (m.mask[e.a[i]] + m.mask[e.b[i]]) / 2
    for (let f = 0; f < nf; f++) {
      let s = 0
      for (let c = starts[f]; c < starts[f + 1]; c++) s += m.mask[m.verts[c]]
      mask[nv + ne + f] = s / m.counts[f]
    }
  }
  let crease: Creases | undefined
  if (weight) {
    // Each half keeps the crease, a level less of it unless it is a full one.
    const ce: number[] = [], cw: number[] = []
    for (let i = 0; i < ne; i++) {
      const w = weight[i] >= 0.999 || !smooth ? weight[i] : weight[i] - 1 / CREASE_LEVELS
      if (!(w > 1e-4)) continue
      ce.push(e.a[i], nv + i, nv + i, e.b[i])
      cw.push(w, w)
    }
    if (cw.length) crease = { e: Uint32Array.from(ce), w: Float32Array.from(cw) }
  }
  return {
    pos, counts: new Uint32Array(corners).fill(4), verts,
    ...(uv ? { uv } : {}), ...(mask ? { mask } : {}), ...(crease ? { crease } : {}), ...(m.smooth !== undefined ? { smooth: m.smooth } : {})
  }
}

// ── Starting cages ─────────────────────────────────────────────────────────

/** A box of quads around the origin, w × h × d. */
export function boxCage(w: number, h: number, d: number, segs = 1): PolyMesh {
  const faces: number[][] = []
  const pos: number[] = []
  const ids = new Map<string, number>()
  const vert = (x: number, y: number, z: number): number => {
    const key = `${x.toFixed(5)},${y.toFixed(5)},${z.toFixed(5)}`
    let id = ids.get(key)
    if (id === undefined) {
      id = pos.length / 3
      ids.set(key, id)
      pos.push(x, y, z)
    }
    return id
  }
  // Each side: origin corner, two axes (u × v points out).
  const sides: [Vector3, Vector3, Vector3][] = [
    [new Vector3(1, -1, 1), new Vector3(0, 0, -2), new Vector3(0, 2, 0)], // +x
    [new Vector3(-1, -1, -1), new Vector3(0, 0, 2), new Vector3(0, 2, 0)], // -x
    [new Vector3(-1, 1, 1), new Vector3(2, 0, 0), new Vector3(0, 0, -2)], // +y
    [new Vector3(-1, -1, -1), new Vector3(2, 0, 0), new Vector3(0, 0, 2)], // -y
    [new Vector3(-1, -1, 1), new Vector3(2, 0, 0), new Vector3(0, 2, 0)], // +z
    [new Vector3(1, -1, -1), new Vector3(-2, 0, 0), new Vector3(0, 2, 0)] // -z
  ]
  for (const [o, u, v] of sides) {
    const at = (i: number, j: number): number => {
      const q = o.clone().addScaledVector(u, i / segs).addScaledVector(v, j / segs)
      return vert((q.x * w) / 2, (q.y * h) / 2, (q.z * d) / 2)
    }
    for (let i = 0; i < segs; i++) for (let j = 0; j < segs; j++) faces.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)])
  }
  return polyFromFaces(pos, faces, { smooth: 30 })
}

/** A sphere of quads made from a subdivided cube pushed out to the ellipsoid w × h × d. Even density, no poles. */
export function quadSphere(w: number, h: number, d: number, segs = 8): PolyMesh {
  const box = boxCage(2, 2, 2, segs)
  const pos = box.pos
  for (let i = 0; i < pos.length; i += 3) {
    // The equal-area cube-to-sphere mapping keeps the quads close in size.
    const x = pos[i], y = pos[i + 1], z = pos[i + 2]
    const sx = x * Math.sqrt(1 - (y * y) / 2 - (z * z) / 2 + (y * y * z * z) / 3)
    const sy = y * Math.sqrt(1 - (z * z) / 2 - (x * x) / 2 + (z * z * x * x) / 3)
    const sz = z * Math.sqrt(1 - (x * x) / 2 - (y * y) / 2 + (x * x * y * y) / 3)
    pos[i] = (sx * w) / 2
    pos[i + 1] = (sy * h) / 2
    pos[i + 2] = (sz * d) / 2
  }
  return { ...box, smooth: 180 }
}

/** A cylinder (or a cone, with top 0) of quads with a single face on each cap, around the y axis. */
export function cylinderCage(w: number, h: number, d: number, sides = 16, top = 1, rings = 1): PolyMesh {
  const pos: number[] = []
  const faces: number[][] = []
  const cone = top < 1e-3
  // A cone's last ring is its tip, a single point.
  const ringCount = cone ? rings : rings + 1
  for (let r = 0; r < ringCount; r++) {
    const t = r / rings
    const k = 1 + (top - 1) * t
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2
      pos.push((Math.cos(a) * w * k) / 2, -h / 2 + h * t, (-Math.sin(a) * d * k) / 2)
    }
  }
  const at = (r: number, i: number): number => r * sides + (i % sides)
  for (let r = 0; r + 1 < ringCount; r++) for (let i = 0; i < sides; i++) faces.push([at(r, i), at(r, i + 1), at(r + 1, i + 1), at(r + 1, i)])
  // The bottom cap faces down: its corners run the other way round.
  faces.push(Array.from({ length: sides }, (_, i) => at(0, sides - i)))
  if (cone) {
    const tip = pos.length / 3
    pos.push(0, h / 2, 0)
    const last = ringCount - 1
    for (let i = 0; i < sides; i++) faces.push([at(last, i), at(last, i + 1), tip])
  } else {
    faces.push(Array.from({ length: sides }, (_, i) => at(rings, i)))
  }
  return polyFromFaces(pos, faces, { smooth: 30 })
}

/** A flat grid of quads facing +z, w × h. */
export function planeCage(w: number, h: number, segs = 1): PolyMesh {
  const pos: number[] = []
  const faces: number[][] = []
  for (let j = 0; j <= segs; j++) for (let i = 0; i <= segs; i++) pos.push(-w / 2 + (w * i) / segs, -h / 2 + (h * j) / segs, 0)
  const at = (i: number, j: number): number => j * (segs + 1) + i
  for (let j = 0; j < segs; j++) for (let i = 0; i < segs; i++) faces.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)])
  return polyFromFaces(pos, faces, { smooth: 30 })
}

/** Volume enclosed (positive when faces point out); for checks. */
export function polyVolume(m: PolyMesh): number {
  const starts = faceStarts(m)
  const { corners } = triangulate(m, starts)
  let vol = 0
  const p = m.pos
  for (let i = 0; i < corners.length; i += 3) {
    const a = m.verts[corners[i]] * 3, b = m.verts[corners[i + 1]] * 3, c = m.verts[corners[i + 2]] * 3
    vol += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6
  }
  return vol
}

/**
 * Gives a polygon mesh per-corner texture coordinates from a triangle mesh
 * drawn from it (an unwrap): triangles are matched to faces by their corner
 * positions. A face whose triangles disagree on a corner (a seam across its
 * diagonal) is split into those triangles. Null when they don't match up.
 */
export function attachUvs(m: PolyMesh, positions: Float32Array, uvs: Float32Array, indices: Uint32Array): PolyMesh | null {
  const q = (x: number): number => Math.round(x * 1e5)
  const key = (p: ArrayLike<number>, i: number): string => `${q(p[i * 3])},${q(p[i * 3 + 1])},${q(p[i * 3 + 2])}`
  const byPos = new Map<string, number>()
  const nv = vertexCount(m)
  for (let v = 0; v < nv; v++) {
    const k = key(m.pos, v)
    if (byPos.has(k)) return null
    byPos.set(k, v)
  }
  const starts = faceStarts(m)
  const vf = vertexFaces(m, starts)
  const cornerUv = new Float32Array(m.verts.length * 2).fill(NaN)
  const split = new Uint8Array(m.counts.length)
  // Each face's triangles, as corner triples with their own uvs, for faces that must split.
  const tris: { face: number; corners: number[]; uv: number[] }[] = []
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const vs: number[] = []
    for (let k = 0; k < 3; k++) {
      const i = indices[t + k]
      let v = byPos.get(key(positions, i))
      // Rounding may put a match in the next cell over.
      if (v === undefined) {
        const x = q(positions[i * 3]), y = q(positions[i * 3 + 1]), z = q(positions[i * 3 + 2])
        for (let d = 0; d < 27 && v === undefined; d++) v = byPos.get(`${x + (d % 3) - 1},${y + (((d / 3) | 0) % 3) - 1},${z + ((d / 9) | 0) - 1}`)
      }
      if (v === undefined) return null
      vs.push(v)
    }
    // The face that has all three corners.
    let face = -1
    const corners: number[] = []
    for (let i = vf.start[vs[0]]; i < vf.start[vs[0] + 1] && face < 0; i++) {
      const f = vf.list[i]
      const cs = vs.map((v) => {
        for (let c = starts[f]; c < starts[f] + m.counts[f]; c++) if (m.verts[c] === v) return c
        return -1
      })
      if (cs.every((c) => c >= 0)) {
        face = f
        corners.push(...cs)
      }
    }
    if (face < 0) return null
    const uv: number[] = []
    for (let k = 0; k < 3; k++) {
      const c = corners[k], u = uvs[indices[t + k] * 2], w = uvs[indices[t + k] * 2 + 1]
      uv.push(u, w)
      if (Number.isNaN(cornerUv[c * 2])) {
        cornerUv[c * 2] = u
        cornerUv[c * 2 + 1] = w
      } else if (Math.abs(cornerUv[c * 2] - u) > 1e-5 || Math.abs(cornerUv[c * 2 + 1] - w) > 1e-5) split[face] = 1
    }
    tris.push({ face, corners, uv })
  }
  const faces: number[][] = []
  const uv: number[] = []
  for (let f = 0; f < m.counts.length; f++) {
    if (split[f]) continue
    const cs = Array.from({ length: m.counts[f] }, (_, k) => starts[f] + k)
    if (cs.some((c) => Number.isNaN(cornerUv[c * 2]))) return null
    faces.push(cs.map((c) => m.verts[c]))
    for (const c of cs) uv.push(cornerUv[c * 2], cornerUv[c * 2 + 1])
  }
  for (const t of tris) {
    if (!split[t.face]) continue
    faces.push(t.corners.map((c) => m.verts[c]))
    uv.push(...t.uv)
  }
  const out = polyFromFaces(m.pos, faces, { ...(m.mask ? { mask: m.mask } : {}), ...(m.smooth !== undefined ? { smooth: m.smooth } : {}) })
  out.uv = Float32Array.from(uv)
  return out
}
