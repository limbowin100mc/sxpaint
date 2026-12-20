// Bézier curves: the points a curve object is built along.

import type { CurveData, Vec3 } from './types'

/** Points along a Bézier curve, doc pixels. A span with no handles is a straight line. */
export function sampleCurve(c: CurveData, perSpan = 16): Vec3[] {
  const pts = c.points
  const out: Vec3[] = []
  const spans = c.closed ? pts.length : pts.length - 1
  for (let i = 0; i < spans; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length]
    const az = a.z ?? 0, bz = b.z ?? 0
    const p0 = { x: a.x, y: a.y, z: az }
    const p3 = { x: b.x, y: b.y, z: bz }
    const p1 = { x: a.x + (a.out?.x ?? 0), y: a.y + (a.out?.y ?? 0), z: az + (a.out?.z ?? 0) }
    const p2 = { x: b.x + (b.in?.x ?? 0), y: b.y + (b.in?.y ?? 0), z: bz + (b.in?.z ?? 0) }
    const straight = !a.out && !b.in
    const n = straight ? 1 : perSpan
    for (let s = 0; s < n; s++) {
      const t = s / n, u = 1 - t
      const w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t
      out.push({
        x: w0 * p0.x + w1 * p1.x + w2 * p2.x + w3 * p3.x,
        y: w0 * p0.y + w1 * p1.y + w2 * p2.y + w3 * p3.y,
        z: w0 * p0.z + w1 * p1.z + w2 * p2.z + w3 * p3.z
      })
    }
  }
  if (!c.closed) out.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y, z: pts[pts.length - 1].z ?? 0 })
  return out
}
