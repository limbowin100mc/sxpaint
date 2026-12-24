// What a graph gets of an object: its shape as polygons in true pixels, and
// the line it was made from if it is a drawn outline, a sweep or a lathe.

import { CatmullRomCurve3, Vector3 } from 'three'
import type { TriMesh } from '../mesh-ops'
import { getMesh } from '../mesh-store'
import { fansToFaces, scalePoly, trisToQuads, type PolyMesh } from '../poly'
import type { ObjectData, Vec2 } from '../types'
import { edgesOf, uvOf, type Attrs, type GeoCurves, type GeoMesh, type GeoSet } from './data'

export function setFromPoly(p: PolyMesh, smooth: number): GeoSet {
  if (!p.counts.length) return {}
  const attrs: Attrs = new Map()
  if (p.uv) attrs.set('uv', { domain: 'corner', kind: 'vector', data: uvOf(p.uv) })
  attrs.set('smooth', { domain: 'face', kind: 'float', data: new Float32Array(p.counts.length).fill(smooth) })
  const mesh: GeoMesh = { pos: Float32Array.from(p.pos), counts: Uint32Array.from(p.counts), verts: Uint32Array.from(p.verts), attrs }
  if (p.crease?.w.length) {
    const e = edgesOf(mesh), n = p.pos.length / 3, at = new Map<number, number>(), data = new Float32Array(e.count)
    const key = (a: number, b: number): number => (a < b ? a * n + b : b * n + a)
    p.crease.w.forEach((w, i) => at.set(key(p.crease!.e[i * 2], p.crease!.e[i * 2 + 1]), w))
    for (let i = 0; i < e.count; i++) data[i] = at.get(key(e.a[i], e.b[i])) ?? 0
    attrs.set('crease', { domain: 'edge', kind: 'float', data })
  }
  return { mesh }
}

/** A model's own polygons, when nothing changes them on the way. */
export function ownPolygons(o: ObjectData, sharp: number): GeoSet | null {
  const poly = o.shape === 'mesh' && !o.deform && !o.shapeKeys?.length && o.mesh ? getMesh(o.mesh)?.poly : undefined
  return poly ? setFromPoly(scalePoly(poly, Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d)), poly.smooth ?? sharp) : null
}

/** Pairs of triangles become quads again, and fans one flat face, up to a size where looking for them would hold the window up. */
export function setFromTriangles(m: TriMesh, crease: number): GeoSet {
  const n = m.tri.length / 3, p: PolyMesh = { pos: m.pos, counts: new Uint32Array(n).fill(3), verts: m.tri, uv: m.uv }
  return setFromPoly(n <= 40_000 ? trisToQuads(fansToFaces(p)) : p, crease)
}

/** The line behind an object, in its own true space. */
export function lineBehind(o: ObjectData): GeoCurves | undefined {
  const box = (pts: Vec2[]): { x: number; y: number; w: number; h: number } => {
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y)
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0 || 1, h: y1 - y0 || 1 }
  }
  const make = (lines: { pos: number[]; closed: boolean; radius?: number }[]): GeoCurves => {
    const attrs: Attrs = new Map()
    const r = lines.flatMap((l) => (l.radius === undefined ? [] : new Array<number>(l.pos.length / 3).fill(l.radius)))
    if (r.length) attrs.set('radius', { domain: 'point', kind: 'float', data: Float32Array.from(r) })
    return { pos: Float32Array.from(lines.flatMap((l) => l.pos)), counts: Uint32Array.from(lines, (l) => l.pos.length / 3), closed: Uint8Array.from(lines, (l) => +l.closed), attrs }
  }
  if (o.shape === 'doodle' && (o.points?.length ?? 0) >= 3) {
    const b = box(o.points!), kx = o.size.w / b.w, ky = o.size.h / b.h
    return make([o.points!, ...(o.holes ?? [])].map((l) => ({ closed: true, pos: l.flatMap((p) => [(p.x - b.x) * kx, -(p.y - b.y) * ky, 0]) })))
  }
  if (o.shape === 'lathe' && (o.profile?.length ?? 0) >= 2) {
    const b = box(o.profile!), ky = o.size.h / b.h, kx = o.size.w / 2 / (Math.max(...o.profile!.map((p) => p.x)) || 1)
    return make([{ closed: false, pos: o.profile!.flatMap((p) => [p.x * kx, (p.y - b.y) * ky, 0]) }])
  }
  if (o.shape === 'sweep' && (o.path?.length ?? 0) >= 2) {
    const closed = !!o.closed && o.path!.length > 2, src = o.path!.map((p) => new Vector3(p.x, -p.y, p.z ?? 0))
    let line = src
    if (o.smooth !== false && src.length > 2) {
      line = new CatmullRomCurve3(src, closed, 'centripetal').getPoints(src.length * 12)
      if (closed) line.pop()
    }
    return make([{ closed, radius: (o.sectionWidth ?? 24) / 2, pos: line.flatMap((p) => [p.x, p.y, p.z]) }])
  }
  return undefined
}
