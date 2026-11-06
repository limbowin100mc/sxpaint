// Shape geometry. Every shape becomes one or more polylines, so it can be
// filled, stroked with a plain line, or traced with any brush.

import type { Point, Rect } from './geom'
import type { ShapeKind } from '../state/store'

export interface ShapeGeometry {
  /** Closed or open polylines in document space. */
  paths: Point[][]
  closed: boolean
}

export const SHAPES: { id: ShapeKind; label: string }[] = [
  { id: 'line', label: 'Line' },
  { id: 'curve', label: 'Curve' },
  { id: 'rect', label: 'Rectangle' },
  { id: 'roundrect', label: 'Rounded rectangle' },
  { id: 'ellipse', label: 'Oval' },
  { id: 'polygon', label: 'Polygon' },
  { id: 'triangle', label: 'Triangle' },
  { id: 'right-triangle', label: 'Right triangle' },
  { id: 'diamond', label: 'Diamond' },
  { id: 'pentagon', label: 'Pentagon' },
  { id: 'hexagon', label: 'Hexagon' },
  { id: 'arrow-right', label: 'Right arrow' },
  { id: 'arrow-left', label: 'Left arrow' },
  { id: 'arrow-up', label: 'Up arrow' },
  { id: 'arrow-down', label: 'Down arrow' },
  { id: 'star4', label: 'Four-point star' },
  { id: 'star5', label: 'Five-point star' },
  { id: 'star6', label: 'Six-point star' },
  { id: 'callout-rect', label: 'Rectangular callout' },
  { id: 'callout-round', label: 'Oval callout' },
  { id: 'callout-cloud', label: 'Cloud callout' },
  { id: 'heart', label: 'Heart' },
  { id: 'lightning', label: 'Lightning' }
]

export const SHAPE_IDS = SHAPES.map((s) => s.id)

const TAU = Math.PI * 2

function bezier(p0: Point, p1: Point, p2: Point, p3: Point, steps: number, out: Point[]): void {
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, u = 1 - t
    out.push({
      x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
      y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y
    })
  }
}

function ellipsePts(cx: number, cy: number, rx: number, ry: number, from = 0, to = TAU, steps?: number): Point[] {
  const n = steps ?? Math.max(24, Math.ceil((Math.abs(rx) + Math.abs(ry)) * 0.6))
  const pts: Point[] = []
  for (let i = 0; i <= n; i++) {
    const a = from + ((to - from) * i) / n
    pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry })
  }
  return pts
}

function regular(n: number, start = -Math.PI / 2): Point[] {
  return Array.from({ length: n }, (_, i) => {
    const a = start + (i * TAU) / n
    return { x: 0.5 + Math.cos(a) * 0.5, y: 0.5 + Math.sin(a) * 0.5 }
  })
}

function star(points: number, inner: number): Point[] {
  const pts: Point[] = []
  for (let i = 0; i < points * 2; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / points
    const r = i % 2 === 0 ? 0.5 : 0.5 * inner
    pts.push({ x: 0.5 + Math.cos(a) * r, y: 0.5 + Math.sin(a) * r })
  }
  return pts
}

/** Unit-square outlines (0..1), scaled into the shape's box later. */
function unitOutline(kind: ShapeKind): Point[] | null {
  switch (kind) {
    case 'rect':
      return [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]
    case 'triangle':
      return [{ x: 0.5, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]
    case 'right-triangle':
      return [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]
    case 'diamond':
      return [{ x: 0.5, y: 0 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }, { x: 0, y: 0.5 }]
    case 'pentagon':
      return regular(5)
    case 'hexagon':
      return regular(6, 0)
    case 'arrow-right':
      return [
        { x: 0, y: 0.28 }, { x: 0.55, y: 0.28 }, { x: 0.55, y: 0 }, { x: 1, y: 0.5 },
        { x: 0.55, y: 1 }, { x: 0.55, y: 0.72 }, { x: 0, y: 0.72 }
      ]
    case 'arrow-left':
      return unitOutline('arrow-right')!.map((p) => ({ x: 1 - p.x, y: p.y }))
    case 'arrow-down':
      return unitOutline('arrow-right')!.map((p) => ({ x: p.y, y: p.x }))
    case 'arrow-up':
      return unitOutline('arrow-right')!.map((p) => ({ x: p.y, y: 1 - p.x }))
    case 'star4':
      return star(4, 0.38)
    case 'star5':
      return star(5, 0.4)
    case 'star6':
      return star(6, 0.55)
    case 'lightning':
      return [
        { x: 0.38, y: 0 }, { x: 0.72, y: 0 }, { x: 0.56, y: 0.36 }, { x: 0.86, y: 0.36 },
        { x: 0.22, y: 1 }, { x: 0.4, y: 0.52 }, { x: 0.12, y: 0.52 }
      ]
    case 'callout-rect':
      return [
        { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0.72 }, { x: 0.42, y: 0.72 },
        { x: 0.18, y: 1 }, { x: 0.24, y: 0.72 }, { x: 0, y: 0.72 }
      ]
    default:
      return null
  }
}

function heart(): Point[] {
  const pts: Point[] = [{ x: 0.5, y: 0.26 }]
  bezier({ x: 0.5, y: 0.26 }, { x: 0.5, y: 0.02 }, { x: 0.02, y: -0.02 }, { x: 0.02, y: 0.32 }, 24, pts)
  bezier({ x: 0.02, y: 0.32 }, { x: 0.02, y: 0.6 }, { x: 0.35, y: 0.78 }, { x: 0.5, y: 1 }, 24, pts)
  bezier({ x: 0.5, y: 1 }, { x: 0.65, y: 0.78 }, { x: 0.98, y: 0.6 }, { x: 0.98, y: 0.32 }, 24, pts)
  bezier({ x: 0.98, y: 0.32 }, { x: 0.98, y: -0.02 }, { x: 0.5, y: 0.02 }, { x: 0.5, y: 0.26 }, 24, pts)
  return pts
}

function roundRect(r: Rect): Point[] {
  const rad = Math.min(Math.abs(r.w), Math.abs(r.h)) * 0.18
  const pts: Point[] = []
  const corner = (cx: number, cy: number, a0: number): void => {
    pts.push(...ellipsePts(cx, cy, rad, rad, a0, a0 + Math.PI / 2, 10))
  }
  // Clockwise corners in a normalised orientation.
  const nx0 = Math.min(r.x, r.x + r.w), nx1 = Math.max(r.x, r.x + r.w)
  const ny0 = Math.min(r.y, r.y + r.h), ny1 = Math.max(r.y, r.y + r.h)
  corner(nx1 - rad, ny0 + rad, -Math.PI / 2)
  corner(nx1 - rad, ny1 - rad, 0)
  corner(nx0 + rad, ny1 - rad, Math.PI / 2)
  corner(nx0 + rad, ny0 + rad, Math.PI)
  return pts
}

function cloud(r: Rect): Point[] {
  const cx = r.x + r.w / 2, cy = r.y + r.h * 0.42
  const rx = Math.abs(r.w) / 2, ry = Math.abs(r.h) * 0.42
  const bumps = 9
  const pts: Point[] = []
  for (let i = 0; i < bumps; i++) {
    const a0 = (i / bumps) * TAU, a1 = ((i + 1) / bumps) * TAU
    const p0 = { x: cx + Math.cos(a0) * rx, y: cy + Math.sin(a0) * ry }
    const p1 = { x: cx + Math.cos(a1) * rx, y: cy + Math.sin(a1) * ry }
    const mid = (a0 + a1) / 2
    const bulge = 1.32
    const c = { x: cx + Math.cos(mid) * rx * bulge, y: cy + Math.sin(mid) * ry * bulge }
    if (i === 0) pts.push(p0)
    bezier(p0, { x: (p0.x + c.x * 2) / 3, y: (p0.y + c.y * 2) / 3 }, { x: (p1.x + c.x * 2) / 3, y: (p1.y + c.y * 2) / 3 }, p1, 12, pts)
  }
  return pts
}

/** Builds geometry for a box-based shape. `rect` may have negative w/h. */
export function shapeGeometry(kind: ShapeKind, rect: Rect): ShapeGeometry {
  const map = (pts: Point[]): Point[] => pts.map((p) => ({ x: rect.x + p.x * rect.w, y: rect.y + p.y * rect.h }))
  switch (kind) {
    case 'ellipse':
      return { paths: [ellipsePts(rect.x + rect.w / 2, rect.y + rect.h / 2, rect.w / 2, rect.h / 2)], closed: true }
    case 'roundrect':
      return { paths: [roundRect(rect)], closed: true }
    case 'heart':
      return { paths: [map(heart())], closed: true }
    case 'callout-round': {
      const body = ellipsePts(rect.x + rect.w / 2, rect.y + rect.h * 0.4, rect.w / 2, rect.h * 0.4, Math.PI * 0.62, Math.PI * 0.62 + TAU * 0.94)
      body.push({ x: rect.x + rect.w * 0.18, y: rect.y + rect.h }, body[0])
      return { paths: [body], closed: true }
    }
    case 'callout-cloud': {
      const tail = (t: number, s: number): Point[] =>
        ellipsePts(rect.x + rect.w * (0.26 - t * 0.1), rect.y + rect.h * (0.86 + t * 0.1), Math.abs(rect.w) * s, Math.abs(rect.h) * s)
      return { paths: [cloud({ ...rect, h: rect.h * 0.85 }), tail(0, 0.05), tail(1, 0.03)], closed: true }
    }
    default: {
      const unit = unitOutline(kind)
      return { paths: [map(unit ?? unitOutline('rect')!)], closed: true }
    }
  }
}

/** Cubic curve through two endpoints with two control points (Paint's curve tool). */
export function curveGeometry(p0: Point, c1: Point, c2: Point, p1: Point): ShapeGeometry {
  const pts: Point[] = [p0]
  const len = Math.hypot(p1.x - p0.x, p1.y - p0.y) + Math.hypot(c1.x - p0.x, c1.y - p0.y) + Math.hypot(c2.x - p1.x, c2.y - p1.y)
  bezier(p0, c1, c2, p1, Math.max(16, Math.ceil(len / 3)), pts)
  return { paths: [pts], closed: false }
}

export function pathFromGeometry(g: ShapeGeometry): Path2D {
  const path = new Path2D()
  for (const pts of g.paths) {
    if (pts.length === 0) continue
    path.moveTo(pts[0].x, pts[0].y)
    for (let i = 1; i < pts.length; i++) path.lineTo(pts[i].x, pts[i].y)
    if (g.closed) path.closePath()
  }
  return path
}

/** Resamples a polyline to evenly spaced points (for brush-traced outlines). */
export function resample(pts: Point[], step: number, closed: boolean): Point[] {
  const src = closed && pts.length > 1 ? [...pts, pts[0]] : pts
  if (src.length < 2) return src
  const out: Point[] = [src[0]]
  let carry = 0
  for (let i = 1; i < src.length; i++) {
    const a = src[i - 1], b = src[i]
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    let t = step - carry
    while (t <= d) {
      out.push({ x: a.x + ((b.x - a.x) * t) / d, y: a.y + ((b.y - a.y) * t) / d })
      t += step
    }
    carry = d - (t - step)
  }
  out.push(src[src.length - 1])
  return out
}
