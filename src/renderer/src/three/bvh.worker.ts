// Builds the tree that finds which triangle a light ray hits, away from the
// page: a million triangles take a second, and the window would stand still.
// The same code as the path tracer runs on the page, so the same tree.

import { BufferAttribute, BufferGeometry } from 'three'
import { MeshBVH, type BVHOptions } from 'three-mesh-bvh'

export interface BvhJob {
  id: number
  position: Float32Array
  index: Uint32Array | Uint16Array | null
  groups: { start: number; count: number; materialIndex?: number }[]
  options: BVHOptions
}

export interface BvhAnswer {
  id: number
  error?: string
  tree?: ReturnType<typeof MeshBVH.serialize>
}

self.onmessage = ({ data }: MessageEvent<BvhJob>): void => {
  try {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(data.position, 3))
    if (data.index) geometry.setIndex(new BufferAttribute(data.index, 1))
    for (const g of data.groups) geometry.addGroup(g.start, g.count, g.materialIndex)
    const tree = MeshBVH.serialize(new MeshBVH(geometry, data.options), { cloneBuffers: false })
    // Handed over rather than copied: a large scene's tree is tens of megabytes.
    const parts = [...tree.roots, tree.index?.buffer, tree.indirectBuffer?.buffer].filter((b) => b instanceof ArrayBuffer)
    self.postMessage({ id: data.id, tree } satisfies BvhAnswer, { transfer: [...new Set(parts)] })
  } catch (err) {
    self.postMessage({ id: data.id, error: (err as Error).message } satisfies BvhAnswer)
  }
}
