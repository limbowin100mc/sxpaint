// Easing curves for keyframe segments. The easing of a segment is stored on
// the keyframe it starts from, like Figma Motion's easing handle on the line
// between two keyframes.

export type EaseId = string

export type EaseGroup = 'Basic' | 'Back' | 'Spring' | 'Expressive'

interface EaseDef {
  id: EaseId
  label: string
  group: EaseGroup
  bezier?: [number, number, number, number]
  /** Damping ratio and angular frequency, in segment-normalized time. */
  spring?: { zeta: number; omega: number }
  /** A closed-form curve (elastic, bounce). */
  fn?: (t: number) => number
}

function bounceOut(t: number): number {
  const n = 7.5625, d = 2.75
  if (t < 1 / d) return n * t * t
  if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75
  if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375
  return n * (t -= 2.625 / d) * t + 0.984375
}

function elasticOut(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1
}

function elasticIn(t: number): number {
  return 1 - elasticOut(1 - t)
}

export const EASES: EaseDef[] = [
  { id: 'linear', label: 'Linear', group: 'Basic', bezier: [0, 0, 1, 1] },
  { id: 'ease-in', label: 'Ease in', group: 'Basic', bezier: [0.42, 0, 1, 1] },
  { id: 'ease-out', label: 'Ease out', group: 'Basic', bezier: [0, 0, 0.58, 1] },
  { id: 'ease-in-out', label: 'Ease in and out', group: 'Basic', bezier: [0.42, 0, 0.58, 1] },
  { id: 'hold', label: 'Hold', group: 'Basic' },
  { id: 'ease-in-back', label: 'Ease in back', group: 'Back', bezier: [0.36, 0, 0.66, -0.56] },
  { id: 'ease-out-back', label: 'Ease out back', group: 'Back', bezier: [0.34, 1.56, 0.64, 1] },
  { id: 'ease-in-out-back', label: 'Ease in and out back', group: 'Back', bezier: [0.68, -0.6, 0.32, 1.6] },
  { id: 'spring-gentle', label: 'Gentle', group: 'Spring', spring: { zeta: 0.72, omega: 9.5 } },
  { id: 'spring-quick', label: 'Quick', group: 'Spring', spring: { zeta: 0.9, omega: 9 } },
  { id: 'spring-bouncy', label: 'Bouncy', group: 'Spring', spring: { zeta: 0.32, omega: 20 } },
  { id: 'spring-slow', label: 'Slow', group: 'Spring', spring: { zeta: 1, omega: 7 } },
  { id: 'ease-in-expo', label: 'Expo in', group: 'Expressive', bezier: [0.7, 0, 0.84, 0] },
  { id: 'ease-out-expo', label: 'Expo out', group: 'Expressive', bezier: [0.16, 1, 0.3, 1] },
  { id: 'ease-in-out-expo', label: 'Expo in and out', group: 'Expressive', bezier: [0.87, 0, 0.13, 1] },
  { id: 'ease-out-quart', label: 'Quart out', group: 'Expressive', bezier: [0.25, 1, 0.5, 1] },
  { id: 'ease-in-out-circ', label: 'Circ in and out', group: 'Expressive', bezier: [0.85, 0, 0.15, 1] },
  { id: 'snap', label: 'Snap', group: 'Expressive', bezier: [0.9, 0, 0.1, 1] },
  { id: 'elastic-in', label: 'Elastic in', group: 'Expressive', fn: elasticIn },
  { id: 'elastic-out', label: 'Elastic out', group: 'Expressive', fn: elasticOut },
  { id: 'bounce-out', label: 'Bounce out', group: 'Expressive', fn: bounceOut },
  { id: 'bounce-in', label: 'Bounce in', group: 'Expressive', fn: (t) => 1 - bounceOut(1 - t) }
]

export const DEFAULT_EASE: EaseId = 'ease-in-out'

const byId = new Map(EASES.map((e) => [e.id, e]))

/** Custom curves are stored as "bezier(x1,y1,x2,y2)". */
export function parseBezier(id: EaseId): [number, number, number, number] | null {
  const preset = byId.get(id)
  if (preset) return preset.bezier ?? null
  const m = /^bezier\(([^)]+)\)$/.exec(id)
  if (!m) return null
  const n = m[1].split(',').map(Number)
  if (n.length !== 4 || n.some((v) => !Number.isFinite(v))) return null
  return [Math.min(1, Math.max(0, n[0])), n[1], Math.min(1, Math.max(0, n[2])), n[3]]
}

export function bezierId(b: [number, number, number, number]): EaseId {
  const r = b.map((v) => +v.toFixed(3))
  const same = EASES.find((e) => e.bezier && e.bezier.every((v, i) => Math.abs(v - r[i]) < 1e-3))
  return same ? same.id : `bezier(${r.join(',')})`
}

export function easeLabel(id: EaseId): string {
  const d = byId.get(id)
  if (d) return d.group === 'Spring' ? `Spring: ${d.label}` : d.label
  const b = parseBezier(id)
  return b ? `Custom (${b.map((v) => +v.toFixed(2)).join(', ')})` : 'Linear'
}

export function isEase(id: unknown): id is EaseId {
  return typeof id === 'string' && (byId.has(id) || parseBezier(id) !== null)
}

/** Cubic bezier timing function with x in [0, 1], as in CSS. */
function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by
  const sx = (s: number): number => ((ax * s + bx) * s + cx) * s
  const sy = (s: number): number => ((ay * s + by) * s + cy) * s
  const dx = (s: number): number => (3 * ax * s + 2 * bx) * s + cx
  return (x) => {
    if (x <= 0) return 0
    if (x >= 1) return 1
    let s = x
    for (let i = 0; i < 8; i++) {
      const err = sx(s) - x
      if (Math.abs(err) < 1e-6) return sy(s)
      const d = dx(s)
      if (Math.abs(d) < 1e-6) break
      s -= err / d
    }
    // Newton stalled: bisect.
    let lo = 0, hi = 1
    s = x
    for (let i = 0; i < 30; i++) {
      const v = sx(s)
      if (Math.abs(v - x) < 1e-6) break
      if (v < x) lo = s
      else hi = s
      s = (lo + hi) / 2
    }
    return sy(s)
  }
}

/** Damped spring that settles within the segment; corrected to end exactly at 1. */
function spring(zeta: number, omega: number): (t: number) => number {
  const raw = (t: number): number => {
    if (zeta >= 1) return 1 - Math.exp(-omega * t) * (1 + omega * t)
    const wd = omega * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * omega * t) * (Math.cos(wd * t) + ((zeta * omega) / wd) * Math.sin(wd * t))
  }
  const end = raw(1)
  return (t) => (t <= 0 ? 0 : t >= 1 ? 1 : raw(t) + (1 - end) * t)
}

const cache = new Map<EaseId, (t: number) => number>()

export function easeFn(id: EaseId): (t: number) => number {
  let fn = cache.get(id)
  if (fn) return fn
  const d = byId.get(id)
  if (id === 'hold') fn = (t) => (t >= 1 ? 1 : 0)
  else if (d?.fn) {
    const f = d.fn
    fn = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : f(t))
  } else if (d?.spring) fn = spring(d.spring.zeta, d.spring.omega)
  else {
    const b = parseBezier(id) ?? [0, 0, 1, 1]
    fn = cubicBezier(b[0], b[1], b[2], b[3])
  }
  cache.set(id, fn)
  return fn
}

/** SVG path of the curve in a w×h box (y up), for easing pickers. */
export function easePath(id: EaseId, w: number, h: number, pad = 0): string {
  const fn = easeFn(id)
  const lo = -0.6, hi = 1.6
  const pts: string[] = []
  const n = 48
  for (let i = 0; i <= n; i++) {
    const t = i / n
    let v = fn(t)
    if (id === 'hold' && i === n) v = 1
    const y = Math.max(lo, Math.min(hi, v))
    pts.push(`${(pad + t * (w - pad * 2)).toFixed(1)},${(h - pad - y * (h - pad * 2)).toFixed(1)}`)
  }
  if (id === 'hold') {
    return `M${pad},${h - pad} L${w - pad},${h - pad} L${w - pad},${pad}`
  }
  return `M${pts.join(' L')}`
}
