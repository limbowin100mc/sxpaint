// Raised detail along seams. Two sides of a box edge or a texture seam read
// their heights from different parts of a picture, and rarely agree: welded only
// at the edge, bricks end there in thin lips and torn walls. Here both sides
// settle on one height along the edge and reach it over a band as wide as the
// relief is deep. The same around a pole, where a picture is squeezed to a point.
import { sampleHeight, type HeightMap } from './displace'

export interface SeamMesh {
  /** Points of each corner in true pixels, by its place. */
  points: Float32Array
  /** Each corner's place, texture coordinate and direction. */
  place: Uint32Array
  uv: Float32Array
  dir: Float32Array
  /** Corners of the triangles, `count` triangles. */
  tri: Uint32Array
  count: number
  corners: number
  places: number
}

export interface Seams {
  /** The stretch of surface each triangle belongs to: whatever hangs together without a seam. */
  patch: Uint32Array
  /** How wide the band is, true pixels. */
  band: number
  /** A height of the picture as the surface should have it here. */
  blend(patch: number, x: number, y: number, z: number, h: number): number
  /** Whether a box of true pixels may reach into a band. */
  touches(patch: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean
}

const step01 = (v: number): number => {
  const t = Math.max(0, Math.min(1, v))
  return t * t * (3 - 2 * t)
}
const ramp = (a: number, b: number, v: number): number => step01((v - a) / (b - a))

/** Samples across the band when a side is asked what it looks like near the edge. */
const ACROSS = 8
const MAX_SAMPLES = 200_000

/** `corner`: the triangle corner the edge starts at on this side; `flip`: it runs from b to a there. */
interface Side { corner: number; flip: boolean; patch: number }
interface Edge { a: number; b: number; length: number; sides: [Side, Side]; hard: boolean; chain: number }
interface Chain {
  edges: { edge: Edge; back: boolean; first: number }[]
  closed: boolean
  /** The agreed height and how much it counts, sample by sample. */
  H: Float32Array
  T: Float32Array
}

/**
 * Finds the seams that need it. Null when there are none: nothing to agree on.
 * `depth` is the pixels the whole relief takes up, `amount` pixels per height 1.
 */
export function findSeams(m: SeamMesh, map: HeightMap, amount: number, depth: number, finest: number): Seams | null {
  const strength = Math.abs(amount)
  // Shallower than half a face it can't tear anything.
  if (!(depth > finest / 2)) return null
  let reach = 0
  for (let i = 0; i < m.points.length; i++) reach = Math.max(reach, Math.abs(m.points[i]))
  const B = Math.min(Math.max(depth, finest * 2), Math.max(finest * 2, reach * 0.4))

  // ── Stretches of surface ──
  const up = new Uint32Array(m.corners)
  for (let i = 0; i < up.length; i++) up[i] = i
  const root = (i: number): number => {
    while (up[i] !== i) i = up[i] = up[up[i]]
    return i
  }
  for (let t = 0; t < m.count; t++) for (let k = 1; k < 3; k++) {
    const a = root(m.tri[t * 3]), b = root(m.tri[t * 3 + k])
    if (a !== b) up[Math.max(a, b)] = Math.min(a, b)
  }
  const names = new Map<number, number>()
  const patch = new Uint32Array(m.count)
  for (let t = 0; t < m.count; t++) {
    const r = root(m.tri[t * 3])
    let n = names.get(r)
    if (n === undefined) names.set(r, (n = names.size))
    patch[t] = n
  }

  // ── Poles: places where one stretch has the picture's coordinates four times over or more ──
  const P = m.points, uv = m.uv
  const apart = (a: number, b: number): boolean => a !== b && (Math.abs(uv[a * 2] - uv[b * 2]) > 1e-4 || Math.abs(uv[a * 2 + 1] - uv[b * 2 + 1]) > 1e-4)
  const head = new Int32Array(m.places).fill(-1), next = new Int32Array(m.corners)
  for (let w = m.corners - 1; w >= 0; w--) {
    next[w] = head[m.place[w]]
    head[m.place[w]] = w
  }
  const pole = new Uint8Array(m.places)
  for (let p = 0; p < m.places; p++) {
    let n = 0
    for (let w = head[p]; w >= 0; w = next[w]) {
      let fresh = true
      for (let v = head[p]; v !== w && fresh; v = next[v]) fresh = apart(v, w)
      if (fresh && root(w) === root(head[p])) n++
    }
    if (n >= 4) pole[p] = 1
  }

  // ── Edges whose sides read the picture in different spots ──
  const seen = new Map<number, number>()
  /** The corner that starts the same edge on the triangle next door, where the picture carries on across it. */
  const twin = new Int32Array(m.count * 3).fill(-1)
  const edges: Edge[] = []
  const at = (p: number): [number, number, number] => [P[p * 3], P[p * 3 + 1], P[p * 3 + 2]]
  for (let c = 0; c < m.count * 3; c++) {
    const t = c - (c % 3), wa = m.tri[c], wb = m.tri[t + ((c + 1) % 3)]
    const pa = m.place[wa], pb = m.place[wb], a = Math.min(pa, pb), b = Math.max(pa, pb)
    const key = a * m.places + b, other = seen.get(key)
    if (other === undefined) {
      seen.set(key, c)
      continue
    }
    if (other < 0) continue
    seen.set(key, -1)
    const ot = other - (other % 3)
    let oa = m.tri[other], ob = m.tri[ot + ((other + 1) % 3)]
    const same = m.place[oa] === pa
    if (!same) [oa, ob] = [ob, oa]
    const da = apart(wa, oa), db = apart(wb, ob)
    if (!da && !db) {
      twin[c] = other
      twin[other] = c
      continue
    }
    if (!(da && db) && !(da && !pole[pa]) && !(db && !pole[pb])) continue
    const sides: [Side, Side] = [{ corner: other, flip: m.place[m.tri[other]] !== a, patch: patch[ot / 3] }, { corner: c, flip: pa !== a, patch: patch[t / 3] }]
    const A = at(a), Z = at(b)
    let facing = 1
    for (const [x, y] of [[wa, oa], [wb, ob]]) facing = Math.min(facing, m.dir[x * 3] * m.dir[y * 3] + m.dir[x * 3 + 1] * m.dir[y * 3 + 1] + m.dir[x * 3 + 2] * m.dir[y * 3 + 2])
    edges.push({ a, b, length: Math.hypot(Z[0] - A[0], Z[1] - A[1], Z[2] - A[2]), sides, hard: facing < 0.94, chain: -1 })
  }

  // ── Walking over the surface ──
  const O = [0, 0, 0], D = [0, 0, 0], normal = [0, 0, 0]
  const ways = new Float64Array(ACROSS * 2)
  /**
   * Goes straight on from O (in triangle t) along D, over the edges it comes to,
   * and notes the picture's coordinates at even steps up to `far`. `normal` ends
   * up as the way the surface faces there.
   */
  const walk = (t: number, far: number): void => {
    let gone = 0, j = 0
    for (let hop = 0; hop < 200; hop++) {
      const w = [m.tri[t * 3], m.tri[t * 3 + 1], m.tri[t * 3 + 2]], q = w.map((v) => m.place[v] * 3)
      const e = [0, 1, 2].map((k) => P[q[1] + k] - P[q[0] + k]), f = [0, 1, 2].map((k) => P[q[2] + k] - P[q[0] + k]), o = [0, 1, 2].map((k) => O[k] - P[q[0] + k])
      const ee = e[0] * e[0] + e[1] * e[1] + e[2] * e[2], ff = f[0] * f[0] + f[1] * f[1] + f[2] * f[2], ef = e[0] * f[0] + e[1] * f[1] + e[2] * f[2]
      const det = ee * ff - ef * ef
      if (!(det > 1e-12 * ee * ff)) break
      const part = (v: number[]): [number, number] => {
        const a = v[0] * e[0] + v[1] * e[1] + v[2] * e[2], b = v[0] * f[0] + v[1] * f[1] + v[2] * f[2]
        return [(a * ff - b * ef) / det, (b * ee - a * ef) / det]
      }
      const [b1, b2] = part(o), [d1, d2] = part(D)
      const B0 = [1 - b1 - b2, b1, b2], D0 = [-d1 - d2, d1, d2]
      normal[0] = e[1] * f[2] - e[2] * f[1]
      normal[1] = e[2] * f[0] - e[0] * f[2]
      normal[2] = e[0] * f[1] - e[1] * f[0]
      // The corner whose far side it leaves through.
      let out = -1, len = Infinity
      for (let k = 0; k < 3; k++) if (D0[k] < -1e-12) {
        const l = Math.max(0, -B0[k] / D0[k])
        if (l < len) {
          len = l
          out = k
        }
      }
      // The edge opposite corner k starts at corner k + 1.
      const c = out < 0 ? -1 : t * 3 + ((out + 1) % 3), over = c < 0 ? -1 : twin[c]
      const until = over < 0 ? far : Math.min(far, gone + len)
      for (; j < ACROSS; j++) {
        const at = (far * (j + 0.5)) / ACROSS
        if (at > until) break
        const l = at - gone, x = B0[0] + D0[0] * l, y = B0[1] + D0[1] * l, z = B0[2] + D0[2] * l
        ways[j * 2] = uv[w[0] * 2] * x + uv[w[1] * 2] * y + uv[w[2] * 2] * z
        ways[j * 2 + 1] = uv[w[0] * 2 + 1] * x + uv[w[1] * 2 + 1] * y + uv[w[2] * 2 + 1] * z
      }
      if (until >= far || over < 0) break
      // Over the edge: the same angle to it on the other side.
      gone += len
      const a = m.place[m.tri[c]] * 3, b = m.place[m.tri[t * 3 + ((out + 2) % 3)]] * 3, n = (over / 3) | 0
      const line = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], ll = Math.hypot(...line) || 1
      const third = m.place[m.tri[n * 3 + ((over + 2) % 3)]] * 3
      const go = [P[third] - P[a], P[third + 1] - P[a + 1], P[third + 2] - P[a + 2]]
      const s = (go[0] * line[0] + go[1] * line[1] + go[2] * line[2]) / (ll * ll)
      for (let k = 0; k < 3; k++) go[k] -= s * line[k]
      const gl = Math.hypot(...go)
      if (!(gl > 1e-9)) break
      const along = (D[0] * line[0] + D[1] * line[1] + D[2] * line[2]) / ll, across = Math.sqrt(Math.max(0, 1 - along * along))
      for (let k = 0; k < 3; k++) {
        O[k] += D[k] * len
        D[k] = (line[k] / ll) * along + (go[k] / gl) * across
      }
      t = n
    }
    // Lost its way on a broken triangle: as far as it got.
    for (; j < ACROSS; j++) {
      ways[j * 2] = j ? ways[j * 2 - 2] : uv[m.tri[t * 3] * 2]
      ways[j * 2 + 1] = j ? ways[j * 2 - 1] : uv[m.tri[t * 3] * 2 + 1]
    }
    const l = Math.hypot(...normal) || 1
    for (let k = 0; k < 3; k++) normal[k] /= l
  }

  // ── Chains: edges that carry on in one line ──
  const touching = new Map<number, Edge[]>()
  for (const e of edges) for (const p of [e.a, e.b]) {
    const l = touching.get(p)
    if (l) l.push(e)
    else touching.set(p, [e])
  }
  /** The edge that goes on from e at place p, unless the line ends or turns there. */
  const onward = (e: Edge, p: number): Edge | null => {
    const l = touching.get(p)!
    if (l.length !== 2) return null
    const f = l[0] === e ? l[1] : l[0]
    const o = at(p), x = at(e.a === p ? e.b : e.a), y = at(f.a === p ? f.b : f.a)
    const dot = (o[0] - x[0]) * (y[0] - o[0]) + (o[1] - x[1]) * (y[1] - o[1]) + (o[2] - x[2]) * (y[2] - o[2])
    return dot > 0.7 * e.length * f.length ? f : null
  }
  let total = 0
  for (const e of edges) total += e.length
  const gap = Math.max(Math.min(finest, B / 4), total / MAX_SAMPLES)
  const chains: Chain[] = []
  for (const start of edges) {
    if (start.chain >= 0) continue
    // Back to where the line begins, or all the way round.
    let first = start, from = start.a
    for (let e: Edge | null = onward(start, from); e && e !== start; e = onward(first, from)) {
      first = e
      from = e.a === from ? e.b : e.a
    }
    const list: Chain['edges'] = []
    let n = 0, closed = false
    for (let e: Edge | null = first, p = from; e; ) {
      e.chain = chains.length
      list.push({ edge: e, back: e.b === p, first: n })
      n += Math.max(1, Math.ceil(e.length / gap))
      p = e.a === p ? e.b : e.a
      const go: Edge | null = onward(e, p)
      closed = go === first
      e = go && go.chain < 0 ? go : null
    }
    chains.push(agree(list, closed, n))
  }

  /** The height along a chain: what both sides look like near it, not just the line itself, where half a joint may run. */
  function agree(list: Chain['edges'], closed: boolean, n: number): Chain {
    const N = n + 1
    const H = new Float32Array(N), own = [new Float32Array(N), new Float32Array(N)], steep = new Float32Array(N), count = new Uint8Array(N), hard = new Uint8Array(N), differ = new Float32Array(N)
    // Sides are told apart by the edge itself: along a chain the first may become the second, which only flips the difference.
    let turned = false
    for (let i = 0; i < list.length; i++) {
      const { edge, back, first } = list[i]
      const parts = Math.max(1, Math.ceil(edge.length / gap))
      if (i) {
        const was = list[i - 1].edge
        if (edge.sides[0].patch !== edge.sides[1].patch && was.sides[0].patch !== was.sides[1].patch) turned = (edge.sides[0].patch !== was.sides[0].patch) !== turned
      }
      for (let j = 0; j <= parts; j++) {
        const k = back ? 1 - j / parts : j / parts, o = first + j
        const mean: number[] = [], face: number[] = []
        let rise = 0
        for (let q = 0; q < 2; q++) {
          const { corner, flip } = edge.sides[q], t = (corner / 3) | 0, f = flip ? 1 - k : k
          const wa = m.tri[corner], wb = m.tri[t * 3 + ((corner + 1) % 3)], wc = m.tri[t * 3 + ((corner + 2) % 3)]
          const a = m.place[wa] * 3, b = m.place[wb] * 3, c = m.place[wc] * 3
          const h0 = sampleHeight(map, uv[wa * 2] * (1 - f) + uv[wb * 2] * f, uv[wa * 2 + 1] * (1 - f) + uv[wb * 2 + 1] * f)
          // Straight in from the edge.
          let ll = 0, s = 0
          for (let x = 0; x < 3; x++) {
            const e = P[b + x] - P[a + x]
            O[x] = P[a + x] + e * f
            D[x] = P[c + x] - P[a + x]
            ll += e * e
            s += e * D[x]
          }
          for (let x = 0; x < 3; x++) D[x] -= ((P[b + x] - P[a + x]) * s) / ll
          const dl = Math.hypot(...D) || 1
          for (let x = 0; x < 3; x++) D[x] /= dl
          walk(t, B)
          face.push(...normal)
          let sum = 0
          for (let r = 0; r < ACROSS; r++) {
            const h = sampleHeight(map, ways[r * 2], ways[r * 2 + 1])
            sum += h
            rise = Math.max(rise, (Math.abs(h - h0) * strength) / ((B * (r + 0.5)) / ACROSS + finest))
          }
          mean.push(sum / ACROSS)
          own[turned ? 1 - q : q][o] += h0
        }
        // A joint that runs along a corner has no room there; along a flat seam it belongs.
        const turn = 1 - (face[0] * face[3] + face[1] * face[4] + face[2] * face[5])
        steep[o] = Math.max(steep[o], rise * ramp(0.1, 0.35, turn))
        if (edge.hard) hard[o] = 1
        // Where one side is much higher it goes on round the edge; small differences meet in the middle.
        const mid = (mean[0] + mean[1]) / 2, wide = Math.abs(mean[0] - mean[1])
        // Over a hard edge the higher side wins sooner: a joint that ran out through a solid rim would notch it.
        H[o] += mid + (wide / 2) * (edge.hard ? ramp(0.06, 0.3, (wide * strength) / depth) : ramp(0.25, 0.75, (wide * strength) / depth))
        differ[o] = Math.max(differ[o], (wide * strength) / depth)
        count[o]++
      }
    }
    if (closed) {
      for (const a of [H, own[0], own[1]]) a[0] = a[n] = a[0] + a[n]
      steep[0] = steep[n] = Math.max(steep[0], steep[n])
      hard[0] = hard[n] = hard[0] | hard[n]
      differ[0] = differ[n] = Math.max(differ[0], differ[n])
      count[0] = count[n] = count[0] + count[n]
    }
    for (let i = 0; i < N; i++) {
      H[i] /= count[i]
      own[0][i] /= count[i]
      own[1][i] /= count[i]
    }
    const w = Math.max(1, Math.round(B / gap))
    const get = (a: ArrayLike<number>, i: number): number => a[closed ? (((i % n) + n) % n) : Math.max(0, Math.min(n, i))]
    const most = (a: ArrayLike<number>, by: number, sign: 1 | -1): Float32Array => {
      const out = new Float32Array(N).fill(-Infinity)
      for (let i = 0; i < N; i++) for (let j = -by; j <= by; j++) out[i] = Math.max(out[i], sign * get(a, i + j))
      return out.map((v) => sign * v)
    }
    const even = (a: ArrayLike<number>, by: number): Float32Array => {
      const out = new Float32Array(N)
      for (let i = 0; i < N; i++) for (let j = -by; j <= by; j++) out[i] += get(a, i + j) / (2 * by + 1)
      return out
    }
    // Joints that run out over a hard edge on one side only would leave it chewed: it closes over them.
    // A groove both sides have goes on round the edge.
    {
      const by = Math.round(w * 1.5), full = even(most(most(H, by, 1), by, -1), w), one = even(most(differ, by, 1), w)
      for (let i = 0; i < N; i++) if (hard[i]) H[i] += Math.max(0, full[i] - H[i]) * ramp(0.25, 0.5, one[i])
    }
    // A step narrower than the faces would come out as a comb.
    for (let pass = 0; pass < 2; pass++) {
      const was = H.slice(), end = closed ? n - 1 : 1
      for (let i = closed ? 0 : 1; i < (closed ? N : N - end); i++) H[i] = (was[i ? i - 1 : end] + 2 * was[i] + was[i < n ? i + 1 : 1]) / 4
    }
    // ── How much it is needed ──
    const need = new Float32Array(N), diff = new Float32Array(N)
    for (let i = 0; i < N; i++) diff[i] = own[0][i] - own[1][i]
    for (let i = 0; i < N; i++) {
      if (hard[i]) {
        // A side that is lower all along simply ends there; one that keeps changing tears.
        let lo = Infinity, hi = -Infinity
        for (let j = -w; j <= w; j++) {
          const d = get(diff, i + j)
          lo = Math.min(lo, d)
          hi = Math.max(hi, d)
        }
        need[i] = Math.max(ramp(0.5, 1, steep[i]), ramp(0.3, 0.8, ((hi - lo) * strength) / B))
      } else need[i] = Math.max(ramp(0.7, 1.6, steep[i]), ramp(0.02, 0.12, (Math.abs(diff[i]) * strength) / B))
    }
    // Spread, then smoothed, so it never switches on in the middle of a brick.
    return { edges: list, closed, H, T: even(most(need, w, 1), w) }
  }

  // ── Poles ──
  // The triangles that meet at one read the picture in a zigzag: even up to their far ends, then by and by the picture again.
  const widest = B * 2.6
  const poles: { x: number; y: number; z: number; H: number; T: number; patch: number; core: number; wide: number }[] = []
  {
    const ring = new Map<number, { h: number[]; w: number[]; patch: number; core: number }>()
    for (let c = 0; c < m.count * 3; c++) {
      const p = m.place[m.tri[c]]
      if (!pole[p]) continue
      const o = at(p), x = at(m.place[m.tri[c - (c % 3) + ((c + 1) % 3)]]), d = Math.hypot(x[0] - o[0], x[1] - o[1], x[2] - o[2])
      const r = ring.get(p)
      if (!r) ring.set(p, { h: [], w: [], patch: patch[(c / 3) | 0], core: d })
      else r.core = Math.max(r.core, d)
    }
    for (const r of ring.values()) r.core = Math.max(B * 0.3, Math.min(r.core * 1.05, B * 0.9))
    for (let c = 0; c < m.count * 3; c++) {
      const t = c - (c % 3), p = m.place[m.tri[c]]
      if (!pole[p]) continue
      const b = m.tri[t + ((c + 1) % 3)], d = m.tri[t + ((c + 2) % 3)]
      const o = at(p), X = at(m.place[b]), Y = at(m.place[d])
      const x = [X[0] - o[0], X[1] - o[1], X[2] - o[2]], y = [Y[0] - o[0], Y[1] - o[1], Y[2] - o[2]]
      const lx = Math.hypot(...x), ly = Math.hypot(...y)
      const angle = Math.acos(Math.max(-1, Math.min(1, (x[0] * y[0] + x[1] * y[1] + x[2] * y[2]) / (lx * ly || 1))))
      const r = ring.get(p)!
      for (const q of [0.25, 0.75]) {
        for (let k = 0; k < 3; k++) {
          O[k] = o[k]
          D[k] = (x[k] / (lx || 1)) * (1 - q) + (y[k] / (ly || 1)) * q
        }
        const dl = Math.hypot(...D) || 1
        for (let k = 0; k < 3; k++) D[k] /= dl
        walk((c / 3) | 0, r.core + B * 1.5)
        let sum = 0
        for (let j = 0; j < ACROSS; j++) sum += sampleHeight(map, ways[j * 2], ways[j * 2 + 1])
        r.h.push(sum / ACROSS)
        r.w.push(angle || 1e-6)
      }
    }
    for (const [p, r] of ring) {
      let sum = 0, all = 0, lo = Infinity, hi = -Infinity
      r.h.forEach((h, i) => {
        sum += h * r.w[i]
        all += r.w[i]
        lo = Math.min(lo, h)
        hi = Math.max(hi, h)
      })
      const o = at(p)
      poles.push({ x: o[0], y: o[1], z: o[2], H: sum / all, T: ramp(0.05, 0.25, ((hi - lo) * strength) / depth), patch: r.patch, core: r.core, wide: r.core + B * 1.7 })
    }
  }

  // ── Finding them again by place ──
  const cell = poles.length ? widest : B, off = 2 ** 11
  if (reach / cell > off - 4) return null
  const grid = new Map<number, number[]>()
  const keyOf = (n: number, x: number, y: number, z: number): number => (((x + off) * 4096 + (y + off)) * 4096 + (z + off)) * names.size + n
  const put = (n: number, x: number, y: number, z: number, item: number): void => {
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      const key = keyOf(n, x + i, y + j, z + k), l = grid.get(key)
      if (!l) grid.set(key, [item])
      else if (l[l.length - 1] !== item && !l.includes(item)) l.push(item)
    }
  }
  const segs: { chain: Chain; no: number; back: boolean; first: number; parts: number; x: number; y: number; z: number; ex: number; ey: number; ez: number; ee: number }[] = []
  chains.forEach((chain, no) => {
    for (const { edge, back, first } of chain.edges) {
      const parts = Math.max(1, Math.ceil(edge.length / gap))
      let most = 0
      for (let i = first; i <= first + parts; i++) most = Math.max(most, chain.T[i])
      if (most < 0.01 || !(edge.length > 0)) continue
      const A = at(edge.a), Z = at(edge.b), e = [Z[0] - A[0], Z[1] - A[1], Z[2] - A[2]]
      const item = segs.push({ chain, no, back, first, parts, x: A[0], y: A[1], z: A[2], ex: e[0], ey: e[1], ez: e[2], ee: edge.length * edge.length }) - 1
      const cuts = Math.ceil(edge.length / (cell * 0.9))
      for (const n of new Set([edge.sides[0].patch, edge.sides[1].patch])) for (let i = 0; i <= cuts; i++) {
        put(n, Math.floor((A[0] + (e[0] * i) / cuts) / cell), Math.floor((A[1] + (e[1] * i) / cuts) / cell), Math.floor((A[2] + (e[2] * i) / cuts) / cell), item)
      }
    }
  })
  poles.forEach((p, i) => {
    if (p.T > 0.01) put(p.patch, Math.floor(p.x / cell), Math.floor(p.y / cell), Math.floor(p.z / cell), -1 - i)
  })
  if (!grid.size) return null

  // The nearest spot of each chain around, as they come up: rarely more than three.
  const nearNo: number[] = [], nearD: number[] = [], nearH: number[] = [], nearT: number[] = []
  return {
    patch,
    band: B,
    blend(n, x, y, z, h) {
      const items = grid.get(keyOf(n, Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell)))
      if (!items) return h
      let found = 0
      for (const item of items) {
        let no: number, d: number, H: number, T: number
        if (item < 0) {
          const p = poles[-1 - item]
          no = item
          // Counted in bands, like the rest.
          d = Math.max(0, (Math.hypot(x - p.x, y - p.y, z - p.z) - p.core) / (p.wide - p.core)) * B
          if (d >= B) continue
          H = p.H
          T = p.T
        } else {
          const s = segs[item]
          const px = x - s.x, py = y - s.y, pz = z - s.z
          const k = Math.max(0, Math.min(1, (px * s.ex + py * s.ey + pz * s.ez) / s.ee))
          d = Math.hypot(px - s.ex * k, py - s.ey * k, pz - s.ez * k)
          if (d >= B) continue
          no = s.no
          const at = s.first + (s.back ? 1 - k : k) * s.parts, i = Math.min(s.first + s.parts - 1, Math.floor(at)), f = at - i
          H = s.chain.H[i] * (1 - f) + s.chain.H[i + 1] * f
          T = s.chain.T[i] * (1 - f) + s.chain.T[i + 1] * f
        }
        let i = 0
        while (i < found && nearNo[i] !== no) i++
        if (i < found && nearD[i] <= d) continue
        if (i === found) found++
        nearNo[i] = no
        nearD[i] = d
        nearH[i] = H
        nearT[i] = T
      }
      if (!found) return h
      // Several at a corner: the nearer one counts for more, and on a line itself nothing else does.
      let sum = 0, all = 0, keep = 1
      for (let i = 0; i < found; i++) {
        const f = 1 - step01(nearD[i] / B)
        // A seam that runs into a pole gives way to it.
        const g = (f / (1.0001 - f)) * (nearNo[i] < 0 ? 50 : 1)
        const t = f * nearT[i]
        keep *= 1 - t
        sum += g * nearH[i]
        all += g
      }
      return all > 0 ? h + (sum / all - h) * (1 - keep) : h
    },
    touches(n, x0, y0, z0, x1, y1, z1) {
      const a = Math.floor(x0 / cell), b = Math.floor(x1 / cell), c = Math.floor(y0 / cell), d = Math.floor(y1 / cell), e = Math.floor(z0 / cell), f = Math.floor(z1 / cell)
      // Far larger than a band: it will be asked again in smaller parts.
      if ((b - a + 1) * (d - c + 1) * (f - e + 1) > 20_000) return true
      for (let x = a; x <= b; x++) for (let y = c; y <= d; y++) for (let z = e; z <= f; z++) if (grid.has(keyOf(n, x, y, z))) return true
      return false
    }
  }
}
