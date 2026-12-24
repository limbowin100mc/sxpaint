// Turns what a graph made into ordinary models, one for each material, where
// they stand: for painting, sculpting and editing by hand what nodes began.

import { BufferAttribute, Matrix4, Vector3, type BufferGeometry } from 'three'
import { newId } from '../../engine/geom'
import { addMesh } from '../mesh-store'
import type { SceneLayer } from '../scene-layer'
import { sceneEdit } from '../state'
import type { ObjectData } from '../types'
import type { MaterialSpec } from '../renderer'

/** Most triangles written out. */
const MOST = 2_000_000

export async function makeReal(scene: SceneLayer, id: string): Promise<{ id: string; kind: 'object' | 'group'; parts: string[]; triangles: number }> {
  const o = scene.getObject(id)
  if (!o) throw new Error(`There is no object "${id}".`)
  await scene.shapesReady()
  const { toAsset } = await import('../import3d')
  const drawn = scene.objectParts(id)
  if (!drawn) throw new Error(`"${o.name}" isn't built yet.`)
  const { frame, own, extras } = drawn
  const triangles = [...(own ? [own] : []), ...extras.map((x) => x.part.geometry)].reduce((n, g, i) => {
    const copies = extras[own ? i - 1 : i]?.part.copies
    return n + (g.index!.count / 3) * (copies ? copies.length / 16 : 1)
  }, 0)
  if (!triangles) throw new Error('The graph made nothing to turn into a model.')
  if (triangles > MOST) throw new Error(`${Math.round(triangles).toLocaleString('en')} triangles are too many to write out: ${MOST.toLocaleString('en')} at most. Lower the counts first.`)
  // Pieces that look the same become one model.
  const looks = new Map<string, { look: MaterialSpec | null; list: BufferGeometry[] }>()
  const put = (key: string, look: MaterialSpec | null, g: BufferGeometry): void => {
    const had = looks.get(key)
    if (had) had.list.push(g)
    else looks.set(key, { look, list: [g] })
  }
  const size = new Matrix4().makeScale(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d))
  if (own) put('', null, own.clone().applyMatrix4(size))
  const { realized } = await import('./copies')
  for (const x of extras) {
    const flat = realized(x.part), g = (flat === x.part.geometry ? flat.clone() : flat).applyMatrix4(size.clone().multiply(x.mesh.matrix))
    put(x.own ? x.own.key : '', x.own ? x.own.spec : null, g)
  }
  const { mergeGeometries } = await import('three/examples/jsm/utils/BufferGeometryUtils.js')
  const plain: Partial<ObjectData> = {
    shape: 'mesh', modifiers: undefined, deform: undefined, pivot: undefined, paint: undefined, points: undefined, holes: undefined, curve: undefined, loft: undefined, path: undefined, profile: undefined, section: undefined,
    edge: undefined, round: undefined, bevel: undefined, closed: undefined, taper: undefined, roll: undefined, twist: undefined, multires: undefined, shapeKeys: undefined, skin: undefined
  }
  const made = [...looks.values()].map(({ look, list }) => {
    const colored = list.some((g) => g.getAttribute('color'))
    if (colored) for (const g of list) if (!g.getAttribute('color')) g.setAttribute('color', new BufferAttribute(new Float32Array(g.getAttribute('position').count * 3).fill(1), 3))
    const g = list.length > 1 ? mergeGeometries(list) : list[0], { asset, box } = toAsset(g, { color: '#ffffff', finish: 'matte' })
    const at = scene.worldToDocPoint(box.getCenter(new Vector3()).applyMatrix4(frame)), s = box.getSize(new Vector3())
    return {
      ...plain, mesh: addMesh(asset), position: at, size: { w: s.x, h: s.y, d: s.z },
      ...(look ? { color: look.color, finish: look.finish, material: look.material, gradient: look.gradient, pattern: look.pattern, surface: look.surface, glow: look.glow } : {})
    } as Partial<ObjectData>
  })
  let group: string | null = null
  const parts: string[] = []
  sceneEdit(scene, 'Turn into models', () => {
    made.forEach((patch, i) => {
      const name = made.length > 1 ? `${o.name} ${i + 1}` : o.name
      if (!i) scene.updateObject(id, { ...patch, name })
      else scene.addObject({ ...JSON.parse(JSON.stringify({ ...o, ...patch, constraints: undefined, physics: undefined, name })), id: newId('obj') })
      parts.push(i ? scene.objects.at(-1)!.id : id)
    })
    if (parts.length > 1) group = scene.makeGroup(parts, o.name)?.id ?? null
  })
  scene.render()
  return { id: group ?? id, kind: group ? 'group' : 'object', parts, triangles }
}
