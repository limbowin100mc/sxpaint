// Shape keys: a model's other shapes (a smile, a blink, a squash) mixed into
// its basis by weight. Each key is a mesh with the same points as the basis;
// the drawn mesh is basis + Σ weight × (key − basis), normals mixed the same way.

import { BufferAttribute, BufferGeometry } from 'three'
import { getMesh, meshGeometry } from './mesh-store'
import type { ObjectData } from './types'

/** The weights an object's keys rest at, by key id (only the ones not at 0). */
export function restWeights(o: ObjectData): Record<string, number> {
  const out: Record<string, number> = {}
  for (const k of o.shapeKeys ?? []) if (Math.abs(k.value) > 1e-6) out[k.id] = k.value
  return out
}

export const weightsKey = (w: Record<string, number>): string =>
  Object.keys(w).sort().map((k) => `${k}=${w[k].toFixed(4)}`).join(',')

/** Same points and the same triangles: a mesh that can be a shape key of the basis. */
export function sameTopology(basis: string, other: string): boolean {
  const a = getMesh(basis), b = getMesh(other)
  if (!a || !b || a.positions.length !== b.positions.length) return false
  const ia = a.indices, ib = b.indices
  if (!ia || !ib) return !ia && !ib
  if (ia.length !== ib.length) return false
  for (let i = 0; i < ia.length; i++) if (ia[i] !== ib[i]) return false
  return true
}

const cache = new Map<string, BufferGeometry>()

/**
 * The basis with the keys mixed in at these weights, or null when nothing
 * changes it. The result is cached and shared (userData.shared).
 */
export function keyedGeometry(o: ObjectData, weights: Record<string, number>): BufferGeometry | null {
  const basisId = o.mesh
  const keys = (o.shapeKeys ?? []).filter((k) => Math.abs(weights[k.id] ?? 0) > 1e-6)
  if (!basisId || !keys.length) return null
  const ck = `${basisId}|${keys.map((k) => `${k.mesh}=${(weights[k.id]).toFixed(4)}`).join(',')}`
  const hit = cache.get(ck)
  if (hit) return hit
  const basis = getMesh(basisId)
  if (!basis) return null
  const base = meshGeometry(basisId)
  const pos = new Float32Array(basis.positions)
  const nor = new Float32Array(basis.normals)
  for (const k of keys) {
    const m = getMesh(k.mesh)
    if (!m || m.positions.length !== pos.length) continue
    const w = weights[k.id]
    for (let i = 0; i < pos.length; i++) {
      pos[i] += w * (m.positions[i] - basis.positions[i])
      nor[i] += w * (m.normals[i] - basis.normals[i])
    }
  }
  for (let i = 0; i < nor.length; i += 3) {
    const l = Math.hypot(nor[i], nor[i + 1], nor[i + 2]) || 1
    nor[i] /= l
    nor[i + 1] /= l
    nor[i + 2] /= l
  }
  const geo = new BufferGeometry()
  for (const [name, attr] of Object.entries(base.attributes)) {
    if (name !== 'position' && name !== 'normal') geo.setAttribute(name, attr)
  }
  geo.setAttribute('position', new BufferAttribute(pos, 3))
  geo.setAttribute('normal', new BufferAttribute(nor, 3))
  if (base.index) geo.setIndex(base.index)
  for (const g of base.groups) geo.addGroup(g.start, g.count, g.materialIndex)
  geo.computeBoundingBox()
  geo.computeBoundingSphere()
  geo.userData = { shared: true }
  // Playback steps through many weights: keep the most recent ones.
  if (cache.size > 64) {
    const first = cache.keys().next().value!
    cache.get(first)?.dispose()
    cache.delete(first)
  }
  cache.set(ck, geo)
  return geo
}
