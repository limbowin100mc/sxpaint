// Grid cells from a model, for smoke emitters and colliders (smoke.ts).

import { DoubleSide, Matrix4, Ray, Vector3, type BufferGeometry } from 'three'
import { MeshBVH } from 'three-mesh-bvh'

const bvhs = new WeakMap<BufferGeometry, MeshBVH>()
function bvhOf(g: BufferGeometry): MeshBVH | null {
  if (!g.getAttribute('position')) return null
  let b = bvhs.get(g)
  if (!b) {
    // Indirect: the drawn model's own triangle order stays as it is.
    b = new MeshBVH(g, { indirect: true })
    bvhs.set(g, b)
  }
  return b
}

/**
 * Marks the grid cells a model covers: every cell its surface passes through
 * (rays along all three axes), and for a closed model the cells inside it
 * (between pairs of crossings along x). `toGrid` takes the model's own frame
 * to grid cells.
 */
export function voxelize(geometry: BufferGeometry, toGrid: Matrix4, n: [number, number, number], out: Uint8Array): number {
  const bvh = bvhOf(geometry)
  if (!bvh) return 0
  const [nx, ny, nz] = n
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  const gb = geometry.boundingBox!.clone().applyMatrix4(toGrid)
  if (gb.max.x < 0 || gb.max.y < 0 || gb.max.z < 0 || gb.min.x > nx || gb.min.y > ny || gb.min.z > nz) return 0
  const fromGrid = toGrid.clone().invert()
  const lo = [Math.max(0, Math.floor(gb.min.x)), Math.max(0, Math.floor(gb.min.y)), Math.max(0, Math.floor(gb.min.z))]
  const hi = [Math.min(nx - 1, Math.ceil(gb.max.x)), Math.min(ny - 1, Math.ceil(gb.max.y)), Math.min(nz - 1, Math.ceil(gb.max.z))]
  const dims = [nx, ny, nz]
  let count = 0
  const mark = (x: number, y: number, z: number): void => {
    if (x < 0 || y < 0 || z < 0 || x >= nx || y >= ny || z >= nz) return
    const k = (z * ny + y) * nx + x
    if (!out[k]) count++
    out[k] = 1
  }
  const ray = new Ray()
  const p = new Vector3()
  const c = [0, 0, 0]
  for (let a = 0; a < 3; a++) {
    const b = (a + 1) % 3, d = (a + 2) % 3
    for (let ib = lo[b]; ib <= hi[b]; ib++) {
      for (let id = lo[d]; id <= hi[d]; id++) {
        c[a] = -1
        c[b] = ib + 0.5
        c[d] = id + 0.5
        ray.origin.set(c[0], c[1], c[2])
        ray.direction.set(a === 0 ? 1 : 0, a === 1 ? 1 : 0, a === 2 ? 1 : 0)
        ray.applyMatrix4(fromGrid)
        const hits = bvh.raycast(ray, DoubleSide)
        if (!hits.length) continue
        const along: number[] = []
        for (const h of hits) {
          p.copy(h.point).applyMatrix4(toGrid)
          const t = a === 0 ? p.x : a === 1 ? p.y : p.z
          along.push(t)
          const cell = [0, 0, 0]
          cell[a] = Math.max(0, Math.min(dims[a] - 1, Math.floor(t)))
          cell[b] = ib
          cell[d] = id
          mark(cell[0], cell[1], cell[2])
        }
        if (a !== 0) continue
        // Inside a closed model: between each pair of crossings.
        along.sort((u, v) => u - v)
        const ts: number[] = []
        for (const t of along) if (!ts.length || t - ts[ts.length - 1] > 1e-4) ts.push(t)
        if (ts.length < 2 || ts.length % 2) continue
        for (let k = 0; k < ts.length; k += 2) {
          for (let x = Math.max(0, Math.ceil(ts[k] - 0.5)); x <= Math.min(nx - 1, Math.floor(ts[k + 1] - 0.5)); x++) mark(x, ib, id)
        }
      }
    }
  }
  return count
}

