// Meshes for geometry graphs: the ready shapes, and the operations that cut,
// raise and join them. Every operation says where each new point, face and
// corner came from, so materials, texture coordinates and any value stored
// on the mesh come along.

import { BufferAttribute, BufferGeometry, DoubleSide, Matrix4, Ray, Vector3 } from 'three'
import { ConvexHull } from 'three/examples/jsm/math/ConvexHull.js'
import { MeshBVH } from 'three-mesh-bvh'
import { MeshoptSimplifier } from 'meshoptimizer'
import type { Manifold, ManifoldToplevel } from 'manifold-3d'
import { bevelEdges } from '../edit-ops'
import { catmullClark, type PolyMesh } from '../poly'
import { voxelRemesh } from '../remesh'
import {
  adapt, count, edgesOf, emptyMesh, faceNormalsOf, faceOfCorner, facesAt, gather, guard, joinMeshes, meshOf, meshPoints, movedMesh, Nums, rebuild, startsOf, trianglesOf, uvOf, vertexNormalsOf, WIDTH, withAttr,
  type Attr, type Attrs, type GeoCurves, type GeoMesh
} from './data'

const TAU = Math.PI * 2

/** A yes/no value per face, for "which are the new sides" and the like. */
export const mark = (m: GeoMesh, name: string, on: (f: number) => boolean): GeoMesh => {
  const data = new Float32Array(m.counts.length)
  for (let f = 0; f < data.length; f++) data[f] = on(f) ? 1 : 0
  return withAttr(m, name, { domain: 'face', kind: 'bool', data })
}

// ── Shapes ─────────────────────────────────────────────────────────────────

/** A flat grid lying on the ground, facing up. */
export function gridMesh(w: number, d: number, nx: number, nz: number): GeoMesh {
  nx = Math.max(1, Math.round(nx))
  nz = Math.max(1, Math.round(nz))
  guard(nx * nz, 'faces')
  const pos = new Float32Array((nx + 1) * (nz + 1) * 3), uv = new Float32Array(nx * nz * 12), verts = new Uint32Array(nx * nz * 4)
  for (let j = 0, k = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
    pos[k++] = (i / nx - 0.5) * w
    pos[k++] = 0
    pos[k++] = (j / nz - 0.5) * d
  }
  for (let j = 0, c = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    for (const [a, b] of [[0, 0], [0, 1], [1, 1], [1, 0]]) {
      verts[c] = (j + b) * (nx + 1) + i + a
      uv[c * 3] = (i + a) / nx
      uv[c * 3 + 1] = 1 - (j + b) / nz
      c++
    }
  }
  return { pos, counts: new Uint32Array(nx * nz).fill(4), verts, attrs: new Map([['uv', { domain: 'corner', kind: 'vector', data: uv }]]) }
}

export function boxMesh(w: number, h: number, d: number, nx = 1, ny = 1, nz = 1): GeoMesh {
  const side = (a: number, b: number, na: number, nb: number, m: Matrix4): GeoMesh => {
    const g = gridMesh(a, b, na, nb)
    const out = new Float32Array(g.pos.length), v = new Vector3()
    for (let i = 0; i < out.length; i += 3) v.set(g.pos[i], 0, g.pos[i + 2]).applyMatrix4(m).toArray(out, i)
    return movedMesh(g, out)
  }
  const basis = (x: number[], y: number[], z: number[], t: number[]): Matrix4 =>
    new Matrix4().set(x[0], y[0], z[0], t[0], x[1], y[1], z[1], t[1], x[2], y[2], z[2], t[2], 0, 0, 0, 1)
  const all = joinMeshes([
    side(w, h, nx, ny, basis([1, 0, 0], [0, 0, 1], [0, -1, 0], [0, 0, d / 2])), side(w, h, nx, ny, basis([-1, 0, 0], [0, 0, -1], [0, -1, 0], [0, 0, -d / 2])),
    side(d, h, nz, ny, basis([0, 0, -1], [1, 0, 0], [0, -1, 0], [w / 2, 0, 0])), side(d, h, nz, ny, basis([0, 0, 1], [-1, 0, 0], [0, -1, 0], [-w / 2, 0, 0])),
    side(w, d, nx, nz, basis([1, 0, 0], [0, 1, 0], [0, 0, 1], [0, h / 2, 0])), side(w, d, nx, nz, basis([1, 0, 0], [0, -1, 0], [0, 0, -1], [0, -h / 2, 0]))
  ])!
  return weld(all, Math.max(1e-4, Math.min(w / nx, h / ny, d / nz) * 1e-3))
}

/** A disc on the ground: one face, a fan, or nothing but (for curves) its rim. */
export function discMesh(r: number, sides: number, fan = false): GeoMesh {
  sides = Math.max(3, Math.round(sides))
  guard(sides, 'points')
  const pos: number[] = [], uv: number[] = []
  for (let i = 0; i < sides; i++) pos.push(Math.cos((i / sides) * TAU) * r, 0, -Math.sin((i / sides) * TAU) * r)
  const at = (i: number): [number, number] => [0.5 + pos[(i % sides) * 3] / (2 * r || 1), 0.5 - pos[(i % sides) * 3 + 2] / (2 * r || 1)]
  if (!fan) return meshOf(pos, [Array.from({ length: sides }, (_, i) => i)], Array.from({ length: sides }, (_, i) => at(i)).flat())
  pos.push(0, 0, 0)
  const faces: number[][] = []
  for (let i = 0; i < sides; i++) {
    faces.push([i, (i + 1) % sides, sides])
    uv.push(...at(i), ...at(i + 1), 0.5, 0.5)
  }
  return meshOf(pos, faces, uv)
}

/** An upright cylinder or cone; `fill` closes the ends. Marks: which faces are the sides, top and bottom. */
export function tubeMesh(bottom: number, top: number, h: number, sides: number, rings: number, fill: 'ngon' | 'fan' | 'none'): { mesh: GeoMesh; part: (f: number) => 'side' | 'top' | 'bottom' } {
  sides = Math.max(3, Math.round(sides))
  rings = Math.max(1, Math.round(rings))
  guard(sides * rings, 'faces')
  const pos: number[] = [], faces: number[][] = [], uv: number[] = []
  const rows: number[][] = []
  for (let j = 0; j <= rings; j++) {
    const t = j / rings, r = bottom + (top - bottom) * t, y = (t - 0.5) * h
    if (r < 1e-6) {
      rows.push([pos.length / 3])
      pos.push(0, y, 0)
      continue
    }
    rows.push(Array.from({ length: sides }, (_, i) => pos.length / 3 + i))
    for (let i = 0; i < sides; i++) pos.push(Math.cos((i / sides) * TAU) * r, y, -Math.sin((i / sides) * TAU) * r)
  }
  for (let j = 0; j < rings; j++) {
    const a = rows[j], b = rows[j + 1], v0 = j / rings, v1 = (j + 1) / rings
    for (let i = 0; i < sides; i++) {
      const k = (i + 1) % sides, u0 = i / sides, u1 = (i + 1) / sides
      if (a.length === 1 && b.length === 1) continue
      if (a.length === 1) {
        faces.push([a[0], b[k], b[i]])
        uv.push((u0 + u1) / 2, v0, u1, v1, u0, v1)
      } else if (b.length === 1) {
        faces.push([a[i], a[k], b[0]])
        uv.push(u0, v0, u1, v0, (u0 + u1) / 2, v1)
      } else {
        faces.push([a[i], a[k], b[k], b[i]])
        uv.push(u0, v0, u1, v0, u1, v1, u0, v1)
      }
    }
  }
  const nSide = faces.length
  let nBottom = 0
  const cap = (row: number[], r: number, up: boolean): void => {
    if (fill === 'none' || row.length === 1) return
    const at = (v: number): [number, number] => [0.5 + pos[v * 3] / (2 * r), 0.5 - (up ? 1 : -1) * (pos[v * 3 + 2] / (2 * r))]
    const ring = up ? row : [...row].reverse()
    if (fill === 'ngon') {
      faces.push(ring)
      uv.push(...ring.flatMap(at))
    } else {
      const c = pos.length / 3
      pos.push(0, up ? h / 2 : -h / 2, 0)
      ring.forEach((v, i) => {
        const w = ring[(i + 1) % ring.length]
        faces.push([v, w, c])
        uv.push(...at(v), ...at(w), 0.5, 0.5)
      })
    }
  }
  cap(rows[0], bottom, false)
  nBottom = faces.length
  cap(rows[rings], top, true)
  return { mesh: meshOf(pos, faces, uv), part: (f) => (f < nSide ? 'side' : f < nBottom ? 'bottom' : 'top') }
}

export function uvSphere(r: number, seg: number, rings: number): GeoMesh {
  seg = Math.max(3, Math.round(seg))
  rings = Math.max(2, Math.round(rings))
  guard(seg * rings, 'faces')
  const pos: number[] = [0, -r, 0], faces: number[][] = [], uv: number[] = []
  for (let j = 1; j < rings; j++) {
    const a = (j / rings - 0.5) * Math.PI
    for (let i = 0; i < seg; i++) pos.push(Math.cos(a) * Math.cos((i / seg) * TAU) * r, Math.sin(a) * r, -Math.cos(a) * Math.sin((i / seg) * TAU) * r)
  }
  const last = pos.length / 3
  pos.push(0, r, 0)
  const at = (j: number, i: number): number => (j === 0 ? 0 : j === rings ? last : 1 + (j - 1) * seg + (i % seg))
  for (let j = 0; j < rings; j++) for (let i = 0; i < seg; i++) {
    const u0 = i / seg, u1 = (i + 1) / seg, v0 = j / rings, v1 = (j + 1) / rings
    if (j === 0) {
      faces.push([at(0, 0), at(1, i + 1), at(1, i)])
      uv.push((u0 + u1) / 2, v0, u1, v1, u0, v1)
    } else if (j === rings - 1) {
      faces.push([at(j, i), at(j, i + 1), last])
      uv.push(u0, v0, u1, v0, (u0 + u1) / 2, v1)
    } else {
      faces.push([at(j, i), at(j, i + 1), at(j + 1, i + 1), at(j + 1, i)])
      uv.push(u0, v0, u1, v0, u1, v1, u0, v1)
    }
  }
  return withAttr(meshOf(pos, faces, uv), 'smooth', { domain: 'face', kind: 'float', data: new Float32Array(faces.length).fill(180) })
}

/** Even triangles all over a ball. */
export function icoSphere(r: number, steps: number): GeoMesh {
  steps = Math.max(0, Math.min(7, Math.round(steps)))
  const t = (1 + Math.sqrt(5)) / 2
  const pos: number[] = []
  const add = (x: number, y: number, z: number): number => {
    const l = Math.hypot(x, y, z)
    pos.push((x / l) * r, (y / l) * r, (z / l) * r)
    return pos.length / 3 - 1
  }
  for (const [x, y, z] of [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]) add(x, y, z)
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]]
  for (let s = 0; s < steps; s++) {
    const mids = new Map<number, number>()
    const mid = (a: number, b: number): number => {
      const k = Math.min(a, b) * 1e7 + Math.max(a, b)
      let v = mids.get(k)
      if (v === undefined) mids.set(k, (v = add(pos[a * 3] + pos[b * 3], pos[a * 3 + 1] + pos[b * 3 + 1], pos[a * 3 + 2] + pos[b * 3 + 2])))
      return v
    }
    faces = faces.flatMap(([a, b, c]) => {
      const x = mid(a, b), y = mid(b, c), z = mid(c, a)
      return [[a, x, z], [b, y, x], [c, z, y], [x, y, z]]
    })
  }
  const uv: number[] = []
  for (const f of faces) {
    const us = f.map((v) => 0.5 + Math.atan2(-pos[v * 3 + 2], pos[v * 3]) / TAU)
    // A face across the seam keeps its three corners on one side of it.
    if (Math.max(...us) - Math.min(...us) > 0.5) us.forEach((u, i) => { if (u < 0.5) us[i] = u + 1 })
    f.forEach((v, i) => uv.push(us[i], 0.5 + Math.asin(Math.max(-1, Math.min(1, pos[v * 3 + 1] / (r || 1)))) / Math.PI))
  }
  return withAttr(meshOf(pos, faces, uv), 'smooth', { domain: 'face', kind: 'float', data: new Float32Array(faces.length).fill(steps > 1 ? 180 : 0) })
}

export function torusMesh(big: number, small: number, seg: number, sides: number): GeoMesh {
  seg = Math.max(3, Math.round(seg))
  sides = Math.max(3, Math.round(sides))
  guard(seg * sides, 'faces')
  const pos: number[] = [], faces: number[][] = [], uv: number[] = []
  for (let i = 0; i < seg; i++) for (let j = 0; j < sides; j++) {
    const a = (i / seg) * TAU, b = (j / sides) * TAU, r = big + Math.cos(b) * small
    pos.push(Math.cos(a) * r, Math.sin(b) * small, -Math.sin(a) * r)
  }
  const at = (i: number, j: number): number => (i % seg) * sides + (j % sides)
  for (let i = 0; i < seg; i++) for (let j = 0; j < sides; j++) {
    faces.push([at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)])
    uv.push(i / seg, j / sides, (i + 1) / seg, j / sides, (i + 1) / seg, (j + 1) / sides, i / seg, (j + 1) / sides)
  }
  return withAttr(meshOf(pos, faces, uv), 'smooth', { domain: 'face', kind: 'float', data: new Float32Array(faces.length).fill(180) })
}

// ── Values where a face was cut anew ───────────────────────────────────────

/**
 * Values per corner for faces cut out of old ones: worked out from where each
 * corner lies on (or beyond) the old face. `only` leaves the rest alone.
 */
export function laidOn(src: GeoMesh, out: GeoMesh, faceFrom: ArrayLike<number>, only?: (c: number) => boolean): GeoMesh {
  const names = [...src.attrs].filter(([, a]) => a.domain === 'corner')
  if (!names.length) return out
  const { corners, face } = trianglesOf(src), first = new Int32Array(src.counts.length + 1).fill(-1)
  for (let t = face.length - 1; t >= 0; t--) first[face[t]] = t
  const starts = startsOf(out), fn = faceNormalsOf(src)
  const datas = names.map(([name, a]) => ({ name, a, w: WIDTH[a.kind], data: out.attrs.get(name)!.data.slice() }))
  const p = new Vector3(), a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3(), x = new Vector3()
  const at = (corner: number, v: Vector3): Vector3 => v.fromArray(src.pos, src.verts[corner] * 3)
  for (let f = 0; f < out.counts.length; f++) {
    const from = faceFrom[f]
    if (from < 0 || first[from] < 0) continue
    n.fromArray(fn, from * 3)
    const nn = n.lengthSq()
    if (nn < 1e-18) continue
    n.divideScalar(Math.sqrt(nn))
    for (let k = starts[f]; k < starts[f + 1]; k++) {
      if (only && !only(k)) continue
      p.fromArray(out.pos, out.verts[k] * 3)
      // The triangle of the old face it is most inside of.
      let best = -Infinity, w0 = 1, w1 = 0, w2 = 0, tri = first[from]
      for (let t = first[from]; t < face.length && face[t] === from; t++) {
        at(corners[t * 3], a)
        at(corners[t * 3 + 1], b)
        at(corners[t * 3 + 2], c)
        const area = x.copy(b).sub(a).cross(c.clone().sub(a)).dot(n)
        if (Math.abs(area) < 1e-12) continue
        const u0 = x.copy(b).sub(p).cross(c.clone().sub(p)).dot(n) / area
        const u1 = x.copy(c).sub(p).cross(a.clone().sub(p)).dot(n) / area
        const u2 = 1 - u0 - u1, low = Math.min(u0, u1, u2)
        if (low > best + 1e-9) {
          best = low
          tri = t
          w0 = u0
          w1 = u1
          w2 = u2
        }
        if (low >= -1e-6) break
      }
      for (const { a: s, w, data } of datas) for (let i = 0; i < w; i++) {
        data[k * w + i] = s.data[corners[tri * 3] * w + i] * w0 + s.data[corners[tri * 3 + 1] * w + i] * w1 + s.data[corners[tri * 3 + 2] * w + i] * w2
      }
    }
  }
  const attrs = new Map(out.attrs)
  for (const d of datas) attrs.set(d.name, { ...d.a, data: d.data })
  return { ...out, attrs }
}

// ── Raising and insetting faces ────────────────────────────────────────────

export interface Lifted { mesh: GeoMesh; top: Uint8Array; side: Uint8Array }

/**
 * Lifts faces off the mesh with walls round them. `per` 'region' moves whole
 * patches (an offset per point), 'face' every face by itself (an offset per
 * corner). `back` leaves a copy of the old faces behind, turned round, so a
 * flat sheet becomes a solid. `flat` says the new parts lie in the old faces
 * (an inset), so textures carry on across them instead of folding down.
 */
export function liftFaces(m: GeoMesh, sel: Uint8Array | null, per: 'region' | 'face', off: Float32Array, o: { back?: boolean; flat?: boolean } = {}): Lifted {
  const nv = meshPoints(m), nf = m.counts.length, starts = startsOf(m), e = edgesOf(m), on = (f: number): boolean => !sel || sel[f] === 1
  const pos = new Nums(Float32Array, m.pos.length * 2), vertFrom = new Nums(Uint32Array, nv * 2)
  for (let i = 0; i < m.pos.length; i++) pos.push(m.pos[i])
  for (let i = 0; i < nv; i++) vertFrom.push(i)
  const add = (v: number, x: number, y: number, z: number): number => {
    pos.push(m.pos[v * 3] + x, m.pos[v * 3 + 1] + y, m.pos[v * 3 + 2] + z)
    vertFrom.push(v)
    return vertFrom.n - 1
  }
  const counts = new Nums(Uint32Array, nf * 2), verts = new Nums(Uint32Array, m.verts.length * 2), faceFrom = new Nums(Uint32Array, nf * 2), cornerFrom = new Nums(Uint32Array, m.verts.length * 2)
  const what: number[] = []
  const face = (v: number[], c: number[], from: number, kind: number): void => {
    counts.push(v.length)
    verts.push(...v)
    cornerFrom.push(...c)
    faceFrom.push(from)
    what.push(kind)
  }
  const moved = new Int32Array(per === 'region' ? nv : m.verts.length).fill(-1)
  const at = (c: number): number => {
    const k = per === 'region' ? m.verts[c] : c
    if (moved[k] < 0) moved[k] = add(m.verts[c], off[k * 3], off[k * 3 + 1], off[k * 3 + 2])
    return moved[k]
  }
  // How many of the faces on each edge go up: walls stand where only one does.
  const ups = new Uint8Array(e.count)
  if (per === 'region') for (let f = 0; f < nf; f++) if (on(f)) for (let c = starts[f]; c < starts[f + 1]; c++) ups[e.side[c]]++
  for (let f = 0; f < nf; f++) {
    const c = Array.from({ length: m.counts[f] }, (_, k) => starts[f] + k)
    if (on(f)) face(c.map(at), c, f, 1)
    else face(c.map((x) => m.verts[x]), c, f, 0)
  }
  const walls: { c: number; d: number; f: number; at: number }[] = []
  for (let f = 0; f < nf; f++) {
    if (!on(f)) continue
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      if (per === 'region' && ups[e.side[c]] !== 1) continue
      const d = c + 1 < starts[f + 1] ? c + 1 : starts[f]
      walls.push({ c, d, f, at: verts.n })
      face([m.verts[c], m.verts[d], at(d), at(c)], [c, d, d, c], f, 2)
    }
  }
  if (o.back) for (let f = 0; f < nf; f++) {
    if (!on(f)) continue
    const c = Array.from({ length: m.counts[f] }, (_, k) => starts[f] + m.counts[f] - 1 - k)
    face(c.map((x) => m.verts[x]), c, f, 3)
  }
  let out = rebuild(m, { pos: pos.done(), counts: counts.done(), verts: verts.done(), vertFrom: vertFrom.done<Uint32Array>(), faceFrom: faceFrom.done<Uint32Array>(), cornerFrom: cornerFrom.done<Uint32Array>() })
  if (o.flat) out = laidOn(m, out, faceFrom.done<Uint32Array>())
  else foldUv(m, out, walls)
  out = dropLoose(out, nv)
  const top = new Uint8Array(what.length), side = new Uint8Array(what.length)
  what.forEach((k, f) => {
    top[f] = k === 1 ? 1 : 0
    side[f] = k === 2 ? 1 : 0
  })
  return { mesh: out, top, side }
}

/** Walls continue their face's texture, as if folded down from its edge, at the same scale. */
function foldUv(m: GeoMesh, out: GeoMesh, walls: { c: number; d: number; f: number; at: number }[]): void {
  const uv = m.attrs.get('uv')?.data, to = out.attrs.get('uv')
  if (!uv || !to) return
  const data = to.data.slice(), P = out.pos, V = out.verts
  for (const w of walls) {
    const u = uv[w.d * 3] - uv[w.c * 3], v = uv[w.d * 3 + 1] - uv[w.c * 3 + 1]
    const a = V[w.at] * 3, b = V[w.at + 1] * 3, t = V[w.at + 3] * 3
    const long = Math.hypot(P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]), high = Math.hypot(P[t] - P[a], P[t + 1] - P[a + 1], P[t + 2] - P[a + 2])
    if (!(long > 0)) continue
    const k = high / long
    // Out of the face is to the right of the way its corners run.
    for (const i of [w.at, w.at + 1]) {
      data[i * 3] += v * k
      data[i * 3 + 1] -= u * k
    }
  }
  out.attrs.set('uv', { ...to, data })
}

/** Drops the first `among` points where no face uses them. */
function dropLoose(m: GeoMesh, among: number): GeoMesh {
  const n = meshPoints(m), used = new Uint8Array(n)
  for (const v of m.verts) used[v] = 1
  const map = new Int32Array(n), from: number[] = []
  for (let v = 0; v < n; v++) {
    map[v] = used[v] || v >= among ? from.length : -1
    if (map[v] >= 0) from.push(v)
  }
  if (from.length === n) return m
  const pos = new Float32Array(from.length * 3)
  from.forEach((v, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = m.pos[v * 3 + k] })
  const attrs: Attrs = new Map()
  for (const [name, a] of m.attrs) if (a.domain === 'point') attrs.set(name, gather(name, a, from))
  const verts = m.verts.map((v) => map[v])
  const out: GeoMesh = { pos, counts: m.counts, verts, attrs }
  // Edges keep their order: they are numbered by the faces, which stay.
  for (const [name, a] of m.attrs) if (a.domain !== 'point') attrs.set(name, a)
  return out
}

/** Offsets that move a patch of faces out by the same distance everywhere: further at corners. */
export function evenOffsets(m: GeoMesh, sel: Uint8Array | null, dist: (v: number) => number): Float32Array {
  const fn = faceNormalsOf(m), starts = startsOf(m), nv = meshPoints(m), out = new Float32Array(nv * 3), k = new Float32Array(nv)
  const unit = new Float32Array(fn.length)
  for (let f = 0; f < m.counts.length; f++) {
    const l = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]) || 1
    for (let i = 0; i < 3; i++) unit[f * 3 + i] = fn[f * 3 + i] / l
  }
  const each = (fn2: (f: number, c: number, v: number) => void): void => {
    for (let f = 0; f < m.counts.length; f++) if (!sel || sel[f]) for (let c = starts[f]; c < starts[f + 1]; c++) fn2(f, c, m.verts[c])
  }
  // Weighted by the angle each face takes up at the point, so how a wall is split makes no difference.
  const angle = (f: number, c: number): number => {
    const s = starts[f], n = m.counts[f], i = c - s, v = m.verts[c] * 3, a = m.verts[s + ((i + n - 1) % n)] * 3, b = m.verts[s + ((i + 1) % n)] * 3, P = m.pos
    const ax = P[a] - P[v], ay = P[a + 1] - P[v + 1], az = P[a + 2] - P[v + 2], bx = P[b] - P[v], by = P[b + 1] - P[v + 1], bz = P[b + 2] - P[v + 2]
    const d = (ax * bx + ay * by + az * bz) / (Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz) || 1)
    return Math.acos(Math.max(-1, Math.min(1, d)))
  }
  each((f, c, v) => {
    const w = angle(f, c)
    for (let i = 0; i < 3; i++) out[v * 3 + i] += unit[f * 3 + i] * w
  })
  for (let v = 0; v < nv; v++) {
    const l = Math.hypot(out[v * 3], out[v * 3 + 1], out[v * 3 + 2]) || 1
    for (let i = 0; i < 3; i++) out[v * 3 + i] /= l
  }
  const low = new Float32Array(nv).fill(1)
  each((f, _c, v) => {
    low[v] = Math.min(low[v], out[v * 3] * unit[f * 3] + out[v * 3 + 1] * unit[f * 3 + 1] + out[v * 3 + 2] * unit[f * 3 + 2])
    k[v] = 1
  })
  for (let v = 0; v < nv; v++) {
    const d = k[v] ? dist(v) / Math.max(0.25, low[v]) : 0
    for (let i = 0; i < 3; i++) out[v * 3 + i] *= d
  }
  return out
}

/** Offsets toward the middle of each face (per corner) or of each patch (per point), `t` in from every side, `depth` along the normal. */
export function insetOffsets(m: GeoMesh, sel: Uint8Array | null, per: 'region' | 'face', t: (f: number) => number, depth: (f: number) => number): Float32Array {
  const starts = startsOf(m), fn = faceNormalsOf(m), e = edgesOf(m), P = m.pos
  const n = new Vector3(), u = new Vector3(), w = new Vector3(), out = new Float32Array((per === 'region' ? meshPoints(m) : m.verts.length) * 3)
  if (per === 'face') {
    for (let f = 0; f < m.counts.length; f++) {
      if (sel && !sel[f]) continue
      const s = starts[f], c = m.counts[f], area2 = n.fromArray(fn, f * 3).length()
      n.divideScalar(area2 || 1)
      let around = 0
      for (let k = 0; k < c; k++) around += dist(P, m.verts[s + k], m.verts[s + ((k + 1) % c)])
      // No further than the widest circle in a regular face of this size.
      const by = Math.max(-1e6, Math.min(t(f), around ? (area2 / around) * 0.98 : 0)), dep = depth(f)
      for (let k = 0; k < c; k++) {
        const v = m.verts[s + k] * 3, a = m.verts[s + ((k + c - 1) % c)] * 3, b = m.verts[s + ((k + 1) % c)] * 3
        u.set(P[v] - P[a], P[v + 1] - P[a + 1], P[v + 2] - P[a + 2]).normalize()
        w.set(P[b] - P[v], P[b + 1] - P[v + 1], P[b + 2] - P[v + 2]).normalize()
        const sin = u.clone().cross(w).dot(n)
        const move = Math.abs(sin) < 0.05 ? n.clone().cross(u.add(w).normalize()).multiplyScalar(by) : w.sub(u).multiplyScalar(by / sin)
        move.addScaledVector(n, dep).toArray(out, (s + k) * 3)
      }
    }
    return out
  }
  const ups = new Uint8Array(e.count)
  for (let f = 0; f < m.counts.length; f++) if (!sel || sel[f]) for (let c = starts[f]; c < starts[f + 1]; c++) ups[e.side[c]]++
  const sum = new Float32Array(meshPoints(m) * 3), one = new Float32Array(meshPoints(m) * 3), cnt = new Uint8Array(meshPoints(m)), dep = new Float32Array(meshPoints(m)), dn = new Uint32Array(meshPoints(m))
  for (let f = 0; f < m.counts.length; f++) {
    if (sel && !sel[f]) continue
    n.fromArray(fn, f * 3).normalize()
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      const d = c + 1 < starts[f + 1] ? c + 1 : starts[f], a = m.verts[c], b = m.verts[d]
      dep[a] += depth(f)
      dn[a]++
      if (ups[e.side[c]] !== 1) continue
      u.set(P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]).normalize()
      w.copy(n).cross(u).multiplyScalar(t(f))
      for (const v of [a, b]) {
        if (!cnt[v]) w.toArray(one, v * 3)
        for (let k = 0; k < 3; k++) sum[v * 3 + k] += w.getComponent(k)
        cnt[v]++
      }
    }
  }
  const up = evenOffsets(m, sel, (v) => (dn[v] ? dep[v] / dn[v] : 0))
  for (let v = 0; v < cnt.length; v++) {
    let k = 1
    if (cnt[v] === 2) {
      // Two sides meet here: go as far as keeps both of them `t` away.
      const len = Math.hypot(one[v * 3], one[v * 3 + 1], one[v * 3 + 2]) || 1
      const dot = (sum[v * 3] * one[v * 3] + sum[v * 3 + 1] * one[v * 3 + 1] + sum[v * 3 + 2] * one[v * 3 + 2]) / (len * len)
      k = 1 / Math.max(0.2, dot)
    } else if (cnt[v] > 2) k = 1 / cnt[v]
    for (let i = 0; i < 3; i++) out[v * 3 + i] = sum[v * 3 + i] * k
  }
  unfold(m, sel, out)
  for (let i = 0; i < out.length; i++) out[i] += up[i]
  return out
}

/** Shortens the moves of a patch until none of its faces turns over: a rim wider than the patch would fold it. */
function unfold(m: GeoMesh, sel: Uint8Array | null, off: Float32Array): void {
  const starts = startsOf(m), fn = faceNormalsOf(m), P = m.pos, up = Int32Array.from({ length: meshPoints(m) }, (_, i) => i)
  const top = (v: number): number => {
    while (up[v] !== v) v = up[v] = up[up[v]]
    return v
  }
  let faces: number[] = []
  for (let f = 0; f < m.counts.length; f++) if (!sel || sel[f]) {
    faces.push(f)
    for (let c = starts[f] + 1; c < starts[f + 1]; c++) up[top(m.verts[c])] = top(m.verts[starts[f]])
  }
  const n = new Vector3(), a = new Vector3(), b = new Vector3(), o = new Vector3()
  const at = (v: number, t: Vector3): Vector3 => t.set(P[v * 3] + off[v * 3], P[v * 3 + 1] + off[v * 3 + 1], P[v * 3 + 2] + off[v * 3 + 2])
  for (let round = 0; round < 6 && faces.length; round++) {
    const bad = new Set<number>()
    for (const f of faces) {
      const s = starts[f]
      at(m.verts[s], o)
      n.set(0, 0, 0)
      for (let c = s + 1; c + 1 < starts[f + 1]; c++) n.add(at(m.verts[c], a).sub(o).cross(at(m.verts[c + 1], b).sub(o)))
      const l = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2])
      // Shrunk to under a hundredth, turned over, or an edge the other way round: a ring pushed through its own middle.
      let wrong = l > 1e-12 && (n.x * fn[f * 3] + n.y * fn[f * 3 + 1] + n.z * fn[f * 3 + 2]) / (l * l) < 0.01
      for (let c = s; c < starts[f + 1] && !wrong; c++) {
        const v = m.verts[c], w = m.verts[c + 1 < starts[f + 1] ? c + 1 : s]
        let dot = 0, len = 0
        for (let i = 0; i < 3; i++) {
          const d = P[w * 3 + i] - P[v * 3 + i]
          dot += d * (d + off[w * 3 + i] - off[v * 3 + i])
          len += d * d
        }
        wrong = len > 1e-12 && dot < 0
      }
      if (wrong) bad.add(top(m.verts[s]))
    }
    if (!bad.size) return
    const k = round < 5 ? 0.5 : 0
    for (let v = 0; v < up.length; v++) if (bad.has(top(v))) for (let i = 0; i < 3; i++) off[v * 3 + i] *= k
    faces = faces.filter((f) => bad.has(top(m.verts[starts[f]])))
  }
}

const dist = (P: Float32Array, a: number, b: number): number => Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2])

/** Walls pulled out of single edges: a sheet's rim carried on. */
export function extrudeEdges(m: GeoMesh, sel: Uint8Array | null, off: Float32Array): Lifted {
  const e = edgesOf(m), starts = startsOf(m), of = faceOfCorner(m), nv = meshPoints(m)
  const map = new Int32Array(nv).fill(-1), vertFrom: number[] = Array.from(count(nv)), extra: number[] = []
  const at = (v: number): number => {
    if (map[v] < 0) {
      map[v] = vertFrom.length
      vertFrom.push(v)
      for (let k = 0; k < 3; k++) extra.push(m.pos[v * 3 + k] + off[v * 3 + k])
    }
    return map[v]
  }
  const verts: number[] = [], corner: number[] = [], faces: number[] = []
  const done = new Uint8Array(e.count)
  for (let c = 0; c < m.verts.length; c++) {
    const id = e.side[c], f = of[c]
    if (done[id] || (sel && !sel[id])) continue
    done[id] = 1
    const d = c + 1 < starts[f + 1] ? c + 1 : starts[f], a = m.verts[c], b = m.verts[d]
    verts.push(b, a, at(a), at(b))
    corner.push(d, c, c, d)
    faces.push(f)
  }
  const pos = new Float32Array(m.pos.length + extra.length)
  pos.set(m.pos)
  pos.set(extra, m.pos.length)
  const nf = m.counts.length, counts = new Uint32Array(nf + faces.length).fill(4), all = new Uint32Array(m.verts.length + verts.length)
  counts.set(m.counts)
  all.set(m.verts)
  all.set(verts, m.verts.length)
  const mesh = rebuild(m, { pos, counts, verts: all, vertFrom, faceFrom: [...count(nf), ...faces], cornerFrom: [...count(m.verts.length), ...corner] })
  const side = new Uint8Array(counts.length)
  side.fill(1, nf)
  return { mesh, top: new Uint8Array(counts.length), side }
}

// ── Bevel, subdivide, triangles ────────────────────────────────────────────

const poly = (m: GeoMesh): PolyMesh => ({ pos: m.pos, counts: m.counts, verts: m.verts })

export function bevelMesh(m: GeoMesh, pick: Uint8Array | null, width: number, segments: number): { mesh: GeoMesh; fresh: Uint8Array; narrowed: boolean; width: number } {
  const e = edgesOf(m), bev = new Uint8Array(e.count)
  let any = 0
  for (let i = 0; i < e.count; i++) if (e.f1[i] >= 0 && (!pick || pick[i])) any += bev[i] = 1
  if (!any || !(width > 0)) return { mesh: m, fresh: new Uint8Array(m.counts.length), narrowed: false, width }
  const b = bevelEdges(poly(m), bev, width, segments)
  // Without corners that fell together and the faces that left.
  const counts: number[] = [], verts: number[] = [], faceFrom: number[] = [], fresh: number[] = []
  b.faces.forEach((ring, f) => {
    const r = ring.filter((v, i) => v !== ring[(i + 1) % ring.length])
    if (r.length < 3) return
    counts.push(r.length)
    verts.push(...r)
    faceFrom.push(b.faceFrom[f])
    fresh.push(f < m.counts.length ? 0 : 1)
  })
  let out = rebuild(m, { pos: Float32Array.from(b.pos), counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), vertFrom: b.vertFrom, faceFrom, cornerFrom: new Int32Array(verts.length).fill(-1) })
  out = dropLoose(laidOn(m, out, faceFrom), b.pos.length / 3)
  // Rounded edges shade round.
  if (segments > 1) {
    const s = out.attrs.get('smooth')?.data ?? new Float32Array(counts.length).fill(30)
    out = withAttr(out, 'smooth', { domain: 'face', kind: 'float', data: s.map((x) => Math.max(x, 50)) })
  }
  return { mesh: out, fresh: Uint8Array.from(fresh), narrowed: b.narrowed, width: b.width }
}

export function subdivideMesh(m: GeoMesh, levels: number, smooth: boolean): GeoMesh {
  let out = m
  levels = Math.max(0, Math.min(7, Math.round(levels)))
  for (let i = 0; i < levels; i++) {
    guard(out.verts.length, 'faces')
    out = subdivideOnce(out, smooth)
  }
  return smooth && levels ? withAttr(out, 'smooth', { domain: 'face', kind: 'float', data: new Float32Array(out.counts.length).fill(180) }) : out
}

/**
 * Cuts faces to about `size`, whatever size they were: four-sided ones into a
 * grid, each row of them alike from end to end; others get points on their
 * edges to match. A mesh that is mostly triangles is halved instead.
 */
export function cutToSize(m: GeoMesh, size: number): GeoMesh {
  const nf = m.counts.length, e = edgesOf(m), starts = startsOf(m), areas = faceAreas(m)
  if (!nf || !(size > 0)) return m
  const len = Float32Array.from({ length: e.count }, (_, i) => Math.hypot(...[0, 1, 2].map((k) => m.pos[e.a[i] * 3 + k] - m.pos[e.b[i] * 3 + k])))
  let quads = 0, all = 0
  for (let f = 0; f < nf; f++) {
    all += areas[f]
    if (m.counts[f] === 4) quads += areas[f]
  }
  if (quads < all / 2) return subdivideMesh(m, Math.ceil(Math.log2(Math.max(1, Math.sqrt((2 * all) / nf) / size)) - 0.2), false)
  // Opposite edges of a four-sided face are cut the same.
  const up = Int32Array.from({ length: e.count }, (_, i) => i)
  const top = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]]
    return i
  }
  for (let f = 0; f < nf; f++) if (m.counts[f] === 4) for (const j of [0, 1]) up[top(e.side[starts[f] + j])] = top(e.side[starts[f] + j + 2])
  const cuts = new Int32Array(e.count).fill(1)
  for (let i = 0; i < e.count; i++) cuts[top(i)] = Math.max(cuts[top(i)], Math.round(Math.min(4096, len[i] / size)))
  for (let i = 0; i < e.count; i++) cuts[i] = cuts[top(i)]
  let n = 0
  for (let f = 0; f < nf; f++) n += m.counts[f] === 4 ? cuts[e.side[starts[f]]] * cuts[e.side[starts[f] + 1]] : 1
  guard(n, 'faces')
  if (n === nf) return m

  // Every new point is a mix of old corners; `edge`: the old edge it is on.
  const nv = meshPoints(m), first = new Int32Array(e.count), pos = Array.from(m.pos), from: number[] = [], share: number[] = [], edge: number[] = []
  const put = (corners: number[], k: number[], on: number): number => {
    for (let a = 0; a < 3; a++) pos.push(corners.reduce((s, v, i) => s + m.pos[v * 3 + a] * k[i], 0))
    for (let i = 0; i < 4; i++) {
      from.push(corners[i] ?? 0)
      share.push(k[i] ?? 0)
    }
    edge.push(on)
    return pos.length / 3 - 1
  }
  for (let i = 0; i < e.count; i++) {
    first[i] = nv + edge.length
    for (let t = 1; t < cuts[i]; t++) put([e.a[i], e.b[i]], [1 - t / cuts[i], t / cuts[i]], i)
  }
  const counts: number[] = [], verts: number[] = [], of: number[] = [], spot: number[] = []
  /** The point `t` cuts along a corner's edge, seen from that corner. */
  const along = (c: number, t: number): number => {
    const i = e.side[c], v = m.verts[c], w = e.a[i] === v ? e.b[i] : e.a[i]
    return t === 0 ? v : t === cuts[i] ? w : first[i] + (e.a[i] === v ? t : cuts[i] - t) - 1
  }
  for (let f = 0; f < nf; f++) {
    const s = starts[f], c = m.counts[f]
    if (c !== 4) {
      let k = 0
      for (let j = 0; j < c; j++) for (let t = 0; t < cuts[e.side[s + j]]; t++, k++) {
        verts.push(along(s + j, t))
        spot.push(s + j, s + ((j + 1) % c), t / cuts[e.side[s + j]], 0)
      }
      counts.push(k)
      of.push(f)
      continue
    }
    const X = cuts[e.side[s]], Y = cuts[e.side[s + 1]], [A, B, C, D] = [0, 1, 2, 3].map((j) => m.verts[s + j]), row: number[] = []
    for (let y = 0; y <= Y; y++) for (let x = 0; x <= X; x++) {
      const u = x / X, v = y / Y
      row.push(y === 0 ? along(s, x) : y === Y ? along(s + 2, X - x) : x === 0 ? along(s + 3, Y - y) : x === X ? along(s + 1, y) : put([A, B, C, D], [(1 - u) * (1 - v), u * (1 - v), u * v, (1 - u) * v], -1))
    }
    for (let y = 0; y < Y; y++) for (let x = 0; x < X; x++) {
      for (const [i, j] of [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]]) {
        verts.push(row[j * (X + 1) + i])
        spot.push(s, -1, i / X, j / Y)
      }
      counts.push(4)
      of.push(f)
    }
  }
  const attrs: Attrs = new Map(), out: GeoMesh = { pos: Float32Array.from(pos), counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), attrs }
  for (const [name, a] of m.attrs) {
    const w = WIDTH[a.kind], d = a.data
    let data: Float32Array
    if (a.domain === 'face') {
      attrs.set(name, gather(name, a, Int32Array.from(of)))
      continue
    } else if (a.domain === 'point') {
      data = new Float32Array(nv * w + edge.length * w)
      data.set(d)
      for (let i = 0; i < edge.length; i++) for (let q = 0; q < 4; q++) for (let k = 0; k < w; k++) data[(nv + i) * w + k] += d[from[i * 4 + q] * w + k] * share[i * 4 + q]
    } else if (a.domain === 'corner') {
      data = new Float32Array(verts.length * w)
      for (let c = 0; c < verts.length; c++) {
        const s = spot[c * 4], to = spot[c * 4 + 1], u = spot[c * 4 + 2], v = spot[c * 4 + 3]
        for (let k = 0; k < w; k++) data[c * w + k] = to >= 0 ? d[s * w + k] * (1 - u) + d[to * w + k] * u
          : (d[s * w + k] * (1 - u) + d[(s + 1) * w + k] * u) * (1 - v) + (d[(s + 3) * w + k] * (1 - u) + d[(s + 2) * w + k] * u) * v
      }
    } else {
      const now = edgesOf(out)
      data = new Float32Array(now.count * w)
      const on = (v: number): number => (v < nv ? -1 : edge[v - nv])
      for (let i = 0; i < now.count; i++) {
        const x = now.a[i], y = now.b[i], p = on(x), q = on(y)
        const old = x < nv && y < nv ? e.find(x, y) : p >= 0 && p === q ? p : p >= 0 && y < nv && (e.a[p] === y || e.b[p] === y) ? p : q >= 0 && x < nv && (e.a[q] === x || e.b[q] === x) ? q : -1
        if (old >= 0) for (let k = 0; k < w; k++) data[i * w + k] = d[old * w + k]
      }
    }
    attrs.set(name, { ...a, data: a.kind === 'bool' ? data.map((x) => (x > 0.5 ? 1 : 0)) : data })
  }
  return out
}

function subdivideOnce(m: GeoMesh, smooth: boolean): GeoMesh {
  const e = edgesOf(m), starts = startsOf(m), nv = meshPoints(m), ne = e.count, nf = m.counts.length, nc = m.verts.length
  const cr = m.attrs.get('crease')
  const creases: number[] = [], weights: number[] = []
  if (cr) for (let i = 0; i < ne; i++) if (cr.data[i] > 0) {
    creases.push(e.a[i], e.b[i])
    weights.push(cr.data[i])
  }
  const fine = catmullClark({ ...poly(m), ...(weights.length ? { crease: { e: Uint32Array.from(creases), w: Float32Array.from(weights) } } : {}) }, 1, smooth)
  const attrs: Attrs = new Map()
  const out: GeoMesh = { pos: fine.pos, counts: fine.counts, verts: fine.verts, attrs }
  const of = faceOfCorner(m)
  for (const [name, a] of m.attrs) {
    const w = WIDTH[a.kind], d = a.data, half = a.kind === 'bool'
    const done = (data: Float32Array): void => void attrs.set(name, { ...a, data: half ? data.map((x) => (x > 0.5 ? 1 : 0)) : data })
    if (a.domain === 'point') {
      const data = new Float32Array((nv + ne + nf) * w)
      data.set(d)
      for (let i = 0; i < ne; i++) for (let k = 0; k < w; k++) data[(nv + i) * w + k] = (d[e.a[i] * w + k] + d[e.b[i] * w + k]) / 2
      for (let c = 0; c < nc; c++) for (let k = 0; k < w; k++) data[(nv + ne + of[c]) * w + k] += d[m.verts[c] * w + k] / m.counts[of[c]]
      done(data)
    } else if (a.domain === 'face') attrs.set(name, gather(name, a, of))
    else if (a.domain === 'corner') {
      const data = new Float32Array(nc * 4 * w)
      for (let f = 0; f < nf; f++) {
        const s = starts[f], n = m.counts[f], mid = new Float32Array(w)
        for (let c = s; c < s + n; c++) for (let k = 0; k < w; k++) mid[k] += d[c * w + k] / n
        for (let j = 0; j < n; j++) {
          const c = s + j, next = s + ((j + 1) % n), prev = s + ((j + n - 1) % n)
          for (let k = 0; k < w; k++) {
            const t = c * 4 * w + k
            data[t] = d[c * w + k]
            data[t + w] = (d[c * w + k] + d[next * w + k]) / 2
            data[t + 2 * w] = mid[k]
            data[t + 3 * w] = (d[c * w + k] + d[prev * w + k]) / 2
          }
        }
      }
      done(data)
    } else if (a.domain === 'edge') {
      const now = edgesOf(out), data = new Float32Array(now.count * w)
      const less = name === 'crease' && smooth
      for (let i = 0; i < now.count; i++) {
        const x = now.a[i], y = now.b[i]
        // Half an old edge: from one of its ends to its middle.
        const old = x < nv && y >= nv && y < nv + ne ? y - nv : -1
        if (old >= 0) for (let k = 0; k < w; k++) data[i * w + k] = less && d[old] < 0.999 ? Math.max(0, d[old] - 0.25) : d[old * w + k]
      }
      attrs.set(name, { ...a, data })
    }
  }
  return out
}

export function triangulated(m: GeoMesh): GeoMesh {
  const { corners, face } = trianglesOf(m)
  return rebuild(m, { pos: m.pos, counts: new Uint32Array(face.length).fill(3), verts: corners.map((c) => m.verts[c]), vertFrom: count(meshPoints(m)), faceFrom: face, cornerFrom: corners })
}

/** Joins points closer than `d` (among those picked); faces that close up go. */
export function weld(m: GeoMesh, d: number, pick?: Uint8Array | null): GeoMesh {
  const n = meshPoints(m), P = m.pos, to = count(n)
  if (!(d > 0)) return m
  const cells = new Map<string, number[]>(), q = (x: number): number => Math.floor(x / d)
  let any = false
  for (let v = 0; v < n; v++) {
    if (pick && !pick[v]) continue
    const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2], cx = q(x), cy = q(y), cz = q(z)
    let hit = -1
    for (let i = -1; i <= 1 && hit < 0; i++) for (let j = -1; j <= 1 && hit < 0; j++) for (let k = -1; k <= 1 && hit < 0; k++) {
      for (const o of cells.get(`${cx + i},${cy + j},${cz + k}`) ?? []) if (Math.hypot(P[o * 3] - x, P[o * 3 + 1] - y, P[o * 3 + 2] - z) <= d) {
        hit = o
        break
      }
    }
    if (hit >= 0) {
      to[v] = hit
      any = true
    } else {
      const k = `${cx},${cy},${cz}`, list = cells.get(k)
      if (list) list.push(v)
      else cells.set(k, [v])
    }
  }
  return any ? collapse(m, to) : m
}

/** Every point becomes the one `to` names; corners that fall together go, and faces left with fewer than three. */
export function collapse(m: GeoMesh, to: Uint32Array): GeoMesh {
  const n = meshPoints(m), starts = startsOf(m), map = new Int32Array(n).fill(-1), vertFrom: number[] = []
  for (let v = 0; v < n; v++) if (to[v] === v) {
    map[v] = vertFrom.length
    vertFrom.push(v)
  }
  const counts: number[] = [], verts: number[] = [], faceFrom: number[] = [], cornerFrom: number[] = []
  for (let f = 0; f < m.counts.length; f++) {
    const ring: number[] = []
    for (let c = starts[f]; c < starts[f + 1]; c++) if (!ring.length || to[m.verts[ring[ring.length - 1]]] !== to[m.verts[c]]) ring.push(c)
    while (ring.length > 1 && to[m.verts[ring[0]]] === to[m.verts[ring[ring.length - 1]]]) ring.pop()
    if (ring.length < 3) continue
    counts.push(ring.length)
    faceFrom.push(f)
    for (const c of ring) {
      verts.push(map[to[m.verts[c]]])
      cornerFrom.push(c)
    }
  }
  const pos = new Float32Array(vertFrom.length * 3)
  vertFrom.forEach((v, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = m.pos[v * 3 + k] })
  return rebuild(m, { pos, counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), vertFrom, faceFrom, cornerFrom })
}

/** Cuts the mesh apart along edges; with every edge picked each face stands alone. */
export function splitEdges(m: GeoMesh, pick: Uint8Array | null): GeoMesh {
  const e = edgesOf(m), vf = facesAt(m), starts = startsOf(m), of = faceOfCorner(m), nv = meshPoints(m)
  const verts = m.verts.slice(), vertFrom: number[] = Array.from(count(nv)), extra: number[] = []
  const cut = (id: number): boolean => !pick || pick[id] === 1
  for (let v = 0; v < nv; v++) {
    const a = vf.start[v], n = vf.start[v + 1] - a
    if (n < 2) continue
    const root = Array.from({ length: n }, (_, i) => i), find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])))
    const seen = new Map<number, number>()
    for (let i = 0; i < n; i++) {
      const c = vf.corner[a + i], f = of[c], prev = c > starts[f] ? c - 1 : starts[f + 1] - 1
      for (const id of [e.side[c], e.side[prev]]) {
        if (cut(id)) continue
        const o = seen.get(id)
        if (o === undefined) seen.set(id, i)
        else root[find(i)] = find(o)
      }
    }
    const made = new Map<number, number>([[find(0), v]])
    for (let i = 0; i < n; i++) {
      const r = find(i)
      let to = made.get(r)
      if (to === undefined) {
        to = vertFrom.length
        vertFrom.push(v)
        extra.push(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
        made.set(r, to)
      }
      verts[vf.corner[a + i]] = to
    }
  }
  if (!extra.length) return m
  const pos = new Float32Array(m.pos.length + extra.length)
  pos.set(m.pos)
  pos.set(extra, m.pos.length)
  return rebuild(m, { pos, counts: m.counts, verts, vertFrom, faceFrom: count(m.counts.length), cornerFrom: count(verts.length) })
}

/** A face round every point, a point in every face: triangles become honeycomb. */
export function dualMesh(m: GeoMesh): GeoMesh {
  const vf = facesAt(m), starts = startsOf(m), nv = meshPoints(m), nf = m.counts.length, of = faceOfCorner(m)
  const pos = adapt({ mesh: m }, 'mesh', m.pos, 3, 'point', 'face', false)
  const counts: number[] = [], verts: number[] = [], from: number[] = []
  for (let v = 0; v < nv; v++) {
    const a = vf.start[v], n = vf.start[v + 1] - a
    if (n < 3) continue
    // Round the point: the corner before in one face is the corner after in the next.
    const byNext = new Map<number, number>()
    for (let i = 0; i < n; i++) {
      const c = vf.corner[a + i], f = of[c]
      byNext.set(m.verts[c + 1 < starts[f + 1] ? c + 1 : starts[f]], c)
    }
    const ring: number[] = []
    let c: number | undefined = vf.corner[a]
    for (let i = 0; i < n && c !== undefined; i++) {
      const f = of[c]
      ring.push(f)
      c = byNext.get(m.verts[c > starts[f] ? c - 1 : starts[f + 1] - 1])
    }
    if (ring.length < n || c !== vf.corner[a]) continue
    counts.push(n)
    verts.push(...ring)
    from.push(v)
  }
  const attrs: Attrs = new Map()
  for (const [name, a] of m.attrs) {
    if (a.domain === 'face') attrs.set(name, { ...a, domain: 'point' })
    else if (a.domain === 'point') attrs.set(name, { ...gather(name, a, from), domain: 'face' })
  }
  // Materials and shading belong to faces: from the points' side they mean nothing.
  attrs.delete('material')
  attrs.delete('smooth')
  void nf
  return { pos, counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), attrs }
}

/** Faces shrunk, grown or stretched about the middle of the patch they are in. */
export function scaleParts(m: GeoMesh, pick: Uint8Array | null, k: (f: number) => number, dir: Vector3 | null): GeoMesh {
  const starts = startsOf(m), nv = meshPoints(m), root = count(nv), used = new Uint8Array(nv)
  const find = (i: number): number => {
    while (root[i] !== i) i = root[i] = root[root[i]]
    return i
  }
  for (let f = 0; f < m.counts.length; f++) {
    if (pick && !pick[f]) continue
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      used[m.verts[c]] = 1
      root[find(m.verts[c])] = find(m.verts[starts[f]])
    }
  }
  const sum = new Map<number, { x: number; y: number; z: number; n: number; k: number; f: number }>()
  for (let v = 0; v < nv; v++) if (used[v]) {
    const r = find(v), s = sum.get(r) ?? { x: 0, y: 0, z: 0, n: 0, k: 0, f: 0 }
    s.x += m.pos[v * 3]
    s.y += m.pos[v * 3 + 1]
    s.z += m.pos[v * 3 + 2]
    s.n++
    sum.set(r, s)
  }
  for (let f = 0; f < m.counts.length; f++) if (!pick || pick[f]) {
    const s = sum.get(find(m.verts[starts[f]]))!
    s.k += k(f)
    s.f++
  }
  const pos = m.pos.slice(), d = new Vector3()
  for (let v = 0; v < nv; v++) if (used[v]) {
    const s = sum.get(find(v))!, by = s.k / s.f
    d.set(pos[v * 3] - s.x / s.n, pos[v * 3 + 1] - s.y / s.n, pos[v * 3 + 2] - s.z / s.n)
    if (dir) d.addScaledVector(dir, d.dot(dir) * (by - 1))
    else d.multiplyScalar(by)
    pos[v * 3] = s.x / s.n + d.x
    pos[v * 3 + 1] = s.y / s.n + d.y
    pos[v * 3 + 2] = s.z / s.n + d.z
  }
  return movedMesh(m, pos)
}

/** A sheet given thickness: `offset` 1 puts it all outside, -1 inside, 0 half and half. */
export function solidify(m: GeoMesh, thick: (v: number) => number, offset: number, rim: boolean): { mesh: GeoMesh; rim: Uint8Array; inside: Uint8Array } {
  const nv = meshPoints(m), nf = m.counts.length, nc = m.verts.length, starts = startsOf(m), e = edgesOf(m), of = faceOfCorner(m)
  const n = evenOffsets(m, null, thick), a = (offset + 1) / 2, b = (offset - 1) / 2
  const pos = new Float32Array(nv * 6)
  for (let i = 0; i < nv * 3; i++) {
    pos[i] = m.pos[i] + n[i] * a
    pos[nv * 3 + i] = m.pos[i] + n[i] * b
  }
  const counts: number[] = [...m.counts, ...m.counts], verts: number[] = [...m.verts], corner: number[] = [...count(nc)], faces: number[] = [...count(nf), ...count(nf)]
  for (let f = 0; f < nf; f++) for (let c = starts[f + 1] - 1; c >= starts[f]; c--) {
    verts.push(m.verts[c] + nv)
    corner.push(c)
  }
  if (rim) for (let c = 0; c < nc; c++) {
    if (e.f1[e.side[c]] !== -1) continue
    const f = of[c], d = c + 1 < starts[f + 1] ? c + 1 : starts[f]
    verts.push(m.verts[d], m.verts[c], m.verts[c] + nv, m.verts[d] + nv)
    corner.push(d, c, c, d)
    counts.push(4)
    faces.push(f)
  }
  const mesh = rebuild(m, { pos, counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), vertFrom: [...count(nv), ...count(nv)], faceFrom: faces, cornerFrom: corner })
  return { mesh, rim: Uint8Array.from(counts, (_, f) => (f >= nf * 2 ? 1 : 0)), inside: Uint8Array.from(counts, (_, f) => (f >= nf && f < nf * 2 ? 1 : 0)) }
}

// ── Solids ─────────────────────────────────────────────────────────────────

/** Triangles that came from one flat face put back together, where their outline is one simple loop. */
function regroup(tri: Uint32Array, source: ArrayLike<number>): { faces: number[][]; corners: number[][]; from: number[] } {
  const groups = new Map<number, number[]>()
  for (let t = 0; t < source.length; t++) {
    const l = groups.get(source[t])
    if (l) l.push(t)
    else groups.set(source[t], [t])
  }
  const faces: number[][] = [], corners: number[][] = [], from: number[] = []
  const single = (ts: number[], s: number): void => {
    for (const t of ts) {
      faces.push([tri[t * 3], tri[t * 3 + 1], tri[t * 3 + 2]])
      corners.push([t * 3, t * 3 + 1, t * 3 + 2])
      from.push(s)
    }
  }
  for (const [s, ts] of groups) {
    if (ts.length === 1 || ts.length > 4000) {
      single(ts, s)
      continue
    }
    const next = new Map<string, true>()
    for (const t of ts) for (let k = 0; k < 3; k++) next.set(`${tri[t * 3 + k]},${tri[t * 3 + ((k + 1) % 3)]}`, true)
    const go = new Map<number, [number, number]>()
    let ok = true, sides = 0
    for (const t of ts) for (let k = 0; k < 3; k++) {
      const a = tri[t * 3 + k], b = tri[t * 3 + ((k + 1) % 3)]
      if (next.has(`${b},${a}`)) continue
      if (go.has(a)) ok = false
      go.set(a, [b, t * 3 + k])
      sides++
    }
    const ring: number[] = [], cs: number[] = []
    if (ok && go.size) {
      const first = go.keys().next().value!
      for (let v = first, i = 0; i < sides; i++) {
        const g = go.get(v)
        if (!g) break
        ring.push(v)
        cs.push(g[1])
        v = g[0]
        if (v === first) break
      }
    }
    if (ok && ring.length === sides && ring.length >= 3) {
      faces.push(ring)
      corners.push(cs)
      from.push(s)
    } else single(ts, s)
  }
  return { faces, corners, from }
}

interface Channel { name: string; kind: Attr['kind']; domain: 'point' | 'corner'; at: number; w: number }

function solidOf(lib: ManifoldToplevel, m: GeoMesh, channels: Channel[], width: number, id: number): Manifold {
  const { corners, face } = trianglesOf(m), n = corners.length, props = new Float32Array(n * width)
  const first = new Int32Array(meshPoints(m)).fill(-1), from: number[] = [], to: number[] = []
  const datas = channels.map((c) => {
    const a = m.attrs.get(c.name)
    return a && (a.domain === 'point' || a.domain === 'corner') && a.kind === c.kind ? a : null
  })
  for (let i = 0; i < n; i++) {
    const c = corners[i], v = m.verts[c]
    for (let k = 0; k < 3; k++) props[i * width + k] = m.pos[v * 3 + k]
    channels.forEach((ch, j) => {
      const a = datas[j]
      if (a) for (let k = 0; k < ch.w; k++) props[i * width + ch.at + k] = a.data[(a.domain === 'point' ? v : c) * ch.w + k]
    })
    if (first[v] < 0) first[v] = i
    else {
      from.push(i)
      to.push(first[v])
    }
  }
  return new lib.Manifold(new lib.Mesh({
    numProp: width, vertProperties: props, triVerts: count(n), mergeFromVert: Uint32Array.from(from), mergeToVert: Uint32Array.from(to),
    runIndex: Uint32Array.of(0, n), runOriginalID: Uint32Array.of(id), faceID: face
  }))
}

export type SolidOp = 'union' | 'difference' | 'intersect'

/** Joins, cuts or intersects closed solids. Cut faces keep the material and values of the solid they came from. */
export function booleanMesh(lib: ManifoldToplevel, op: SolidOp, list: GeoMesh[]): { mesh: GeoMesh; from: Uint8Array } {
  const channels: Channel[] = []
  let width = 3
  for (const m of list) for (const [name, a] of m.attrs) {
    if ((a.domain !== 'point' && a.domain !== 'corner') || channels.some((c) => c.name === name)) continue
    channels.push({ name, kind: a.kind, domain: a.domain, at: width, w: WIDTH[a.kind] })
    width += WIDTH[a.kind]
  }
  const base = lib.Manifold.reserveIDs(list.length), solids: Manifold[] = []
  try {
    list.forEach((m, i) => {
      try {
        solids.push(solidOf(lib, m, channels, width, base + i))
      } catch {
        throw new Error(`${i ? `Shape ${i + 1}` : 'The first shape'} isn't a closed solid: it has holes or faces that cross.`)
      }
    })
    const rest = op === 'difference' && solids.length > 2 ? lib.Manifold.union(solids.slice(1)) : null
    const out = solids.length === 1 ? solids[0] : op === 'union' ? lib.Manifold.union(solids) : op === 'intersect' ? lib.Manifold.intersection(solids) : solids[0].subtract(rest ?? solids[1])
    const g = out.getMesh()
    rest?.delete()
    if (!solids.includes(out)) out.delete()
    // Points the solid counts as one.
    const rep = count(g.numVert)
    for (let k = 0; k < g.mergeFromVert.length; k++) rep[g.mergeFromVert[k]] = g.mergeToVert[k]
    const index = new Int32Array(g.numVert).fill(-1), pos: number[] = []
    const np = g.numProp, tv = g.triVerts, tri = new Uint32Array(tv.length)
    for (let i = 0; i < tv.length; i++) {
      const r = rep[tv[i]]
      if (index[r] < 0) {
        index[r] = pos.length / 3
        pos.push(g.vertProperties[r * np], g.vertProperties[r * np + 1], g.vertProperties[r * np + 2])
      }
      tri[i] = index[r]
    }
    const nt = tv.length / 3, runOf = new Uint8Array(nt), source = new Float64Array(nt)
    for (let r = 0; r + 1 < g.runIndex.length; r++) for (let t = g.runIndex[r] / 3; t < g.runIndex[r + 1] / 3; t++) runOf[t] = g.runOriginalID[r] - base
    for (let t = 0; t < nt; t++) source[t] = runOf[t] * 4294967296 + g.faceID[t]
    const { faces, corners, from } = regroup(tri, source)
    const mesh = meshOf(pos, faces), cs = corners.flat(), nc = cs.length
    for (const ch of channels) {
      const data = new Float32Array(nc * ch.w)
      if (ch.at + ch.w <= np) for (let i = 0; i < nc; i++) for (let k = 0; k < ch.w; k++) data[i * ch.w + k] = g.vertProperties[tv[cs[i]] * np + ch.at + k]
      const a: Attr = { domain: 'corner', kind: ch.kind, data: ch.kind === 'bool' ? data.map((x) => (x > 0.5 ? 1 : 0)) : data }
      mesh.attrs.set(ch.name, ch.domain === 'corner' ? a : { ...a, domain: 'point', data: adapt({ mesh }, 'mesh', a.data, ch.w, 'corner', 'point', ch.kind === 'bool') })
    }
    const names = new Set(list.flatMap((m) => [...m.attrs].filter(([, a]) => a.domain === 'face').map(([n]) => n)))
    for (const name of names) {
      const kind = list.map((m) => m.attrs.get(name)).find((a) => a?.domain === 'face')!.kind, w = WIDTH[kind], data = new Float32Array(faces.length * w)
      from.forEach((s, f) => {
        const a = list[Math.floor(s / 4294967296)].attrs.get(name), of = s % 4294967296
        for (let k = 0; k < w; k++) data[f * w + k] = a?.domain === 'face' ? a.data[of * w + k] : name === 'smooth' ? 30 : 0
      })
      mesh.attrs.set(name, { domain: 'face', kind, data })
    }
    return { mesh, from: Uint8Array.from(from, (s) => Math.min(255, Math.floor(s / 4294967296))) }
  } finally {
    for (const s of solids) s.delete()
  }
}

/** The tightest skin round some points. */
export function hullMesh(points: Float32Array): GeoMesh {
  const n = points.length / 3
  if (n < 4) throw new Error('A hull needs at least four points.')
  const list = Array.from({ length: n }, (_, i) => new Vector3(points[i * 3], points[i * 3 + 1], points[i * 3 + 2]))
  const hull = new ConvexHull().setFromPoints(list)
  const at = new Map<Vector3, number>(), pos: number[] = [], tri: number[] = [], group: number[] = [], planes = new Map<string, number>()
  for (const f of hull.faces) {
    const start = f.edge
    let e = start
    do {
      const p = e.head().point
      let v = at.get(p)
      if (v === undefined) {
        at.set(p, (v = pos.length / 3))
        pos.push(p.x, p.y, p.z)
      }
      tri.push(v)
      e = e.next
    } while (e !== start)
    const size = Math.max(1e-6, Math.abs(f.constant)), k = `${Math.round(f.normal.x * 5e3)},${Math.round(f.normal.y * 5e3)},${Math.round(f.normal.z * 5e3)},${Math.round((f.constant / size) * 1e4)},${Math.round(size * 100)}`
    if (!planes.has(k)) planes.set(k, planes.size)
    group.push(planes.get(k)!)
  }
  if (!tri.length) throw new Error('Those points lie in one plane: a hull needs some depth.')
  return withFlatUv(meshOf(pos, regroup(Uint32Array.from(tri), group).faces))
}

/** Texture coordinates straight onto the side each face looks to, 100 px to the square. */
export function withFlatUv(m: GeoMesh, scale = 0.01): GeoMesh {
  const of = faceOfCorner(m), fn = faceNormalsOf(m), uv = new Float32Array(m.verts.length * 2)
  for (let c = 0; c < m.verts.length; c++) {
    const f = of[c] * 3, v = m.verts[c] * 3, ax = Math.abs(fn[f]), ay = Math.abs(fn[f + 1]), az = Math.abs(fn[f + 2])
    const [a, b] = az >= ax && az >= ay ? [0, 1] : ax >= ay ? [2, 1] : [0, 2]
    const sign = az >= ax && az >= ay ? Math.sign(fn[f + 2]) : ax >= ay ? -Math.sign(fn[f]) : 1
    uv[c * 2] = m.pos[v + a] * scale * (sign || 1)
    uv[c * 2 + 1] = m.pos[v + b] * scale * (b === 2 ? -Math.sign(fn[f + 1]) || 1 : 1)
  }
  return withAttr(m, 'uv', { domain: 'corner', kind: 'vector', data: uvOf(uv) })
}

// ── Looking a surface up ───────────────────────────────────────────────────

const trees = new WeakMap<GeoMesh, MeshBVH>()
/** A search tree over the mesh's triangles, numbered as trianglesOf numbers them. */
export function treeOf(m: GeoMesh): MeshBVH {
  let t = trees.get(m)
  if (!t) {
    const g = new BufferGeometry(), { corners } = trianglesOf(m)
    if (!corners.length) throw new Error('That surface has no faces.')
    g.setAttribute('position', new BufferAttribute(m.pos, 3))
    g.setIndex(new BufferAttribute(corners.map((c) => m.verts[c]), 1))
    trees.set(m, (t = new MeshBVH(g, { indirect: true })))
  }
  return t
}

export interface Spot { p: Vector3; distance: number; tri: number }
export function nearestOn(m: GeoMesh, p: Vector3): Spot | null {
  const hit = treeOf(m).closestPointToPoint(p) as { point: Vector3; distance: number; faceIndex: number } | null
  return hit ? { p: hit.point.clone(), distance: hit.distance, tri: hit.faceIndex } : null
}

const ray = new Ray()
export function castRay(m: GeoMesh, from: Vector3, dir: Vector3, far: number): Spot | null {
  ray.origin.copy(from)
  ray.direction.copy(dir).normalize()
  const hit = treeOf(m).raycastFirst(ray, DoubleSide)
  return hit && hit.distance <= far ? { p: hit.point.clone(), distance: hit.distance, tri: hit.faceIndex as number } : null
}

/** Whether a point is inside a closed mesh, by how often a ray leaves it. */
export function insideOf(m: GeoMesh, p: Vector3): boolean {
  ray.origin.copy(p)
  ray.direction.set(0.0123, 1, 0.0317).normalize()
  const hits = treeOf(m).raycast(ray, DoubleSide).map((h) => h.distance).sort((a, b) => a - b)
  let n = 0
  for (let i = 0; i < hits.length; i++) if (!i || hits[i] - hits[i - 1] > 1e-5) n++
  return n % 2 === 1
}

/** How much of each corner of a triangle is at a spot on it. */
export function weightsAt(m: GeoMesh, tri: number, p: Vector3): [number, number, number] {
  const { corners } = trianglesOf(m), P = m.pos, v = [0, 1, 2].map((k) => m.verts[corners[tri * 3 + k]] * 3)
  const e0 = [P[v[1]] - P[v[0]], P[v[1] + 1] - P[v[0] + 1], P[v[1] + 2] - P[v[0] + 2]], e1 = [P[v[2]] - P[v[0]], P[v[2] + 1] - P[v[0] + 1], P[v[2] + 2] - P[v[0] + 2]]
  const e2 = [p.x - P[v[0]], p.y - P[v[0] + 1], p.z - P[v[0] + 2]], dot = (a: number[], b: number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const d00 = dot(e0, e0), d01 = dot(e0, e1), d11 = dot(e1, e1), d20 = dot(e2, e0), d21 = dot(e2, e1), den = d00 * d11 - d01 * d01
  if (Math.abs(den) < 1e-18) return [1, 0, 0]
  const b = (d11 * d20 - d01 * d21) / den, c = (d00 * d21 - d01 * d20) / den
  return [1 - b - c, b, c]
}

/** Values of a mesh at spots on it, blended between the corners of the triangle hit. */
export function valuesAt(m: GeoMesh, data: Float32Array, w: number, domain: Attr['domain'], tris: ArrayLike<number>, bary: Float32Array): Float32Array {
  const { corners, face } = trianglesOf(m), out = new Float32Array(tris.length * w)
  const d = domain === 'edge' ? adapt({ mesh: m }, 'mesh', data, w, 'edge', 'corner', false) : data
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i]
    if (t < 0) continue
    if (domain === 'face') {
      for (let k = 0; k < w; k++) out[i * w + k] = d[face[t] * w + k]
      continue
    }
    for (let j = 0; j < 3; j++) {
      const c = corners[t * 3 + j], s = (domain === 'point' ? m.verts[c] : c) * w, by = bary[i * 3 + j]
      for (let k = 0; k < w; k++) out[i * w + k] += d[s + k] * by
    }
  }
  return out
}

/** Gives a rebuilt surface the values of the old one, from the nearest spot. */
export function carryOver(src: GeoMesh, out: GeoMesh): GeoMesh {
  if (!src.attrs.size) return out
  const nv = meshPoints(out), nf = out.counts.length, attrs = new Map(out.attrs)
  const spots = (pos: Float32Array): { tri: Int32Array; bary: Float32Array } => {
    const n = pos.length / 3, tri = new Int32Array(n), bary = new Float32Array(n * 3), p = new Vector3()
    for (let i = 0; i < n; i++) {
      const s = nearestOn(src, p.fromArray(pos, i * 3))
      tri[i] = s ? s.tri : -1
      if (s) bary.set(weightsAt(src, s.tri, s.p), i * 3)
    }
    return { tri, bary }
  }
  let points: ReturnType<typeof spots> | null = null, faces: ReturnType<typeof spots> | null = null
  for (const [name, a] of src.attrs) {
    if (attrs.has(name) || a.domain === 'edge') continue
    const w = WIDTH[a.kind]
    if (a.domain === 'face') {
      faces ??= spots(adapt({ mesh: out }, 'mesh', out.pos, 3, 'point', 'face', false))
      attrs.set(name, { ...a, data: valuesAt(src, a.data, w, 'face', faces.tri, faces.bary) })
      continue
    }
    points ??= spots(out.pos)
    const d = valuesAt(src, a.data, w, a.domain, points.tri, points.bary)
    attrs.set(name, a.domain === 'point' ? { ...a, data: d } : { ...a, data: adapt({ mesh: out }, 'mesh', d, w, 'point', 'corner', false) })
  }
  void nv
  void nf
  return { ...out, attrs }
}

export function remeshed(m: GeoMesh, voxel: number, adaptEvery = 4): GeoMesh {
  if (!m.counts.length) throw new Error('There are no faces to rebuild.')
  const { mesh } = voxelRemesh(poly(m), voxel, { relax: adaptEvery })
  const out: GeoMesh = { pos: mesh.pos, counts: mesh.counts, verts: mesh.verts, attrs: new Map([['smooth', { domain: 'face', kind: 'float', data: new Float32Array(mesh.counts.length).fill(180) }]]) }
  return carryOver(m, out)
}

export const simplifierReady = (): Promise<void> => MeshoptSimplifier.ready

/** Fewer triangles for nearly the same shape. */
export function decimated(m: GeoMesh, share: number): GeoMesh {
  const { corners } = trianglesOf(m), index = corners.map((c) => m.verts[c]), want = Math.max(4, Math.round((index.length / 3) * Math.max(0, Math.min(1, share)))) * 3
  if (want >= index.length) return m
  const [tri] = MeshoptSimplifier.simplify(index, m.pos, 3, want, 1, [])
  const map = new Int32Array(meshPoints(m)).fill(-1), vertFrom: number[] = []
  const verts = Uint32Array.from(tri, (v) => {
    if (map[v] < 0) {
      map[v] = vertFrom.length
      vertFrom.push(v)
    }
    return map[v]
  })
  const pos = new Float32Array(vertFrom.length * 3)
  vertFrom.forEach((v, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = m.pos[v * 3 + k] })
  const attrs: Attrs = new Map()
  for (const [name, a] of m.attrs) if (a.domain === 'point') attrs.set(name, gather(name, a, vertFrom))
  return carryOver(m, { pos, counts: new Uint32Array(verts.length / 3).fill(3), verts, attrs })
}

// ── Blobs ──────────────────────────────────────────────────────────────────

/** One skin round balls that melt into each other: `melt` is how far apart they start to. */
export function blobMesh(pos: Float32Array, radius: (i: number) => number, melt: number, cell: number): GeoMesh {
  const n = pos.length / 3
  if (!n) return emptyMesh()
  const r = Float32Array.from({ length: n }, (_, i) => Math.max(0, radius(i)))
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k], pos[i * 3 + k] - r[i])
    hi[k] = Math.max(hi[k], pos[i * 3 + k] + r[i])
  }
  const pad = cell * 2 + melt * 0.5
  const N = [0, 1, 2].map((k) => Math.ceil((hi[k] - lo[k] + pad * 2) / cell) + 1)
  if (N[0] * N[1] * N[2] > 12e6) throw new Error(`Detail ${Math.round(cell * 10) / 10} is too fine for something this large: try ${Math.ceil(cell * Math.cbrt((N[0] * N[1] * N[2]) / 12e6) * 10) / 10}.`)
  const [X, Y, Z] = N, o = lo.map((v) => v - pad), field = new Float32Array(X * Y * Z).fill(1e9)
  const k = Math.max(1e-6, melt)
  for (let i = 0; i < n; i++) {
    if (!r[i]) continue
    // Only the part of the grid the ball can change.
    const reach = r[i] + k + cell, a = [0, 1, 2].map((d) => Math.max(0, Math.floor((pos[i * 3 + d] - reach - o[d]) / cell))), b = [0, 1, 2].map((d) => Math.min(N[d] - 1, Math.ceil((pos[i * 3 + d] + reach - o[d]) / cell)))
    for (let z = a[2]; z <= b[2]; z++) for (let y = a[1]; y <= b[1]; y++) for (let x = a[0]; x <= b[0]; x++) {
      const at = (z * Y + y) * X + x, d = Math.hypot(o[0] + x * cell - pos[i * 3], o[1] + y * cell - pos[i * 3 + 1], o[2] + z * cell - pos[i * 3 + 2]) - r[i], was = field[at]
      const h = Math.max(k - Math.abs(was - d), 0) / k
      field[at] = Math.min(was, d) - (melt > 0 ? h * h * k * 0.25 : 0)
    }
  }
  return netMesh(field, X, Y, Z, o, cell)
}

/** The surface where a grid of distances crosses zero: one point per crossed cell, quads between. */
export function netMesh(field: Float32Array, X: number, Y: number, Z: number, o: number[], cell: number): GeoMesh {
  const id = new Int32Array(X * Y * Z).fill(-1), pos: number[] = [], verts: number[] = []
  const at = (x: number, y: number, z: number): number => (z * Y + y) * X + x
  for (let z = 0; z + 1 < Z; z++) for (let y = 0; y + 1 < Y; y++) for (let x = 0; x + 1 < X; x++) {
    let mask = 0
    for (let c = 0; c < 8; c++) if (field[at(x + (c & 1), y + ((c >> 1) & 1), z + (c >> 2))] < 0) mask |= 1 << c
    if (!mask || mask === 255) continue
    const sum = [0, 0, 0]
    let n = 0
    for (let c = 0; c < 8; c++) for (const bit of [1, 2, 4]) {
      if (c & bit) continue
      const e = c | bit
      if (!(mask & (1 << c)) === !(mask & (1 << e))) continue
      const a = field[at(x + (c & 1), y + ((c >> 1) & 1), z + (c >> 2))], b = field[at(x + (e & 1), y + ((e >> 1) & 1), z + (e >> 2))], t = a / (a - b)
      sum[0] += x + (c & 1) + (bit === 1 ? t : 0)
      sum[1] += y + ((c >> 1) & 1) + (bit === 2 ? t : 0)
      sum[2] += z + (c >> 2) + (bit === 4 ? t : 0)
      n++
    }
    id[at(x, y, z)] = pos.length / 3
    pos.push(o[0] + (sum[0] / n) * cell, o[1] + (sum[1] / n) * cell, o[2] + (sum[2] / n) * cell)
  }
  for (let z = 1; z + 1 < Z; z++) for (let y = 1; y + 1 < Y; y++) for (let x = 1; x + 1 < X; x++) {
    const in0 = field[at(x, y, z)] < 0
    const quad = (a: number, b: number, c: number, d: number, inside: boolean): void => void (inside ? verts.push(id[a], id[b], id[c], id[d]) : verts.push(id[d], id[c], id[b], id[a]))
    if (in0 !== field[at(x + 1, y, z)] < 0) quad(at(x, y - 1, z - 1), at(x, y, z - 1), at(x, y, z), at(x, y - 1, z), in0)
    if (in0 !== field[at(x, y + 1, z)] < 0) quad(at(x - 1, y, z - 1), at(x - 1, y, z), at(x, y, z), at(x, y, z - 1), in0)
    if (in0 !== field[at(x, y, z + 1)] < 0) quad(at(x - 1, y - 1, z), at(x, y - 1, z), at(x, y, z), at(x - 1, y, z), in0)
  }
  const nf = verts.length / 4
  return { pos: Float32Array.from(pos), counts: new Uint32Array(nf).fill(4), verts: Uint32Array.from(verts), attrs: new Map([['smooth', { domain: 'face', kind: 'float', data: new Float32Array(nf).fill(180) }]]) }
}

// ── Edges to lines ─────────────────────────────────────────────────────────

/** The picked edges as curves, joined end to end where just two meet. */
export function edgesToCurves(m: GeoMesh, pick: Uint8Array | null): GeoCurves {
  const e = edgesOf(m), at = new Map<number, number[]>()
  for (let i = 0; i < e.count; i++) if (!pick || pick[i]) for (const v of [e.a[i], e.b[i]]) {
    const l = at.get(v)
    if (l) l.push(i)
    else at.set(v, [i])
  }
  const done = new Uint8Array(e.count), points: number[] = [], counts: number[] = [], closed: number[] = []
  const walk = (v: number, id: number): number[] => {
    const line = [v]
    for (;;) {
      done[id] = 1
      v = e.a[id] === v ? e.b[id] : e.a[id]
      line.push(v)
      const l = at.get(v)!
      if (l.length !== 2) return line
      const next = l[0] === id ? l[1] : l[0]
      if (done[next]) return line
      id = next
    }
  }
  const put = (line: number[]): void => {
    const ring = line.length > 3 && line[0] === line[line.length - 1]
    if (ring) line.pop()
    points.push(...line)
    counts.push(line.length)
    closed.push(ring ? 1 : 0)
  }
  // Ends and crossings first; what is left after them are rings.
  for (const [v, l] of at) if (l.length !== 2) for (const id of l) if (!done[id]) put(walk(v, id))
  for (const [v, l] of at) if (!done[l[0]] && l.length === 2) put(walk(v, l[0]))
  const attrs: Attrs = new Map()
  for (const [name, a] of m.attrs) if (a.domain === 'point') attrs.set(name, gather(name, a, points))
  const pos = new Float32Array(points.length * 3)
  points.forEach((v, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = m.pos[v * 3 + k] })
  return { pos, counts: Uint32Array.from(counts), closed: Uint8Array.from(closed), attrs }
}

/** The angle between the faces on each edge: 0 flat, positive outward; open edges 180. */
export function edgeAngles(m: GeoMesh): Float32Array {
  const e = edgesOf(m), fn = faceNormalsOf(m), out = new Float32Array(e.count), a = new Vector3(), b = new Vector3()
  for (let i = 0; i < e.count; i++) {
    if (e.f1[i] < 0) {
      out[i] = 180
      continue
    }
    a.fromArray(fn, e.f0[i] * 3).normalize()
    b.fromArray(fn, e.f1[i] * 3).normalize()
    out[i] = (Math.acos(Math.max(-1, Math.min(1, a.dot(b)))) * 180) / Math.PI
  }
  return out
}

export function faceAreas(m: GeoMesh): Float32Array {
  const fn = faceNormalsOf(m), out = new Float32Array(m.counts.length)
  for (let f = 0; f < out.length; f++) out[f] = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]) / 2
  return out
}

/** Evens points out toward the middle of their neighbours, `keep` holding some. */
export function relaxed(m: GeoMesh, steps: number, k: (v: number) => number): GeoMesh {
  const e = edgesOf(m), nv = meshPoints(m)
  let pos = m.pos
  const open = new Uint8Array(nv)
  for (let i = 0; i < e.count; i++) if (e.f1[i] < 0) open[e.a[i]] = open[e.b[i]] = 1
  for (let s = 0; s < steps; s++) {
    const sum = new Float32Array(nv * 3), cnt = new Uint32Array(nv), next = pos.slice()
    for (let i = 0; i < e.count; i++) {
      const rim = e.f1[i] < 0
      for (const [v, o] of [[e.a[i], e.b[i]], [e.b[i], e.a[i]]]) {
        // A rim follows itself, so an open sheet doesn't shrink inwards.
        if (open[v] && !rim) continue
        for (let c = 0; c < 3; c++) sum[v * 3 + c] += pos[o * 3 + c]
        cnt[v]++
      }
    }
    for (let v = 0; v < nv; v++) if (cnt[v]) for (let c = 0; c < 3; c++) next[v * 3 + c] += (sum[v * 3 + c] / cnt[v] - pos[v * 3 + c]) * k(v)
    pos = next
  }
  return movedMesh(m, pos)
}

export { vertexNormalsOf }
