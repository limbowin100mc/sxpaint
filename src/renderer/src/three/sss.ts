// Subsurface scattering for the path tracer. An object with subsurface is traced as
// a clear, refracting skin with a scattering fog just inside it: light refracts in,
// takes a random walk through the fog (each step a mean free path long, which is the
// subsurface radius) and refracts out somewhere else. This is Cycles' random walk,
// built from the tracer's own fog volumes. Plain data and geometry here; pathtrace.ts
// puts the fog into the scene and renderer.ts makes the skin.

import { BufferAttribute, BufferGeometry, Color, Vector3, type Matrix4 } from 'three'
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

/**
 * The single-scattering albedo that gives `multiple` (the colour the surface
 * shows after light has scattered many times inside) for a random walk in a
 * thick medium: Chiang, Kutz and Burley, "Practical and Controllable
 * Subsurface Scattering for Production Path Tracing" (2016), the inversion
 * Cycles uses. Each step keeps very nearly all its light; the colour comes
 * from the many steps.
 */
export function scatterAlbedo(multiple: number): number {
  const a = Math.max(0, Math.min(0.999, multiple))
  const s = 4.09712 + 4.20863 * a - Math.sqrt(9.59217 + 41.6808 * a + 17.7126 * a * a)
  return Math.max(0, Math.min(0.9999, 1 - s * s))
}

/**
 * The colour a fog needs so that, seen through a skin of refractive index `ior`,
 * it shows the colour `seen`. The skin throws about half of what comes from
 * below back in, and every turn in the fog colours the light again: without
 * this, skin and jade come out up to 45% darker than the colour picked.
 */
export function underSkin(seen: Color, ior: number): Color {
  // All past the critical angle, 1 - 1 / ior^2, and a little of the rest.
  const back = Math.max(0, 1 - 0.96 / (ior * ior)), f = (v: number): number => v / (1 - back + back * v)
  return new Color(f(seen.r), f(seen.g), f(seen.b))
}

/** scatterAlbedo per channel of a linear colour. */
export function scatterColor(multiple: Color): Color {
  return new Color(scatterAlbedo(multiple.r), scatterAlbedo(multiple.g), scatterAlbedo(multiple.b))
}

/**
 * The fog's boundary: the surface in world space, welded, moved `inset`
 * pixels inward along its smooth normals, so it sits just inside the skin and
 * a ray never meets both at the same point. Null if the surface is not closed
 * (every edge shared by exactly two triangles): a fog with a gap would let a
 * ray out without ever leaving it.
 */
export function fogBoundary(geometry: BufferGeometry, matrixWorld: Matrix4, inset: number): BufferGeometry | null {
  const src = geometry.getAttribute('position')
  if (!src) return null
  const plain = new BufferGeometry()
  plain.setAttribute('position', src.clone())
  if (geometry.index) plain.setIndex(geometry.index.clone())
  plain.applyMatrix4(matrixWorld)
  plain.computeBoundingBox()
  const size = plain.boundingBox!.getSize(new Vector3()).length()
  // Weld what the model splits for its seams and hard edges, or the surface has gaps.
  const welded = mergeVertices(plain, Math.max(1e-6, size * 1e-5))
  plain.dispose()
  const index = welded.index
  if (!index) {
    welded.dispose()
    return null
  }
  if (!closed(index.array, welded.getAttribute('position').count)) {
    welded.dispose()
    return null
  }
  // A mirroring matrix turns the faces inside out once baked into world space; the tracer
  // tells entering a fog from leaving it by which way its faces turn.
  if (matrixWorld.determinant() < 0) {
    const a = index.array as Uint16Array | Uint32Array
    for (let t = 0; t + 2 < a.length; t += 3) {
      const b = a[t + 1]
      a[t + 1] = a[t + 2]
      a[t + 2] = b
    }
    index.needsUpdate = true
  }
  welded.computeVertexNormals()
  const pos = welded.getAttribute('position') as BufferAttribute
  const nor = welded.getAttribute('normal') as BufferAttribute
  const d = Math.max(0, Math.min(inset, size * 0.05))
  for (let i = 0; i < pos.count; i++) {
    pos.setXYZ(i, pos.getX(i) - nor.getX(i) * d, pos.getY(i) - nor.getY(i) * d, pos.getZ(i) - nor.getZ(i) * d)
  }
  pos.needsUpdate = true
  welded.deleteAttribute('normal')
  welded.computeVertexNormals()
  welded.computeBoundingBox()
  welded.computeBoundingSphere()
  return welded
}

/** Whether every edge of an indexed triangle list is shared by exactly two triangles. */
export function closed(index: ArrayLike<number>, vertices: number): boolean {
  const edges = new Map<number, number>()
  for (let t = 0; t + 2 < index.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = index[t + k], b = index[t + ((k + 1) % 3)]
      if (a === b) continue
      const key = Math.min(a, b) * vertices + Math.max(a, b)
      edges.set(key, (edges.get(key) ?? 0) + 1)
    }
  }
  if (!edges.size) return false
  for (const n of edges.values()) if (n !== 2) return false
  return true
}

/** What the path material of a subsurface object carries for the fog (material.userData.sss). */
export interface SssFog {
  /** The colour after many scatterings, linear: the guide for the denoiser. */
  look: Color
  /** Each step's albedo, linear. */
  albedo: Color
  /** Steps per pixel: 1 / the subsurface radius. */
  density: number
}
