// Grows hair, beards and brows on a head. Roots are scattered over the
// scalp's skin, and each strand walks off along the way its style combs it,
// kept outside the head, the neck and the clothes, pulled down by its own
// weight. A strand is a thin, flat, tapering tube. Everything here is in head
// centimetres: x to the side, y up from the eyes, z toward the viewer.

import { Vector3 } from 'three'

export const HAIR_STYLES = {
  buzz: 'Buzz cut', crew: 'Crew cut', side_part: 'Side part', swept_back: 'Swept back', messy: 'Messy', curly: 'Curly', afro: 'Afro',
  bob: 'Bob', long: 'Long', ponytail: 'Ponytail', mohawk: 'Mohawk'
} as const
export const BEARD_STYLES = { stubble: 'Stubble', short: 'Short beard', full: 'Full beard', goatee: 'Goatee', mustache: 'Mustache' } as const
export const BROW_STYLES = { thin: 'Thin', natural: 'Natural', thick: 'Thick' } as const
export type HairStyle = keyof typeof HAIR_STYLES
export type BeardStyle = keyof typeof BEARD_STYLES
export type BrowStyle = keyof typeof BROW_STYLES

export interface HairLook {
  /** Times the style's own length. */
  length?: number
  /** How many strands, and how wide against the usual. */
  strands?: number
  thickness?: number
  /** Waves, 0 to 1; a style may have its own. */
  curl?: number
  /** Which side the parting is on. */
  part?: 'left' | 'right' | 'middle'
  seed?: number
}

export interface HairMesh {
  positions: Float32Array
  normals: Float32Array
  /** A light-dark share of the hair colour per point. */
  colors: Float32Array
  indices: Uint32Array
  strands: number
}

export interface Surface {
  positions: Float32Array
  indices: ArrayLike<number> | null
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))
const mix = (a: number, b: number, t: number): number => a + (b - a) * t
const ramp = (a: number, b: number, v: number): number => {
  const t = clamp01((v - a) / (b - a))
  return t * t * (3 - 2 * t)
}

function randoms(seed: number): () => number {
  let s = (Math.abs(Math.floor(seed)) * 7919 + 12345) >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Nearest skin: points spread over triangles, in a grid of 1 cm cells. */
export class SkinField {
  private readonly cells = new Map<number, number[]>()
  private readonly p: number[] = []
  private readonly n: number[] = []

  constructor(surfaces: Surface[], private readonly low = new Vector3(-24, -48, -26), private readonly high = new Vector3(24, 18, 22)) {
    const a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3(), q = new Vector3()
    for (const s of surfaces) {
      const count = s.indices ? s.indices.length : s.positions.length / 3
      const at = (i: number): number => (s.indices ? s.indices[i] : i) * 3
      for (let t = 0; t < count; t += 3) {
        a.fromArray(s.positions, at(t))
        if (a.y < low.y || a.x < low.x || a.x > high.x || a.y > high.y || a.z < low.z || a.z > high.z) continue
        b.fromArray(s.positions, at(t + 1))
        c.fromArray(s.positions, at(t + 2))
        n.crossVectors(q.copy(b).sub(a), c.clone().sub(a))
        const l = n.length()
        if (!(l > 1e-10)) continue
        n.multiplyScalar(1 / l)
        const side = Math.sqrt(Math.max(a.distanceToSquared(b), b.distanceToSquared(c), a.distanceToSquared(c)))
        const k = Math.max(1, Math.min(40, Math.ceil(side / 0.35)))
        for (let i = 0; i < k; i++) for (let j = 0; j < k - i; j++) {
          const u = (i + 1 / 3) / k, v = (j + 1 / 3) / k
          this.add(a.x + (b.x - a.x) * u + (c.x - a.x) * v, a.y + (b.y - a.y) * u + (c.y - a.y) * v, a.z + (b.z - a.z) * u + (c.z - a.z) * v, n)
        }
      }
    }
  }

  private key(x: number, y: number, z: number): number {
    return Math.floor(x - this.low.x) + 64 * (Math.floor(y - this.low.y) + 80 * Math.floor(z - this.low.z))
  }

  private add(x: number, y: number, z: number, n: Vector3): void {
    if (x < this.low.x || x > this.high.x || y < this.low.y || y > this.high.y || z < this.low.z || z > this.high.z) return
    const k = this.key(x, y, z)
    let list = this.cells.get(k)
    if (!list) this.cells.set(k, (list = []))
    // A dense mesh says the same thing many times over: a few points a cell do.
    if (list.length > 48) return
    list.push(this.p.length)
    this.p.push(x, y, z)
    this.n.push(n.x, n.y, n.z)
  }

  /** How far outside the skin a point is (negative inside), with the way out in `normal`. Null when no skin is within 2 cm. */
  near(q: Vector3, normal: Vector3): number | null {
    let best = 4, at = -1
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const list = this.cells.get(this.key(q.x + dx, q.y + dy, q.z + dz))
      if (!list) continue
      for (const i of list) {
        const d = (this.p[i] - q.x) ** 2 + (this.p[i + 1] - q.y) ** 2 + (this.p[i + 2] - q.z) ** 2
        if (d < best) {
          best = d
          at = i
        }
      }
    }
    if (at < 0) return null
    normal.fromArray(this.n, at)
    return (q.x - this.p[at]) * normal.x + (q.y - this.p[at + 1]) * normal.y + (q.z - this.p[at + 2]) * normal.z
  }
}

/** 1 where the scalp grows hair, 0 on bare skin, soft between. */
export function scalpAt(px: number, y: number, z: number): number {
  const x = Math.abs(px)
  const front = 6.8 - 0.012 * x * x - 0.9 * clamp01((x - 4.6) / 1.6) ** 2 + 0.22 * Math.sin(x * 2.1)
  const side = z > 1 ? Math.min(front, -2.4 + clamp01((z - 1) / 3.4) ** 0.55 * 8.6) : z > -0.6 ? -2.4 : z > -2.8 ? 1.6 : -7.2 + clamp01((-z - 2.8) / 4) * 0.6 + 7 * clamp01((z + 4.2) / 1.4) ** 2
  return x > 7.35 && y < 1.6 ? 0 : clamp01(y - side + 0.5)
}

function beardAt(style: BeardStyle, px: number, y: number, z: number): number {
  const x = Math.abs(px)
  const lips = Math.exp(-((x / 2.9) ** 2) - ((y + 7.25) / 0.85) ** 2 - ((z - 9) / 7) ** 2)
  const jaw = clamp01((-5.6 - y + clamp01((x - 2.6) / 9) * 4.95) / 1.2) * clamp01((y + 13.5) / 2) * clamp01((z + 0.2) / 1.4)
  const upper = clamp01((-5.45 - y) / 0.4) * clamp01((3.3 - x) / 0.8) * clamp01((y + 6.75) / 0.25) * (z > 5 ? 1 : 0)
  const chin = clamp01((3.4 - x) / 0.8) * clamp01((-7.9 - y) / 0.5) * clamp01((y + 12.6) / 1) * clamp01((z - 3) / 1.5)
  const round = clamp01((x - 2.4) / 0.4) * clamp01((3.7 - x) / 0.5) * clamp01((-6 - y) / 0.5) * clamp01((y + 9.5) / 0.6) * (z > 4 ? 1 : 0)
  const all = style === 'mustache' ? upper : style === 'goatee' ? Math.max(upper, chin, round) : Math.max(jaw, upper)
  return all * clamp01(1 - 1.6 * lips * (style === 'mustache' ? 0.3 : 1))
}

function browAt(style: BrowStyle, px: number, y: number, z: number): number {
  const x = Math.abs(px), t = (x - 1.25) / 4.35
  if (t < 0 || t > 1 || z < 2) return 0
  const mid = 1.28 + 0.62 * Math.sin(t * 2.45) - 0.1 * t
  const h = (t < 0.12 ? mix(0.34, 0.42, t / 0.12) : t < 0.6 ? mix(0.42, 0.3, (t - 0.12) / 0.48) : mix(0.3, 0.07, (t - 0.6) / 0.4)) * { thin: 0.6, natural: 1, thick: 1.5 }[style]
  return Math.abs(y - mid) < h ? 1 : 0
}

interface Growth {
  /** How much hair grows at a point of the skin. */
  mask: (p: Vector3, n: Vector3) => number
  length: (p: Vector3, r: () => number) => number
  /** Where a strand heads at a point; any length. */
  comb: (q: Vector3, root: Vector3, out: Vector3) => Vector3
  /** How much it stands off the skin at the root, 0 to 1. */
  rise: (p: Vector3) => number
  /** Clearance from the skin along the strand, cm. */
  lift: number
  gravity: number
  /** 0 bends to the comb at once, 1 keeps going its own way. */
  stiff: number
  segments: number
  /** Half width, cm. */
  width: number
  curl?: number
  /** Turns of a curl per cm. */
  turns?: number
  /** Hangs beside the face, never over it. */
  parted?: boolean
}

const wobble = (q: Vector3, k: number, out: Vector3): Vector3 => {
  out.x += Math.sin(q.z * 1.3 + q.x) * k
  out.y += Math.cos(q.x * 1.7) * k
  out.z += Math.sin(q.x * 1.1 + 2) * k
  return out
}

/** How far in front of the face a point is, 0 to 1. */
const overFace = (q: Vector3): number => ramp(1, 4, q.z) * ramp(6.8, 5.2, q.y) * ramp(7.6, 6, Math.abs(q.x))

const GATHER = new Vector3(0, 3.5, -11.2)

function hairGrowths(style: HairStyle, look: HairLook): { share: number; g: Growth }[] {
  const L = look.length ?? 1, curl = look.curl ?? 0
  const part = look.part === 'middle' ? 0 : look.part === 'right' ? -3.3 : 3.3
  const scalp = (p: Vector3, n: Vector3): number => (n.y > -0.75 ? scalpAt(p.x, p.y, p.z) : 0)
  const top = (p: Vector3): number => ramp(4.6, 7.6, p.y)
  const sideways = (q: Vector3): number => (q.x < part ? -1 : 1)
  // The short sides many cuts share: fading out toward the ears and neck.
  const sides = (long: number, low = 0.22): Growth => ({
    mask: (p, n) => (scalp(p, n) > 0.45 ? 1 - 0.6 * top(p) : 0) * (p.z < 4.2 || p.y < 2 ? 1 : 0) * (top(p) < 0.85 ? 1 : 0),
    length: (p, r) => (low + long * clamp01((p.y + 4.5) / 10) ** 1.4) * mix(0.8, 1.2, r()),
    comb: (_q, _p, o) => o.set(0, -1, -0.55), rise: () => 0.5, lift: 0.06, gravity: 0.15, stiff: 0.4, segments: 5, width: 0.055, curl: curl * 0.5
  })
  const crown = (more: Partial<Growth> & Pick<Growth, 'length' | 'comb'>): Growth => ({
    mask: (p, n) => clamp01(scalp(p, n) * 1.3 - 0.3) * (top(p) > 0.12 ? 1 : 0), rise: () => 0.8, lift: 0.35, gravity: 0.09, stiff: 0.55, segments: 8, width: 0.1, curl, ...more
  })
  const all = (more: Partial<Growth> & Pick<Growth, 'length' | 'comb'>): Growth => ({
    mask: scalp, rise: () => 0.5, lift: 0.2, gravity: 0.3, stiff: 0.45, segments: 10, width: 0.1, curl, ...more
  })
  const frontness = (p: Vector3): number => clamp01((p.z - 1) / 6)
  // Falls from the parting to a level, however far up it starts.
  const fall = (level: number, extra: Partial<Growth> = {}): Growth => all({
    length: (p, r) => Math.max(1.5, (p.y - level) * L * mix(0.94, 1.08, r()) + 3 + 2.5 * top(p)),
    comb: (q, p, o) => o.set((p.x - part * 0.5 < 0 ? -1 : 1) * (0.25 + 1.25 * ramp(4, 9, q.y) + 2.2 * overFace(q) - 1.1 * ramp(8, 9.6, Math.abs(q.x))), -0.25 - 1.6 * ramp(8, 2, q.y), p.z > 2 && q.y > -4 ? -0.55 : -0.1 * ramp(2, 7, q.y)),
    lift: 0.45, gravity: 0.35, stiff: 0.5, segments: 16, width: 0.12, parted: true, ...extra
  })
  switch (style) {
    case 'buzz': return [{ share: 1.4, g: all({ length: (_p, r) => 0.55 * L * mix(0.8, 1.2, r()), comb: (_q, _p, o) => o.set(0, -0.6, 0.2), rise: () => 1.6, lift: 0.05, gravity: 0, stiff: 0.8, segments: 3, width: 0.04 }) }]
    case 'crew': return [
      { share: 0.6, g: crown({ length: (p, r) => (1.6 + 1.5 * frontness(p)) * L * mix(0.8, 1.15, r()), comb: (q, _p, o) => wobble(q, 0.3, o.set(0, 0.8, 0.1)), rise: () => 1.5, gravity: 0, stiff: 0.75, segments: 5, width: 0.08 }) },
      { share: 0.5, g: sides(1.1 * L) }]
    case 'side_part': return [
      { share: 0.5, g: crown({ length: (p, r) => (3 + 2.6 * frontness(p)) * (0.22 + 0.78 * top(p)) * L * mix(0.75, 1.15, r()), comb: (q, _p, o) => wobble(q, 0.3, o.set(sideways(q) * (0.55 + 0.05 * Math.abs(q.x - part)), 0.25, -0.85 + (q.z > 5 ? 0.25 : 0))), rise: (p) => 0.85 + 0.5 * frontness(p) }) },
      { share: 0.5, g: sides(1.9 * L) }]
    case 'swept_back': return [
      { share: 0.55, g: crown({ length: (p, r) => (5.5 + 3.5 * frontness(p)) * (0.3 + 0.7 * top(p)) * L * mix(0.85, 1.1, r()), comb: (q, _p, o) => wobble(q, 0.12, o.set(q.x * 0.04, 0.15, -1)), rise: (p) => 0.5 + 0.7 * frontness(p), gravity: 0.12, segments: 10 }) },
      { share: 0.5, g: { ...sides(3.2 * L, 0.6), comb: (_q, _p, o) => o.set(0, -0.35, -1), segments: 7, width: 0.075 } }]
    case 'messy': return [
      { share: 0.6, g: crown({ length: (p, r) => (3.6 + 2 * frontness(p)) * L * mix(0.6, 1.3, r()), comb: (q, p, o) => wobble(p, 0.9, wobble(q, 0.5, o.set(p.x * 0.09, 0.1, 0.25))), rise: () => 1.2, gravity: 0.12, lift: 0.5, width: 0.11, curl: Math.max(curl, 0.12) }) },
      { share: 0.5, g: sides(2.4 * L, 0.5) }]
    case 'curly': return [
      { share: 0.65, g: crown({ length: (_p, r) => 5 * L * mix(0.7, 1.2, r()), comb: (q, _p, o) => o.set(q.x * 0.12, 0.35, q.z * 0.06), rise: () => 1.3, gravity: 0.14, lift: 0.5, stiff: 0.7, segments: 16, width: 0.1, curl: Math.max(curl, 0.55), turns: 0.55 }) },
      { share: 0.5, g: { ...sides(2.6 * L, 0.5), segments: 9, curl: Math.max(curl, 0.4), turns: 0.6 } }]
    case 'afro': return [{ share: 1.1, g: all({ length: (p, r) => 6.2 * L * mix(0.55, 1.05, r() ** 0.5) * (0.55 + 0.45 * ramp(-6, 3, p.y)), comb: (q, _p, o) => o.set(q.x, q.y - 1.5, q.z + 1.5).normalize(), rise: () => 2, lift: 0.3, gravity: 0, stiff: 0.75, segments: 16, width: 0.11, curl: Math.max(curl, 0.6), turns: 0.8 }) }]
    case 'bob': return [{ share: 1.1, g: fall(-8.5) }]
    case 'long': return [{ share: 1.3, g: fall(-30, { segments: 24, gravity: 0.45, width: 0.13 }) }]
    case 'ponytail': return [
      { share: 0.8, g: all({ mask: (p, n) => clamp01(scalp(p, n) * 2), length: (p, r) => p.distanceTo(GATHER) * mix(1.15, 1.3, r()), comb: (q, _p, o) => o.copy(GATHER).sub(q).normalize(), rise: () => 0.1, lift: 0.12, gravity: 0, stiff: 0.35, segments: 12, width: 0.1 }) },
      { share: 0.35, g: { mask: (p) => (p.distanceTo(GATHER) < 3.2 ? 1 : 0), length: (_p, r) => 20 * L * mix(0.8, 1.05, r()), comb: (q, _p, o) => o.set(-q.x * 0.25, -1, q.y > 1 ? -0.9 : 0.12), rise: () => 1.4, lift: 0.8, gravity: 0.25, stiff: 0.72, segments: 18, width: 0.13, curl: Math.max(curl, 0.08) } }]
    case 'mohawk': return [
      { share: 0.6, g: crown({ mask: (p, n) => scalp(p, n) * (Math.abs(p.x) < 1.9 ? 1 : 0), length: (_p, r) => 6.5 * L * mix(0.8, 1.1, r()), comb: (q, _p, o) => o.set(-q.x * 0.25, 1, q.z * 0.08), rise: () => 2, gravity: 0, stiff: 0.7 }) },
      { share: 0.5, g: all({ mask: (p, n) => scalp(p, n) * (Math.abs(p.x) < 1.9 ? 0 : 1), length: () => 0.35, comb: (_q, _p, o) => o.set(0, -1, 0), segments: 3, width: 0.035, lift: 0.04 }) }]
  }
}

function beardGrowth(style: BeardStyle, look: HairLook): Growth {
  const L = look.length ?? 1
  const long = { stubble: 0.28, short: 0.9, full: 2.6, goatee: 1.4, mustache: 1.1 }[style] * L
  return {
    mask: (p) => beardAt(style, p.x, p.y, p.z),
    // Shorter up the cheeks and on the lip than at the chin.
    length: (p, r) => long * mix(0.75, 1.2, r()) * (style === 'stubble' ? 1 : mix(0.45, 1, ramp(-6, -10, p.y)) * (style === 'mustache' ? 1.6 : 1)),
    comb: (q, _p, o) => (q.y > -7 && Math.abs(q.x) < 3.6 && q.z > 6 ? o.set(Math.sign(q.x) * 0.9, -0.8, 0.1) : o.set(q.x * 0.03, -1, 0.25)),
    rise: () => (style === 'stubble' ? 1 : 0.55), lift: 0.06, gravity: style === 'stubble' ? 0 : 0.2, stiff: 0.55, segments: style === 'stubble' ? 2 : 6, width: style === 'stubble' ? 0.018 : 0.045, curl: look.curl ?? (style === 'full' ? 0.12 : 0)
  }
}

function browGrowth(style: BrowStyle, look: HairLook): Growth {
  return {
    mask: (p) => browAt(style, p.x, p.y, p.z), length: (_p, r) => mix(0.55, 0.95, r()) * (look.length ?? 1),
    comb: (q, p, o) => {
      const t = clamp01((Math.abs(p.x) - 1.25) / 4.35)
      return o.set(Math.sign(p.x), mix(1.3, -0.45, Math.min(1, t * 1.7)) - (q.y - p.y), -0.25)
    },
    rise: () => 0.18, lift: 0.04, gravity: 0, stiff: 0.3, segments: 5, width: 0.022
  }
}

export type HairPart = { part: 'hair'; style: HairStyle } | { part: 'beard'; style: BeardStyle } | { part: 'brows'; style: BrowStyle }

const SIDES = 4

/** Grows one part of a head's hair. `head` is the skin it grows on, `body` everything it must stay out of. */
export function growHair(what: HairPart, look: HairLook, head: Surface, body: SkinField): HairMesh {
  const rnd = randoms(look.seed ?? 5)
  const usual = what.part === 'hair' ? 9000 : what.part === 'beard' ? (what.style === 'stubble' ? 7000 : 5000) : 700
  const strands = look.strands ?? usual
  const thick = (look.thickness ?? 1) * Math.sqrt(usual / strands)
  const growths = what.part === 'hair' ? hairGrowths(what.style, look) : [{ share: 1, g: what.part === 'beard' ? beardGrowth(what.style, look) : browGrowth(what.style, look) }]
  const pos: number[] = [], nor: number[] = [], col: number[] = [], idx: number[] = []
  const P = head.positions, count = head.indices ? head.indices.length : P.length / 3
  const at = (i: number): number => (head.indices ? head.indices[i] : i) * 3
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), m = new Vector3(), n = new Vector3()
  let made = 0
  const total = growths.reduce((s, g) => s + g.share, 0)

  // A close cap in the hair's colour, so no skin (or painted hair) shows between the strands.
  if (what.part === 'hair' && what.style !== 'buzz' && what.style !== 'mohawk') {
    const known = new Map<string, number>(), cap = 0.07
    const put = (p: Vector3, nn: Vector3): number => {
      const key = `${Math.round(p.x * 500)},${Math.round(p.y * 500)},${Math.round(p.z * 500)}`
      let k = known.get(key)
      if (k === undefined) {
        known.set(key, (k = pos.length / 3))
        // It dips under the skin at the hairline, so its edge is a clean curve and not a row of triangles.
        const up = mix(-0.18, cap, ramp(0.12, 0.5, scalpAt(p.x, p.y, p.z)))
        pos.push(p.x + nn.x * up, p.y + nn.y * up, p.z + nn.z * up)
        nor.push(nn.x, nn.y, nn.z)
        col.push(0.42, 0.42, 0.42)
      }
      return k
    }
    for (let t = 0; t < count; t += 3) {
      const [i, j, k] = [at(t), at(t + 1), at(t + 2)]
      a.fromArray(P, i); b.fromArray(P, j); c.fromArray(P, k)
      m.copy(a).add(b).add(c).multiplyScalar(1 / 3)
      if (m.y < -9 || Math.max(...[a, b, c, m].map((p) => scalpAt(p.x, p.y, p.z))) < 0.1) continue
      n.crossVectors(b.clone().sub(a), c.clone().sub(a)).normalize()
      if (n.x * m.x + n.y * (m.y - 1) + n.z * (m.z + 1) < 0) continue
      // Big triangles are cut up, so the edge follows the hairline whatever the mesh.
      const N = Math.max(1, Math.min(16, Math.ceil(Math.sqrt(Math.max(a.distanceToSquared(b), b.distanceToSquared(c), a.distanceToSquared(c))) / 0.4)))
      const corner = (u: number, v: number): number => put(m.copy(a).addScaledVector(e1, u / N).addScaledVector(e2, v / N), n)
      const e1 = b.clone().sub(a), e2 = c.clone().sub(a)
      for (let u = 0; u < N; u++) for (let v = 0; v < N - u; v++) {
        idx.push(corner(u, v), corner(u + 1, v), corner(u, v + 1))
        if (u + v < N - 1) idx.push(corner(u + 1, v), corner(u + 1, v + 1), corner(u, v + 1))
      }
    }
  }

  for (const { share, g } of growths) {
    // Roots: triangles by area times how much grows there.
    const tris: number[] = [], sums: number[] = []
    let sum = 0
    for (let t = 0; t < count; t += 3) {
      a.fromArray(P, at(t))
      if (a.y < -16) continue
      b.fromArray(P, at(t + 1)); c.fromArray(P, at(t + 2))
      m.copy(a).add(b).add(c).multiplyScalar(1 / 3)
      n.crossVectors(b.clone().sub(a), c.clone().sub(a))
      const area = n.length()
      if (!(area > 1e-12)) continue
      // More roots along the hairline at the front, where nothing in front of them hides the scalp.
      const line = what.part === 'hair' && m.z > 0 ? 1 + 1.8 * (1 - scalpAt(m.x, m.y - 1.3, m.z)) : 1
      const w = g.mask(m, n.multiplyScalar(1 / area)) * area * line
      if (!(w > 0)) continue
      sum += w
      tris.push(t)
      sums.push(sum)
    }
    if (!tris.length) continue
    const want = Math.round((strands * share) / total)
    const q = new Vector3(), d = new Vector3(), o = new Vector3(), way = new Vector3(), out = new Vector3(), side = new Vector3()
    for (let s = 0; s < want; s++) {
      const r = rnd() * sum
      let lo = 0, hi = sums.length - 1
      while (lo < hi) {
        const h = (lo + hi) >> 1
        if (sums[h] < r) lo = h + 1
        else hi = h
      }
      const t = tris[lo]
      let u = rnd(), v = rnd()
      if (u + v > 1) { u = 1 - u; v = 1 - v }
      a.fromArray(P, at(t)); b.fromArray(P, at(t + 1)); c.fromArray(P, at(t + 2))
      const root = a.clone().addScaledVector(b.clone().sub(a), u).addScaledVector(c.clone().sub(a), v)
      n.crossVectors(b.clone().sub(a), c.clone().sub(a)).normalize()
      const length = g.length(root, rnd)
      if (!(length > 0.05)) continue
      const jitter = (k: number): number => (rnd() + rnd() + rnd() - 1.5) * k
      g.comb(root, root, way).normalize()
      d.copy(n).multiplyScalar(g.rise(root)).addScaledVector(way, 0.6).add(o.set(jitter(0.3), jitter(0.3), jitter(0.3))).normalize()
      const path = [root.clone().addScaledVector(n, -0.08)]
      const step = length / g.segments
      q.copy(path[0])
      for (let i = 0; i < g.segments; i++) {
        q.addScaledVector(d, step)
        const need = Math.min(g.lift * (1 + i * 0.3), 1.4)
        let far = body.near(q, out)
        if (far !== null && far < need) {
          q.addScaledVector(out, (need - far) * 0.85)
          far = need
        }
        path.push(q.clone())
        g.comb(q, root, way)
        // Along the skin while close to it, free once clear.
        if (far !== null) {
          const into = way.dot(out)
          if (into < 0) way.addScaledVector(out, -into)
        }
        way.normalize()
        d.multiplyScalar(g.stiff).addScaledVector(way, 1 - g.stiff)
        d.y -= g.gravity
        d.normalize()
      }
      if (g.parted && path.some((x) => overFace(x) > 0.5 && Math.abs(x.x) < 5.4 && x.y < 4.6)) continue
      const curl = g.curl ?? 0
      side.crossVectors(n, way)
      if (side.lengthSq() < 1e-4) side.set(1, 0, 0)
      side.normalize().add(o.set(jitter(0.5), jitter(0.5), jitter(0.5))).normalize()
      if (curl > 0) {
        // Neighbours curl together: the phase goes by where the root is.
        const phase = Math.sin(root.x * 0.9 + 3) * 4 + Math.cos(root.z * 0.8 + root.y) * 4 + rnd() * 0.9, turns = (g.turns ?? 0.22) * 2 * Math.PI
        const e = new Vector3(), f = new Vector3()
        for (let i = 1; i < path.length; i++) {
          e.copy(path[i]).sub(path[i - 1]).normalize()
          f.crossVectors(e, side).normalize()
          const w = phase + turns * i * step, r2 = curl * 1.1 * Math.min(1, (i * step) / 1.5)
          path[i] = path[i].clone().addScaledVector(side, Math.cos(w) * r2).addScaledVector(f, Math.sin(w) * r2)
        }
      }
      tube(path, side, g.width * thick * mix(0.75, 1.25, rnd()), mix(0.72, 1.12, rnd()))
      made++
    }
  }

  function tube(path: Vector3[], wide: Vector3, half: number, shade: number): void {
    const first = pos.length / 3, t = new Vector3(), w = new Vector3(), h = new Vector3(), last = path.length - 1
    for (let i = 0; i <= last; i++) {
      t.copy(path[Math.min(last, i + 1)]).sub(path[Math.max(0, i - 1)]).normalize()
      w.copy(wide).addScaledVector(t, -wide.dot(t))
      if (w.lengthSq() < 1e-6) w.set(t.y, -t.x, 0.1)
      w.normalize()
      h.crossVectors(t, w)
      const r = half * Math.max(0.02, (1 - i / last) ** 0.5)
      const light = shade * mix(0.62, 1, Math.min(1, (i / last) * 2.2))
      for (let k = 0; k < SIDES; k++) {
        const an = (k / SIDES) * 2 * Math.PI, ca = Math.cos(an), sa = Math.sin(an)
        pos.push(path[i].x + (w.x * ca + h.x * sa * 0.45) * r, path[i].y + (w.y * ca + h.y * sa * 0.45) * r, path[i].z + (w.z * ca + h.z * sa * 0.45) * r)
        const nx = w.x * ca * 0.45 + h.x * sa, ny = w.y * ca * 0.45 + h.y * sa, nz = w.z * ca * 0.45 + h.z * sa, l = Math.hypot(nx, ny, nz) || 1
        nor.push(nx / l, ny / l, nz / l)
        col.push(light, light, light)
        if (i < last) {
          const A = first + i * SIDES + k, B = first + i * SIDES + ((k + 1) % SIDES)
          idx.push(A, B, B + SIDES, A, B + SIDES, A + SIDES)
        }
      }
    }
  }

  return { positions: new Float32Array(pos), normals: new Float32Array(nor), colors: new Float32Array(col), indices: new Uint32Array(idx), strands: made }
}
