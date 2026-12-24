// Voxel remesh and quad retopology. The model is sampled on a grid (inside or
// outside, from rays along z), surface nets put one vertex in every cell the
// surface passes through and a quad across every grid edge it crosses, and the
// vertices are pulled back onto the original surface and evened out. The
// result is an all-quad mesh of nearly equal faces, like Blender's voxel
// remesh, sized by the voxel or by a face count.

import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { faceStarts, faceNormals, polyBounds, polyEdges, triangulate, vertexCount, type PolyMesh } from './poly'

export interface RemeshResult {
  mesh: PolyMesh
  voxel: number
  /** Grid cells along each axis. */
  grid: [number, number, number]
}

/** Above this many cells along the longest side the grid gets too heavy. */
export const MAX_GRID = 320

/** A BVH over the mesh's triangles, for rays and nearest points. */
export function meshBvh(m: PolyMesh): MeshBVH {
  const { corners } = triangulate(m)
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(m.pos.slice(), 3))
  const idx = new Uint32Array(corners.length)
  for (let i = 0; i < corners.length; i++) idx[i] = m.verts[corners[i]]
  g.setIndex(new BufferAttribute(idx, 1))
  return new MeshBVH(g)
}

export function surfaceArea(m: PolyMesh): number {
  const fn = faceNormals(m, faceStarts(m))
  let a = 0
  for (let f = 0; f < m.counts.length; f++) a += Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]) / 2
  return a
}

/** The voxel size that gives about `faces` quads. */
export function voxelForFaces(m: PolyMesh, faces: number): number {
  // Surface nets quads lie at angles across the grid, so there are about 1.45 of them per voxel face of surface.
  return Math.sqrt((surfaceArea(m) * 1.45) / Math.max(8, faces))
}

export function voxelRemesh(m: PolyMesh, voxel: number, opts: { relax?: number; smooth?: number } = {}): RemeshResult {
  if (!m.counts.length) throw new Error('Remesh: the model has no faces.')
  const bvh = meshBvh(m)
  const { min, max } = polyBounds(m)
  const size = max.clone().sub(min)
  const longest = Math.max(size.x, size.y, size.z)
  let h = Math.max(voxel, longest / MAX_GRID)
  if (!(h > 0)) h = longest / 64 || 1
  // Two empty cells around the model on every side.
  const o = min.clone().subScalar(h * 2)
  const nx = Math.ceil(size.x / h) + 5, ny = Math.ceil(size.y / h) + 5, nz = Math.ceil(size.z / h) + 5
  const inside = new Uint8Array(nx * ny * nz)
  const idx = (i: number, j: number, k: number): number => (k * ny + j) * nx + i
  // Inside or out at every grid point: count crossings along a ray in +z.
  const ray = new Ray()
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      // Nudge the rays off the grid so they don't run along edges.
      ray.origin.set(o.x + i * h + h * 1e-3, o.y + j * h + h * 1.7e-3, o.z - h)
      ray.direction.set(0, 0, 1)
      const hits = bvh.raycast(ray, DoubleSide).map((x) => x.point.z).sort((a, b) => a - b)
      if (!hits.length) continue
      // Drop doubled hits (a ray through a shared edge).
      const zs: number[] = []
      for (const z of hits) if (!zs.length || z - zs[zs.length - 1] > h * 1e-4) zs.push(z)
      let n = 0
      for (let k = 0; k < nz; k++) {
        // Off the grid here too: a flat side lying right on it would be in or out by rounding alone.
        const z = o.z + k * h + h * 1.3e-3
        while (n < zs.length && zs[n] < z) n++
        if (n % 2 === 1) inside[idx(i, j, k)] = 1
      }
    }
  }
  // Surface nets: a vertex in each cell with both inside and outside corners.
  const cellVert = new Map<number, number>()
  const pos: number[] = []
  const cellIdx = (i: number, j: number, k: number): number => (k * (ny - 1) + j) * (nx - 1) + i
  for (let k = 0; k < nz - 1; k++) {
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        let n = 0
        for (let c = 0; c < 8; c++) n += inside[idx(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1))]
        if (n === 0 || n === 8) continue
        cellVert.set(cellIdx(i, j, k), pos.length / 3)
        pos.push(o.x + (i + 0.5) * h, o.y + (j + 0.5) * h, o.z + (k + 0.5) * h)
      }
    }
  }
  // A quad across every grid edge with inside at one end and outside at the other. Each is drawn facing +axis,
  // which is out when the inside end comes first; otherwise it turns round.
  const faces: number[] = []
  const quad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    const vs = [a, b, c, d].map((x) => cellVert.get(x))
    if (vs.some((v) => v === undefined)) return
    if (flip) faces.push(vs[0]!, vs[3]!, vs[2]!, vs[1]!)
    else faces.push(vs[0]!, vs[1]!, vs[2]!, vs[3]!)
  }
  for (let k = 1; k < nz - 1; k++) {
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        const here = inside[idx(i, j, k)]
        // Edge along +x from (i,j,k): the cells around it share j-1..j, k-1..k.
        if (i + 1 < nx && here !== inside[idx(i + 1, j, k)]) {
          quad(cellIdx(i, j - 1, k - 1), cellIdx(i, j, k - 1), cellIdx(i, j, k), cellIdx(i, j - 1, k), here === 0)
        }
        if (j + 1 < ny && here !== inside[idx(i, j + 1, k)]) {
          quad(cellIdx(i - 1, j, k - 1), cellIdx(i - 1, j, k), cellIdx(i, j, k), cellIdx(i, j, k - 1), here === 0)
        }
        if (k + 1 < nz && here !== inside[idx(i, j, k + 1)]) {
          quad(cellIdx(i - 1, j - 1, k), cellIdx(i, j - 1, k), cellIdx(i, j, k), cellIdx(i - 1, j, k), here === 0)
        }
      }
    }
  }
  let out: PolyMesh = {
    pos: Float32Array.from(pos),
    counts: new Uint32Array(faces.length / 4).fill(4),
    verts: Uint32Array.from(faces),
    smooth: opts.smooth ?? 180
  }
  out = fixOrientation(out)
  relaxOnto(out, bvh, opts.relax ?? 4)
  return { mesh: out, voxel: h, grid: [nx, ny, nz] }
}

/** Points the faces out if the sign test came out the other way round. */
function fixOrientation(m: PolyMesh): PolyMesh {
  const { corners } = triangulate(m)
  let vol = 0
  const p = m.pos
  for (let i = 0; i < corners.length; i += 3) {
    const a = m.verts[corners[i]] * 3, b = m.verts[corners[i + 1]] * 3, c = m.verts[corners[i + 2]] * 3
    vol += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])
  }
  if (vol >= 0) return m
  const verts = m.verts.slice()
  for (let f = 0; f < verts.length; f += 4) {
    const t = verts[f + 1]
    verts[f + 1] = verts[f + 3]
    verts[f + 3] = t
  }
  return { ...m, verts }
}

/**
 * Evens out the vertices along the surface and snaps them onto `bvh`'s
 * surface: each round moves every vertex toward its neighbours' centre
 * (sideways only) and then onto the nearest surface point.
 */
export function relaxOnto(m: PolyMesh, bvh: MeshBVH, rounds: number): void {
  const nv = vertexCount(m)
  const e = polyEdges(m)
  const start = new Uint32Array(nv + 1)
  for (let i = 0; i < e.count; i++) {
    start[e.a[i] + 1]++
    start[e.b[i] + 1]++
  }
  for (let i = 0; i < nv; i++) start[i + 1] += start[i]
  const fill = start.slice(0, nv)
  const nb = new Uint32Array(e.count * 2)
  for (let i = 0; i < e.count; i++) {
    nb[fill[e.a[i]]++] = e.b[i]
    nb[fill[e.b[i]]++] = e.a[i]
  }
  const p = m.pos
  const q = new Vector3(), target = { point: new Vector3(), distance: 0, faceIndex: 0 } as { point: Vector3; distance: number; faceIndex: number }
  const snap = (): void => {
    for (let v = 0; v < nv; v++) {
      q.set(p[v * 3], p[v * 3 + 1], p[v * 3 + 2])
      const hit = bvh.closestPointToPoint(q, target as never)
      if (!hit) continue
      p[v * 3] = hit.point.x
      p[v * 3 + 1] = hit.point.y
      p[v * 3 + 2] = hit.point.z
    }
  }
  snap()
  for (let r = 0; r < rounds; r++) {
    const normals = vertexNormalsOf(m)
    const next = p.slice()
    for (let v = 0; v < nv; v++) {
      const n = start[v + 1] - start[v]
      if (!n) continue
      let x = 0, y = 0, z = 0
      for (let k = start[v]; k < start[v + 1]; k++) {
        const u = nb[k]
        x += p[u * 3]
        y += p[u * 3 + 1]
        z += p[u * 3 + 2]
      }
      x = x / n - p[v * 3]
      y = y / n - p[v * 3 + 1]
      z = z / n - p[v * 3 + 2]
      // Sideways only: take out the part along the normal.
      const d = x * normals[v * 3] + y * normals[v * 3 + 1] + z * normals[v * 3 + 2]
      next[v * 3] = p[v * 3] + (x - d * normals[v * 3]) * 0.6
      next[v * 3 + 1] = p[v * 3 + 1] + (y - d * normals[v * 3 + 1]) * 0.6
      next[v * 3 + 2] = p[v * 3 + 2] + (z - d * normals[v * 3 + 2]) * 0.6
    }
    p.set(next)
    snap()
  }
}

function vertexNormalsOf(m: PolyMesh): Float32Array {
  const starts = faceStarts(m)
  const fn = faceNormals(m, starts)
  const out = new Float32Array(m.pos.length)
  for (let f = 0; f < m.counts.length; f++) {
    for (let c = starts[f]; c < starts[f + 1]; c++) {
      const v = m.verts[c] * 3
      out[v] += fn[f * 3]
      out[v + 1] += fn[f * 3 + 1]
      out[v + 2] += fn[f * 3 + 2]
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1
    out[i] /= l
    out[i + 1] /= l
    out[i + 2] /= l
  }
  return out
}
