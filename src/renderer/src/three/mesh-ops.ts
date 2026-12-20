// Triangle meshes for modifiers. A TriMesh shares each position between the
// triangles that meet there (so smoothing and shells see the surface as one
// piece) and keeps texture coordinates, and optionally normals, per triangle
// corner (so seams and sharp edges survive). Positions are in pixels.

import { BufferAttribute, BufferGeometry, Matrix3, Matrix4, Vector3 } from 'three'
import type { Manifold, ManifoldToplevel } from 'manifold-3d'

export interface TriMesh {
  /** xyz per shared vertex. */
  pos: Float32Array
  /** Three shared-vertex indices per triangle, counter-clockwise from outside. */
  tri: Uint32Array
  /** uv per triangle corner: six numbers per triangle. */
  uv: Float32Array
  /** Optional normals per triangle corner: nine numbers per triangle. */
  nrm?: Float32Array
}

export function triCount(m: TriMesh): number {
  return m.tri.length / 3
}

// ── From and to three.js ───────────────────────────────────────────────────

/** A mesh from a three.js geometry, scaled by `scale` (unit box to pixels). Points closer than `weld` merge. */
export function fromGeometry(geo: BufferGeometry, scale: Vector3, weld = 1e-3): TriMesh {
  const p = geo.getAttribute('position')
  const uvAttr = geo.getAttribute('uv')
  const index = geo.getIndex()
  const corners = index ? index.count : p.count
  const at = (c: number): number => (index ? index.getX(c) : c)
  const ids = new Map<string, number>()
  const pos: number[] = []
  const vertOf = new Uint32Array(p.count).fill(0xffffffff)
  const q = (v: number): number => Math.round(v / weld)
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i) * scale.x, y = p.getY(i) * scale.y, z = p.getZ(i) * scale.z
    const key = `${q(x)},${q(y)},${q(z)}`
    let id = ids.get(key)
    if (id === undefined) {
      id = pos.length / 3
      ids.set(key, id)
      pos.push(x, y, z)
    }
    vertOf[i] = id
  }
  const tri: number[] = []
  const uv: number[] = []
  for (let c = 0; c + 2 < corners; c += 3) {
    const i0 = at(c), i1 = at(c + 1), i2 = at(c + 2)
    const a = vertOf[i0], b = vertOf[i1], d = vertOf[i2]
    if (a === b || b === d || a === d) continue
    tri.push(a, b, d)
    for (const i of [i0, i1, i2]) uv.push(uvAttr ? uvAttr.getX(i) : 0, uvAttr ? uvAttr.getY(i) : 0)
  }
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri), uv: new Float32Array(uv) }
}

/**
 * A three.js geometry from a mesh, divided by `size` so the mesh scale brings
 * it back to pixels. Normals come from the mesh when it has them; otherwise
 * faces meeting at less than `crease` degrees are shaded smooth.
 */
export function toGeometry(m: TriMesh, size: Vector3, crease = 40): BufferGeometry {
  const n = m.tri.length
  const pos = new Float32Array(n * 3)
  for (let c = 0; c < n; c++) {
    const v = m.tri[c]
    pos[c * 3] = m.pos[v * 3]
    pos[c * 3 + 1] = m.pos[v * 3 + 1]
    pos[c * 3 + 2] = m.pos[v * 3 + 2]
  }
  const nrm = m.nrm ?? creasedNormals(m, crease)
  // Normals of the pixel-sized surface, carried into the unit box: the inverse transpose of a division by size multiplies by it.
  const out = new Float32Array(n * 3)
  const sx = size.x || 1, sy = size.y || 1, sz = size.z || 1
  for (let c = 0; c < n; c++) {
    let x = nrm[c * 3] * sx, y = nrm[c * 3 + 1] * sy, z = nrm[c * 3 + 2] * sz
    const l = Math.hypot(x, y, z) || 1
    x /= l
    y /= l
    z /= l
    out[c * 3] = x
    out[c * 3 + 1] = y
    out[c * 3 + 2] = z
    pos[c * 3] /= sx
    pos[c * 3 + 1] /= sy
    pos[c * 3 + 2] /= sz
  }
  const geo = new BufferGeometry()
  geo.setAttribute('position', new BufferAttribute(pos, 3))
  geo.setAttribute('normal', new BufferAttribute(out, 3))
  geo.setAttribute('uv', new BufferAttribute(new Float32Array(m.uv), 2))
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
  return geo
}

function faceNormal(m: TriMesh, t: number, out: Vector3): Vector3 {
  const a = m.tri[t * 3] * 3, b = m.tri[t * 3 + 1] * 3, c = m.tri[t * 3 + 2] * 3
  const ux = m.pos[b] - m.pos[a], uy = m.pos[b + 1] - m.pos[a + 1], uz = m.pos[b + 2] - m.pos[a + 2]
  const vx = m.pos[c] - m.pos[a], vy = m.pos[c + 1] - m.pos[a + 1], vz = m.pos[c + 2] - m.pos[a + 2]
  // Not normalised: its length is twice the triangle's area, which weights the average.
  return out.set(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
}

/** Per-corner normals: each corner averages the faces around its vertex that turn less than `crease` degrees from its own. */
export function creasedNormals(m: TriMesh, crease: number): Float32Array {
  const nt = triCount(m)
  const nv = m.pos.length / 3
  const face = new Float32Array(nt * 3)
  const v = new Vector3()
  for (let t = 0; t < nt; t++) {
    faceNormal(m, t, v)
    face[t * 3] = v.x
    face[t * 3 + 1] = v.y
    face[t * 3 + 2] = v.z
  }
  // Triangles around each vertex.
  const start = new Uint32Array(nv + 1)
  for (let c = 0; c < m.tri.length; c++) start[m.tri[c] + 1]++
  for (let i = 0; i < nv; i++) start[i + 1] += start[i]
  const fill = start.slice(0, nv)
  const around = new Uint32Array(m.tri.length)
  for (let c = 0; c < m.tri.length; c++) around[fill[m.tri[c]]++] = (c / 3) | 0
  const cos = Math.cos((Math.max(0, Math.min(180, crease)) * Math.PI) / 180)
  const out = new Float32Array(m.tri.length * 3)
  const len = (t: number): number => Math.hypot(face[t * 3], face[t * 3 + 1], face[t * 3 + 2]) || 1
  for (let c = 0; c < m.tri.length; c++) {
    const t = (c / 3) | 0
    const vert = m.tri[c]
    const lt = len(t)
    let x = 0, y = 0, z = 0
    for (let k = start[vert]; k < start[vert + 1]; k++) {
      const o = around[k]
      const d = (face[t * 3] * face[o * 3] + face[t * 3 + 1] * face[o * 3 + 1] + face[t * 3 + 2] * face[o * 3 + 2]) / (lt * len(o))
      if (d < cos - 1e-6 && o !== t) continue
      x += face[o * 3]
      y += face[o * 3 + 1]
      z += face[o * 3 + 2]
    }
    const l = Math.hypot(x, y, z) || 1
    out[c * 3] = x / l
    out[c * 3 + 1] = y / l
    out[c * 3 + 2] = z / l
  }
  return out
}

// ── Manifold ───────────────────────────────────────────────────────────────

// Properties per vertex in Manifold: position, normal, uv.
const PROPS = 8

/**
 * A Manifold solid from a mesh, with smooth normals below `crease` degrees.
 * Throws when the mesh isn't a closed solid.
 */
export function toManifold(lib: ManifoldToplevel, m: TriMesh, crease: number): Manifold {
  const corners = m.tri.length
  const props = new Float32Array(corners * PROPS)
  const first = new Int32Array(m.pos.length / 3).fill(-1)
  const from: number[] = []
  const to: number[] = []
  for (let c = 0; c < corners; c++) {
    const v = m.tri[c]
    props[c * PROPS] = m.pos[v * 3]
    props[c * PROPS + 1] = m.pos[v * 3 + 1]
    props[c * PROPS + 2] = m.pos[v * 3 + 2]
    props[c * PROPS + 6] = m.uv[c * 2]
    props[c * PROPS + 7] = m.uv[c * 2 + 1]
    if (first[v] < 0) first[v] = c
    else {
      from.push(c)
      to.push(first[v])
    }
  }
  const tris = new Uint32Array(corners)
  for (let c = 0; c < corners; c++) tris[c] = c
  const mesh = new lib.Mesh({
    numProp: PROPS,
    vertProperties: props,
    triVerts: tris,
    mergeFromVert: new Uint32Array(from),
    mergeToVert: new Uint32Array(to)
  })
  const solid = new lib.Manifold(mesh)
  const withNormals = solid.calculateNormals(crease)
  solid.delete()
  return withNormals
}

/** A mesh from a Manifold solid, with its normals and uv. */
export function fromManifold(solid: Manifold): TriMesh {
  const mesh = solid.getMesh()
  const np = mesh.numProp
  const nv = mesh.numVert
  const rep = new Uint32Array(nv)
  for (let i = 0; i < nv; i++) rep[i] = i
  const from = mesh.mergeFromVert, to = mesh.mergeToVert
  for (let k = 0; k < from.length; k++) rep[from[k]] = to[k]
  const index = new Int32Array(nv).fill(-1)
  const pos: number[] = []
  for (let i = 0; i < nv; i++) {
    const r = rep[i]
    if (index[r] < 0) {
      index[r] = pos.length / 3
      pos.push(mesh.vertProperties[r * np], mesh.vertProperties[r * np + 1], mesh.vertProperties[r * np + 2])
    }
  }
  const tv = mesh.triVerts
  const tri = new Uint32Array(tv.length)
  const uv = new Float32Array(tv.length * 2)
  const hasNormals = np >= 6
  const nrm = hasNormals ? new Float32Array(tv.length * 3) : undefined
  for (let c = 0; c < tv.length; c++) {
    const pv = tv[c]
    tri[c] = index[rep[pv]]
    if (np >= PROPS) {
      uv[c * 2] = mesh.vertProperties[pv * np + 6]
      uv[c * 2 + 1] = mesh.vertProperties[pv * np + 7]
    }
    if (nrm) {
      let x = mesh.vertProperties[pv * np + 3], y = mesh.vertProperties[pv * np + 4], z = mesh.vertProperties[pv * np + 5]
      const l = Math.hypot(x, y, z)
      if (l > 1e-9) {
        x /= l
        y /= l
        z /= l
      }
      nrm[c * 3] = x
      nrm[c * 3 + 1] = y
      nrm[c * 3 + 2] = z
    }
  }
  const out: TriMesh = { pos: new Float32Array(pos), tri, uv }
  // Normals of zero length mean a run without recorded normals: recompute them all instead.
  if (nrm && !hasZero(nrm)) out.nrm = nrm
  return out
}

function hasZero(n: Float32Array): boolean {
  for (let i = 0; i < n.length; i += 3) if (n[i] === 0 && n[i + 1] === 0 && n[i + 2] === 0) return true
  return false
}

/** Column-major 4x4, as Manifold takes it. */
export function mat4(m: Matrix4): [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number] {
  return [...m.elements] as never
}

// ── Plain mesh operations (no Manifold needed) ─────────────────────────────

/** A copy of the mesh moved by `m`. Normals turn with it; a mirror flips the triangles so they still face out. */
export function transformMesh(src: TriMesh, m: Matrix4): TriMesh {
  const pos = new Float32Array(src.pos.length)
  const v = new Vector3()
  for (let i = 0; i < pos.length; i += 3) {
    v.set(src.pos[i], src.pos[i + 1], src.pos[i + 2]).applyMatrix4(m)
    pos[i] = v.x
    pos[i + 1] = v.y
    pos[i + 2] = v.z
  }
  const flip = m.determinant() < 0
  const tri = new Uint32Array(src.tri)
  const uv = new Float32Array(src.uv)
  let nrm: Float32Array | undefined
  if (src.nrm) {
    nrm = new Float32Array(src.nrm.length)
    const nm = new Matrix3().getNormalMatrix(m)
    for (let i = 0; i < nrm.length; i += 3) {
      v.set(src.nrm[i], src.nrm[i + 1], src.nrm[i + 2]).applyMatrix3(nm).normalize()
      nrm[i] = v.x
      nrm[i + 1] = v.y
      nrm[i + 2] = v.z
    }
  }
  if (flip) {
    // Swap the second and third corner of every triangle, with their uv and normals.
    for (let t = 0; t < tri.length; t += 3) {
      ;[tri[t + 1], tri[t + 2]] = [tri[t + 2], tri[t + 1]]
      const u = (t / 3) * 6
      ;[uv[u + 2], uv[u + 4]] = [uv[u + 4], uv[u + 2]]
      ;[uv[u + 3], uv[u + 5]] = [uv[u + 5], uv[u + 3]]
      if (nrm) {
        const n = (t / 3) * 9
        for (let k = 0; k < 3; k++) [nrm[n + 3 + k], nrm[n + 6 + k]] = [nrm[n + 6 + k], nrm[n + 3 + k]]
      }
    }
  }
  return { pos, tri, uv, ...(nrm ? { nrm } : {}) }
}

/** Several meshes as one, without merging them (they may overlap). */
export function concatMeshes(list: TriMesh[]): TriMesh {
  if (list.length === 1) return list[0]
  const np = list.reduce((n, m) => n + m.pos.length, 0)
  const nt = list.reduce((n, m) => n + m.tri.length, 0)
  const pos = new Float32Array(np), tri = new Uint32Array(nt), uv = new Float32Array(nt * 2)
  const all = list.every((m) => m.nrm)
  const nrm = all ? new Float32Array(nt * 3) : undefined
  let po = 0, to = 0
  for (const m of list) {
    pos.set(m.pos, po)
    const base = po / 3
    for (let i = 0; i < m.tri.length; i++) tri[to + i] = m.tri[i] + base
    uv.set(m.uv, to * 2)
    if (nrm) nrm.set(m.nrm!, to * 3)
    po += m.pos.length
    to += m.tri.length
  }
  return { pos, tri, uv, ...(nrm ? { nrm } : {}) }
}

export interface Edges {
  /** Edge index for each triangle side: side k of triangle t runs from corner k to corner k+1. */
  side: Int32Array
  a: Uint32Array
  b: Uint32Array
  /** Up to two triangles per edge; -1 where there is none (an open edge). */
  t0: Int32Array
  t1: Int32Array
  count: number
}

export function buildEdges(m: TriMesh): Edges {
  const nt = triCount(m)
  const map = new Map<number, number>()
  const nv = m.pos.length / 3
  const side = new Int32Array(nt * 3)
  const a: number[] = [], b: number[] = [], t0: number[] = [], t1: number[] = []
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const u = m.tri[t * 3 + k], w = m.tri[t * 3 + ((k + 1) % 3)]
      const lo = Math.min(u, w), hi = Math.max(u, w)
      const key = lo * nv + hi
      let e = map.get(key)
      if (e === undefined) {
        e = a.length
        map.set(key, e)
        a.push(lo)
        b.push(hi)
        t0.push(t)
        t1.push(-1)
      } else if (t1[e] < 0) {
        t1[e] = t
      } else {
        // More than two triangles on one edge: treat the extra as open, which keeps it sharp.
        t1[e] = -2
      }
      side[t * 3 + k] = e
    }
  }
  return {
    side, a: new Uint32Array(a), b: new Uint32Array(b), t0: new Int32Array(t0), t1: new Int32Array(t1), count: a.length
  }
}

function opposite(m: TriMesh, t: number, a: number, b: number): number {
  for (let k = 0; k < 3; k++) {
    const v = m.tri[t * 3 + k]
    if (v !== a && v !== b) return v
  }
  return a
}

/**
 * One step of Loop subdivision: every triangle becomes four and the surface
 * moves toward its smooth limit, shrinking slightly at corners as Blender's
 * subdivision does. Open edges, and edges sharper than `sharp` degrees, stay
 * creased.
 */
export function loopSubdivide(m: TriMesh, sharp?: number): TriMesh {
  const nv = m.pos.length / 3
  const nt = triCount(m)
  const E = buildEdges(m)
  const P = m.pos
  const crease = new Uint8Array(E.count)
  const cosSharp = sharp === undefined ? -2 : Math.cos((sharp * Math.PI) / 180)
  const fa = new Vector3(), fb = new Vector3()
  for (let e = 0; e < E.count; e++) {
    if (E.t1[e] < 0) {
      crease[e] = 1
      continue
    }
    if (sharp !== undefined) {
      faceNormal(m, E.t0[e], fa).normalize()
      faceNormal(m, E.t1[e], fb).normalize()
      if (fa.dot(fb) < cosSharp) crease[e] = 1
    }
  }
  // New points on the edges.
  const pos = new Float32Array((nv + E.count) * 3)
  for (let e = 0; e < E.count; e++) {
    const a = E.a[e] * 3, b = E.b[e] * 3
    const o = (nv + e) * 3
    if (crease[e]) {
      for (let k = 0; k < 3; k++) pos[o + k] = (P[a + k] + P[b + k]) / 2
    } else {
      const c = opposite(m, E.t0[e], E.a[e], E.b[e]) * 3, d = opposite(m, E.t1[e], E.a[e], E.b[e]) * 3
      for (let k = 0; k < 3; k++) pos[o + k] = (3 * (P[a + k] + P[b + k]) + P[c + k] + P[d + k]) / 8
    }
  }
  // Old points move toward the average of their neighbours.
  const sum = new Float64Array(nv * 3), n = new Uint32Array(nv)
  const csum = new Float64Array(nv * 3), cn = new Uint32Array(nv)
  for (let e = 0; e < E.count; e++) {
    const a = E.a[e], b = E.b[e]
    for (let k = 0; k < 3; k++) {
      sum[a * 3 + k] += P[b * 3 + k]
      sum[b * 3 + k] += P[a * 3 + k]
    }
    n[a]++
    n[b]++
    if (crease[e]) {
      for (let k = 0; k < 3; k++) {
        csum[a * 3 + k] += P[b * 3 + k]
        csum[b * 3 + k] += P[a * 3 + k]
      }
      cn[a]++
      cn[b]++
    }
  }
  for (let v = 0; v < nv; v++) {
    const o = v * 3
    if (cn[v] === 2) {
      for (let k = 0; k < 3; k++) pos[o + k] = 0.75 * P[o + k] + 0.125 * csum[o + k]
    } else if (cn[v] > 2 || n[v] < 2) {
      for (let k = 0; k < 3; k++) pos[o + k] = P[o + k]
    } else {
      const k0 = n[v]
      const beta = k0 > 3 ? 3 / (8 * k0) : 3 / 16
      for (let k = 0; k < 3; k++) pos[o + k] = (1 - k0 * beta) * P[o + k] + beta * sum[o + k]
    }
  }
  const tri = new Uint32Array(nt * 12)
  const uv = new Float32Array(nt * 24)
  for (let t = 0; t < nt; t++) {
    const v0 = m.tri[t * 3], v1 = m.tri[t * 3 + 1], v2 = m.tri[t * 3 + 2]
    const e0 = nv + E.side[t * 3], e1 = nv + E.side[t * 3 + 1], e2 = nv + E.side[t * 3 + 2]
    const u = m.uv.subarray(t * 6, t * 6 + 6)
    const mid = (i: number, j: number): [number, number] => [(u[i * 2] + u[j * 2]) / 2, (u[i * 2 + 1] + u[j * 2 + 1]) / 2]
    const U0: [number, number] = [u[0], u[1]], U1: [number, number] = [u[2], u[3]], U2: [number, number] = [u[4], u[5]]
    const M0 = mid(0, 1), M1 = mid(1, 2), M2 = mid(2, 0)
    const quads: [number, number, number, [number, number], [number, number], [number, number]][] = [
      [v0, e0, e2, U0, M0, M2],
      [e0, v1, e1, M0, U1, M1],
      [e2, e1, v2, M2, M1, U2],
      [e0, e1, e2, M0, M1, M2]
    ]
    quads.forEach((q, i) => {
      const o = (t * 4 + i) * 3
      tri[o] = q[0]
      tri[o + 1] = q[1]
      tri[o + 2] = q[2]
      uv.set([...q[3], ...q[4], ...q[5]], o * 2)
    })
  }
  return { pos, tri, uv }
}

/**
 * A shell `thickness` pixels thick, grown inward from the surface. Open edges
 * are closed with a rim, so a plane becomes a slab; a closed shape becomes
 * hollow (the hollow shows once something cuts into it).
 */
export function solidifyMesh(m: TriMesh, thickness: number): TriMesh {
  const nv = m.pos.length / 3
  const nt = triCount(m)
  const vn = new Float64Array(nv * 3)
  const f = new Vector3()
  const faces: Vector3[] = []
  for (let t = 0; t < nt; t++) {
    faceNormal(m, t, f)
    faces.push(f.clone().normalize())
    for (let k = 0; k < 3; k++) {
      const v = m.tri[t * 3 + k]
      vn[v * 3] += f.x
      vn[v * 3 + 1] += f.y
      vn[v * 3 + 2] += f.z
    }
  }
  // Even thickness: a vertex where faces meet at an angle moves further, so each face stays `thickness` from its copy.
  const minDot = new Float64Array(nv).fill(1)
  const unit = new Float64Array(nv * 3)
  for (let v = 0; v < nv; v++) {
    const l = Math.hypot(vn[v * 3], vn[v * 3 + 1], vn[v * 3 + 2]) || 1
    unit[v * 3] = vn[v * 3] / l
    unit[v * 3 + 1] = vn[v * 3 + 1] / l
    unit[v * 3 + 2] = vn[v * 3 + 2] / l
  }
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const v = m.tri[t * 3 + k]
      const d = unit[v * 3] * faces[t].x + unit[v * 3 + 1] * faces[t].y + unit[v * 3 + 2] * faces[t].z
      minDot[v] = Math.min(minDot[v], d)
    }
  }
  const pos = new Float32Array(nv * 6)
  pos.set(m.pos)
  for (let v = 0; v < nv; v++) {
    const k = thickness / Math.max(0.33, minDot[v])
    for (let i = 0; i < 3; i++) pos[(nv + v) * 3 + i] = m.pos[v * 3 + i] - unit[v * 3 + i] * k
  }
  const E = buildEdges(m)
  const rim: number[] = []
  const rimUv: number[] = []
  for (let e = 0; e < E.count; e++) {
    if (E.t1[e] !== -1) continue
    // Keep the outside triangle's direction along the edge, so the rim faces out.
    const t = E.t0[e]
    let a = E.a[e], b = E.b[e]
    for (let k = 0; k < 3; k++) {
      if (m.tri[t * 3 + k] === b && m.tri[t * 3 + ((k + 1) % 3)] === a) [a, b] = [b, a]
    }
    rim.push(b, a, nv + a, b, nv + a, nv + b)
    rimUv.push(0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1)
  }
  const tri = new Uint32Array(nt * 6 + rim.length)
  const uv = new Float32Array(tri.length * 2)
  tri.set(m.tri)
  uv.set(m.uv)
  for (let t = 0; t < nt; t++) {
    const o = (nt + t) * 3
    tri[o] = nv + m.tri[t * 3]
    tri[o + 1] = nv + m.tri[t * 3 + 2]
    tri[o + 2] = nv + m.tri[t * 3 + 1]
    const u = m.uv.subarray(t * 6, t * 6 + 6)
    uv.set([u[0], u[1], u[4], u[5], u[2], u[3]], o * 2)
  }
  tri.set(rim, nt * 6)
  uv.set(rimUv, nt * 12)
  return { pos, tri, uv }
}
