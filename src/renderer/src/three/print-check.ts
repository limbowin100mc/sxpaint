// Checks a solid for 3D printing: closed (every edge shared by two
// triangles), facing out, thick enough, and how much hangs over thin air.
// Pure geometry on triangles in millimetres with z up (the printer's bed),
// so it runs in the unit tests too.

import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'

export interface PrintOptions {
  /** Thinnest wall that prints, mm. Default 0.8. */
  minWall?: number
  /** Steepest overhang that prints without supports, degrees from vertical. Default 45. */
  maxOverhang?: number
  /** Points sampled for wall thickness. Default 1500. */
  samples?: number
  seed?: number
}

export interface PrintReport {
  triangles: number
  /** Edges with one triangle (holes) and with three or more (bad joins). */
  openEdges: number
  badEdges: number
  closed: boolean
  /** cm³; negative when the surface faces inward. */
  volume: number
  insideOut: boolean
  size: { x: number; y: number; z: number }
  /** Wall thickness, mm: the thinnest found, and the share of the surface under minWall. */
  thinnest: number | null
  thinShare: number
  /** Share of the surface (by area) that hangs out further than maxOverhang, above the bed. */
  overhangShare: number
  /** Separate pieces (by shared points). */
  parts: number
}

/** Rounds points to a grid so the same corner from neighbouring triangles is one point. */
function weld(pos: Float32Array, tol: number): { verts: Float32Array; idx: Uint32Array } {
  const map = new Map<string, number>()
  const verts: number[] = []
  const idx = new Uint32Array(pos.length / 3)
  const q = 1 / tol
  for (let i = 0; i < idx.length; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    const key = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`
    let v = map.get(key)
    if (v === undefined) {
      v = verts.length / 3
      map.set(key, v)
      verts.push(x, y, z)
    }
    idx[i] = v
  }
  return { verts: new Float32Array(verts), idx }
}

function mulberry(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** `pos`: three corners per triangle (not indexed), mm, z up. */
export function checkSolid(pos: Float32Array, opts: PrintOptions = {}): PrintReport {
  const minWall = opts.minWall ?? 0.8
  const maxOverhang = ((opts.maxOverhang ?? 45) * Math.PI) / 180
  const nTri = pos.length / 9
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], pos[i + k])
      hi[k] = Math.max(hi[k], pos[i + k])
    }
  }
  if (!nTri) lo = hi = [0, 0, 0]
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1
  const { verts, idx } = weld(pos, Math.max(1e-5, diag * 1e-6))

  // Edges: how many triangles use each, and pieces by shared points.
  const edges = new Map<number, number>()
  const nV = verts.length / 3
  const parent = new Int32Array(nV).map((_, i) => i)
  const find = (a: number): number => {
    while (parent[a] !== a) a = parent[a] = parent[parent[a]]
    return a
  }
  for (let t = 0; t < nTri; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2]
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const key = u < v ? u * nV + v : v * nV + u
      edges.set(key, (edges.get(key) ?? 0) + 1)
      parent[find(u)] = find(v)
    }
  }
  let openEdges = 0, badEdges = 0
  for (const n of edges.values()) {
    if (n === 1) openEdges++
    else if (n > 2) badEdges++
  }
  const roots = new Set<number>()
  for (let t = 0; t < nTri; t++) roots.add(find(idx[t * 3]))

  // Volume (divergence theorem), area, overhangs.
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3()
  let vol = 0, area = 0, over = 0
  const areas = new Float64Array(nTri)
  const bed = lo[2] + Math.max(0.2, diag * 1e-3)
  for (let t = 0; t < nTri; t++) {
    a.fromArray(pos, t * 9)
    b.fromArray(pos, t * 9 + 3)
    c.fromArray(pos, t * 9 + 6)
    vol += a.dot(new Vector3().crossVectors(b, c)) / 6
    n.subVectors(b, a).cross(new Vector3().subVectors(c, a))
    const ar = n.length() / 2
    areas[t] = ar
    area += ar
    if (ar < 1e-12) continue
    n.normalize()
    // Facing down more steeply than allowed, and not lying on the bed.
    if (-n.z > Math.cos(maxOverhang) + 1e-6 && Math.max(a.z, b.z, c.z) > bed) over += ar
  }
  const insideOut = vol < 0

  // Wall thickness: from points on the surface, the distance in through the solid to the far side.
  let thinnest: number | null = null, thinArea = 0, sampled = 0
  if (nTri && openEdges === 0) {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(verts, 3))
    g.setIndex(new BufferAttribute(idx, 1))
    const bvh = new MeshBVH(g)
    const rand = mulberry(opts.seed ?? 3)
    const cum = new Float64Array(nTri)
    let run = 0
    for (let t = 0; t < nTri; t++) cum[t] = run += areas[t]
    const count = Math.min(opts.samples ?? 1500, nTri * 8)
    const ray = new Ray(), p = new Vector3()
    const eps = Math.max(1e-4, diag * 1e-5)
    for (let s = 0; s < count; s++) {
      const r = rand() * run
      let l = 0, h = nTri - 1
      while (l < h) {
        const m = (l + h) >> 1
        if (cum[m] < r) l = m + 1
        else h = m
      }
      const t = l
      if (areas[t] < 1e-12) continue
      a.fromArray(pos, t * 9)
      b.fromArray(pos, t * 9 + 3)
      c.fromArray(pos, t * 9 + 6)
      n.subVectors(b, a).cross(new Vector3().subVectors(c, a)).normalize()
      if (insideOut) n.negate()
      let u = rand(), v = rand()
      if (u + v > 1) [u, v] = [1 - u, 1 - v]
      p.copy(a).addScaledVector(new Vector3().subVectors(b, a), u).addScaledVector(new Vector3().subVectors(c, a), v)
      ray.origin.copy(p).addScaledVector(n, -eps)
      ray.direction.copy(n).negate()
      const hit = bvh.raycastFirst(ray, DoubleSide)
      if (!hit) continue
      const d = hit.distance + eps
      sampled++
      if (thinnest === null || d < thinnest) thinnest = d
      if (d < minWall) thinArea++
    }
    g.dispose()
  }
  return {
    triangles: nTri,
    openEdges,
    badEdges,
    closed: openEdges === 0 && badEdges === 0,
    volume: Math.round((vol / 1000) * 1000) / 1000,
    insideOut,
    size: { x: +(hi[0] - lo[0]).toFixed(2), y: +(hi[1] - lo[1]).toFixed(2), z: +(hi[2] - lo[2]).toFixed(2) },
    thinnest: thinnest === null ? null : +thinnest.toFixed(3),
    thinShare: sampled ? +(thinArea / sampled).toFixed(3) : 0,
    overhangShare: area ? +(over / area).toFixed(3) : 0,
    parts: roots.size
  }
}
