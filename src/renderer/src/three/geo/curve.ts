// Curves for geometry graphs: lines through points, straight, smooth or
// Bézier, and what is made from them — evenly spaced points, trimmed and
// rounded lines, filled outlines, and profiles carried along a line.

import { Matrix4, Quaternion, ShapeUtils, Vector2, Vector3 } from 'three'
import {
  castData, curveOfPoint, curveStartsOf, gather, guard, joinMeshes, meshOf, uvOf, WIDTH, withAttr,
  type Attr, type Attrs, type GeoCurves, type GeoMesh, type GeoPoints
} from './data'

const TAU = Math.PI * 2

export function curveOf(points: ArrayLike<number>, closed = false, attrs: Attrs = new Map()): GeoCurves {
  return { pos: Float32Array.from(points), counts: Uint32Array.of(points.length / 3), closed: Uint8Array.of(closed ? 1 : 0), attrs }
}

/** A value per curve, for the built-in ones. */
export const perCurve = (c: GeoCurves, name: string, v: number): GeoCurves =>
  withAttr(c, name, { domain: 'curve', kind: 'float', data: new Float32Array(c.counts.length).fill(v) })

// ── From control points to a line ──────────────────────────────────────────

/** Where new points lie: between two old ones. */
interface Blend { a: number[]; b: number[]; t: number[] }

function blendAttrs(c: GeoCurves, s: Blend, curveFrom: ArrayLike<number>, skip: string[] = []): Attrs {
  const out: Attrs = new Map()
  for (const [name, a] of c.attrs) {
    if (skip.includes(name)) continue
    if (a.domain === 'curve') {
      out.set(name, gather(name, a, curveFrom))
      continue
    }
    const w = WIDTH[a.kind], d = a.data, data = new Float32Array(s.a.length * w)
    for (let i = 0; i < s.a.length; i++) {
      const p = s.a[i] * w, q = s.b[i] * w, t = s.t[i]
      if (a.kind === 'bool' || a.kind === 'int') for (let k = 0; k < w; k++) data[i * w + k] = t < 0.5 ? d[p + k] : d[q + k]
      else {
        // Turns go the short way round.
        const flip = a.kind === 'rotation' && d[p] * d[q] + d[p + 1] * d[q + 1] + d[p + 2] * d[q + 2] + d[p + 3] * d[q + 3] < 0 ? -1 : 1
        let l = 0
        for (let k = 0; k < w; k++) {
          const v = d[p + k] * (1 - t) + d[q + k] * t * flip
          data[i * w + k] = v
          l += v * v
        }
        if (a.kind === 'rotation' && l > 0) for (let k = 0; k < w; k++) data[i * w + k] /= Math.sqrt(l)
      }
    }
    out.set(name, { ...a, data })
  }
  return out
}

/** Handles that make a curve run smoothly through its points: a third of the way to each neighbour. */
export function autoHandles(c: GeoCurves): { in: Float32Array; out: Float32Array } {
  const starts = curveStartsOf(c), P = c.pos, hin = new Float32Array(P.length), hout = new Float32Array(P.length)
  const t = new Vector3(), a = new Vector3(), b = new Vector3()
  for (let i = 0; i < c.counts.length; i++) {
    const s = starts[i], n = c.counts[i]
    for (let k = 0; k < n; k++) {
      const p = s + k, prev = k ? p - 1 : c.closed[i] ? s + n - 1 : -1, next = k + 1 < n ? p + 1 : c.closed[i] ? s : -1
      if (prev < 0 && next < 0) continue
      const at = (q: number, v: Vector3): Vector3 => v.set(P[q * 3] - P[p * 3], P[q * 3 + 1] - P[p * 3 + 1], P[q * 3 + 2] - P[p * 3 + 2])
      const la = prev < 0 ? 0 : at(prev, a).length(), lb = next < 0 ? 0 : at(next, b).length()
      if (prev < 0 || next < 0) {
        // An end reaches straight for its neighbour.
        if (prev < 0) b.multiplyScalar(1 / 3).toArray(hout, p * 3)
        else a.multiplyScalar(1 / 3).toArray(hin, p * 3)
        continue
      }
      t.copy(b).divideScalar(lb || 1).addScaledVector(a, -1 / (la || 1))
      if (t.lengthSq() < 1e-12) continue
      t.normalize()
      t.clone().multiplyScalar(lb / 3).toArray(hout, p * 3)
      t.multiplyScalar(-la / 3).toArray(hin, p * 3)
    }
  }
  return { in: hin, out: hout }
}

const made = new WeakMap<GeoCurves, GeoCurves>()
/** The line a curve draws: smooth and Bézier ones as many short straight pieces. */
export function lineOf(c: GeoCurves): GeoCurves {
  const type = c.attrs.get('type')
  if (!type || !type.data.some((t) => t > 0)) return c
  let out = made.get(c)
  if (out) return out
  const starts = curveStartsOf(c), res = c.attrs.get('resolution')?.data, auto = autoHandles(c), hi = c.attrs.get('in')?.data, ho = c.attrs.get('out')?.data, P = c.pos
  const s: Blend = { a: [], b: [], t: [] }, pos: number[] = [], counts: number[] = []
  for (let i = 0; i < c.counts.length; i++) {
    const n = c.counts[i], ty = type.data[i], spans = c.closed[i] ? n : n - 1, r = ty > 0 ? Math.max(1, Math.min(256, Math.round(res?.[i] ?? 12))) : 1, from = s.a.length
    const oh = ty === 2 && ho ? ho : auto.out, ih = ty === 2 && hi ? hi : auto.in
    guard(spans * r, 'points')
    for (let k = 0; k < spans; k++) {
      const p = starts[i] + k, q = starts[i] + ((k + 1) % n)
      for (let j = 0; j < r; j++) {
        const t = j / r, u = 1 - t, w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t
        s.a.push(p)
        s.b.push(q)
        s.t.push(t)
        for (let d = 0; d < 3; d++) {
          const x = P[p * 3 + d], y = P[q * 3 + d]
          pos.push(ty > 0 ? w0 * x + w1 * (x + oh[p * 3 + d]) + w2 * (y + ih[q * 3 + d]) + w3 * y : x)
        }
      }
    }
    if (!c.closed[i] && n) {
      const p = starts[i] + n - 1
      s.a.push(p)
      s.b.push(p)
      s.t.push(0)
      pos.push(P[p * 3], P[p * 3 + 1], P[p * 3 + 2])
    }
    counts.push(s.a.length - from)
  }
  out = { pos: Float32Array.from(pos), counts: Uint32Array.from(counts), closed: c.closed, attrs: blendAttrs(c, s, Uint32Array.from(counts, (_, i) => i), ['type', 'resolution', 'in', 'out']) }
  made.set(c, out)
  return out
}

interface Lengths { at: Float32Array; total: Float32Array }
const lengths = new WeakMap<GeoCurves, Lengths>()
/** How far along its line each point is, and how long each line is all round. */
export function lengthsOf(line: GeoCurves): Lengths {
  let l = lengths.get(line)
  if (l) return l
  const starts = curveStartsOf(line), P = line.pos, at = new Float32Array(P.length / 3), total = new Float32Array(line.counts.length)
  const d = (a: number, b: number): number => Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2])
  for (let i = 0; i < line.counts.length; i++) {
    let s = 0
    for (let p = starts[i]; p < starts[i + 1]; p++) {
      if (p > starts[i]) s += d(p, p - 1)
      at[p] = s
    }
    if (line.closed[i] && line.counts[i] > 1) s += d(starts[i], starts[i + 1] - 1)
    total[i] = s
  }
  lengths.set(line, (l = { at, total }))
  return l
}

/** The two points a distance along line `i` falls between. */
function spotAt(line: GeoCurves, l: Lengths, i: number, dist: number): [number, number, number] {
  const starts = curveStartsOf(line), s = starts[i], e = starts[i + 1]
  if (e - s < 2) return [s, s, 0]
  dist = Math.max(0, Math.min(l.total[i], dist))
  let lo = s, hi = e - 1
  if (dist >= l.at[hi]) {
    if (!line.closed[i]) return [hi - 1, hi, 1]
    const gap = l.total[i] - l.at[hi]
    return [hi, s, gap > 0 ? (dist - l.at[hi]) / gap : 0]
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (l.at[mid] <= dist) lo = mid
    else hi = mid
  }
  const gap = l.at[hi] - l.at[lo]
  return [lo, hi, gap > 0 ? (dist - l.at[lo]) / gap : 0]
}

function build(line: GeoCurves, s: Blend, counts: number[], closed: number[], from: number[]): GeoCurves {
  const pos = new Float32Array(s.a.length * 3), P = line.pos
  for (let i = 0; i < s.a.length; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = P[s.a[i] * 3 + k] * (1 - s.t[i]) + P[s.b[i] * 3 + k] * s.t[i]
  return { pos, counts: Uint32Array.from(counts), closed: Uint8Array.from(closed), attrs: blendAttrs(line, s, from) }
}

/** The same lines with evenly spaced points: so many per curve, or one every so often. */
export function resample(c: GeoCurves, mode: 'count' | 'length' | 'keep', value: (i: number) => number): GeoCurves {
  const line = lineOf(c)
  if (mode === 'keep') return line
  const l = lengthsOf(line), s: Blend = { a: [], b: [], t: [] }, counts: number[] = []
  for (let i = 0; i < line.counts.length; i++) {
    const shut = line.closed[i] === 1
    let n = mode === 'count' ? Math.round(value(i)) : Math.max(1, Math.round(l.total[i] / Math.max(1e-3, value(i)))) + (shut ? 0 : 1)
    n = guard(Math.max(1, n), 'points')
    for (let k = 0; k < n; k++) {
      const [a, b, t] = spotAt(line, l, i, n < 2 ? 0 : (k / (shut ? n : n - 1)) * l.total[i])
      s.a.push(a)
      s.b.push(b)
      s.t.push(t)
    }
    guard(s.a.length, 'points')
    counts.push(n)
  }
  return build(line, s, counts, [...line.closed], counts.map((_, i) => i))
}

/** The part of each line between two places, given as shares of its length or as distances. */
export function trimmed(c: GeoCurves, mode: 'factor' | 'length', from: (i: number) => number, to: (i: number) => number): GeoCurves {
  const line = lineOf(c), l = lengthsOf(line), starts = curveStartsOf(line), s: Blend = { a: [], b: [], t: [] }, counts: number[] = [], closed: number[] = [], own: number[] = []
  for (let i = 0; i < line.counts.length; i++) {
    const L = l.total[i], k = mode === 'factor' ? L : 1, a = Math.max(0, Math.min(L, from(i) * k)), b = Math.max(0, Math.min(L, to(i) * k)), n0 = s.a.length
    if (b <= a) continue
    const whole = a <= 0 && b >= L
    const put = ([p, q, t]: [number, number, number]): void => {
      s.a.push(p)
      s.b.push(q)
      s.t.push(t)
    }
    if (whole) for (let p = starts[i]; p < starts[i + 1]; p++) put([p, p, 0])
    else {
      put(spotAt(line, l, i, a))
      for (let p = starts[i]; p < starts[i + 1]; p++) if (l.at[p] > a + L * 1e-6 && l.at[p] < b - L * 1e-6) put([p, p, 0])
      put(spotAt(line, l, i, b))
    }
    counts.push(s.a.length - n0)
    closed.push(whole ? line.closed[i] : 0)
    own.push(i)
  }
  return build(line, s, counts, closed, own)
}

/** Corners rounded with arcs. A corner whose arc wouldn't fit takes the largest that does. */
export function filleted(c: GeoCurves, radius: (p: number) => number, steps: number): GeoCurves {
  const line = lineOf(c), starts = curveStartsOf(line), P = line.pos, pos: number[] = [], from: number[] = [], counts: number[] = []
  steps = Math.max(1, Math.min(64, Math.round(steps)))
  const v = new Vector3(), a = new Vector3(), b = new Vector3(), mid = new Vector3(), o = new Vector3(), x = new Vector3(), y = new Vector3()
  for (let i = 0; i < line.counts.length; i++) {
    const s = starts[i], n = line.counts[i], n0 = from.length, shut = line.closed[i] === 1
    for (let k = 0; k < n; k++) {
      const p = s + k, r = radius(p)
      v.fromArray(P, p * 3)
      if ((!shut && (k === 0 || k === n - 1)) || n < 3 || !(r > 0)) {
        pos.push(v.x, v.y, v.z)
        from.push(p)
        continue
      }
      const prev = s + ((k + n - 1) % n), next = s + ((k + 1) % n)
      a.fromArray(P, prev * 3).sub(v)
      b.fromArray(P, next * 3).sub(v)
      // Each corner may use half of the piece it shares, all of it next to an end.
      const half = (len: number, other: number): number => len * (!shut && (other === s || other === s + n - 1) ? 1 : 0.5)
      const ra = half(a.length(), prev), rb = half(b.length(), next)
      a.normalize()
      b.normalize()
      const angle = Math.acos(Math.max(-1, Math.min(1, a.dot(b))))
      if (angle > Math.PI - 1e-3 || angle < 1e-3) {
        pos.push(v.x, v.y, v.z)
        from.push(p)
        continue
      }
      const back = Math.min(r / Math.tan(angle / 2), ra, rb), rr = back * Math.tan(angle / 2)
      mid.copy(a).add(b).normalize()
      o.copy(v).addScaledVector(mid, Math.hypot(back, rr))
      x.copy(v).addScaledVector(a, back).sub(o)
      y.copy(v).addScaledVector(b, back).sub(o)
      const turn = Math.PI - angle
      for (let j = 0; j <= steps; j++) {
        const t = j / steps, w0 = Math.sin((1 - t) * turn) / Math.sin(turn), w1 = Math.sin(t * turn) / Math.sin(turn)
        pos.push(o.x + x.x * w0 + y.x * w1, o.y + x.y * w0 + y.y * w1, o.z + x.z * w0 + y.z * w1)
        from.push(p)
      }
    }
    counts.push(from.length - n0)
  }
  const attrs: Attrs = new Map()
  for (const [name, at] of line.attrs) attrs.set(name, at.domain === 'curve' ? at : gather(name, at, from))
  return { pos: Float32Array.from(pos), counts: Uint32Array.from(counts), closed: line.closed, attrs }
}

/** More points on every piece, without changing where the line runs. */
export function cutFiner(c: GeoCurves, cuts: number): GeoCurves {
  const line = lineOf(c), starts = curveStartsOf(line), s: Blend = { a: [], b: [], t: [] }, counts: number[] = [], k = Math.max(1, Math.round(cuts) + 1)
  guard((line.pos.length / 3) * k, 'points')
  for (let i = 0; i < line.counts.length; i++) {
    const n = line.counts[i], n0 = s.a.length
    for (let p = 0; p < n; p++) {
      const last = p === n - 1 && !line.closed[i]
      for (let j = 0; j < (last ? 1 : k); j++) {
        s.a.push(starts[i] + p)
        s.b.push(last ? starts[i] + p : starts[i] + ((p + 1) % n))
        s.t.push(j / k)
      }
    }
    counts.push(s.a.length - n0)
  }
  return build(line, s, counts, [...line.closed], counts.map((_, i) => i))
}

export function reversed(c: GeoCurves, pick: Uint8Array | null): GeoCurves {
  const starts = curveStartsOf(c), from = new Uint32Array(c.pos.length / 3)
  for (let i = 0; i < c.counts.length; i++) for (let k = 0; k < c.counts[i]; k++) from[starts[i] + k] = !pick || pick[i] ? starts[i + 1] - 1 - k : starts[i] + k
  const attrs: Attrs = new Map()
  for (const [name, a] of c.attrs) attrs.set(name, a.domain === 'curve' ? a : gather(name, a, from))
  // What led in now leads out.
  const hi = attrs.get('in'), ho = attrs.get('out')
  if (hi && ho) {
    const a = hi.data.slice(), b = ho.data.slice(), of = curveOfPoint(c)
    for (let p = 0; p < from.length; p++) if (!pick || pick[of[p]]) for (let k = 0; k < 3; k++) [a[p * 3 + k], b[p * 3 + k]] = [b[p * 3 + k], a[p * 3 + k]]
    attrs.set('in', { ...hi, data: a })
    attrs.set('out', { ...ho, data: b })
  }
  const pos = new Float32Array(c.pos.length)
  from.forEach((p, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = c.pos[p * 3 + k] })
  return { ...c, pos, attrs }
}

// ── Which way a line runs and which way is up on it ────────────────────────

export interface Frames { tangent: Float32Array; normal: Float32Array; /** How much a mitred corner is stretched, and along what. */ miter: Float32Array; across: Float32Array }
const frames = new WeakMap<GeoCurves, Frames>()

/**
 * Along each line: its direction, and an up that turns as little as it can
 * (or stays as upright as it can, where the curve says `upright`).
 */
export function framesOf(line: GeoCurves): Frames {
  let out = frames.get(line)
  if (out) return out
  const n = line.pos.length / 3, starts = curveStartsOf(line), P = line.pos, up = line.attrs.get('upright')?.data, tilt = line.attrs.get('tilt')?.data
  const tangent = new Float32Array(n * 3), normal = new Float32Array(n * 3), miter = new Float32Array(n).fill(1), across = new Float32Array(n * 3)
  const a = new Vector3(), b = new Vector3(), t = new Vector3(), nn = new Vector3(), q = new Quaternion(), was = new Vector3()
  const perp = (dir: Vector3): Vector3 => {
    const v = Math.abs(dir.y) > 0.999 ? new Vector3(0, 0, -1) : new Vector3(0, 1, 0)
    return v.addScaledVector(dir, -v.dot(dir)).normalize()
  }
  for (let i = 0; i < line.counts.length; i++) {
    const s = starts[i], m = line.counts[i], shut = line.closed[i] === 1
    for (let k = 0; k < m; k++) {
      const p = s + k, prev = k ? p - 1 : shut ? s + m - 1 : p, next = k + 1 < m ? p + 1 : shut ? s : p
      a.set(P[p * 3] - P[prev * 3], P[p * 3 + 1] - P[prev * 3 + 1], P[p * 3 + 2] - P[prev * 3 + 2]).normalize()
      b.set(P[next * 3] - P[p * 3], P[next * 3 + 1] - P[p * 3 + 1], P[next * 3 + 2] - P[p * 3 + 2]).normalize()
      t.copy(a).add(b)
      if (t.lengthSq() < 1e-10) t.copy(b.lengthSq() ? b : a)
      if (!t.lengthSq()) t.set(1, 0, 0)
      t.normalize()
      t.toArray(tangent, p * 3)
      if (a.lengthSq() && b.lengthSq()) {
        const cos = Math.sqrt(Math.max(0, (1 + a.dot(b)) / 2))
        miter[p] = 1 / Math.max(0.25, cos)
        b.sub(a)
        if (b.lengthSq() > 1e-12) b.normalize().toArray(across, p * 3)
      }
    }
    if (!m) continue
    t.fromArray(tangent, s * 3)
    nn.copy(perp(t))
    for (let k = 0; k < m; k++) {
      const p = s + k
      was.copy(t)
      t.fromArray(tangent, p * 3)
      if (up?.[i]) {
        const u = perp(t)
        // Straight up or down has no upright: keep the last one.
        nn.copy(Math.abs(t.y) > 0.999 && k ? nn.addScaledVector(t, -nn.dot(t)).normalize() : u)
      } else if (k) nn.applyQuaternion(q.setFromUnitVectors(was, t)).addScaledVector(t, -nn.dot(t)).normalize()
      nn.toArray(normal, p * 3)
    }
    if (shut && !up?.[i] && m > 2) {
      // Round a ring the up comes back turned: share the difference out.
      was.copy(t)
      t.fromArray(tangent, s * 3)
      nn.applyQuaternion(q.setFromUnitVectors(was, t))
      const first = new Vector3().fromArray(normal, s * 3)
      const off = Math.atan2(new Vector3().crossVectors(nn, first).dot(t), nn.dot(first)), l = lengthsOf(line)
      for (let k = 1; k < m; k++) {
        const p = s + k
        nn.fromArray(normal, p * 3).applyAxisAngle(t.fromArray(tangent, p * 3), off * (l.at[p] / (l.total[i] || 1))).toArray(normal, p * 3)
      }
    }
    if (tilt) for (let p = s; p < s + m; p++) nn.fromArray(normal, p * 3).applyAxisAngle(t.fromArray(tangent, p * 3), (tilt[p] * Math.PI) / 180).toArray(normal, p * 3)
  }
  frames.set(line, (out = { tangent, normal, miter, across }))
  return out
}

/** Turns that lay x along the line and y along its up. */
export function frameTurns(line: GeoCurves): Float32Array {
  const f = framesOf(line), n = line.pos.length / 3, out = new Float32Array(n * 4), m = new Matrix4(), x = new Vector3(), y = new Vector3(), z = new Vector3(), q = new Quaternion()
  for (let i = 0; i < n; i++) {
    x.fromArray(f.tangent, i * 3)
    y.fromArray(f.normal, i * 3)
    z.crossVectors(x, y)
    q.setFromRotationMatrix(m.makeBasis(x, y, z)).toArray(out, i * 4)
  }
  return out
}

// ── Profiles along lines ───────────────────────────────────────────────────

/** A curve's points as a flat outline: lying on the ground, or standing as drawn on the canvas. */
function flat(P: Float32Array, s: number, n: number): { x: number; y: number }[] {
  let dz = 0, dy = 0
  for (let k = 1; k < n; k++) {
    dz = Math.max(dz, Math.abs(P[(s + k) * 3 + 2] - P[s * 3 + 2]))
    dy = Math.max(dy, Math.abs(P[(s + k) * 3 + 1] - P[s * 3 + 1]))
  }
  return Array.from({ length: n }, (_, k) => ({ x: P[(s + k) * 3], y: dz > dy ? -P[(s + k) * 3 + 2] : P[(s + k) * 3 + 1] }))
}

export function roundProfile(r: number, sides: number): GeoCurves {
  const n = Math.max(3, Math.round(sides))
  return curveOf(Array.from({ length: n }, (_, i) => [Math.cos((i / n) * TAU) * r, Math.sin((i / n) * TAU) * r, 0]).flat(), true)
}

/** Carries every profile along every line. Marks the end caps. */
export function sweep(c: GeoCurves, profiles: GeoCurves, caps: boolean, scale: (p: number) => number): { mesh: GeoMesh | undefined; caps: Uint8Array } {
  const line = lineOf(c), prof = lineOf(profiles), f = framesOf(line), L = lengthsOf(line), PL = lengthsOf(prof), starts = curveStartsOf(line), ps = curveStartsOf(prof)
  const rad = line.attrs.get('radius')?.data
  let total = 0
  for (let i = 0; i < line.counts.length; i++) for (let j = 0; j < prof.counts.length; j++) total += line.counts[i] * prof.counts[j]
  guard(total, 'faces')
  const pos = new Float32Array(total * 3), railFrom = new Uint32Array(total), profFrom = new Uint32Array(total)
  const counts: number[] = [], verts: number[] = [], uv: number[] = [], curveFrom: number[] = [], isCap: number[] = [], smooth: number[] = []
  const t = new Vector3(), n = new Vector3(), r = new Vector3(), d = new Vector3(), x = new Vector3()
  let base = 0
  for (let j = 0; j < prof.counts.length; j++) {
    const m = prof.counts[j], s = ps[j], shut = prof.closed[j] === 1 && m > 2
    if (!m) continue
    let ring = flat(prof.pos, s, m), order = Array.from({ length: m }, (_, k) => s + k)
    // Seen from behind, outlines run anticlockwise, so faces look outward.
    if (shut && ring.reduce((a, p, k) => a + p.x * ring[(k + 1) % m].y - ring[(k + 1) % m].x * p.y, 0) < 0) {
      ring = ring.reverse()
      order = order.reverse()
    }
    let sharp = 0
    for (let k = 0; k < m; k++) {
      if (!shut && (k === 0 || k === m - 1)) continue
      const a = ring[(k + m - 1) % m], b = ring[k], e = ring[(k + 1) % m]
      sharp = Math.max(sharp, Math.abs(Math.atan2((b.x - a.x) * (e.y - b.y) - (b.y - a.y) * (e.x - b.x), (b.x - a.x) * (e.x - b.x) + (b.y - a.y) * (e.y - b.y))))
    }
    // A round profile shades round however few sides it has; one with real corners keeps them.
    const shade = m >= 6 && sharp < 1.06 ? 62 : 30
    const roundness = PL.total[j] || 1, along = (k: number): number => (order[0] === s ? PL.at[s + k] : roundness - PL.at[order[k]]) / roundness
    for (let i = 0; i < line.counts.length; i++) {
      const len = line.counts[i], rs = starts[i], ringShut = line.closed[i] === 1 && len > 2
      if (len < 2) continue
      for (let k = 0; k < len; k++) {
        const p = rs + k, by = (rad?.[p] ?? 1) * scale(p)
        t.fromArray(f.tangent, p * 3)
        n.fromArray(f.normal, p * 3)
        r.crossVectors(t, n)
        x.fromArray(f.across, p * 3)
        for (let q = 0; q < m; q++) {
          d.copy(r).multiplyScalar(ring[q].x * by).addScaledVector(n, ring[q].y * by)
          if (f.miter[p] > 1.0001) d.addScaledVector(x, d.dot(x) * (f.miter[p] - 1))
          const v = base + k * m + q
          pos[v * 3] = line.pos[p * 3] + d.x
          pos[v * 3 + 1] = line.pos[p * 3 + 1] + d.y
          pos[v * 3 + 2] = line.pos[p * 3 + 2] + d.z
          railFrom[v] = p
          profFrom[v] = order[q]
        }
      }
      if (m < 2) {
        base += len * m
        continue
      }
      const rows = ringShut ? len : len - 1, cols = shut ? m : m - 1
      for (let k = 0; k < rows; k++) {
        const k1 = (k + 1) % len, v0 = L.at[rs + k] / roundness, v1 = (k1 ? L.at[rs + k1] : L.total[i]) / roundness
        for (let q = 0; q < cols; q++) {
          const q1 = (q + 1) % m, u0 = along(q), u1 = q1 ? along(q1) : 1
          verts.push(base + k * m + q, base + k1 * m + q, base + k1 * m + q1, base + k * m + q1)
          uv.push(u0, v0, u0, v1, u1, v1, u1, v0)
          counts.push(4)
          curveFrom.push(i)
          isCap.push(0)
          smooth.push(shade)
        }
      }
      if (caps && shut && !ringShut) for (const end of [0, 1]) {
        const o = base + (end ? (len - 1) * m : 0)
        for (let q = 0; q < m; q++) {
          const z = end ? m - 1 - q : q
          verts.push(o + z)
          uv.push(ring[z].x / roundness + 0.5, ring[z].y / roundness + 0.5)
        }
        counts.push(m)
        curveFrom.push(i)
        isCap.push(1)
        smooth.push(30)
      }
      base += len * m
    }
  }
  if (!base) return { mesh: undefined, caps: new Uint8Array(0) }
  const attrs: Attrs = new Map()
  const own = railFrom.subarray(0, base), of = profFrom.subarray(0, base)
  for (const [name, a] of line.attrs) {
    if (['radius', 'tilt', 'upright', 'type', 'resolution'].includes(name)) continue
    attrs.set(name, a.domain === 'curve' ? { ...gather(name, a, curveFrom), domain: 'face' } : gather(name, a, own))
  }
  for (const [name, a] of prof.attrs) if (a.domain === 'point' && !attrs.has(name) && !['radius', 'tilt'].includes(name)) attrs.set(name, gather(name, a, of))
  attrs.set('uv', { domain: 'corner', kind: 'vector', data: uvOf(uv) })
  if (!attrs.has('smooth')) attrs.set('smooth', { domain: 'face', kind: 'float', data: Float32Array.from(smooth) })
  return { mesh: { pos: pos.slice(0, base * 3), counts: Uint32Array.from(counts), verts: Uint32Array.from(verts), attrs }, caps: Uint8Array.from(isCap) }
}

// ── Filling ────────────────────────────────────────────────────────────────

/** Faces inside closed curves; a curve inside another cuts a hole in it. */
export function filled(c: GeoCurves, single: boolean): GeoMesh | undefined {
  const line = lineOf(c), starts = curveStartsOf(line), P = line.pos
  // The plane they lie in, facing up or toward the viewer.
  const n = new Vector3(), a = new Vector3(), b = new Vector3()
  let most = 0
  for (let i = 0; i < line.counts.length; i++) {
    const s = starts[i], m = line.counts[i], one = new Vector3()
    for (let k = 1; k + 1 < m; k++) {
      a.set(P[(s + k) * 3] - P[s * 3], P[(s + k) * 3 + 1] - P[s * 3 + 1], P[(s + k) * 3 + 2] - P[s * 3 + 2])
      b.set(P[(s + k + 1) * 3] - P[s * 3], P[(s + k + 1) * 3 + 1] - P[s * 3 + 1], P[(s + k + 1) * 3 + 2] - P[s * 3 + 2])
      one.add(a.cross(b))
    }
    if (one.length() > most) {
      most = one.length()
      n.copy(one)
    }
  }
  if (most < 1e-9) return undefined
  n.normalize()
  const big = Math.abs(n.y) >= Math.abs(n.z) - 1e-6 && Math.abs(n.y) >= Math.abs(n.x) - 1e-6 ? n.y : Math.abs(n.z) >= Math.abs(n.x) - 1e-6 ? n.z : n.x
  if (big < 0) n.negate()
  const u = Math.abs(n.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 0, -1)
  u.addScaledVector(n, -u.dot(n)).normalize()
  const v = new Vector3().crossVectors(n, u)
  const rings = Array.from(line.counts, (m, i) => {
    const pts = Array.from({ length: m }, (_, k) => {
      a.fromArray(P, (starts[i] + k) * 3)
      return new Vector2(a.dot(u), a.dot(v))
    })
    const area = pts.reduce((s, p, k) => s + p.x * pts[(k + 1) % m].y - pts[(k + 1) % m].x * p.y, 0) / 2
    const ids = Array.from({ length: m }, (_, k) => starts[i] + k)
    return area < 0 ? { pts: pts.reverse(), ids: ids.reverse(), area: -area, i } : { pts, ids, area, i }
  }).filter((r) => r.pts.length > 2 && r.area > 1e-9).sort((x, y) => y.area - x.area)
  const inside = (p: Vector2, r: Vector2[]): boolean => {
    let on = false
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) if (r[i].y > p.y !== r[j].y > p.y && p.x < ((r[j].x - r[i].x) * (p.y - r[i].y)) / (r[j].y - r[i].y) + r[i].x) on = !on
    return on
  }
  const owner = rings.map((r, i) => {
    let depth = 0, last = -1
    for (let j = 0; j < i; j++) if (inside(r.pts[0], rings[j].pts)) {
      depth++
      last = j
    }
    return { depth, last }
  })
  const faces: number[][] = [], curveFrom: number[] = []
  rings.forEach((r, i) => {
    if (owner[i].depth % 2) return
    const holes = rings.filter((_, j) => owner[j].last === i && owner[j].depth === owner[i].depth + 1)
    if (!holes.length && single) {
      faces.push(r.ids)
      curveFrom.push(r.i)
      return
    }
    const ids = [...r.ids, ...holes.flatMap((h) => h.ids)]
    for (const t of ShapeUtils.triangulateShape(r.pts.slice(), holes.map((h) => h.pts.slice()))) {
      const [p, q, s] = t.map((k) => ids[k])
      a.fromArray(P, q * 3).sub(b.fromArray(P, p * 3))
      const e = new Vector3().fromArray(P, s * 3).sub(b)
      faces.push(a.cross(e).dot(n) < 0 ? [p, s, q] : [p, q, s])
      curveFrom.push(r.i)
    }
  })
  if (!faces.length) return undefined
  const lo = new Vector2(Infinity, Infinity), hi = new Vector2(-Infinity, -Infinity)
  for (const r of rings) for (const p of r.pts) {
    lo.min(p)
    hi.max(p)
  }
  const size = Math.max(hi.x - lo.x, hi.y - lo.y) || 1
  const mesh = meshOf(P, faces, faces.flatMap((f) => f.flatMap((k) => {
    a.fromArray(P, k * 3)
    return [(a.dot(u) - lo.x) / size, (a.dot(v) - lo.y) / size]
  })))
  for (const [name, at] of line.attrs) {
    if (['radius', 'tilt', 'upright'].includes(name)) continue
    mesh.attrs.set(name, at.domain === 'point' ? at : { ...gather(name, at, curveFrom), domain: 'face' })
  }
  return mesh
}

// ── Points and values along a line ─────────────────────────────────────────

export function pointsOf(line: GeoCurves): GeoPoints {
  const attrs: Attrs = new Map(), of = curveOfPoint(line)
  for (const [name, a] of line.attrs) attrs.set(name, a.domain === 'point' ? a : { ...gather(name, a, of), domain: 'point' })
  return { pos: line.pos, attrs }
}

/** Where a place along a line is, its direction and up there. */
export function sampleLine(c: GeoCurves, i: number, dist: number): { p: Vector3; t: Vector3; n: Vector3; a: number; b: number; k: number } {
  const line = lineOf(c), f = framesOf(line), [a, b, k] = spotAt(line, lengthsOf(line), i, dist)
  const mix = (d: Float32Array): Vector3 => new Vector3().fromArray(d, a * 3).lerp(new Vector3().fromArray(d, b * 3), k)
  const p = mix(line.pos), dir = new Vector3().fromArray(line.pos, b * 3).sub(new Vector3().fromArray(line.pos, a * 3))
  // Straight pieces point straight along themselves; only bends blend.
  const t = dir.lengthSq() > 1e-12 ? mix(f.tangent).normalize() : new Vector3().fromArray(f.tangent, a * 3)
  return { p, t, n: mix(f.normal).normalize(), a, b, k }
}

/** Curves through points, in the order given, one per group. */
export function throughPoints(p: GeoPoints, order: ArrayLike<number>, counts: number[], closed: boolean): GeoCurves {
  const pos = new Float32Array(order.length * 3)
  for (let i = 0; i < order.length; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = p.pos[order[i] * 3 + k]
  const attrs: Attrs = new Map()
  for (const [name, a] of p.attrs) attrs.set(name, gather(name, a, order))
  return { pos, counts: Uint32Array.from(counts), closed: new Uint8Array(counts.length).fill(closed ? 1 : 0), attrs }
}

export { castData, joinMeshes, type Attr }
