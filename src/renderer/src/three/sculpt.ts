// Sculpting: brushes that push a model's vertices around, Blender style. The
// sculptor works in the object's true space (pixels), keeps vertex normals and
// a grid of vertices up to date as it goes, and can add and remove triangles
// under the brush (dynamic topology) so detail goes where it is sculpted.
//
// Without dynamic topology the mesh keeps its faces and texture coordinates:
// only positions change, so sculpting after painting keeps the paint.

import { BufferAttribute, BufferGeometry, DoubleSide, Plane, Ray, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { renderArrays, triangulate, vertexCount, type PolyMesh } from './poly'

export type SculptBrush = 'draw' | 'clay' | 'inflate' | 'grab' | 'smooth' | 'crease' | 'flatten' | 'pinch' | 'snake_hook' | 'mask'
export const SCULPT_BRUSHES: { id: SculptBrush; label: string }[] = [
  { id: 'draw', label: 'Draw' },
  { id: 'clay', label: 'Clay strips' },
  { id: 'inflate', label: 'Inflate' },
  { id: 'grab', label: 'Grab' },
  { id: 'smooth', label: 'Smooth' },
  { id: 'crease', label: 'Crease' },
  { id: 'flatten', label: 'Flatten' },
  { id: 'pinch', label: 'Pinch' },
  { id: 'snake_hook', label: 'Snake hook' },
  { id: 'mask', label: 'Mask' }
]

export type SculptAxis = 'x' | 'y' | 'z'

export interface BrushSettings {
  brush: SculptBrush
  /** Radius in the object's pixels. */
  radius: number
  /** 0 to 1. */
  strength: number
  /** Push in instead of out (draw, clay, inflate, crease); take the mask away (mask). */
  invert?: boolean
  /** Mirror every stroke across this axis of the object. */
  symmetry?: SculptAxis | null
  /** Leave vertices facing away from the view alone. */
  frontOnly?: boolean
  /** Dynamic topology: keep edges near this length (pixels) under the brush. */
  detail?: number
}

export interface SculptRay {
  origin: Vector3
  direction: Vector3
  pressure?: number
}

const AXIS_INDEX: Record<SculptAxis, number> = { x: 0, y: 1, z: 2 }

/** Smooth falloff: 1 at the centre to 0 at the rim. */
const falloff = (t: number): number => (t >= 1 ? 0 : 1 - t * t * (3 - 2 * t))

export class Sculptor {
  /** Positions, normals and mask, with room to grow. */
  P: Float32Array
  N: Float32Array
  M: Float32Array
  nV: number
  /** Triangles as vertex ids; a deleted one starts with -1. */
  T: Int32Array
  nT: number
  private VT: number[][]
  private dead = new Uint8Array(0)
  private grid = new Map<number, number[]>()
  private cell = 1
  /** Each vertex's grid cell key (they pass 2^31: keep them as doubles). */
  private cellOf: Float64Array
  private bvh: MeshBVH | null = null
  private bvhGeo: BufferGeometry | null = null
  private bvhStale = true
  readonly base: PolyMesh
  topologyChanged = false
  /** Bumped when vertices are added or removed, so a live display rebuilds. */
  topologyVersion = 0
  // A stroke in progress.
  private stroke: { s: BrushSettings; last: Vector3 | null; plane: Plane | null; view: Vector3; grab: Map<number, number> | null; grabMirror: Map<number, number> | null; travelled: number; refined: Vector3[] } | null = null

  constructor(mesh: PolyMesh) {
    this.base = mesh
    const nv = vertexCount(mesh)
    const cap = Math.max(16, nv * 2)
    this.P = new Float32Array(cap * 3)
    this.P.set(mesh.pos)
    this.N = new Float32Array(cap * 3)
    this.M = new Float32Array(cap)
    if (mesh.mask) this.M.set(mesh.mask.subarray(0, nv))
    this.nV = nv
    const { corners } = triangulate(mesh)
    const nt = corners.length / 3
    this.T = new Int32Array(Math.max(16, nt * 2) * 3)
    for (let i = 0; i < corners.length; i++) this.T[i] = mesh.verts[corners[i]]
    this.nT = nt
    this.VT = Array.from({ length: nv }, () => [])
    for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) this.VT[this.T[t * 3 + k]].push(t)
    this.dead = new Uint8Array(cap)
    this.cellOf = new Float64Array(cap).fill(-1)
    this.updateNormals(null)
    // A first guess at the grid size: about 1/24 of the model.
    let lo = Infinity, hi = -Infinity
    for (let i = 0; i < nv * 3; i++) {
      lo = Math.min(lo, this.P[i])
      hi = Math.max(hi, this.P[i])
    }
    this.rebin(Math.max(1e-3, (hi - lo) / 24))
  }

  // ── Storage ──────────────────────────────────────────────────────────────

  private growVerts(n: number): void {
    if (n * 3 <= this.P.length) return
    const cap = Math.max(n, (this.P.length / 3) * 2)
    const grow = <A extends Float32Array | Float64Array | Int32Array | Uint8Array>(a: A, k: number, fill = 0): A => {
      const b = new (a.constructor as { new (n: number): A })(cap * k)
      b.set(a)
      if (fill) b.fill(fill as never, a.length)
      return b
    }
    this.P = grow(this.P, 3)
    this.N = grow(this.N, 3)
    this.M = grow(this.M, 1)
    this.dead = grow(this.dead, 1)
    this.cellOf = grow(this.cellOf, 1, -1)
  }

  private growTris(n: number): void {
    if (n * 3 <= this.T.length) return
    const b = new Int32Array(Math.max(n, (this.T.length / 3) * 2) * 3)
    b.set(this.T)
    this.T = b
  }

  private keyAt(x: number, y: number, z: number): number {
    const c = this.cell
    // Packs three signed cell numbers into one double-safe integer.
    return ((Math.floor(x / c) + 4096) * 8192 + (Math.floor(y / c) + 4096)) * 8192 + (Math.floor(z / c) + 4096)
  }

  private rebin(cell: number): void {
    this.cell = cell
    this.grid.clear()
    for (let v = 0; v < this.nV; v++) {
      if (this.dead[v]) continue
      const k = this.keyAt(this.P[v * 3], this.P[v * 3 + 1], this.P[v * 3 + 2])
      this.cellOf[v] = k
      const list = this.grid.get(k)
      if (list) list.push(v)
      else this.grid.set(k, [v])
    }
  }

  private moved(v: number): void {
    const k = this.keyAt(this.P[v * 3], this.P[v * 3 + 1], this.P[v * 3 + 2])
    const old = this.cellOf[v]
    if (k === old) return
    if (old >= 0) {
      const list = this.grid.get(old)
      if (list) {
        const i = list.indexOf(v)
        if (i >= 0) {
          list[i] = list[list.length - 1]
          list.pop()
        }
      }
    }
    this.cellOf[v] = k
    const list = this.grid.get(k)
    if (list) list.push(v)
    else this.grid.set(k, [v])
  }

  private unbin(v: number): void {
    const list = this.grid.get(this.cellOf[v])
    if (list) {
      const i = list.indexOf(v)
      if (i >= 0) {
        list[i] = list[list.length - 1]
        list.pop()
      }
    }
    this.cellOf[v] = -1
  }

  /** Vertices within `r` of `c`, with their distances. */
  near(c: Vector3, r: number, out: { v: number[]; d: number[] } = { v: [], d: [] }): { v: number[]; d: number[] } {
    out.v.length = 0
    out.d.length = 0
    const cs = this.cell
    const span = Math.ceil(r / cs)
    const cx = Math.floor(c.x / cs), cy = Math.floor(c.y / cs), cz = Math.floor(c.z / cs)
    const r2 = r * r
    for (let x = cx - span; x <= cx + span; x++) {
      for (let y = cy - span; y <= cy + span; y++) {
        for (let z = cz - span; z <= cz + span; z++) {
          const list = this.grid.get(((x + 4096) * 8192 + (y + 4096)) * 8192 + (z + 4096))
          if (!list) continue
          for (const v of list) {
            const dx = this.P[v * 3] - c.x, dy = this.P[v * 3 + 1] - c.y, dz = this.P[v * 3 + 2] - c.z
            const d2 = dx * dx + dy * dy + dz * dz
            if (d2 < r2) {
              out.v.push(v)
              out.d.push(Math.sqrt(d2))
            }
          }
        }
      }
    }
    return out
  }

  // ── Normals ──────────────────────────────────────────────────────────────

  /** Recomputes vertex normals: of the given vertices and their neighbours, or of all. */
  updateNormals(verts: Iterable<number> | null): void {
    const P = this.P, N = this.N, T = this.T
    const tris = new Set<number>()
    const vs = new Set<number>()
    if (verts) {
      for (const v of verts) for (const t of this.VT[v]) tris.add(t)
      for (const t of tris) for (let k = 0; k < 3; k++) vs.add(T[t * 3 + k])
      for (const v of vs) for (const t of this.VT[v]) tris.add(t)
      for (const v of vs) N[v * 3] = N[v * 3 + 1] = N[v * 3 + 2] = 0
    } else N.fill(0, 0, this.nV * 3)
    const add = (t: number): void => {
      if (T[t * 3] < 0) return
      const a = T[t * 3] * 3, b = T[t * 3 + 1] * 3, c = T[t * 3 + 2] * 3
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2]
      const wx = P[c] - P[a], wy = P[c + 1] - P[a + 1], wz = P[c + 2] - P[a + 2]
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx
      for (const v of [a, b, c]) {
        if (verts && !vs.has(v / 3)) continue
        N[v] += nx
        N[v + 1] += ny
        N[v + 2] += nz
      }
    }
    if (verts) for (const t of tris) add(t)
    else for (let t = 0; t < this.nT; t++) add(t)
    const norm = (v: number): void => {
      const l = Math.hypot(N[v * 3], N[v * 3 + 1], N[v * 3 + 2]) || 1
      N[v * 3] /= l
      N[v * 3 + 1] /= l
      N[v * 3 + 2] /= l
    }
    if (verts) for (const v of vs) norm(v)
    else for (let v = 0; v < this.nV; v++) norm(v)
  }

  // ── Rays ─────────────────────────────────────────────────────────────────

  private bvhTopo = -1
  private sinceRefit = 0

  private ensureBvh(): MeshBVH {
    if (this.bvh && !this.bvhStale) return this.bvh
    const shares = !!this.bvh && !!this.bvhGeo && this.bvhGeo.getAttribute('position').array === this.P && this.bvhTopo === this.topologyVersion
    if (this.bvh && this.stroke) {
      // Mid-stroke the tree from the stroke's start is close enough (the surface moves a few pixels):
      // rebuilding it on every move made dynamic topology slow. Refit it now and then while it can.
      if (shares && ++this.sinceRefit >= 4) {
        this.bvh.refit()
        this.sinceRefit = 0
      }
      return this.bvh
    }
    if (shares) {
      this.bvh!.refit()
      this.bvhStale = false
      return this.bvh!
    }
    const idx: number[] = []
    for (let t = 0; t < this.nT; t++) if (this.T[t * 3] >= 0) idx.push(this.T[t * 3], this.T[t * 3 + 1], this.T[t * 3 + 2])
    const g = new BufferGeometry()
    // The tree reads the live positions, so moving vertices only needs a refit.
    g.setAttribute('position', new BufferAttribute(this.P, 3))
    g.setIndex(new BufferAttribute(Uint32Array.from(idx), 1))
    this.bvhGeo?.dispose()
    this.bvhGeo = g
    this.bvh = new MeshBVH(g)
    this.bvhTopo = this.topologyVersion
    this.bvhStale = false
    return this.bvh
  }

  /** Where a ray meets the surface, or null. */
  raycast(origin: Vector3, direction: Vector3): { point: Vector3; normal: Vector3; distance: number } | null {
    const hit = this.ensureBvh().raycastFirst(new Ray(origin.clone(), direction.clone().normalize()), DoubleSide)
    if (!hit) return null
    return { point: hit.point.clone(), normal: hit.face ? hit.face.normal.clone() : new Vector3(0, 0, 1), distance: hit.distance }
  }

  // ── Strokes ──────────────────────────────────────────────────────────────

  /** Starts a stroke where the ray meets the model; false when it misses. */
  begin(s: BrushSettings, ray: SculptRay): boolean {
    const hit = this.raycast(ray.origin, ray.direction)
    if (!hit) return false
    const r = Math.max(1e-3, s.radius)
    if (Math.abs(this.cell - r) / r > 0.5) this.rebin(r)
    const view = ray.direction.clone().normalize()
    this.stroke = { s, last: hit.point, plane: new Plane().setFromNormalAndCoplanarPoint(view.clone().negate(), hit.point), view, grab: null, grabMirror: null, travelled: 0, refined: [] }
    if (s.brush === 'grab') {
      this.stroke.grab = this.capture(hit.point, r, s)
      if (s.symmetry) this.stroke.grabMirror = this.capture(mirror(hit.point, s.symmetry), r, s)
    } else this.dab(hit.point, ray.pressure ?? 1)
    return true
  }

  /** Continues the stroke to where the ray points now. */
  drag(ray: SculptRay): void {
    const st = this.stroke
    if (!st) return
    const s = st.s
    const pressure = ray.pressure ?? 1
    if (s.brush === 'grab' || s.brush === 'snake_hook') {
      // These follow the pointer across a plane facing the view.
      const p = new Ray(ray.origin, ray.direction.clone().normalize()).intersectPlane(st.plane!, new Vector3())
      if (!p || !st.last) return
      const delta = p.clone().sub(st.last)
      if (s.brush === 'grab') this.applyGrab(delta)
      else this.snake(st.last, delta, pressure)
      st.last = p
      st.plane!.setFromNormalAndCoplanarPoint(st.view.clone().negate(), p)
      this.bvhStale = true
      return
    }
    const hit = this.raycast(ray.origin, ray.direction)
    if (!hit) return
    const from = st.last ?? hit.point
    const dist = from.distanceTo(hit.point)
    // Dabs every tenth of the radius along the way, so the stroke is even.
    const step = Math.max(1e-3, s.radius * 0.12)
    const n = Math.min(400, Math.floor((st.travelled + dist) / step))
    for (let i = 1; i <= n; i++) {
      const t = (i * step - st.travelled) / Math.max(1e-9, dist)
      this.dab(from.clone().lerp(hit.point, Math.min(1, Math.max(0, t))), pressure)
    }
    st.travelled = (st.travelled + dist) - n * step
    st.last = hit.point
  }

  end(): void {
    this.stroke = null
    this.bvhStale = true
  }

  /** A whole stroke at once, for the MCP tool. */
  strokeAlong(s: BrushSettings, rays: SculptRay[]): boolean {
    if (!rays.length || !this.begin(s, rays[0])) return false
    for (const r of rays.slice(1)) this.drag(r)
    this.end()
    return true
  }

  private weightsAt(c: Vector3, r: number, s: BrushSettings, pressure: number): { v: number[]; w: number[] } {
    const { v, d } = this.near(c, r)
    const w: number[] = []
    const view = this.stroke?.view
    const k = Math.max(0, Math.min(1, s.strength)) * Math.max(0, Math.min(1, pressure))
    for (let i = 0; i < v.length; i++) {
      let x = falloff(d[i] / r) * k
      if (s.brush !== 'mask') x *= 1 - this.M[v[i]]
      if (s.frontOnly && view && this.N[v[i] * 3] * view.x + this.N[v[i] * 3 + 1] * view.y + this.N[v[i] * 3 + 2] * view.z > 0.05) x = 0
      w.push(x)
    }
    return { v, w }
  }

  private capture(c: Vector3, r: number, s: BrushSettings): Map<number, number> {
    const { v, w } = this.weightsAt(c, r, s, 1)
    const m = new Map<number, number>()
    // Grab moves its full distance at the centre: strength sets how much of it, not how quickly.
    for (let i = 0; i < v.length; i++) if (w[i] > 0) m.set(v[i], w[i] / Math.max(1e-6, s.strength))
    return m
  }

  private applyGrab(delta: Vector3): void {
    const st = this.stroke!
    const axis = st.s.symmetry
    const moved = new Set<number>()
    const md = axis ? mirror(delta, axis) : null
    const ai = axis ? AXIS_INDEX[axis] : -1
    const all = new Set<number>([...st.grab!.keys(), ...(st.grabMirror?.keys() ?? [])])
    for (const v of all) {
      const a = st.grab!.get(v) ?? 0, b = st.grabMirror?.get(v) ?? 0
      let dx: number, dy: number, dz: number
      if (a && b && ai >= 0 && Math.abs(this.P[v * 3 + ai]) < this.cell * 0.05) {
        dx = (delta.x * a + md!.x * b) / 2
        dy = (delta.y * a + md!.y * b) / 2
        dz = (delta.z * a + md!.z * b) / 2
        if (ai === 0) dx = 0
        else if (ai === 1) dy = 0
        else dz = 0
      } else if (a >= b) {
        dx = delta.x * a
        dy = delta.y * a
        dz = delta.z * a
      } else {
        dx = md!.x * b
        dy = md!.y * b
        dz = md!.z * b
      }
      this.P[v * 3] += dx
      this.P[v * 3 + 1] += dy
      this.P[v * 3 + 2] += dz
      this.moved(v)
      moved.add(v)
    }
    this.updateNormals(moved)
  }

  private snake(from: Vector3, delta: Vector3, pressure: number): void {
    const s = this.stroke!.s
    const centres: [Vector3, Vector3][] = [[from, delta]]
    if (s.symmetry) centres.push([mirror(from, s.symmetry), mirror(delta, s.symmetry)])
    const moved = new Set<number>()
    for (const [c, d] of centres) {
      const { v, w } = this.weightsAt(c, s.radius, { ...s, strength: 1 }, pressure)
      for (let i = 0; i < v.length; i++) {
        const k = w[i] * Math.max(0.05, s.strength)
        const x = v[i] * 3
        // Follow the pointer, and pinch in a little so the hook stays thin.
        this.P[x] += d.x * k + (c.x - this.P[x]) * k * 0.08
        this.P[x + 1] += d.y * k + (c.y - this.P[x + 1]) * k * 0.08
        this.P[x + 2] += d.z * k + (c.z - this.P[x + 2]) * k * 0.08
        this.moved(v[i])
        moved.add(v[i])
      }
    }
    this.updateNormals(moved)
    if (s.detail) for (const [c] of centres) this.refine(c.clone().add(delta), s.radius * 1.5, s.detail)
  }

  /** One dab of the brush at `c` on the surface (and its mirror). */
  dab(c: Vector3, pressure: number): void {
    const s = this.stroke?.s
    if (!s) return
    this.dabAt(c, pressure, s)
    if (s.symmetry) {
      const m = mirror(c, s.symmetry)
      if (m.distanceTo(c) > s.radius * 0.05) this.dabAt(m, pressure, s)
    }
    this.bvhStale = true
  }

  private dabAt(c: Vector3, pressure: number, s: BrushSettings): void {
    const r = Math.max(1e-3, s.radius)
    if (s.detail && s.brush !== 'mask') {
      // Dabs overlap a lot: refining a little wider each time the brush has moved a third of
      // its radius covers the stroke for a fraction of the work.
      const done = this.stroke?.refined
      if (!done || !done.some((p) => p.distanceToSquared(c) < r * r * 0.11)) {
        this.refine(c, r * 1.2, s.detail)
        done?.push(c.clone())
        if (done && done.length > 8) done.shift()
      }
    }
    const { v, w } = this.weightsAt(c, r, s, pressure)
    if (!v.length) return
    const P = this.P, N = this.N
    // The area's average normal and centre.
    const an = new Vector3(), ac = new Vector3()
    let wsum = 0
    for (let i = 0; i < v.length; i++) {
      const x = v[i] * 3, k = w[i] + 1e-6
      an.x += N[x] * k
      an.y += N[x + 1] * k
      an.z += N[x + 2] * k
      ac.x += P[x] * k
      ac.y += P[x + 1] * k
      ac.z += P[x + 2] * k
      wsum += k
    }
    if (an.lengthSq() < 1e-12) return
    an.normalize()
    ac.multiplyScalar(1 / wsum)
    const sign = s.invert ? -1 : 1
    const moved: number[] = []
    const smoothTo = s.brush === 'smooth' ? this.neighbourMeans(v) : null
    for (let i = 0; i < v.length; i++) {
      const k = w[i]
      if (!k) continue
      const x = v[i] * 3
      switch (s.brush) {
        case 'draw': {
          const d = r * 0.04 * k * sign
          P[x] += an.x * d
          P[x + 1] += an.y * d
          P[x + 2] += an.z * d
          break
        }
        case 'inflate': {
          const d = r * 0.04 * k * sign
          P[x] += N[x] * d
          P[x + 1] += N[x + 1] * d
          P[x + 2] += N[x + 2] * d
          break
        }
        case 'clay': {
          // Fill up to a plane a little above the surface (below it, inverted).
          const off = r * 0.08 * sign
          const h = (P[x] - ac.x) * an.x + (P[x + 1] - ac.y) * an.y + (P[x + 2] - ac.z) * an.z - off
          if (h * sign >= 0) break
          const d = -h * Math.min(1, k * 0.5)
          P[x] += an.x * d
          P[x + 1] += an.y * d
          P[x + 2] += an.z * d
          break
        }
        case 'flatten': {
          const h = (P[x] - ac.x) * an.x + (P[x + 1] - ac.y) * an.y + (P[x + 2] - ac.z) * an.z
          const d = -h * Math.min(1, k * 0.3)
          P[x] += an.x * d
          P[x + 1] += an.y * d
          P[x + 2] += an.z * d
          break
        }
        case 'smooth': {
          const m = smoothTo![i]
          if (!m) break
          const f = Math.min(1, k * 0.5)
          P[x] += (m.x - P[x]) * f
          P[x + 1] += (m.y - P[x + 1]) * f
          P[x + 2] += (m.z - P[x + 2]) * f
          break
        }
        case 'pinch':
        case 'crease': {
          // Toward the brush centre, along the surface.
          let tx = c.x - P[x], ty = c.y - P[x + 1], tz = c.z - P[x + 2]
          const along = tx * an.x + ty * an.y + tz * an.z
          tx -= an.x * along
          ty -= an.y * along
          tz -= an.z * along
          const pk = (s.brush === 'pinch' ? 0.15 : 0.1) * k * (s.brush === 'pinch' ? sign : 1)
          P[x] += tx * pk
          P[x + 1] += ty * pk
          P[x + 2] += tz * pk
          if (s.brush === 'crease') {
            // A crease cuts in (out when inverted) as it pinches.
            const d = -r * 0.03 * k * sign
            P[x] += an.x * d
            P[x + 1] += an.y * d
            P[x + 2] += an.z * d
          }
          break
        }
        case 'mask':
          this.M[v[i]] = Math.max(0, Math.min(1, this.M[v[i]] + (s.invert ? -k : k)))
          continue
        default:
          break
      }
      moved.push(v[i])
    }
    for (const u of moved) this.moved(u)
    if (moved.length) this.updateNormals(moved)
  }

  private neighbourMeans(vs: number[]): (Vector3 | null)[] {
    return vs.map((v) => {
      const seen = new Set<number>()
      const m = new Vector3()
      for (const t of this.VT[v]) {
        for (let k = 0; k < 3; k++) {
          const u = this.T[t * 3 + k]
          if (u === v || u < 0 || seen.has(u)) continue
          seen.add(u)
          m.x += this.P[u * 3]
          m.y += this.P[u * 3 + 1]
          m.z += this.P[u * 3 + 2]
        }
      }
      return seen.size ? m.multiplyScalar(1 / seen.size) : null
    })
  }

  // ── Dynamic topology ─────────────────────────────────────────────────────

  private len(a: number, b: number): number {
    const P = this.P
    return Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2])
  }

  private trisOfEdge(a: number, b: number): number[] {
    const out: number[] = []
    for (const t of this.VT[a]) {
      const T = this.T
      if (T[t * 3] < 0) continue
      if (T[t * 3] === b || T[t * 3 + 1] === b || T[t * 3 + 2] === b) out.push(t)
    }
    return out
  }

  private addVert(x: number, y: number, z: number, mask: number): number {
    this.growVerts(this.nV + 1)
    const v = this.nV++
    this.P[v * 3] = x
    this.P[v * 3 + 1] = y
    this.P[v * 3 + 2] = z
    this.M[v] = mask
    this.dead[v] = 0
    this.VT[v] = []
    this.cellOf[v] = -1
    this.moved(v)
    return v
  }

  private setTri(t: number, a: number, b: number, c: number): void {
    this.T[t * 3] = a
    this.T[t * 3 + 1] = b
    this.T[t * 3 + 2] = c
  }

  private addTri(a: number, b: number, c: number): number {
    this.growTris(this.nT + 1)
    const t = this.nT++
    this.setTri(t, a, b, c)
    this.VT[a].push(t)
    this.VT[b].push(t)
    this.VT[c].push(t)
    return t
  }

  private dropFromVT(v: number, t: number): void {
    const list = this.VT[v]
    const i = list.indexOf(t)
    if (i >= 0) {
      list[i] = list[list.length - 1]
      list.pop()
    }
  }

  /** Splits edge a-b at its middle; both triangles on it become two. */
  private split(a: number, b: number): number {
    const tris = this.trisOfEdge(a, b)
    const P = this.P
    const m = this.addVert((P[a * 3] + P[b * 3]) / 2, (P[a * 3 + 1] + P[b * 3 + 1]) / 2, (P[a * 3 + 2] + P[b * 3 + 2]) / 2, (this.M[a] + this.M[b]) / 2)
    for (let k = 0; k < 3; k++) this.N[m * 3 + k] = (this.N[a * 3 + k] + this.N[b * 3 + k]) / 2
    for (const t of tris) {
      const T = this.T
      // Rotate so the triangle reads (u, w, o) with u-w the split edge.
      let u = T[t * 3], w = T[t * 3 + 1], o = T[t * 3 + 2]
      for (let r = 0; r < 3 && !((u === a && w === b) || (u === b && w === a)); r++) [u, w, o] = [w, o, u]
      this.setTri(t, u, m, o)
      this.dropFromVT(w, t)
      this.VT[m].push(t)
      this.addTri(m, w, o)
    }
    return m
  }

  /** Joins b into a at their middle, if that keeps the surface sound. */
  private collapse(a: number, b: number): boolean {
    const tris = this.trisOfEdge(a, b)
    if (tris.length !== 2) return false
    const T = this.T
    // Link condition: a and b may share only the two opposite corners.
    const ring = (v: number): Set<number> => {
      const s = new Set<number>()
      for (const t of this.VT[v]) for (let k = 0; k < 3; k++) {
        const u = T[t * 3 + k]
        if (u !== v && u >= 0) s.add(u)
      }
      return s
    }
    const ra = ring(a), rb = ring(b)
    let common = 0
    for (const u of ra) if (rb.has(u)) common++
    if (common !== 2) return false
    const P = this.P
    const mx = (P[a * 3] + P[b * 3]) / 2, my = (P[a * 3 + 1] + P[b * 3 + 1]) / 2, mz = (P[a * 3 + 2] + P[b * 3 + 2]) / 2
    // No triangle around them may turn over.
    for (const v of [a, b]) {
      for (const t of this.VT[v]) {
        if (tris.includes(t)) continue
        const ids = [T[t * 3], T[t * 3 + 1], T[t * 3 + 2]]
        const before = triNormal(P, ids)
        const after = triNormal(P, ids, (u) => (u === a || u === b ? [mx, my, mz] : null))
        if (before.dot(after) <= 0.2 * before.length() * after.length()) return false
      }
    }
    P[a * 3] = mx
    P[a * 3 + 1] = my
    P[a * 3 + 2] = mz
    this.M[a] = Math.max(this.M[a], this.M[b])
    for (const t of tris) {
      for (let k = 0; k < 3; k++) this.dropFromVT(T[t * 3 + k], t)
      T[t * 3] = -1
    }
    for (const t of [...this.VT[b]]) {
      for (let k = 0; k < 3; k++) if (T[t * 3 + k] === b) T[t * 3 + k] = a
      this.VT[a].push(t)
    }
    this.VT[b] = []
    this.dead[b] = 1
    this.unbin(b)
    this.moved(a)
    return true
  }

  /** Keeps edges near `detail` long within `r` of `c`: long ones split, short ones join. */
  refine(c: Vector3, r: number, detail: number): void {
    const lo = detail * 0.55, hi = detail * 1.35
    const { v } = this.near(c, r)
    if (!v.length) return
    const local = new Set(v)
    let changed = false
    for (let pass = 0; pass < 3; pass++) {
      // Only edges outside the range matter; most are inside once a spot has been refined.
      const long: [number, number, number][] = []
      const short: [number, number, number][] = []
      const seen = new Set<number>()
      const span = this.nV + 1
      for (const a of local) {
        if (this.dead[a]) continue
        for (const t of this.VT[a]) {
          for (let k = 0; k < 3; k++) {
            const b = this.T[t * 3 + k]
            if (b === a || b < 0) continue
            const l = this.len(a, b)
            if (l <= hi && l >= lo) continue
            const key = a < b ? a * span + b : b * span + a
            if (seen.has(key)) continue
            seen.add(key)
            ;(l > hi ? long : short).push([a, b, l])
          }
        }
      }
      let did = false
      long.sort((x, y) => y[2] - x[2])
      for (const [a, b] of long) {
        if (this.dead[a] || this.dead[b] || this.len(a, b) <= hi) continue
        const m = this.split(a, b)
        local.add(m)
        did = true
      }
      short.sort((x, y) => x[2] - y[2])
      for (const [a, b] of short) {
        if (this.dead[a] || this.dead[b] || this.len(a, b) >= lo) continue
        if (this.collapse(a, b)) {
          local.delete(b)
          did = true
        }
      }
      if (!did) break
      changed = true
    }
    if (changed) {
      this.topologyChanged = true
      this.topologyVersion++
      this.updateNormals([...local].filter((u) => !this.dead[u]))
    }
  }

  // ── Results ──────────────────────────────────────────────────────────────

  /** The sculpted mesh. Faces and texture coordinates stay as they were unless dynamic topology changed them. */
  result(): PolyMesh {
    if (!this.topologyChanged) {
      const nv = vertexCount(this.base)
      const mask = this.M.subarray(0, nv)
      return { ...this.base, pos: this.P.slice(0, nv * 3), ...(mask.some((x) => x > 0) ? { mask: mask.slice() } : this.base.mask ? { mask: mask.slice() } : {}) }
    }
    const map = new Int32Array(this.nV).fill(-1)
    let k = 0
    const verts: number[] = []
    for (let t = 0; t < this.nT; t++) {
      if (this.T[t * 3] < 0) continue
      for (let j = 0; j < 3; j++) {
        const v = this.T[t * 3 + j]
        if (map[v] < 0) map[v] = k++
        verts.push(map[v])
      }
    }
    const pos = new Float32Array(k * 3)
    const mask = new Float32Array(k)
    for (let v = 0; v < this.nV; v++) {
      const j = map[v]
      if (j < 0) continue
      pos[j * 3] = this.P[v * 3]
      pos[j * 3 + 1] = this.P[v * 3 + 1]
      pos[j * 3 + 2] = this.P[v * 3 + 2]
      mask[j] = this.M[v]
    }
    return {
      pos, counts: new Uint32Array(verts.length / 3).fill(3), verts: Uint32Array.from(verts),
      ...(mask.some((x) => x > 0) ? { mask } : {}), smooth: 180
    }
  }

  /** Live vertex and triangle counts. */
  stats(): { vertices: number; triangles: number } {
    let t = 0
    for (let i = 0; i < this.nT; i++) if (this.T[i * 3] >= 0) t++
    let v = 0
    for (let i = 0; i < this.nV; i++) if (!this.dead[i]) v++
    return { vertices: v, triangles: t }
  }
}

function mirror(p: Vector3, axis: SculptAxis): Vector3 {
  const q = p.clone()
  q[axis] = -q[axis]
  return q
}

function triNormal(P: Float32Array, ids: number[], at?: (v: number) => number[] | null): Vector3 {
  const p = ids.map((v) => at?.(v) ?? [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]])
  const u = new Vector3(p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2])
  const w = new Vector3(p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2])
  return u.cross(w)
}

/**
 * A live view of a sculpt for drawing while the pointer moves, in the object's
 * unit frame (positions divided by `size`). Without new vertices it updates the
 * drawn copy of the original mesh in place, so its seams and texture stay.
 */
export class SculptView {
  readonly geometry = new BufferGeometry()
  private source: Uint32Array | null = null
  private version = -1

  constructor(private sculptor: Sculptor, private size: Vector3) {
    this.geometry.userData.shared = true
    this.build()
  }

  private build(): void {
    const s = this.sculptor
    const g = this.geometry
    if (!s.topologyChanged) {
      const r = renderArrays({ ...s.base, pos: s.P.slice(0, vertexCount(s.base) * 3), smooth: s.base.smooth ?? 30 })
      this.source = r.source
      g.setAttribute('position', new BufferAttribute(new Float32Array(r.positions.length), 3))
      g.setAttribute('normal', new BufferAttribute(r.normals, 3))
      if (r.uvs) g.setAttribute('uv', new BufferAttribute(r.uvs, 2))
      g.setIndex(new BufferAttribute(r.indices, 1))
    } else {
      this.source = null
      const idx: number[] = []
      for (let t = 0; t < s.nT; t++) if (s.T[t * 3] >= 0) idx.push(s.T[t * 3], s.T[t * 3 + 1], s.T[t * 3 + 2])
      g.setAttribute('position', new BufferAttribute(new Float32Array(s.nV * 3), 3))
      g.setAttribute('normal', new BufferAttribute(new Float32Array(s.nV * 3), 3))
      g.deleteAttribute('uv')
      g.setIndex(new BufferAttribute(Uint32Array.from(idx), 1))
    }
    this.version = s.topologyVersion
    this.update()
  }

  /** Copies the sculpt's current positions and normals in. */
  update(): void {
    const s = this.sculptor
    if (s.topologyVersion !== this.version) return this.build()
    const g = this.geometry
    const pos = g.getAttribute('position').array as Float32Array
    const nor = g.getAttribute('normal').array as Float32Array
    const sx = 1 / Math.max(0.5, this.size.x), sy = 1 / Math.max(0.5, this.size.y), sz = 1 / Math.max(0.5, this.size.z)
    const n = pos.length / 3
    for (let i = 0; i < n; i++) {
      const v = this.source ? this.source[i] : i
      pos[i * 3] = s.P[v * 3] * sx
      pos[i * 3 + 1] = s.P[v * 3 + 1] * sy
      pos[i * 3 + 2] = s.P[v * 3 + 2] * sz
      // Shading follows the sculpt; squashing to the unit box stretches normals the other way.
      if (!this.source || (s.base.smooth ?? 30) >= 179) {
        const x = s.N[v * 3] / sx, y = s.N[v * 3 + 1] / sy, z = s.N[v * 3 + 2] / sz
        const l = Math.hypot(x, y, z) || 1
        nor[i * 3] = x / l
        nor[i * 3 + 1] = y / l
        nor[i * 3 + 2] = z / l
      }
    }
    g.getAttribute('position').needsUpdate = true
    g.getAttribute('normal').needsUpdate = true
    g.computeBoundingBox()
    g.computeBoundingSphere()
  }

  dispose(): void {
    this.geometry.dispose()
  }
}
