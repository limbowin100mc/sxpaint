// Looks for bumps the eye finds in reflections. Around each point a smooth
// cubic patch is fitted to its neighbours; how far the surface strays from it,
// and how much that tilts it, says how wavy it is there. Sharp edges are the
// model's own lines, so nothing is measured across them. A rounded line bends
// quickly one way and runs smoothly the other, so where the cubic doesn't fit,
// a patch that may bend freely across but not along gets a second try; a dent
// fits neither. Tight bends are left out: a few faces can't show their shape.

import { Vector3 } from 'three'
import { creaseKey, creaseMap, faceNormals, faceStarts, polyEdges, vertexCount, vertexNormals, type PolyMesh } from './poly'

export interface Bump {
  at: Vector3
  normal: Vector3
  /** Pixels off the smooth patch. */
  height: number
  /** Degrees the surface is tilted off it. */
  angle: number
  /** How far across the bumpy place is, pixels. */
  size: number
}

export interface SurfaceReport {
  /** Points measured, and those left out at sharp or open edges and in tight bends. */
  measured: number
  skipped: number
  /** Worst and typical (95 of 100 points are below it) tilt, degrees. */
  worst: number
  typical: number
  /** Worst places first. */
  bumps: Bump[]
  count: number
  /** Per point: tilt in degrees (NaN where not measured) and mean curvature (1/px, bulging out positive). */
  tilt: Float32Array
  curvature: Float32Array
}

/** Solves the small symmetric system A x = b in place. Null when it is singular. */
function solve(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r * n + c]) > Math.abs(A[p * n + c])) p = r
    if (Math.abs(A[p * n + c]) < 1e-9) return null
    if (p !== c) {
      for (let k = c; k < n; k++) [A[p * n + k], A[c * n + k]] = [A[c * n + k], A[p * n + k]]
      ;[b[p], b[c]] = [b[c], b[p]]
    }
    for (let r = c + 1; r < n; r++) {
      const f = A[r * n + c] / A[c * n + c]
      if (!f) continue
      for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k]
      b[r] -= f * b[c]
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    for (let k = r + 1; k < n; k++) b[r] -= A[r * n + k] * b[k]
    b[r] /= A[r * n + r]
  }
  return b
}

/** Edges bent more than this are lines of the model, not bumps. */
const SHARP = 20
/** The cubic patch, and the one for lines: free across (x), plain along (y). */
const CUBIC = (x: number, y: number): number[] => [1, x, y, x * x, x * y, y * y, x ** 3, x * x * y, x * y * y, y ** 3]
const LINE = (x: number, y: number): number[] => [1, x, y, x * x, x * y, y * y, x ** 3, x * x * y, x * y * y, y ** 3, x ** 4, x ** 5, x ** 3 * y]

/** Points closer than this part of a patch count as this far apart: over a sliver's width, rounding alone looks steep. */
const LEAST = 0.15

type Fit = { k: Float64Array; off: (x: number, y: number, h: number) => number }

function fitPatch(pts: [number, number, number][], basis: (x: number, y: number) => number[]): Fit | null {
  const n = basis(0, 0).length
  const A = new Float64Array(n * n), b = new Float64Array(n)
  for (const [x, y, h] of pts) {
    const w = 1 / (0.15 + x * x + y * y), row = basis(x, y)
    for (let i = 0; i < n; i++) {
      b[i] += w * row[i] * h
      for (let j = 0; j < n; j++) A[i * n + j] += w * row[i] * row[j]
    }
  }
  const k = solve(A, b, n)
  return k && { k, off: (x, y, h) => basis(x, y).reduce((s, v, i) => s - v * k[i], h) }
}

export function checkSurface(m: PolyMesh, opts: { limit?: number; most?: number } = {}): SurfaceReport {
  const nv = vertexCount(m), starts = faceStarts(m), fn = faceNormals(m, starts), vn = vertexNormals(m, starts, fn)
  const e = polyEdges(m, starts), crease = creaseMap(m)
  const limit = opts.limit ?? 0.5
  const flag = Math.tan((limit * Math.PI) / 180)
  const cos = Math.cos((SHARP * Math.PI) / 180)
  const next: number[][] = Array.from({ length: nv }, () => [])
  const stop = new Uint8Array(nv)
  const lengths: number[] = []
  const at = (v: number): Vector3 => new Vector3(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
  for (let i = 0; i < e.count; i++) {
    const a = e.a[i], b = e.b[i]
    next[a].push(b)
    next[b].push(a)
    lengths.push(Math.hypot(m.pos[a * 3] - m.pos[b * 3], m.pos[a * 3 + 1] - m.pos[b * 3 + 1], m.pos[a * 3 + 2] - m.pos[b * 3 + 2]))
    let hard = e.f1[i] < 0 || (crease.get(creaseKey(nv, a, b)) ?? 0) >= 0.999
    if (!hard) {
      const f = e.f0[i] * 3, g = e.f1[i] * 3
      const l = Math.hypot(fn[f], fn[f + 1], fn[f + 2]) * Math.hypot(fn[g], fn[g + 1], fn[g + 2])
      hard = l > 0 && fn[f] * fn[g] + fn[f + 1] * fn[g + 1] + fn[f + 2] * fn[g + 2] < cos * l
    }
    if (hard) stop[a] = stop[b] = 1
  }
  const tilt = new Float32Array(nv).fill(NaN), curvature = new Float32Array(nv), height = new Float32Array(nv)
  const local = new Float32Array(nv), unsure = new Uint8Array(nv)
  for (let v = 0; v < nv; v++) if (next[v].length) {
    let s = 0
    for (const u of next[v]) s += Math.hypot(m.pos[v * 3] - m.pos[u * 3], m.pos[v * 3 + 1] - m.pos[u * 3 + 1], m.pos[v * 3 + 2] - m.pos[u * 3 + 2])
    local[v] = s / next[v].length
  }
  const stride = Math.max(1, Math.ceil(nv / 60_000))
  const seen = new Int32Array(nv).fill(-1)
  let measured = 0, skipped = 0
  for (let v = 0; v < nv; v += stride) {
    if (stop[v] || !next[v].length) {
      skipped++
      continue
    }
    const n = new Vector3(vn[v * 3], vn[v * 3 + 1], vn[v * 3 + 2]).normalize()
    const ux = (Math.abs(n.x) < 0.8 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)).cross(n).normalize()
    const uy = n.clone().cross(ux)
    const c = at(v)
    // Neighbours within a few faces, never past a sharp edge.
    const list = [v]
    seen[v] = v
    let R = local[v] * 3.6
    for (let i = 0; i < list.length && list.length < 160; i++) {
      if (stop[list[i]]) continue
      for (const u of next[list[i]]) {
        if (seen[u] === v) continue
        seen[u] = v
        if (Math.hypot(m.pos[u * 3] - c.x, m.pos[u * 3 + 1] - c.y, m.pos[u * 3 + 2] - c.z) <= R) list.push(u)
      }
    }
    if (list.length < 16) {
      skipped++
      continue
    }
    const pts: [number, number, number][] = []
    let turn = 1
    for (const u of list) {
      const dx = m.pos[u * 3] - c.x, dy = m.pos[u * 3 + 1] - c.y, dz = m.pos[u * 3 + 2] - c.z
      const x = (dx * ux.x + dy * ux.y + dz * ux.z) / R, y = (dx * uy.x + dy * uy.y + dz * uy.z) / R, h = (dx * n.x + dy * n.y + dz * n.z) / R
      pts.push([x, y, h])
      if (!stop[u]) turn = Math.min(turn, (vn[u * 3] * n.x + vn[u * 3 + 1] * n.y + vn[u * 3 + 2] * n.z) / (Math.hypot(vn[u * 3], vn[u * 3 + 1], vn[u * 3 + 2]) || 1))
    }
    // Turning this much within a few faces is a tight bend: too few faces to judge it by.
    if (turn < 0.86) {
      skipped++
      continue
    }
    const cubic = fitPatch(pts, CUBIC)
    if (!cubic) {
      skipped++
      continue
    }
    const ring = new Set(next[v])
    const steep = (fit: Fit, p: [number, number, number][]): { mine: number; slope: number } => {
      const mine = fit.off(...p[0])
      let slope = 0
      list.forEach((u, i) => {
        if (ring.has(u)) slope = Math.max(slope, Math.abs(fit.off(...p[i]) - mine) / Math.max(LEAST, Math.hypot(p[i][0], p[i][1])))
      })
      return { mine, slope }
    }
    const k = cubic.k
    let got = steep(cubic, pts)
    if (got.slope > flag && pts.length >= 24) {
      // Across the way it bends most.
      const a = 0.5 * Math.atan2(k[4], k[3] - k[5]), across = Math.abs(k[3] * Math.cos(a) ** 2 + k[4] * Math.cos(a) * Math.sin(a) + k[5] * Math.sin(a) ** 2)
      const along = Math.abs(k[3] * Math.sin(a) ** 2 - k[4] * Math.cos(a) * Math.sin(a) + k[5] * Math.cos(a) ** 2)
      const t = across >= along ? a : a + Math.PI / 2, co = Math.cos(t), si = Math.sin(t)
      const turned = pts.map(([x, y, h]): [number, number, number] => [x * co + y * si, y * co - x * si, h])
      const line = fitPatch(turned, LINE)
      const other = line && steep(line, turned)
      if (other && other.slope < got.slope) got = other
    }
    // Beside an edge there are neighbours on one side only, and the patch is less sure.
    if (list.some((u) => stop[u])) unsure[v] = 1
    tilt[v] = (Math.atan(got.slope) * 180) / Math.PI
    height[v] = Math.abs(got.mine) * R
    curvature[v] = -(k[3] + k[5]) / R
    measured++
  }
  // Bumpy points that touch are one place.
  const bumps: Bump[] = []
  const done = new Uint8Array(nv)
  const over = (v: number): boolean => tilt[v] > (unsure[v] ? limit * 1.5 : limit)
  for (let v = 0; v < nv; v += stride) {
    if (done[v] || !over(v)) continue
    const group = [v]
    done[v] = 1
    let peak = v
    for (let i = 0; i < group.length; i++) {
      if (tilt[group[i]] > tilt[peak]) peak = group[i]
      for (const u of next[group[i]]) for (const w of [u, ...next[u]]) if (!done[w] && over(w)) {
        done[w] = 1
        group.push(w)
      }
    }
    const c = at(peak)
    let far = local[peak], top = 0
    for (const u of group) {
      far = Math.max(far, at(u).distanceTo(c))
      top = Math.max(top, height[u])
    }
    bumps.push({ at: c, normal: new Vector3(vn[peak * 3], vn[peak * 3 + 1], vn[peak * 3 + 2]).normalize(), height: top, angle: tilt[peak], size: far * 2 })
  }
  bumps.sort((a, b) => b.angle - a.angle)
  const all = Array.from(tilt).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b)
  return {
    measured, skipped, worst: all[all.length - 1] ?? 0, typical: all[Math.floor(all.length * 0.95)] ?? 0,
    count: bumps.length, bumps: bumps.slice(0, opts.most ?? 12), tilt, curvature
  }
}
