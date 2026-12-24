// The objects a graph step names: found, so they are kept with it, and
// renamed when a layer or a group is copied.

import { inputsOf, kindOf, valuesOf, type GeoGraph, type GeoGroup, type GeoNode, type Kind, type Values } from './graph'
import { readsOf } from './job'
import { addGraph, getGraph } from './store'
import type { ModifierData, ObjectData } from '../types'

/** A step's inputs as keyframes have them just now, over the values it holds. */
export function animatedInputs(m: ModifierData, moved: Record<string, number | (number | undefined)[]> | undefined): Values | undefined {
  const g = moved && getGraph(m.graph)
  if (!g) return undefined
  const out: Values = {}
  for (const [name, v] of Object.entries(moved)) {
    const p = g.inputs.find((x) => x.name === name)
    if (p) out[name] = withNumbers(p.kind, m.inputs?.[name] ?? p.default, v)
  }
  return out
}

const PARTED: Kind[] = ['vector', 'rotation', 'color']
/** How many numbers an input has to animate: one, three, or none. */
export const partsOf = (kind: Kind): number => (PARTED.includes(kind) ? 3 : kind === 'float' || kind === 'int' || kind === 'bool' ? 1 : 0)

/** An input's value as numbers; a colour's go from 0 to 1. */
export function asNumbers(kind: Kind, v: unknown): number[] {
  if (kind === 'color') return [1, 3, 5].map((i) => (parseInt(String(v ?? '#ffffff').slice(i, i + 2), 16) || 0) / 255)
  if (partsOf(kind) === 3) return Array.isArray(v) ? v.map(Number) : [0, 0, 0]
  return [Number(v) || 0]
}

/** The value with some of its numbers changed. */
export function withNumbers(kind: Kind, was: unknown, to: number | (number | undefined)[]): unknown {
  const n = asNumbers(kind, was).map((x, i) => (Array.isArray(to) ? to[i] : i === 0 ? to : undefined) ?? x)
  if (kind === 'color') return `#${n.map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join('')}`
  return partsOf(kind) === 3 ? n : kind === 'bool' ? n[0] >= 0.5 : kind === 'int' ? Math.round(n[0]) : n[0]
}

/** The graphs these objects run, to go with them into a file or an asset. */
export const graphsFor = (objects: ObjectData[]): string[] => [...new Set(objects.flatMap((o) => (o.modifiers ?? []).flatMap((m) => (m.graph ? [m.graph] : []))))]

const isObject = (k: string, n: GeoNode, g: GeoGraph, l: GeoGroup): boolean =>
  n.type === 'object' ? k === 'value' : inputsOf(n, g, l).some((s) => s.name === k && kindOf(s, valuesOf(n)) === 'object')

/** Every object or group a step reads or takes a look from. */
export function graphObjects(m: ModifierData): string[] {
  const g = getGraph(m.graph)
  if (!g) return []
  const out = new Set(readsOf(g, m.inputs ?? {}).objects)
  for (const l of [g, ...(g.groups ?? [])]) for (const n of l.nodes) if (n.type === 'set_material' && n.values?.look === 'object' && n.values.object) out.add(String(n.values.object))
  return [...out]
}

/** The step with its objects renamed by `to`; one without any comes back as it is. */
export function withObjects(m: ModifierData, to: (id: string) => string): ModifierData {
  const g = getGraph(m.graph)
  if (!g || !graphObjects(m).some((id) => to(id) !== id)) return m
  let changed = false
  const level = <T extends GeoGroup>(l: T): T => ({
    ...l,
    inputs: l.inputs.map((p) => {
      if (p.kind !== 'object' || !p.default || to(String(p.default)) === p.default) return p
      changed = true
      return { ...p, default: to(String(p.default)) }
    }),
    nodes: l.nodes.map((n) => {
      const values: Values = { ...n.values }
      let own = false
      for (const [k, v] of Object.entries(values)) if (typeof v === 'string' && v && to(v) !== v && isObject(k, n, g, l)) {
        values[k] = to(v)
        own = changed = true
      }
      return own ? { ...n, values } : n
    })
  })
  const next: GeoGraph = { ...level(g), ...(g.groups ? { groups: g.groups.map(level) } : {}) }
  const inputs = m.inputs && Object.fromEntries(Object.entries(m.inputs).map(([k, v]) => [k, g.inputs.some((p) => p.name === k && p.kind === 'object') ? to(String(v)) : v]))
  return { ...m, ...(changed ? { graph: addGraph(next) } : {}), ...(inputs ? { inputs } : {}) }
}
