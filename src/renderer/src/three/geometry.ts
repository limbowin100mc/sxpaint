// Geometry for 3D objects. Every geometry is normalised to a unit cube
// centred on the origin, so an object's size is simply its mesh scale.

import {
  BufferAttribute, BufferGeometry, CapsuleGeometry, CatmullRomCurve3, CircleGeometry, ConeGeometry, CylinderGeometry,
  ExtrudeGeometry, IcosahedronGeometry, Path, PlaneGeometry, Shape, SphereGeometry, TorusGeometry, TubeGeometry, Vector2, Vector3
} from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { mergeGeometries, toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { DoodleEdge, PrimitiveShape, Vec2 } from './types'

export function normalize(geo: BufferGeometry): BufferGeometry {
  geo.computeBoundingBox()
  const b = geo.boundingBox!
  const size = b.getSize(new Vector3())
  const c = b.getCenter(new Vector3())
  geo.translate(-c.x, -c.y, -c.z)
  geo.scale(1 / (size.x || 1), 1 / (size.y || 1), 1 / (size.z || 1))
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
  return geo
}

/** Flat-shaded copy: every triangle gets its own face normal. */
function faceted(geo: BufferGeometry): BufferGeometry {
  const flat = geo.toNonIndexed()
  geo.dispose()
  flat.computeVertexNormals()
  return flat
}

export function buildPrimitive(shape: PrimitiveShape): BufferGeometry {
  switch (shape) {
    case 'cube':
      return new RoundedBoxGeometry(1, 1, 1, 4, 0.035)
    case 'sphere':
      return new SphereGeometry(0.5, 72, 40)
    case 'cylinder':
      return new CylinderGeometry(0.5, 0.5, 1, 72, 1)
    case 'cone':
      return new ConeGeometry(0.5, 1, 72, 1)
    case 'torus':
      return new TorusGeometry(0.35, 0.15, 48, 128)
    case 'capsule':
      return new CapsuleGeometry(0.25, 0.5, 12, 48)
    case 'pyramid':
      return faceted(new ConeGeometry(0.5, 1, 4, 1).rotateY(Math.PI / 4))
    case 'hemisphere': {
      const dome = new SphereGeometry(0.5, 72, 24, 0, Math.PI * 2, 0, Math.PI / 2)
      const base = new CircleGeometry(0.5, 72).rotateX(Math.PI / 2)
      const merged = mergeGeometries([dome, base]) ?? dome
      if (merged !== dome) {
        dome.dispose()
        base.dispose()
      }
      return merged
    }
    case 'tube': {
      const ring = new Shape()
      ring.absarc(0, 0, 0.5, 0, Math.PI * 2, false)
      const hole = new Path()
      hole.absarc(0, 0, 0.33, 0, Math.PI * 2, true)
      ring.holes.push(hole)
      const geo = new ExtrudeGeometry(ring, { depth: 1, bevelEnabled: false, curveSegments: 64 })
      geo.rotateX(-Math.PI / 2)
      const smooth = toCreasedNormals(geo, Math.PI / 6)
      geo.dispose()
      return smooth
    }
    case 'gem':
      // Detail 0 polyhedra are already non-indexed with flat face normals.
      return new IcosahedronGeometry(0.5, 0)
    case 'plane':
      // An open surface: give it thickness with a solidify modifier before using it in a boolean.
      return new PlaneGeometry(1, 1, 1, 1)
    case 'star':
      return extruded(starOutline(5, 0.5, 0.22), 0.25)
    case 'gear': {
      const hole = new Path()
      hole.absarc(0, 0, 0.13, 0, Math.PI * 2, true)
      return extruded(gearOutline(12, 0.5, 0.4), 0.25, [hole])
    }
    case 'spring': {
      const turns = 4.5
      const pts: Vector3[] = []
      for (let i = 0; i <= 360; i++) {
        const t = i / 360
        pts.push(new Vector3(Math.cos(t * turns * Math.PI * 2) * 0.24, t - 0.5, Math.sin(t * turns * Math.PI * 2) * 0.24))
      }
      return new TubeGeometry(new CatmullRomCurve3(pts), 540, 0.055, 18, false)
    }
  }
}

function starOutline(points: number, outer: number, inner: number): Shape {
  const s = new Shape()
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 ? inner : outer
    const a = Math.PI / 2 + (i * Math.PI) / points
    if (i === 0) s.moveTo(Math.cos(a) * r, Math.sin(a) * r)
    else s.lineTo(Math.cos(a) * r, Math.sin(a) * r)
  }
  s.closePath()
  return s
}

function gearOutline(teeth: number, outer: number, root: number): Shape {
  const s = new Shape()
  const step = (Math.PI * 2) / teeth
  for (let i = 0; i < teeth; i++) {
    const a = i * step
    // Root, flank up, tip, flank down: the tip is narrower than the gap's base, like a real tooth.
    const pts: [number, number][] = [
      [root, a], [root, a + step * 0.12], [outer, a + step * 0.28], [outer, a + step * 0.52], [root, a + step * 0.68]
    ]
    pts.forEach(([r, t], k) => {
      const x = Math.cos(t) * r, y = Math.sin(t) * r
      if (i === 0 && k === 0) s.moveTo(x, y)
      else s.lineTo(x, y)
    })
  }
  s.closePath()
  return s
}

function extruded(shape: Shape, depth: number, holes: Path[] = []): BufferGeometry {
  shape.holes.push(...holes)
  const geo = new ExtrudeGeometry(shape, {
    depth, bevelEnabled: true, bevelThickness: 0.02, bevelSize: 0.015, bevelSegments: 3, curveSegments: 32
  })
  const smooth = toCreasedNormals(geo, Math.PI / 5)
  geo.dispose()
  return smooth
}

const primitiveCache = new Map<PrimitiveShape, BufferGeometry>()

/** Shared, normalised geometry for a primitive. Never dispose it. */
export function primitiveGeometry(shape: PrimitiveShape): BufferGeometry {
  let geo = primitiveCache.get(shape)
  if (!geo) {
    geo = normalize(buildPrimitive(shape))
    geo.userData.shared = true
    primitiveCache.set(shape, geo)
  }
  return geo
}

// ── Doodles ────────────────────────────────────────────────────────────────

function perpendicularDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const len = Math.hypot(dx, dy)
  if (len === 0) return Math.hypot(p.x - a.x, p.y - a.y)
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len
}

/** Ramer–Douglas–Peucker simplification. */
function simplify(points: Vec2[], epsilon: number): Vec2[] {
  if (points.length < 3) return points
  let maxD = 0, idx = 0
  const last = points.length - 1
  for (let i = 1; i < last; i++) {
    const d = perpendicularDistance(points[i], points[0], points[last])
    if (d > maxD) {
      maxD = d
      idx = i
    }
  }
  if (maxD <= epsilon) return [points[0], points[last]]
  const left = simplify(points.slice(0, idx + 1), epsilon)
  const right = simplify(points.slice(idx), epsilon)
  return [...left.slice(0, -1), ...right]
}

/** Chaikin corner cutting on a closed loop, for a softer hand-drawn outline. */
function chaikin(points: Vec2[], iterations: number): Vec2[] {
  let pts = points
  for (let it = 0; it < iterations; it++) {
    const out: Vec2[] = []
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length]
      out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 })
      out.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 })
    }
    pts = out
  }
  return pts
}

/** Cleans a freehand outline into a closed polygon suitable for extrusion. */
export function cleanOutline(raw: Vec2[]): Vec2[] {
  let pts = raw.filter((p, i) => i === 0 || Math.hypot(p.x - raw[i - 1].x, p.y - raw[i - 1].y) > 0.5)
  if (pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 1) pts.pop()
  pts = simplify(pts, 1.5)
  if (pts.length > 160) {
    const step = pts.length / 160
    pts = Array.from({ length: 160 }, (_, i) => pts[Math.floor(i * step)])
  }
  if (pts.length < 3) return pts
  return chaikin(pts, 2)
}

/**
 * Keeps an outline exactly as given, for shapes that must stay true (logos,
 * lettering): only repeated points and a closing duplicate are dropped.
 */
export function exactOutline(raw: Vec2[]): Vec2[] {
  const pts = raw.filter((p, i) => i === 0 || Math.hypot(p.x - raw[i - 1].x, p.y - raw[i - 1].y) > 0.01)
  if (pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 0.01) pts.pop()
  return pts.slice(0, 4000)
}

export function outlineArea(points: Vec2[]): number {
  let a = 0
  for (let i = 0; i < points.length; i++) {
    const p = points[i], q = points[(i + 1) % points.length]
    a += p.x * q.y - q.x * p.y
  }
  return Math.abs(a) / 2
}

export function doodleOptions(points: Vec2[], edge: DoodleEdge) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const p of points) {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  const w = maxX - minX, h = maxY - minY
  const m = Math.max(4, Math.min(w, h))
  const opts =
    edge === 'soft'
      ? {
          depth: Math.max(1, m * 0.04),
          bevelEnabled: true,
          bevelThickness: Math.min(m * 0.3, 90),
          bevelSize: Math.min(m * 0.1, 26),
          bevelSegments: 10,
          curveSegments: 12
        }
      : {
          depth: Math.min(m * 0.28, 140),
          bevelEnabled: true,
          bevelThickness: Math.min(3, m * 0.03),
          bevelSize: Math.min(3, m * 0.03),
          bevelSegments: 2,
          curveSegments: 12
        }
  return { opts, w, h }
}

/** Size an extruded doodle will have, in doc pixels (bevels included). */
export function doodleSize(points: Vec2[], edge: DoodleEdge): { w: number; h: number; d: number } {
  const { opts, w, h } = doodleOptions(points, edge)
  return { w: w + opts.bevelSize * 2, h: h + opts.bevelSize * 2, d: opts.depth + opts.bevelThickness * 2 }
}

/**
 * Extrudes an outline (doc pixels, relative to its center, y down) into
 * normalised geometry.
 */
export function doodleGeometry(points: Vec2[], edge: DoodleEdge, holes: Vec2[][] = []): BufferGeometry {
  const shape = new Shape(points.map((p) => new Vector2(p.x, -p.y)))
  for (const hole of holes) {
    if (hole.length >= 3) shape.holes.push(new Path(hole.map((p) => new Vector2(p.x, -p.y))))
  }
  const raw = new ExtrudeGeometry(shape, doodleOptions(points, edge).opts)
  const geo = normalize(toCreasedNormals(raw, edge === 'soft' ? Math.PI / 2.4 : Math.PI / 4))
  raw.dispose()
  // Texture coordinates straight across the front, so a gradient lies flat on the shape.
  const pos = geo.getAttribute('position')
  const uv = new Float32Array(pos.count * 2)
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = pos.getX(i) + 0.5
    uv[i * 2 + 1] = pos.getY(i) + 0.5
  }
  geo.setAttribute('uv', new BufferAttribute(uv, 2))
  return geo
}
