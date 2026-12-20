// Motion paths: a layer or a 3D object travels along an SVG path. Paths are
// measured once (sampled into a polyline with cumulative lengths) and cached
// by their path data, so sampling a pose is a binary search.

const SVG_NS = 'http://www.w3.org/2000/svg'

interface Measured {
  len: number
  xs: Float64Array
  ys: Float64Array
  cum: Float64Array
}

const cache = new Map<string, Measured | null>()
let host: SVGPathElement | null = null

function element(): SVGPathElement {
  if (host) return host
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', '0')
  svg.setAttribute('height', '0')
  svg.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none'
  host = document.createElementNS(SVG_NS, 'path')
  svg.appendChild(host)
  document.body.appendChild(svg)
  return host
}

function measure(d: string): Measured | null {
  if (cache.has(d)) return cache.get(d)!
  let out: Measured | null = null
  try {
    const el = element()
    el.setAttribute('d', d)
    const len = el.getTotalLength()
    if (Number.isFinite(len) && len > 0) {
      const n = Math.max(64, Math.min(4096, Math.ceil(len / 2)))
      const xs = new Float64Array(n + 1), ys = new Float64Array(n + 1), cum = new Float64Array(n + 1)
      for (let i = 0; i <= n; i++) {
        const p = el.getPointAtLength((i / n) * len)
        xs[i] = p.x
        ys[i] = p.y
        if (i > 0) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1])
      }
      out = { len: cum[n] || len, xs, ys, cum }
    }
  } catch {
    out = null
  }
  if (cache.size > 64) cache.delete(cache.keys().next().value as string)
  cache.set(d, out)
  return out
}

/** True when the path data draws something with length. */
export function isValidPath(d: string): boolean {
  return !!measure(d)
}

export function pathLength(d: string): number {
  return measure(d)?.len ?? 0
}

/** Point and heading (degrees, clockwise from +x) at fraction `u` of the path's length. */
export function pointOnPath(d: string, u: number): { x: number; y: number; angle: number } | null {
  const m = measure(d)
  if (!m) return null
  const target = Math.min(1, Math.max(0, u)) * m.len
  const { cum, xs, ys } = m
  let lo = 0, hi = cum.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (cum[mid] <= target) lo = mid
    else hi = mid
  }
  const span = cum[hi] - cum[lo]
  const k = span > 1e-9 ? (target - cum[lo]) / span : 0
  const x = xs[lo] + (xs[hi] - xs[lo]) * k
  const y = ys[lo] + (ys[hi] - ys[lo]) * k
  // Heading from a short chord around the point, so it is smooth.
  const a = Math.max(0, lo - 2), b = Math.min(cum.length - 1, hi + 2)
  const angle = (Math.atan2(ys[b] - ys[a], xs[b] - xs[a]) * 180) / Math.PI
  return { x, y, angle }
}

/** First point of the path. */
export function pathStart(d: string): { x: number; y: number } | null {
  const p = pointOnPath(d, 0)
  return p && { x: p.x, y: p.y }
}

/**
 * A smooth path through the given points (Catmull-Rom turned into cubic
 * Béziers), for paths drawn by clicking.
 */
export function smoothPathData(points: { x: number; y: number }[], closed = false): string {
  const n = points.length
  if (n === 0) return ''
  const r = (v: number): string => String(Math.round(v * 10) / 10)
  if (n === 1) return `M${r(points[0].x)} ${r(points[0].y)}`
  if (n === 2) return `M${r(points[0].x)} ${r(points[0].y)} L${r(points[1].x)} ${r(points[1].y)}`
  const get = (i: number): { x: number; y: number } => (closed ? points[(i + n) % n] : points[Math.max(0, Math.min(n - 1, i))])
  let d = `M${r(points[0].x)} ${r(points[0].y)}`
  const segs = closed ? n : n - 1
  for (let i = 0; i < segs; i++) {
    const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2)
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 }
    const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 }
    d += ` C${r(c1.x)} ${r(c1.y)} ${r(c2.x)} ${r(c2.y)} ${r(p2.x)} ${r(p2.y)}`
  }
  return closed ? `${d} Z` : d
}
