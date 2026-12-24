// Shorthand for writing nodes: sockets, settings, and doing the same to every
// mesh or curve in a set, those shown by copies included.

import { withAttr, type Attr, type Comp, type Domain, type GeoCurves, type GeoMesh, type GeoSet, type NumKind } from './data'
import type { Kind, Param, Socket, Values } from './graph'

type More = Partial<Socket>
export const geo = (name = 'geometry', label = 'Geometry', x: More = {}): Socket => ({ name, label, kind: 'geometry', ...x })
export const num = (name: string, label: string, def = 0, x: More = {}): Socket => ({ name, label, kind: 'float', def, field: true, ...x })
export const int = (name: string, label: string, def = 0, x: More = {}): Socket => ({ name, label, kind: 'int', def, field: true, ...x })
export const yes = (name: string, label: string, def = false, x: More = {}): Socket => ({ name, label, kind: 'bool', def, field: true, ...x })
export const vec = (name: string, label: string, def: number[] = [0, 0, 0], x: More = {}): Socket => ({ name, label, kind: 'vector', def, field: true, ...x })
export const rot = (name: string, label: string, x: More = {}): Socket => ({ name, label, kind: 'rotation', def: [0, 0, 0], field: true, ...x })
export const col = (name: string, label: string, def = '#ffffff', x: More = {}): Socket => ({ name, label, kind: 'color', def, field: true, ...x })
export const txt = (name: string, label: string, def = '', x: More = {}): Socket => ({ name, label, kind: 'string', def, ...x })
export const obj = (name = 'object', label = 'Object', x: More = {}): Socket => ({ name, label, kind: 'object', def: '', ...x })
/** One value for everything: no fields. */
export const single = (s: Socket): Socket => ({ ...s, field: undefined })
export const picks = (x: More = {}): Socket => yes('selection', 'Selection', true, x)

export const choose = (key: string, label: string, def: string, options: [string, string][], when?: Param['when']): Param => ({ key, label, kind: 'select', def, options, when })
export const tick = (key: string, label: string, def = false, when?: Param['when']): Param => ({ key, label, kind: 'bool', def, when })
export const words = (key: string, label: string, def = '', when?: Param['when']): Param => ({ key, label, kind: 'text', def, when })

export const NUM_KINDS: [NumKind, string][] = [['float', 'Number'], ['int', 'Whole number'], ['bool', 'Yes or no'], ['vector', 'Vector'], ['color', 'Colour'], ['rotation', 'Turn']]
export const ANY_KINDS: [Kind, string][] = [['geometry', 'Geometry'], ...NUM_KINDS, ['string', 'Text'], ['object', 'Object']]
export const dataKind = (def: Kind = 'float', list: [Kind, string][] = NUM_KINDS): Param => choose('data', 'Kind', def, list as [string, string][])
/** A socket of the kind the node's `data` setting names. */
export const typed = (name: string, label: string, x: More = {}): Socket => ({ name, label, kind: (v: Values) => (v.data ?? 'float') as Kind, field: true, ...x })

export const DOMAINS: [Domain, string][] = [['point', 'Points'], ['edge', 'Edges'], ['face', 'Faces'], ['corner', 'Face corners'], ['curve', 'Curves'], ['instance', 'Copies']]
export const onDomain = (def: Domain = 'point', list: Domain[] = ['point', 'edge', 'face', 'corner', 'curve', 'instance']): Param =>
  choose('domain', 'On', def, DOMAINS.filter(([d]) => list.includes(d)) as [string, string][])

/** The parts of a set that have such elements. */
export function compsWith(s: GeoSet, d: Domain): Comp[] {
  const has = (c: Comp): boolean => !!s[c]
  if (d === 'point') return (['mesh', 'curves', 'points'] as Comp[]).filter(has)
  if (d === 'curve') return has('curves') ? ['curves'] : []
  if (d === 'instance') return has('instances') ? ['instances'] : []
  return has('mesh') ? ['mesh'] : []
}

function mapSet(s: GeoSet, own: (s: GeoSet) => GeoSet, seen: Map<GeoSet, GeoSet>): GeoSet {
  const was = seen.get(s)
  if (was) return was
  let out = own(s)
  if (s.instances) {
    const refs = s.instances.refs.map((r) => mapSet(r, own, seen))
    if (refs.some((r, i) => r !== s.instances!.refs[i])) out = { ...out, instances: { ...s.instances, refs } }
  }
  seen.set(s, out)
  return out
}
/** Changes every mesh in a set, those that copies show too (once each, however many copies there are). */
export const overMeshes = (s: GeoSet, fn: (m: GeoMesh, own: GeoSet) => GeoMesh | undefined): GeoSet =>
  mapSet(s, (x) => (x.mesh ? { ...x, mesh: fn(x.mesh, { mesh: x.mesh }) } : x), new Map())
export const overCurves = (s: GeoSet, fn: (c: GeoCurves, own: GeoSet) => GeoCurves | undefined): GeoSet =>
  mapSet(s, (x) => (x.curves ? { ...x, curves: fn(x.curves, { curves: x.curves }) } : x), new Map())
export const overSets = (s: GeoSet, fn: (x: GeoSet) => GeoSet): GeoSet => mapSet(s, fn, new Map())

export const setAttr = (s: GeoSet, comp: Comp, name: string, a: Attr | null): GeoSet => ({ ...s, [comp]: withAttr(s[comp]!, name, a) })
export const flags = (d: Uint8Array): Float32Array => Float32Array.from(d)
export const faceFlags = (m: GeoMesh, name: string, d: Uint8Array): GeoMesh => withAttr(m, name, { domain: 'face', kind: 'bool', data: flags(d) })
