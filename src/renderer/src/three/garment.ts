// Makes clothes that fit a character. The body is a distance field: what the
// character wears or is at the torso and hips, plus arms and legs built round
// the bones (a man in a jacket has no arms under it). A garment is that field
// moved out by its fit, cut at the neck, the cuffs and the hem, folded where
// joints bend, and made a mesh with a real thickness. Lengths are centimetres
// of an ordinary adult (55 cm from hips to shoulders).

import { Vector3 } from 'three'
import { BodyGrid, type BodyPart } from './body-weights'

export const GARMENTS = {
  tank: 'Tank top', tshirt: 'T-shirt', longsleeve: 'Long sleeve', sweater: 'Sweater', hoodie: 'Hoodie',
  trousers: 'Trousers', joggers: 'Joggers', shorts: 'Shorts', skirt: 'Skirt', dress: 'Dress'
} as const
export type GarmentKind = keyof typeof GARMENTS

/** Which half of the body a garment dresses. */
export function garmentPlace(kind: GarmentKind): 'upper' | 'lower' | 'both' {
  return kind === 'dress' ? 'both' : ['trousers', 'joggers', 'shorts', 'skirt'].includes(kind) ? 'lower' : 'upper'
}

/** The joints clothes hang from, in the space of the points. */
export interface Frame {
  arms: [Vector3, Vector3, Vector3][]
  legs: [Vector3, Vector3, Vector3][]
  neck: { head: Vector3; tail: Vector3 }
}

export interface GarmentLook {
  /** Room between body and cloth against the usual, 0.3 to 3. */
  fit?: number
  /** Sleeves, legs and hem against the usual length, 0.3 to 1.6. */
  length?: number
  /** How strong the folds are, 0 to 2. */
  folds?: number
  seed?: number
}

export interface GarmentMesh {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
}

const smin = (a: number, b: number, k: number): number => {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (b - a)) / k))
  return b + (a - b) * h - k * h * (1 - h)
}
const smax = (a: number, b: number, k: number): number => -smin(-a, -b, k)
const mix = (a: number, b: number, t: number): number => a + (b - a) * t
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))
const smooth = (v: number): number => clamp01(v) ** 2 * (3 - 2 * clamp01(v))
const bell = (v: number): number => Math.exp(-v * v)
/** Reads a table of [at, value] pairs, straight between them. */
function table(t: [number, number][], v: number): number {
  if (v <= t[0][0]) return t[0][1]
  for (let i = 1; i < t.length; i++) if (v <= t[i][0]) return t[i - 1][1] + ((t[i][1] - t[i - 1][1]) * (v - t[i - 1][0])) / (t[i][0] - t[i - 1][0])
  return t[t.length - 1][1]
}

/** Bare limbs: half thickness by the share of the way from joint to joint (1 is the elbow or knee, 2 the wrist or ankle). */
const ARM: [number, number][] = [[0, 5.4], [0.5, 4.9], [1, 3.95], [1.25, 4.15], [1.7, 3.0], [2, 2.55], [2.2, 2.5]]
const LEG: [number, number][] = [[0, 8.8], [0.5, 7.7], [1, 5.6], [1.35, 6], [1.8, 3.9], [2.1, 3.7]]

/** Half the width of the neck hole. */
const neckWidth = (kind: GarmentKind): number => (kind === 'tank' ? 9.4 : kind === 'dress' ? 8.8 : kind === 'sweater' || kind === 'hoodie' ? 7.2 : 7.6)

/** Smooth noise, about -1 to 1. */
function noise(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  const f = (t: number): number => t * t * (3 - 2 * t)
  const fx = f(x - xi), fy = f(y - yi), fz = f(z - zi)
  let v = 0
  for (let k = 0; k < 8; k++) {
    const a = k & 1, b = (k >> 1) & 1, c = k >> 2
    let h = Math.imul(xi + a, 374761393) ^ Math.imul(yi + b, 668265263) ^ Math.imul(zi + c, 2147483647 - 1274126177)
    h = Math.imul(h ^ (h >>> 13), 1274126177)
    v += (((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1) * (a ? fx : 1 - fx) * (b ? fy : 1 - fy) * (c ? fz : 1 - fz)
  }
  return v
}
/** Sharp valleys and round tops, -1 to 1. */
const ridge = (v: number): number => 1 - Math.abs(Math.sin(v * 0.5)) * 2

/** The 13 neighbours a sweep has already been to. */
const NEAR = [-1, -1, -1, 0, -1, -1, 1, -1, -1, -1, 0, -1, 0, 0, -1, 1, 0, -1, -1, 1, -1, 0, 1, -1, 1, 1, -1, -1, -1, 0, 0, -1, 0, 1, -1, 0, -1, 0, 0]

/** A smooth distance to a body of cells, negative inside, in the units of its points. */
class BodyField {
  private readonly d: Float32Array

  constructor(private readonly g: BodyGrid, parts: BodyPart[]) {
    const [nx, ny, nz] = g.n, N = nx * ny * nz
    const far = 14
    const run = (inside: boolean): Float32Array => {
      const d = new Float32Array(N)
      for (let i = 0; i < N; i++) d[i] = g.solid[i] !== 0 === inside ? far : 0
      // Two sweeps with steps of 1, 1.41 and 1.73: close enough once smoothed.
      const near: [number, number, number, number][] = []
      for (let z = -1; z <= 0; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
        if (z === 0 && (y > 0 || (y === 0 && x >= 0))) continue
        near.push([x, y, z, Math.sqrt(x * x + y * y + z * z)])
      }
      for (const s of [1, -1]) {
        for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const x = s > 0 ? i : nx - 1 - i, y = s > 0 ? j : ny - 1 - j, z = s > 0 ? k : nz - 1 - k
          const at = (z * ny + y) * nx + x
          let v = d[at]
          if (v === 0) continue
          for (const [a, b, c, w] of near) {
            const X = x + a * s, Y = y + b * s, Z = z + c * s
            if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue
            const u = d[(Z * ny + Y) * nx + X] + w
            if (u < v) v = u
          }
          d[at] = v
        }
      }
      return d
    }
    const inn = run(true), out = this.outside(parts, far)
    let d = new Float32Array(N)
    for (let i = 0; i < N; i++) d[i] = (out[i] > 0 ? out[i] : 0.5 - inn[i]) * g.cell
    // The steps of the cells melt away under a small blur.
    for (let n = 0; n < 3; n++) for (const step of [1, nx, nx * ny]) {
      const o = new Float32Array(N)
      for (let i = 0; i < N; i++) o[i] = 0.25 * (i >= step ? d[i - step] : d[i]) + 0.5 * d[i] + 0.25 * (i + step < N ? d[i + step] : d[i])
      d = o
    }
    this.d = d
  }

  /**
   * How far the cells outside are from the real surface, in cells. Counting
   * cells instead would leave terraces on a flat chest, and cloth shows them.
   */
  private outside(parts: BodyPart[], far: number): Float32Array {
    const { low, cell, n: [nx, ny, nz], solid } = this.g, N = nx * ny * nz
    const from = new Int32Array(N).fill(-1), px: number[] = [], d = new Float32Array(N).fill(far)
    const seed = (at: number, x: number, y: number, z: number, i: number, j: number, k: number): void => {
      const v = Math.hypot(x - i - 0.5, y - j - 0.5, z - k - 0.5)
      if (from[at] >= 0 && v >= d[at]) return
      d[at] = v
      from[at] = px.length
      px.push(x, y, z)
    }
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), p = new Vector3()
    for (const { points, indices } of parts) {
      const count = indices ? indices.length : points.length / 3
      for (let t = 0; t + 2 < count; t += 3) {
        const v = [a, b, c].map((q, m) => q.fromArray(points, (indices ? indices[t + m] : t + m) * 3).sub(low).multiplyScalar(1 / cell))
        const side = Math.sqrt(Math.max(v[0].distanceToSquared(v[1]), v[1].distanceToSquared(v[2]), v[0].distanceToSquared(v[2])))
        const m = Math.max(1, Math.min(60, Math.ceil(side / 0.6)))
        for (let i = 0; i < m; i++) for (let j = 0; j < m - i; j++) {
          const r = (i + 1 / 3) / m, s = (j + 1 / 3) / m
          p.copy(v[0]).multiplyScalar(1 - r - s).addScaledVector(v[1], r).addScaledVector(v[2], s)
          const X = Math.floor(p.x), Y = Math.floor(p.y), Z = Math.floor(p.z)
          if (X >= 0 && Y >= 0 && Z >= 0 && X < nx && Y < ny && Z < nz) seed((Z * ny + Y) * nx + X, p.x, p.y, p.z, X, Y, Z)
        }
      }
    }
    // Where the grid closed a hole there is no surface: its own cells stand in.
    for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
      const at = (k * ny + j) * nx + i
      if (!solid[at] || from[at] >= 0 || (solid[at - 1] && solid[at + 1] && solid[at - nx] && solid[at + nx] && solid[at - nx * ny] && solid[at + nx * ny])) continue
      let seen = false
      for (let z = -1; z <= 1 && !seen; z++) for (let y = -1; y <= 1 && !seen; y++) for (let x = -1; x <= 1; x++) if (from[at + (z * ny + y) * nx + x] >= 0) { seen = true; break }
      if (!seen) seed(at, i + 0.5, j + 0.5, k + 0.5, i, j, k)
    }
    for (const s of [1, -1, 1, -1]) for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = s > 0 ? i : nx - 1 - i, y = s > 0 ? j : ny - 1 - j, z = s > 0 ? k : nz - 1 - k, at = (z * ny + y) * nx + x
      for (let m = 0; m < 13; m++) {
        const X = x + s * NEAR[m * 3], Y = y + s * NEAR[m * 3 + 1], Z = z + s * NEAR[m * 3 + 2]
        if (X < 0 || Y < 0 || Z < 0 || X >= nx || Y >= ny || Z >= nz) continue
        const f = from[(Z * ny + Y) * nx + X]
        if (f < 0 || f === from[at]) continue
        const v = Math.hypot(px[f] - x - 0.5, px[f + 1] - y - 0.5, px[f + 2] - z - 0.5)
        if (v < d[at]) {
          d[at] = v
          from[at] = f
        }
      }
    }
    for (let i = 0; i < N; i++) d[i] = solid[i] ? 0 : Math.max(1e-3, d[i])
    return d
  }

  at(x: number, y: number, z: number): number {
    const { low, cell, n: [nx, ny, nz] } = this.g
    const X = (x - low.x) / cell - 0.5, Y = (y - low.y) / cell - 0.5, Z = (z - low.z) / cell - 0.5
    const cx = Math.max(0, Math.min(nx - 1.001, X)), cy = Math.max(0, Math.min(ny - 1.001, Y)), cz = Math.max(0, Math.min(nz - 1.001, Z))
    const xi = Math.floor(cx), yi = Math.floor(cy), zi = Math.floor(cz), fx = cx - xi, fy = cy - yi, fz = cz - zi
    const i = (zi * ny + yi) * nx + xi, d = this.d
    const row = (j: number): number => d[j] * (1 - fx) + d[j + 1] * fx
    const inside = (row(i) * (1 - fy) + row(i + nx) * fy) * (1 - fz) + (row(i + nx * ny) * (1 - fy) + row(i + nx * ny + nx) * fy) * fz
    return inside + Math.hypot(X - cx, Y - cy, Z - cz) * cell
  }
}

/** How far along a limb of two bones a point is (0 to 2, on past the ends), how far down it in units, and how far from its line. */
function along(limb: [Vector3, Vector3, Vector3], x: number, y: number, z: number, out: { t: number; s: number; r: number }): void {
  out.r = Infinity
  let before = 0
  for (let k = 0; k < 2; k++) {
    const a = limb[k], b = limb[k + 1]
    const bx = b.x - a.x, by = b.y - a.y, bz = b.z - a.z, l = Math.hypot(bx, by, bz) || 1
    let t = ((x - a.x) * bx + (y - a.y) * by + (z - a.z) * bz) / (l * l)
    t = Math.max(0, Math.min(k === 1 ? 1.35 : 1, t))
    const r = Math.hypot(x - a.x - bx * t, y - a.y - by * t, z - a.z - bz * t)
    if (r < out.r) {
      out.r = r
      out.t = k + t
      out.s = before + t * l
    }
    before += l
  }
}

/** The body clothes are made for. */
export class Mannequin {
  readonly unit: number
  private readonly torso: BodyField
  private readonly shoulder: number
  private readonly midX: number
  readonly hipY: number
  readonly shoulderY: number

  /** `torso` is what the character is, or wears closest, at the trunk. */
  constructor(torso: BodyPart[], readonly frame: Frame) {
    const mean = (l: Vector3[]): Vector3 => l.reduce((a, v) => a.add(v), new Vector3()).multiplyScalar(1 / l.length)
    const hips = mean(frame.legs.map((l) => l[0])), arms = mean(frame.arms.map((l) => l[0]))
    this.unit = Math.max(1e-6, (arms.y - hips.y) / 55)
    this.hipY = hips.y
    this.shoulderY = arms.y
    this.midX = arms.x
    this.shoulder = Math.max(...frame.arms.map((l) => Math.abs(l[0].x - arms.x)))
    this.torso = new BodyField(new BodyGrid(torso, 240), torso)
  }

  /** The trunk alone: arms are left to `arm`. */
  trunk(x: number, y: number, z: number): number {
    const u = this.unit
    return smax(this.torso.at(x, y, z), Math.abs(x - this.midX) - this.shoulder - 1.6 * u, 2 * u)
  }

  private box(kind: GarmentKind | 'skin', upper: boolean, lower: boolean): [Vector3, Vector3] {
    const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity)
    const { arms, legs, neck } = this.frame
    const pts = [neck.head, ...arms.map((l) => l[0]), ...legs.map((l) => l[0]), ...(upper ? arms.flat() : []), ...(lower || kind === 'skin' ? legs.flat() : [])]
    for (const p of pts) {
      lo.min(p)
      hi.max(p)
    }
    const u = this.unit
    lo.sub(new Vector3(18 * u, 13 * u, 20 * u))
    hi.add(new Vector3(18 * u, 14 * u, 20 * u))
    if (!lower) lo.y = Math.max(lo.y, this.hipY - 24 * u)
    if (!upper) hi.y = Math.min(hi.y, this.hipY + 22 * u)
    return [lo, hi]
  }

  make(kind: GarmentKind, look: GarmentLook = {}, detail = 1): GarmentMesh {
    const place = garmentPlace(kind), upper = place !== 'lower', lower = place !== 'upper'
    const u = this.unit, { frame, midX } = this
    const len = look.length ?? 1, folds = look.folds ?? 1, o = (look.seed ?? 1) * 17.3
    const room = { tank: 0.7, tshirt: 1.1, longsleeve: 0.9, sweater: 1.8, hoodie: 2.4, trousers: 1, joggers: 1.5, shorts: 1.4, skirt: 0.8, dress: 0.8 }[kind] * (look.fit ?? 1)
    const sleeve = { tank: 0, tshirt: 0.62, longsleeve: 1.96, sweater: 1.98, hoodie: 1.98, dress: 0.4 }[kind as string] ?? 0
    const sleeveEnd = sleeve > 1.5 ? Math.max(0.4, 2 - (2 - sleeve) - (1 - len) * 2) : sleeve * len
    const cuffed = kind === 'sweater' || kind === 'hoodie', gathered = kind === 'joggers'
    const legEnd = kind === 'shorts' ? 0.78 * len : Math.min(2.02, 1.97 * len)
    const hem = this.hipY + { tank: -1, tshirt: -3, longsleeve: -2, sweater: 0, hoodie: -1 }[kind as string]! * u - (len - 1) * 30 * u * (sleeve > 1.5 ? 0 : 1)
    const waist = this.hipY + 12 * u
    const skirtHem = this.hipY - (kind === 'dress' ? 42 : 34) * len * u
    const neck = frame.neck, neckY = neck.head.y
    const nx = neck.tail.x - neck.head.x, ny = neck.tail.y - neck.head.y, nz = neck.tail.z - neck.head.z, nl = Math.hypot(nx, ny, nz) || 1
    const skirtTop = this.hipY - (kind === 'skirt' ? 5 : 1) * u
    const wide = neckWidth(kind)
    const legMid = new Vector3().addVectors(frame.legs[0][0], frame.legs[frame.legs.length - 1][0]).multiplyScalar(0.5)
    const legSpread = Math.abs(frame.legs[0][0].x - legMid.x)
    const at = { t: 0, s: 0, r: 0 }
    // The shape runs on past its ends, and `openings` cuts it there: that is what leaves the ends open.
    const past = 1.8 * u

    const sdf = (x: number, y: number, z: number): number => {
      const X = x / u, Y = y / u, Z = z / u
      let d = Infinity
      // The band of ribbing at a cuff or hem: a little thicker, with a groove where it starts.
      const band = (from: number, wide: number): number => (from < wide && from > -1 ? 0.28 : 0) - 0.3 * bell((from - wide) / 0.35)
      if (upper) {
        const wave = 0.2 * noise(X / 7 + o, Y / 20, Z / 7) + 0.28 * ridge(Y * 0.6 + X * 0.25 + 2.4 * noise(X / 9, Y / 9 + o, Z / 9)) * clamp01((this.hipY / u + 26 - Y) / 16)
        const armpit = 0.32 * ridge((Y - 0.7 * Math.abs(X - midX / u)) * 0.75 + 2 * noise(X / 8, Y / 8, Z / 8 + o)) * bell((Math.abs(X - midX / u) - this.shoulder / u) / 7) * bell((Y - this.shoulderY / u + 9) / 9)
        let t = this.trunk(x, y, z) - (room + (wave + armpit) * folds * Math.min(1.4, 0.5 + room * 0.5)) * u
        const above = kind === 'dress' ? Infinity : (y - hem) / u
        // From the waist down it hangs outside whatever trousers there are.
        const over = kind === 'dress' ? 0 : smooth((waist + 6 * u - y) / (11 * u))
        if (over > 0) {
          t -= Math.max(0, 2.5 - room) * over * u
          for (const limb of frame.legs) {
            along(limb, x, y, z, at)
            if (at.r < 16 * u) t = smin(t, at.r - (table(LEG, at.t) + 2.9) * u + (1 - over) * 6 * u, 3 * u)
          }
        }
        if (cuffed) t += (0.9 * clamp01(1 - above / 5) - band(above, 5)) * u
        if (kind !== 'dress') t = smax(t, hem - past - y, 0.3 * u)
        d = t
        for (const limb of frame.arms) {
          along(limb, x, y, z, at)
          if (at.r > 14 * u) continue
          const S = at.s / u, bent = bell((at.t - 1) / 0.3) + 0.6 * bell((at.t - 1.85) / 0.2)
          let a = at.r / u - table(ARM, at.t) - room * (at.t < 1 ? 1.05 : 0.95)
          a -= (0.42 * bent * ridge(S * 1.25 + 2.4 * noise(X / 7, Y / 7, Z / 7 + o)) + 0.14 * noise(X / 6 + o, Y / 6, Z / 6)) * folds * (at.t > 0.2 ? 1 : at.t * 5)
          if (cuffed) a += 0.55 * room * clamp01((at.t - 1.8) / 0.1) - band((sleeveEnd - at.t) * 24, 5.5)
          if (kind === 'tank') {
            // An armhole: the cloth stops where the arm starts.
            continue
          }
          a = Math.max(a, (at.t - sleeveEnd - 0.07) * 26)
          d = smin(d, a * u, 3 * u)
        }
        // The neck hole goes down with the neck and dips at the front.
        const k = Math.max(-0.6, Math.min(2, ((x - neck.head.x) * nx + (y - neck.head.y) * ny + (z - neck.head.z) * nz) / (nl * nl)))
        const r = Math.hypot(x - neck.head.x - nx * k, y - neck.head.y - ny * k, z - neck.head.z - nz * k) / u
        const top = (y - neckY) / u + 0.42 * ((z - neck.head.z) / u) - (cuffed ? 4.6 : 3.4) + (kind === 'tank' ? 2.5 : 0)
        d = smax(d, top * u, 0.8 * u)
        // A round collar on the edge of it.
        if (kind !== 'tank' && kind !== 'dress') {
          const ring = Math.hypot(r - wide - 0.25, (top + (cuffed ? 1.1 : 0.9)) * 0.75) - (cuffed ? 1.05 : 0.75)
          d = smin(d, ring * u, 0.35 * u)
        }
        if (kind === 'hoodie') {
          // The hood lies folded behind the neck, open at the front, with a pocket on the belly.
          const bx = (x - neck.head.x) / u, bz = (z - neck.head.z) / u, by = (y - neckY) / u
          const h = Math.hypot(bx * 0.92, bz + 1), back = clamp01((3.5 - bz) / 9)
          const hood = Math.hypot((h - 9.4 - 1.4 * back) * 0.8, (by - 1.6 + 2.2 * back + 0.02 * bx * bx) * 0.62) - (1.5 + 2.2 * back) - 0.35 * back * ridge(bx * 0.7 + by * 1.1 + 2 * noise(bx / 5, by / 5, bz / 5 + o)) * folds
          d = smin(d, Math.max(hood, wide + 0.4 - r) * u, 1.1 * u)
          const px = Math.abs(x - midX) / u, py = (y - hem) / u - 6
          if (z > neck.head.z - 2 * u) d -= 0.45 * u * clamp01((14.5 - 0.62 * Math.max(0, py - 4) - px) / 1.1) * clamp01(py / 1.1) * clamp01((17 - py) / 1.1)
        }
      }
      if (lower && kind !== 'skirt' && kind !== 'dress') {
        const hipsOnly = (this.hipY - 13 * u + 0.6 * Math.abs(x - legMid.x) - y) * 0.75
        let h = smax(this.trunk(x, y, z), hipsOnly, 4 * u) - (room * mix(0.6, 0.25, clamp01((y - this.hipY) / (8 * u))) + 0.16 * folds * noise(X / 8, Y / 14 + o, Z / 8)) * u
        for (const limb of frame.legs) {
          along(limb, x, y, z, at)
          if (at.r > 19 * u) continue
          const S = at.s / u, loose = room * (gathered ? 1.15 : 1) + (gathered ? 1.8 * clamp01((at.t - 1) * 1.4) * (1 - clamp01((at.t - 1.78) / 0.12)) : at.t > 1.1 ? 1.5 * clamp01((at.t - 1.1) / 0.7) : 0)
          let a = at.r / u - table(LEG, at.t) - loose
          const bent = 0.45 * bell((at.t - 1) / 0.22) + (kind === 'shorts' ? 0 : 0.6 * bell((at.t - 1.85) / 0.17)) + 0.2 * bell(at.t / 0.3)
          a -= (bent * ridge(S * 0.95 + (Z - X) * 0.2 + 2.5 * noise(X / 8 + o, Y / 8, Z / 8)) + 0.18 * noise(X / 6, Y / 20 + o, Z / 6)) * folds
          if (gathered) a += band((legEnd - at.t) * 38, 5) * -1
          a = Math.max(a, (at.t - legEnd - 0.045) * 40)
          h = smin(h, a * u, 3.2 * u)
        }
        const under = (waist - y) / u
        h -= band(under, 3.6) * u
        d = Math.min(d, smax(h, y - waist - past, 0.3 * u))
      }
      if (kind === 'skirt' || kind === 'dress') {
        // From the hips it falls as one shape round both legs, opening a little, in soft pleats.
        const down = clamp01((skirtTop - y) / (skirtTop - skirtHem || 1)), an = Math.atan2(x - legMid.x, z - legMid.z)
        const sx = (legSpread / u + 9.6 + 5 * down) * u, sz = (12 + 6 * down) * u
        const cone = (Math.hypot((x - legMid.x) / sx, (z - legMid.z) / sz) - 1) * Math.min(sx, sz) - (room + 0.75 * folds * down * Math.sin(an * 11 + 1.5 * noise(X / 12 + o, Y / 30, Z / 12))) * u
        const hips = this.trunk(x, y, z) - room * u
        const fall = Math.max(cone, (y - skirtTop) - 2 * u)
        let h = smin(smax(hips, this.hipY - 6 * u - y, 3 * u), fall, 5 * u)
        if (kind === 'skirt') h = smax(h - band((waist - y) / u, 3) * u, y - waist - past, 0.3 * u)
        h = smax(h, skirtHem - past - y, 0.3 * u)
        d = kind === 'dress' ? smin(smax(d, this.hipY - 2 * u - y, 2 * u), smax(h, y - waist - 6 * u, 2 * u), 2 * u) : Math.min(d, h)
      }
      return d
    }
    const [lo, hi] = this.box(kind, upper, lower)
    const thick = 1.0 * u
    return netsOf(sdf, lo, hi, (0.46 / Math.sqrt(detail)) * u, thick, this.openings(kind, { hem, waist, skirtHem, sleeveEnd, legEnd, neckY }))
  }

  /** How far outside the garment's own length a point is: the cloth ends there and is open, not closed over. */
  private openings(kind: GarmentKind, e: { hem: number; waist: number; skirtHem: number; sleeveEnd: number; legEnd: number; neckY: number }): (x: number, y: number, z: number) => number {
    const u = this.unit, { arms, legs, neck } = this.frame, place = garmentPlace(kind)
    const at = { t: 0, s: 0, r: 0 }
    return (x, y, z) => {
      let v = Infinity
      const near = (d: number): void => { v = Math.min(v, d) }
      if (place !== 'lower') {
        if (kind !== 'dress') {
          // Only the trunk ends at the hem: a hand hanging lower is in its sleeve still.
          let onArm = false
          for (const limb of arms) {
            along(limb, x, y, z, at)
            if (at.r < 9 * u && Math.abs(x - this.midX) > this.shoulder + 2 * u) onArm = true
          }
          if (!onArm) near(y - e.hem)
        }
        for (const limb of arms) {
          along(limb, x, y, z, at)
          // The side of the trunk is near an arm too, but it is not the sleeve.
          if (kind !== 'tank' && at.r < 10 * u && at.t > 0.15 && at.r - table(ARM, at.t) * u < this.trunk(x, y, z) + 0.3 * u) near((e.sleeveEnd - at.t) * 26 * u)
        }
        // An armhole is cut straight down inside the shoulder and swings out under the arm.
        if (kind === 'tank') near(this.shoulder + (9 * clamp01((this.shoulderY - 7 * u - y) / (7 * u)) ** 2 - 2.6) * u - Math.abs(x - this.midX))
        // The neck hole runs up and down the neck, inside the collar.
        const nx = neck.tail.x - neck.head.x, ny = neck.tail.y - neck.head.y, nz = neck.tail.z - neck.head.z, l2 = nx * nx + ny * ny + nz * nz || 1
        const k = Math.max(-0.6, Math.min(2.5, ((x - neck.head.x) * nx + (y - neck.head.y) * ny + (z - neck.head.z) * nz) / l2))
        near(Math.hypot(x - neck.head.x - nx * k, y - neck.head.y - ny * k, z - neck.head.z - nz * k) - (neckWidth(kind) - 0.45) * u)
      }
      if (place !== 'upper') {
        if (kind !== 'dress') near(e.waist - y)
        if (kind === 'skirt' || kind === 'dress') near(y - e.skirtHem)
        else for (const limb of legs) {
          along(limb, x, y, z, at)
          if (at.r < 16 * u && at.t > 0.3) near((e.legEnd - at.t) * 40 * u)
        }
      }
      return v
    }
  }

  /** Bare arms or legs, for where new clothes leave them out. */
  skin(which: 'arms' | 'legs', shoulders = false, hands: Float32Array[] = []): GarmentMesh {
    const u = this.unit, limbs = which === 'arms' ? this.frame.arms : this.frame.legs
    const at = { t: 0, s: 0, r: 0 }, prof = which === 'arms' ? ARM : LEG
    // A hand mesh begins somewhere up the wrist, as thick as it is: the arm closes over its edge and slips inside it.
    const cuffs = limbs.map((limb) => {
      const sum = new Float32Array(20), n = new Float32Array(20), mids = Array.from({ length: 20 }, () => new Vector3()), q = new Vector3(), dir = limb[2].clone().sub(limb[1])
      let start = 2
      if (which === 'arms') for (const p of hands) for (let i = 0; i < p.length; i += 3) {
        along(limb, p[i], p[i + 1], p[i + 2], at)
        if (at.r > 6 * u || at.t < 1.3 || at.t > 2) continue
        const k = Math.min(19, Math.floor((at.t - 1) * 20))
        mids[k].add(q.fromArray(p, i).sub(limb[1]).addScaledVector(dir, 1 - at.t))
        n[k]++
        start = Math.min(start, at.t)
      }
      const k0 = Math.min(19, Math.floor((start - 1) * 20)), k1 = n[k0] > 12 ? k0 : Math.min(19, k0 + 1)
      if (!(start < 1.97) || !n[k1]) return null
      // Its middle there is not quite the bone's.
      const off = mids[k1].multiplyScalar(1 / n[k1])
      let all = 0
      for (const p of hands) for (let i = 0; i < p.length; i += 3) {
        along(limb, p[i], p[i + 1], p[i + 2], at)
        if (at.r > 6 * u || Math.min(19, Math.floor((at.t - 1) * 20)) !== k1 || at.t < 1) continue
        sum[k1] += q.fromArray(p, i).sub(limb[1]).addScaledVector(dir, 1 - at.t).sub(off).length() / u
        all++
      }
      return { start, wide: sum[k1] / Math.max(1, all), off }
    })
    const sdf = (x: number, y: number, z: number): number => {
      let d = Infinity
      for (const [li, limb] of limbs.entries()) {
        along(limb, x, y, z, at)
        // The calf sits behind the shin bone and the kneecap in front; wrist and ankle slip inside the hand and the shoe.
        const back = which === 'legs' ? 1.1 * bell((at.t - 1.32) / 0.26) - 0.5 * bell((at.t - 1) / 0.1) : 0
        if (back) along(limb, x, y, z + back * u, at)
        const c = cuffs[li]
        let r = table(prof, at.t) - 0.7 * clamp01((at.t - 1.94) / 0.1)
        // Thinner up the sleeve, so a lifted arm doesn't come through the shoulder.
        if (which === 'arms' && !shoulders) r -= 1.2 * clamp01((0.4 - at.t) / 0.3)
        if (c && at.r < 9 * u) {
          const s = clamp01((at.t - c.start + 0.4) / 0.38)
          if (s > 0) along(limb, x - c.off.x * s, y - c.off.y * s, z - c.off.z * s, at)
        }
        if (c) r = mix(r, c.wide + 0.14, clamp01((at.t - c.start + 0.4) / 0.38)) - 1.7 * clamp01((at.t - c.start - 0.02) / 0.18)
        d = Math.min(d, Math.max(at.r - r * u, (at.t - (c ? c.start + 0.2 : 2.06)) * 24 * u))
      }
      if (shoulders) {
        const t = smax(this.trunk(x, y, z) + 0.5 * u, this.shoulderY - 32 * u - y, 1 * u)
        d = smin(d, smax(t, y - this.frame.neck.head.y - 1.5 * u, 2 * u), 3 * u)
      } else if (which === 'legs') d = smin(d, smax(this.trunk(x, y, z) + 1.2 * u, Math.max(this.hipY - 12 * u - y, y - this.hipY - 4 * u), 3 * u), 3 * u)
      return d
    }
    const [lo, hi] = this.box('skin', which === 'arms', which === 'legs')
    return netsOf(sdf, lo, hi, 0.5 * u, 0)
  }
}

/**
 * Surface nets over a distance function: a point in every cell the surface
 * crosses, a face over every edge it crosses. With `thick`, the shape is a
 * shell that deep, open wherever `open` runs out.
 */
function netsOf(sdf: (x: number, y: number, z: number) => number, lo: Vector3, hi: Vector3, h: number, thick: number, open?: (x: number, y: number, z: number) => number): GarmentMesh {
  const nx = Math.ceil((hi.x - lo.x) / h) + 1, ny = Math.ceil((hi.y - lo.y) / h) + 1, nz = Math.ceil((hi.z - lo.z) / h) + 1
  const f = new Float32Array(nx * ny * nz)
  const at = (i: number, j: number, k: number): number => (k * ny + j) * nx + i
  // Every fourth point first: far from the surface that says enough.
  const S = 4, cx = Math.ceil(nx / S) + 1, cy = Math.ceil(ny / S) + 1, cz = Math.ceil(nz / S) + 1
  const coarse = new Float32Array(cx * cy * cz)
  for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) coarse[(k * cy + j) * cx + i] = sdf(lo.x + i * S * h, lo.y + j * S * h, lo.z + k * S * h)
  const safe = S * h * 2.2 + thick
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const c = coarse[(Math.round(k / S) * cy + Math.round(j / S)) * cx + Math.round(i / S)]
    let v: number
    if (Math.abs(c) > safe) v = c
    else {
      const x = lo.x + i * h, y = lo.y + j * h, z = lo.z + k * h
      v = sdf(x, y, z)
    }
    if (thick > 0) {
      // Hollow it, except that the inside runs out through the openings.
      const inner = -(v + thick)
      v = Math.max(v, inner)
      if (open && inner > -thick && v < h * 2) v = Math.max(v, -open(lo.x + i * h, lo.y + j * h, lo.z + k * h))
    }
    f[at(i, j, k)] = v
  }
  const vert = new Int32Array(f.length).fill(-1), pos: number[] = [], idx: number[] = []
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    let mask = 0
    for (let c = 0; c < 8; c++) if (f[at(i + (c & 1), j + ((c >> 1) & 1), k + (c >> 2))] < 0) mask |= 1 << c
    if (mask === 0 || mask === 255) continue
    let sx = 0, sy = 0, sz = 0, n = 0
    for (let a = 0; a < 8; a++) for (const bit of [1, 2, 4]) {
      const b = a | bit
      if (b === a || ((mask >> a) & 1) === ((mask >> b) & 1)) continue
      const fa = f[at(i + (a & 1), j + ((a >> 1) & 1), k + (a >> 2))], fb = f[at(i + (b & 1), j + ((b >> 1) & 1), k + (b >> 2))]
      const t = fa / (fa - fb)
      sx += (a & 1) + (bit === 1 ? t : 0); sy += ((a >> 1) & 1) + (bit === 2 ? t : 0); sz += (a >> 2) + (bit === 4 ? t : 0)
      n++
    }
    vert[at(i, j, k)] = pos.length / 3
    pos.push(lo.x + (i + sx / n) * h, lo.y + (j + sy / n) * h, lo.z + (k + sz / n) * h)
  }
  const quad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return
    if (flip) idx.push(a, c, b, a, d, c)
    else idx.push(a, b, c, a, c, d)
  }
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const s = f[at(i, j, k)] < 0
    if (s !== f[at(i + 1, j, k)] < 0) quad(vert[at(i, j - 1, k - 1)], vert[at(i, j, k - 1)], vert[at(i, j, k)], vert[at(i, j - 1, k)], !s)
    if (s !== f[at(i, j + 1, k)] < 0) quad(vert[at(i - 1, j, k - 1)], vert[at(i - 1, j, k)], vert[at(i, j, k)], vert[at(i, j, k - 1)], !s)
    if (s !== f[at(i, j, k + 1)] < 0) quad(vert[at(i - 1, j - 1, k)], vert[at(i, j - 1, k)], vert[at(i, j, k)], vert[at(i - 1, j, k)], !s)
  }
  return keepBig(Float32Array.from(pos), idx)
}

/** Drops loose crumbs and gives the rest smooth normals. */
function keepBig(pos: Float32Array, idx: number[]): GarmentMesh {
  const n = pos.length / 3, up = Int32Array.from({ length: n }, (_, i) => i)
  const root = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]]
    return i
  }
  for (let i = 0; i < idx.length; i += 3) {
    up[root(idx[i])] = root(idx[i + 1])
    up[root(idx[i + 1])] = root(idx[i + 2])
  }
  const size = new Int32Array(n)
  for (let i = 0; i < n; i++) size[root(i)]++
  let most = 0
  for (let i = 0; i < n; i++) most = Math.max(most, size[i])
  const keep = (i: number): boolean => size[root(i)] >= most * 0.05
  const to = new Int32Array(n).fill(-1)
  let count = 0
  for (let i = 0; i < n; i++) if (keep(i)) to[i] = count++
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), out: number[] = []
  for (let i = 0; i < n; i++) if (to[i] >= 0) positions.set(pos.subarray(i * 3, i * 3 + 3), to[i] * 3)
  for (const i of idx) if (to[i] >= 0) out.push(to[i])
  for (let i = 0; i < out.length; i += 3) {
    const a = out[i] * 3, b = out[i + 1] * 3, c = out[i + 2] * 3, p = positions
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2], vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2]
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx
    for (const k of [a, b, c]) {
      normals[k] += x
      normals[k + 1] += y
      normals[k + 2] += z
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1
    normals[i] /= l
    normals[i + 1] /= l
    normals[i + 2] /= l
  }
  return { positions, normals, indices: Uint32Array.from(out) }
}
