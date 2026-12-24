// Builds the geometry of any 3D object. Plain primitives and classic doodles
// come from geometry.ts unchanged; everything that depends on the object's own
// data (rounded edges, lathes, sweeps, explicit doodle bevels, bends) is built
// here at its true size, then normalised so the mesh scale is the object size.

import { keyedGeometry, restWeights } from './shapekeys'
import {
  Box3, BoxGeometry, BufferAttribute, BufferGeometry, CatmullRomCurve3, ExtrudeGeometry, LatheGeometry, Path,
  Quaternion, Shape, Vector2, Vector3
} from 'three'
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { buildPrimitive, doodleGeometry, doodleOptions, primitiveGeometry } from './geometry'
import { meshGeometry } from './mesh-store'
import type { DeformData, ObjectData, PrimitiveShape, Vec2 } from './types'

const DEG = Math.PI / 180

function hasDeform(d: DeformData | undefined): d is DeformData {
  return !!d && (Math.abs(d.bend ?? 0) > 0.01 || Math.abs(d.twist ?? 0) > 0.01 || Math.abs((d.taper ?? 1) - 1) > 0.001)
}

const ROUND_SHAPES = new Set(['cube', 'cylinder', 'cone', 'tube', 'hemisphere'])

/** True when the object uses the shared, size-independent geometry of its shape. */
function isPlain(o: ObjectData): boolean {
  if (o.shape === 'lathe' || o.shape === 'sweep') return false
  if (o.shape === 'mesh') return !hasDeform(o.deform)
  if (hasDeform(o.deform)) return false
  if (o.shape === 'doodle') return o.bevel === undefined && !((o.round ?? 0) > 0.05)
  return !((o.round ?? 0) > 0.05 && ROUND_SHAPES.has(o.shape))
}

/** A plain cube without the usual soft edges. */
const isSharp = (o: ObjectData): boolean => o.shape === 'cube' && !!o.sharp

function hashPoints(pts: { x: number; y: number; z?: number }[] | undefined, seed = 0): number {
  let h = seed | 0
  for (const p of pts ?? []) h = (h * 31 + Math.round(p.x * 10) * 7 + Math.round(p.y * 10) + Math.round((p.z ?? 0) * 10) * 13) | 0
  return h
}

/** Changes exactly when the object needs new geometry. */
export function geometryKey(o: ObjectData): string {
  if (o.shape === 'mesh') return `mesh:${o.mesh ?? ''}|${hasDeform(o.deform) ? `${sizeKey(o)}|${JSON.stringify(o.deform)}` : ''}${o.shapeKeys?.length ? `|sk:${o.shapeKeys.filter((k) => Math.abs(k.value) > 1e-6).map((k) => `${k.mesh}=${k.value.toFixed(4)}`).join(',')}` : ''}`
  if (o.shape === 'doodle') {
    let hash = hashPoints(o.points)
    for (const hole of o.holes ?? []) hash = hashPoints(hole, (hash * 31 + hole.length) | 0)
    const base = `doodle:${o.edge ?? 'soft'}:${o.points?.length ?? 0}:${hash}`
    if (isPlain(o)) return base
    return `${base}|${o.bevel ?? ''}|${o.round ?? ''}|${sizeKey(o)}|${JSON.stringify(o.deform ?? null)}`
  }
  if (isPlain(o)) return isSharp(o) ? 'cube|sharp' : o.shape
  const data =
    o.shape === 'lathe'
      ? `${hashPoints(o.profile)}:${o.profile?.length ?? 0}:${o.smooth ? 1 : 0}`
      : o.shape === 'sweep'
        ? `${hashPoints(o.path)}:${o.path?.length ?? 0}:${o.smooth === false ? 0 : 1}:${o.section ?? 'round'}:${o.sectionWidth ?? ''}:${o.sectionHeight ?? ''}:${o.closed ? 1 : 0}:${o.taper ?? 1}:${o.roll ?? 0}:${o.twist ?? 0}`
        : ''
  return `${o.shape}|${data}|${o.round ?? ''}|${sizeKey(o)}|${JSON.stringify(o.deform ?? null)}`
}

function sizeKey(o: ObjectData): string {
  return `${o.size.w.toFixed(1)}x${o.size.h.toFixed(1)}x${o.size.d.toFixed(1)}`
}

// ── Outline tools ──────────────────────────────────────────────────────────

/**
 * Rounds the corners of a line with arcs of radius `r` (smaller where the
 * edges are short). Gentle turns are left alone so curves stay as drawn. An
 * end that sits on the lathe axis (x = 0) is rounded as a tip.
 */
export function filletLine(pts: Vector2[], r: number, closed: boolean, axisTips = false, seg = 8): Vector2[] {
  const n = pts.length
  if (n < 3 || r <= 0.05) return pts
  const mirror = (p: Vector2): Vector2 => new Vector2(-p.x, p.y)
  const at = (i: number): Vector2 | null => {
    if (closed) return pts[(i + n) % n]
    if (i < 0) return axisTips && Math.abs(pts[0].x) < 1e-6 ? mirror(pts[1]) : null
    if (i >= n) return axisTips && Math.abs(pts[n - 1].x) < 1e-6 ? mirror(pts[n - 2]) : null
    return pts[i]
  }
  const out: Vector2[] = []
  for (let i = 0; i < n; i++) {
    const p = pts[i], a = at(i - 1), b = at(i + 1)
    if (!a || !b) {
      out.push(p)
      continue
    }
    const v1 = a.clone().sub(p), v2 = b.clone().sub(p)
    const d1 = v1.length(), d2 = v2.length()
    if (d1 < 1e-6 || d2 < 1e-6) {
      out.push(p)
      continue
    }
    v1.divideScalar(d1)
    v2.divideScalar(d2)
    const theta = Math.acos(Math.max(-1, Math.min(1, v1.dot(v2))))
    if (Math.PI - theta < 0.35 || theta < 0.05) {
      out.push(p)
      continue
    }
    const t = Math.min(r / Math.tan(theta / 2), Math.min(d1, d2) * 0.5)
    const rr = t * Math.tan(theta / 2)
    const s = p.clone().addScaledVector(v1, t), e = p.clone().addScaledVector(v2, t)
    const c = p.clone().addScaledVector(v1.clone().add(v2).normalize(), rr / Math.sin(theta / 2))
    const a0 = Math.atan2(s.y - c.y, s.x - c.x)
    let da = Math.atan2(e.y - c.y, e.x - c.x) - a0
    while (da > Math.PI) da -= Math.PI * 2
    while (da < -Math.PI) da += Math.PI * 2
    const onAxis = !closed && (i === 0 || i === n - 1) && axisTips
    for (let k = 0; k <= seg; k++) {
      const ang = a0 + (da * k) / seg
      const q = new Vector2(c.x + Math.cos(ang) * rr, c.y + Math.sin(ang) * rr)
      if (onAxis) {
        if (q.x < -1e-6) continue
        if (Math.abs(q.x) < 1e-6) q.x = 0
      }
      out.push(q)
    }
  }
  return out
}

/** A smooth curve through the points (centripetal Catmull-Rom). */
function smoothLine(pts: Vector2[], closed: boolean, perSpan = 10): Vector2[] {
  if (pts.length < 3) return pts
  const curve = new CatmullRomCurve3(pts.map((p) => new Vector3(p.x, p.y, 0)), closed, 'centripetal')
  const count = (closed ? pts.length : pts.length - 1) * perSpan
  return curve.getPoints(count).slice(0, closed ? count : count + 1).map((p) => new Vector2(p.x, p.y))
}

/** Splits long segments so the line can bend smoothly. */
function resample(pts: Vector2[], maxLen: number, closed: boolean): Vector2[] {
  const out: Vector2[] = []
  const n = pts.length
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const a = pts[i], b = pts[(i + 1) % n]
    const steps = Math.max(1, Math.ceil(a.distanceTo(b) / maxLen))
    for (let k = 0; k < steps; k++) out.push(a.clone().lerp(b, k / steps))
  }
  if (!closed) out.push(pts[n - 1])
  return out
}

function signedArea(pts: Vector2[]): number {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length]
    a += p.x * q.y - q.x * p.y
  }
  return a / 2
}

// ── Shapes ─────────────────────────────────────────────────────────────────

/**
 * A box with rounded edges and corners. With `dense` its flat faces are cut
 * into a grid too, so it can bend and twist.
 */
function roundedBox(w: number, h: number, d: number, radius: number, dense: boolean): BufferGeometry {
  const r = Math.max(0, Math.min(radius, Math.min(w, h, d) / 2 - 0.01))
  const kc = r > 0.05 ? 8 : 0
  const mid = (len: number): number => (dense ? Math.max(2, Math.min(32, Math.round((len - 2 * r) / 14))) : 1)
  const n = [2 * kc + mid(w), 2 * kc + mid(h), 2 * kc + mid(d)]
  const geo = new BoxGeometry(1, 1, 1, n[0], n[1], n[2])
  const half = [w / 2, h / 2, d / 2]
  const pos = geo.getAttribute('position'), nor = geo.getAttribute('normal'), uv = geo.getAttribute('uv')
  const q = [0, 0, 0], v = [0, 0, 0], p = [0, 0, 0]
  for (let i = 0; i < pos.count; i++) {
    // Which face of the box this point started on, for laying out the paint.
    const face = Math.abs(nor.getX(i)) > 0.5 ? 0 : Math.abs(nor.getY(i)) > 0.5 ? 1 : 2
    for (let a = 0; a < 3; a++) {
      const idx = Math.round((pos.getComponent(i, a) + 0.5) * n[a])
      if (kc && idx < kc) {
        v[a] = -Math.tan((1 - idx / kc) * (Math.PI / 4))
        q[a] = -half[a] + r
      } else if (kc && idx > n[a] - kc) {
        v[a] = Math.tan(((idx - (n[a] - kc)) / kc) * (Math.PI / 4))
        q[a] = half[a] - r
      } else {
        v[a] = 0
        const t = n[a] - 2 * kc > 0 ? (idx - kc) / (n[a] - 2 * kc) : 0.5
        q[a] = -half[a] + r + (2 * half[a] - 2 * r) * t
      }
    }
    const len = Math.hypot(v[0], v[1], v[2])
    for (let a = 0; a < 3; a++) p[a] = len < 1e-9 ? q[a] : q[a] + (r * v[a]) / len
    pos.setXYZ(i, p[0], p[1], p[2])
    if (len >= 1e-9) nor.setXYZ(i, v[0] / len, v[1] / len, v[2] / len)
    // Paint runs straight across each face, by true position (the grid is squeezed into the corners).
    const ua = face === 0 ? 2 : 0, va = face === 1 ? 2 : 1
    uv.setXY(i, p[ua] / (2 * half[ua]) + 0.5, p[va] / (2 * half[va]) + 0.5)
  }
  pos.needsUpdate = true
  nor.needsUpdate = true
  uv.needsUpdate = true
  return geo
}

/** Turns a profile (x = radius, y = height) around the vertical axis. */
function latheFrom(profile: Vector2[], loop: boolean, round: number, dense: boolean, maxSeg: number): BufferGeometry {
  let pts = profile.map((p) => new Vector2(Math.max(0, p.x), p.y))
  // The outside must run bottom to top for the faces to point outward.
  if (signedArea(pts) < 0) pts.reverse()
  if (round > 0.05) pts = filletLine(pts, round, loop, !loop)
  if (dense) pts = resample(pts, maxSeg, loop)
  if (loop) pts.push(pts[0].clone())
  for (const p of pts) p.x = Math.max(0, p.x)
  const lathe = new LatheGeometry(pts, 96)
  const creased = toCreasedNormals(lathe, Math.PI / 5)
  if (creased !== lathe) lathe.dispose()
  return creased
}

function primitiveProfile(shape: PrimitiveShape, w: number, h: number): { pts: Vector2[]; loop: boolean } | null {
  const R = w / 2, y0 = -h / 2, y1 = h / 2
  switch (shape) {
    case 'cylinder':
      return { pts: [new Vector2(0, y0), new Vector2(R, y0), new Vector2(R, y1), new Vector2(0, y1)], loop: false }
    case 'cone':
      return { pts: [new Vector2(0, y0), new Vector2(R, y0), new Vector2(0, y1)], loop: false }
    case 'tube':
      return { pts: [new Vector2(R * 0.66, y0), new Vector2(R, y0), new Vector2(R, y1), new Vector2(R * 0.66, y1)], loop: true }
    case 'hemisphere': {
      const pts = [new Vector2(0, y0), new Vector2(R, y0)]
      for (let i = 1; i <= 24; i++) {
        const t = (i / 24) * (Math.PI / 2)
        pts.push(new Vector2(R * Math.cos(t), y0 + h * Math.sin(t)))
      }
      pts[pts.length - 1].x = 0
      return { pts, loop: false }
    }
    default:
      return null
  }
}

function sectionOutline(kind: string, w: number, t: number): Vector2[] {
  const out: Vector2[] = []
  if (kind === 'round') {
    const k = 28
    for (let i = 0; i < k; i++) {
      const a = (i / k) * Math.PI * 2
      out.push(new Vector2((Math.cos(a) * w) / 2, (Math.sin(a) * t) / 2))
    }
    return out
  }
  // A rectangle with rounded corners: fully rounded ends for a ribbon, a light chamfer for a square bar.
  const r = kind === 'ribbon' ? Math.min(w, t) / 2 : Math.min(w, t) * 0.14
  const corners: [number, number, number][] = [[w / 2 - r, t / 2 - r, 0], [-w / 2 + r, t / 2 - r, 90], [-w / 2 + r, -t / 2 + r, 180], [w / 2 - r, -t / 2 + r, 270]]
  const k = kind === 'ribbon' ? 8 : 4
  for (const [x, y, a0] of corners) {
    for (let i = 0; i <= k; i++) {
      const a = (a0 + (i / k) * 90) * DEG
      out.push(new Vector2(x + Math.cos(a) * r, y + Math.sin(a) * r))
    }
  }
  return out
}

/**
 * Carries a cross-section along a path: tubes, ribbons, bars. The section's
 * width lies toward the viewer where it can, so a ribbon drawn in the canvas
 * plane shows its edge, like a real bow seen from the front.
 */
function sweepGeometry(o: ObjectData): BufferGeometry {
  const src = (o.path ?? []).map((p) => new Vector3(p.x, -p.y, p.z ?? 0))
  if (src.length < 2) return buildPrimitive('capsule')
  const closed = !!o.closed && src.length > 2
  const kind = o.section ?? 'round'
  const w = Math.max(0.5, o.sectionWidth ?? 24)
  const t = Math.max(0.5, o.sectionHeight ?? (kind === 'round' ? w : Math.max(2, w * 0.18)))
  const smooth = o.smooth !== false && src.length > 2

  // Centre line.
  let line: Vector3[]
  if (smooth) {
    const curve = new CatmullRomCurve3(src, closed, 'centripetal')
    const count = Math.max(24, Math.min(600, Math.ceil(curve.getLength() / Math.max(2.5, Math.min(w, t) * 0.5))))
    line = curve.getSpacedPoints(count)
    if (closed) line.pop()
  } else {
    line = []
    const n = src.length
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const a = src[i], b = src[(i + 1) % n]
      const steps = Math.max(1, Math.ceil(a.distanceTo(b) / Math.max(4, w)))
      for (let k = 0; k < steps; k++) line.push(a.clone().lerp(b, k / steps))
    }
    if (!closed) line.push(src[n - 1].clone())
  }
  const n = line.length
  const tangent = (i: number): Vector3 => {
    const a = line[closed ? (i - 1 + n) % n : Math.max(0, i - 1)]
    const b = line[closed ? (i + 1) % n : Math.min(n - 1, i + 1)]
    return b.clone().sub(a).normalize()
  }

  // Frames carried along without twisting.
  const T = line.map((_, i) => tangent(i))
  const W: Vector3[] = []
  const toward = new Vector3(0, 0, 1)
  let w0 = toward.clone().addScaledVector(T[0], -toward.dot(T[0]))
  if (w0.lengthSq() < 1e-4) w0 = new Vector3(0, 1, 0).addScaledVector(T[0], -T[0].y)
  W.push(w0.normalize())
  const q = new Quaternion()
  for (let i = 1; i < n; i++) {
    q.setFromUnitVectors(T[i - 1], T[i])
    const v = W[i - 1].clone().applyQuaternion(q)
    v.addScaledVector(T[i], -v.dot(T[i])).normalize()
    W.push(v)
  }
  let closeTwist = 0
  if (closed) {
    q.setFromUnitVectors(T[n - 1], T[0])
    const back = W[n - 1].clone().applyQuaternion(q)
    const nrm = T[0].clone().cross(W[0])
    closeTwist = Math.atan2(back.dot(nrm), back.dot(W[0]))
  }

  interface Ring { c: Vector3; w: Vector3; n: Vector3; sw: number; sn: number; u: number }
  const rings: Ring[] = []
  const roll = (o.roll ?? 0) * DEG, twist = (o.twist ?? 0) * DEG
  const taper = closed ? 1 : Math.max(0, o.taper ?? 1)
  const spans = closed ? n : n - 1
  for (let i = 0; i < n; i++) {
    const f = i / Math.max(1, spans)
    const ang = roll + twist * f - closeTwist * f
    const wv = W[i].clone().applyAxisAngle(T[i], ang)
    const s = Math.max(0.0005, 1 + (taper - 1) * f)
    rings.push({ c: line[i], w: wv, n: T[i].clone().cross(wv).normalize(), sw: s, sn: s, u: f })
  }
  // Rounded ends: extra rings that close the tube over a short distance.
  if (!closed && kind !== 'square') {
    const capSteps = 6
    const cap = (end: Ring, dir: Vector3, first: boolean): Ring[] => {
      const out: Ring[] = []
      const reach = (t / 2) * end.sn
      for (let k = 1; k <= capSteps; k++) {
        const phi = (k / capSteps) * (Math.PI / 2) * 0.985
        const c = end.c.clone().addScaledVector(dir, reach * Math.sin(phi))
        out.push({ c, w: end.w, n: end.n, sw: kind === 'round' ? end.sw * Math.cos(phi) : end.sw, sn: end.sn * Math.cos(phi), u: end.u })
      }
      return first ? out.reverse() : out
    }
    rings.unshift(...cap(rings[0], T[0].clone().negate(), true))
    rings.push(...cap(rings[rings.length - 1], T[n - 1], false))
  }

  const sec = sectionOutline(kind, w, t)
  const K = sec.length
  const R = rings.length
  const verts: number[] = [], uvs: number[] = [], index: number[] = []
  for (let i = 0; i < R; i++) {
    const r = rings[i]
    for (let k = 0; k < K; k++) {
      const p = r.c.clone().addScaledVector(r.w, sec[k].x * r.sw).addScaledVector(r.n, sec[k].y * r.sn)
      verts.push(p.x, p.y, p.z)
      uvs.push(i / Math.max(1, R - 1), k / K)
    }
  }
  const quads = closed ? R : R - 1
  for (let i = 0; i < quads; i++) {
    const i1 = (i + 1) % R
    for (let k = 0; k < K; k++) {
      const k1 = (k + 1) % K
      const a = i * K + k, b = i1 * K + k, c = i1 * K + k1, d = i * K + k1
      index.push(a, c, b, a, d, c)
    }
  }
  if (!closed) {
    // Close both ends with a fan.
    const addCap = (ring: number, flip: boolean): void => {
      const r = rings[ring]
      const centre = verts.length / 3
      verts.push(r.c.x, r.c.y, r.c.z)
      uvs.push(ring / Math.max(1, R - 1), 0.5)
      for (let k = 0; k < K; k++) {
        const a = ring * K + k, b = ring * K + ((k + 1) % K)
        if (flip) index.push(centre, b, a)
        else index.push(centre, a, b)
      }
    }
    addCap(0, true)
    addCap(R - 1, false)
  }
  const geo = new BufferGeometry()
  geo.setAttribute('position', new BufferAttribute(new Float32Array(verts), 3))
  geo.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2))
  geo.setIndex(index)
  geo.computeVertexNormals()
  const creased = toCreasedNormals(geo, kind === 'square' ? Math.PI / 5 : Math.PI / 2.6)
  if (creased !== geo) geo.dispose()
  return creased
}

function roundOutline(points: Vec2[], r: number): Vec2[] {
  if (!(r > 0.05)) return points
  return filletLine(points.map((p) => new Vector2(p.x, p.y)), r, true, false, 6).map((p) => ({ x: p.x, y: p.y }))
}

/** A doodle with a chosen edge size, cut inside the outline so the silhouette is exactly the outline. */
function doodleBuilt(o: ObjectData, dense: boolean): BufferGeometry {
  const src = o.points && o.points.length >= 3 ? o.points : [{ x: -50, y: -50 }, { x: 50, y: -50 }, { x: 0, y: 50 }]
  const round = o.round ?? 0
  const pts = roundOutline(src, round)
  const shape = new Shape(pts.map((p) => new Vector2(p.x, -p.y)))
  for (const hole of o.holes ?? []) {
    const h = roundOutline(hole, round)
    if (h.length >= 3) shape.holes.push(new Path(h.map((p) => new Vector2(p.x, -p.y))))
  }
  const edge = o.edge ?? 'soft'
  if (o.bevel === undefined) {
    // The classic automatic edge, which spreads outward.
    const { opts } = doodleOptions(pts, edge)
    return new ExtrudeGeometry(shape, { ...opts, steps: dense ? 12 : 1 })
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const p of pts) {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  // Scale the true depth into outline units, in case the object was resized.
  const sx = (maxX - minX) / Math.max(1e-6, o.size.w)
  const depth = Math.max(0.5, o.size.d * sx)
  const bev = Math.max(0, Math.min(o.bevel * sx, Math.min(maxX - minX, maxY - minY) * 0.49))
  const thick = Math.min(bev, depth * 0.49)
  return new ExtrudeGeometry(shape, {
    depth: Math.max(0.01, depth - 2 * thick),
    bevelEnabled: bev > 0.05,
    bevelThickness: thick,
    bevelSize: bev,
    bevelOffset: -bev,
    bevelSegments: edge === 'soft' ? 10 : 1,
    curveSegments: 12,
    steps: dense ? 12 : 1
  })
}

// ── Deforming ──────────────────────────────────────────────────────────────

/**
 * Splits triangles until no edge is longer than `maxEdge`, so a mesh with big
 * flat faces (a doodle's front) can curve. Edges are always cut at their
 * middle, so neighbouring triangles agree and no gaps open.
 */
export function subdivide(geo: BufferGeometry, maxEdge: number): BufferGeometry {
  const src = geo.index ? geo.toNonIndexed() : geo
  const pos = src.getAttribute('position'), uvAttr = src.getAttribute('uv')
  type V = [number, number, number, number, number]
  const out: number[] = [], outUv: number[] = []
  const limit = maxEdge * maxEdge
  const d2 = (a: V, b: V): number => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2
  const mid = (a: V, b: V): V => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, (a[3] + b[3]) / 2, (a[4] + b[4]) / 2]
  const stack: [V, V, V][] = []
  const read = (i: number): V => [pos.getX(i), pos.getY(i), pos.getZ(i), uvAttr ? uvAttr.getX(i) : 0, uvAttr ? uvAttr.getY(i) : 0]
  for (let i = 0; i < pos.count; i += 3) stack.push([read(i), read(i + 1), read(i + 2)])
  let guard = 0
  while (stack.length && guard++ < 4_000_000) {
    const [a, b, c] = stack.pop()!
    const ab = d2(a, b), bc = d2(b, c), ca = d2(c, a)
    const longest = Math.max(ab, bc, ca)
    if (longest <= limit || out.length > 9 * 900_000) {
      for (const v of [a, b, c]) {
        out.push(v[0], v[1], v[2])
        outUv.push(v[3], v[4])
      }
      continue
    }
    // Cut the longest edge; both halves keep the triangle's winding.
    if (longest === ab) {
      const m = mid(a, b)
      stack.push([a, m, c], [m, b, c])
    } else if (longest === bc) {
      const m = mid(b, c)
      stack.push([a, b, m], [a, m, c])
    } else {
      const m = mid(c, a)
      stack.push([a, b, m], [m, b, c])
    }
  }
  const result = new BufferGeometry()
  result.setAttribute('position', new BufferAttribute(new Float32Array(out), 3))
  if (uvAttr) result.setAttribute('uv', new BufferAttribute(new Float32Array(outUv), 2))
  result.computeVertexNormals()
  if (src !== geo) src.dispose()
  return result
}

/**
 * Moves every point, and turns its normal the same way. Normals are taken from
 * the undeformed shape, where flat faces are exactly flat, so a bent face
 * shades as one smooth surface however it was cut into triangles.
 */
function deformGeometry(geo: BufferGeometry, d: DeformData, box: Box3): void {
  const pos = geo.getAttribute('position'), nor = geo.getAttribute('normal')
  const y0 = box.min.y, h = Math.max(1e-6, box.max.y - box.min.y)
  const cx = (box.min.x + box.max.x) / 2, cz = (box.min.z + box.max.z) / 2
  const taper = Math.max(0, d.taper ?? 1), twist = (d.twist ?? 0) * DEG, bend = (d.bend ?? 0) * DEG
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i) - cx, y = pos.getY(i), z = pos.getZ(i) - cz
    let nx = nor ? nor.getX(i) : 0, ny = nor ? nor.getY(i) : 0, nz = nor ? nor.getZ(i) : 0
    const t = (y - y0) / h
    if (taper !== 1) {
      const k = 1 + (taper - 1) * t
      x *= k
      z *= k
    }
    if (twist) {
      const a = twist * t, c = Math.cos(a), s = Math.sin(a)
      const tx = x * c + z * s
      z = -x * s + z * c
      x = tx
      const tn = nx * c + nz * s
      nz = -nx * s + nz * c
      nx = tn
    }
    if (Math.abs(bend) > 1e-5) {
      // The height wraps around a centre at distance R, on the right or toward the viewer.
      const R = h / bend, a = bend * t
      const c = Math.cos(a), s = Math.sin(a)
      if (d.axis === 'z') {
        const rho = R - z
        z = R - rho * c
        y = y0 + rho * s
        const tn = nz * c + ny * s
        ny = -nz * s + ny * c
        nz = tn
      } else {
        const rho = R - x
        x = R - rho * c
        y = y0 + rho * s
        const tn = nx * c + ny * s
        ny = -nx * s + ny * c
        nx = tn
      }
    }
    pos.setXYZ(i, x + cx, y, z + cz)
    if (nor) nor.setXYZ(i, nx, ny, nz)
  }
  pos.needsUpdate = true
  if (nor) nor.needsUpdate = true
}

/** Like normalize(), but against a given box: a bent shape keeps its true proportions. */
function normalizeBy(geo: BufferGeometry, box: Box3): BufferGeometry {
  const size = box.getSize(new Vector3()), c = box.getCenter(new Vector3())
  geo.translate(-c.x, -c.y, -c.z)
  geo.scale(1 / (size.x || 1), 1 / (size.y || 1), 1 / (size.z || 1))
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
  return geo
}

function planarUv(geo: BufferGeometry, box: Box3): void {
  const pos = geo.getAttribute('position')
  const size = box.getSize(new Vector3())
  const uv = new Float32Array(pos.count * 2)
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = (pos.getX(i) - box.min.x) / (size.x || 1)
    uv[i * 2 + 1] = (pos.getY(i) - box.min.y) / (size.y || 1)
  }
  geo.setAttribute('uv', new BufferAttribute(uv, 2))
}

/**
 * Geometry for an object, normalised to a unit box (before any bending).
 * Shared geometries carry `userData.shared` and must not be disposed.
 */
export function objectGeometry(o: ObjectData): BufferGeometry {
  if (o.shape === 'mesh') {
    const shared = keyedGeometry(o, restWeights(o)) ?? meshGeometry(o.mesh)
    if (!hasDeform(o.deform)) return shared
    // Bending works on the real size: scale the unit mesh out, cut it finer, bend, and fit it back.
    const { w, h, d } = o.size
    let geo = shared.clone()
    geo.userData = {}
    geo.scale(w, h, d)
    const box = new Box3(new Vector3(-w / 2, -h / 2, -d / 2), new Vector3(w / 2, h / 2, d / 2))
    const fine = subdivide(geo, Math.max(2, Math.max(w, h) / 64))
    if (fine !== geo) geo.dispose()
    geo = fine
    if (!geo.getAttribute('normal')) geo.computeVertexNormals()
    deformGeometry(geo, o.deform!, box)
    return normalizeBy(geo, box)
  }
  if (isPlain(o)) {
    if (o.shape === 'doodle') {
      const pts = o.points && o.points.length >= 3 ? o.points : [{ x: -50, y: -50 }, { x: 50, y: -50 }, { x: 0, y: 50 }]
      return doodleGeometry(pts, o.edge ?? 'soft', o.holes)
    }
    if (isSharp(o)) return new BoxGeometry(1, 1, 1)
    return primitiveGeometry(o.shape as PrimitiveShape)
  }
  const dense = hasDeform(o.deform)
  const { w, h, d } = o.size
  const round = Math.max(0, o.round ?? 0)
  let geo: BufferGeometry
  let box: Box3 | null = null
  if (o.shape === 'cube') {
    geo = roundedBox(w, h, d, round, dense)
  } else if (o.shape === 'lathe') {
    const src = (o.profile ?? []).map((p) => new Vector2(Math.max(0, p.x), p.y))
    let pts = src.length >= 2 ? src : [new Vector2(0, 0), new Vector2(50, 0), new Vector2(50, 100), new Vector2(0, 100)]
    const loop = pts.length > 3 && pts[0].distanceTo(pts[pts.length - 1]) < 0.01
    if (loop) pts = pts.slice(0, -1)
    if (o.smooth) pts = smoothLine(pts, loop)
    geo = latheFrom(pts, loop, round, dense, Math.max(3, h / 28))
  } else if (o.shape === 'sweep') {
    geo = sweepGeometry(o)
  } else if (o.shape === 'doodle') {
    geo = doodleBuilt(o, dense)
  } else {
    const profile = primitiveProfile(o.shape as PrimitiveShape, w, h)
    if (profile && (round > 0.05 || dense)) {
      geo = latheFrom(profile.pts, profile.loop, round, dense, Math.max(3, h / 28))
      // Built round; the object's depth then squashes it if it differs from the width.
      box = new Box3(new Vector3(-w / 2, -h / 2, -w / 2), new Vector3(w / 2, h / 2, w / 2))
    } else {
      geo = buildPrimitive(o.shape as PrimitiveShape)
      geo.computeBoundingBox()
      const b = geo.boundingBox!
      const s = b.getSize(new Vector3()), c = b.getCenter(new Vector3())
      geo.translate(-c.x, -c.y, -c.z)
      geo.scale(w / (s.x || 1), h / (s.y || 1), d / (s.z || 1))
    }
  }
  if (!box) {
    geo.computeBoundingBox()
    box = geo.boundingBox!.clone()
  }
  if (o.shape === 'doodle') {
    planarUv(geo, box)
    if (dense) {
      // A doodle's faces are a few big triangles: cut them fine enough to curve.
      const size = box.getSize(new Vector3())
      const fine = subdivide(geo, Math.max(2, Math.max(size.x, size.y) / 64))
      if (fine !== geo) geo.dispose()
      geo = fine
    }
    const creased = toCreasedNormals(geo, (o.edge ?? 'soft') === 'soft' ? Math.PI / 2.4 : Math.PI / 4)
    if (creased !== geo) geo.dispose()
    geo = creased
  }
  if (dense) {
    if (!geo.getAttribute('normal')) geo.computeVertexNormals()
    deformGeometry(geo, o.deform!, box)
  }
  return normalizeBy(geo, box)
}

/** The box a sweep fills, in world units (y up) around the origin its path is given in. */
export function sweepBounds(o: ObjectData): Box3 {
  const geo = sweepGeometry(o)
  geo.computeBoundingBox()
  const box = geo.boundingBox!.clone()
  geo.dispose()
  return box
}

/** Bounding size a lathe will have, from its profile. */
export function latheSize(profile: Vec2[]): { w: number; h: number; d: number } {
  let r = 1, y0 = Infinity, y1 = -Infinity
  for (const p of profile) {
    r = Math.max(r, p.x)
    y0 = Math.min(y0, p.y)
    y1 = Math.max(y1, p.y)
  }
  return { w: r * 2, h: Math.max(1, y1 - y0), d: r * 2 }
}
