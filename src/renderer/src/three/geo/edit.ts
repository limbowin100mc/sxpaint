// Putting graphs on objects and changing them, for the panel, the editor and
// the AI. A graph that several objects of a layer share changes for all of
// them, unless it is made the object's own first.

import { newId } from '../../engine/geom'
import type { SceneLayer } from '../scene-layer'
import type { ModifierData, ObjectData } from '../types'
import {
  allShapes, cleanGeoGraph, cleanValue, dropDeadEverywhere, dropUnused, freeName, inputsOf, KIND_LABELS, kindOf, levelOf, makeGroup, openGroup, paramsOf, shapeOf,
  readLink, socket, valuesOf, withLevel, type ColorReader, type GeoGraph, type GeoGroup, type GeoNode, type NodeShape, type Values
} from './graph'
import { emptyGraph, LIBRARY, readyGraph } from './library'
import { addGraph, getGraph } from './store'
import './nodes'

export const graphSteps = (o: ObjectData): ModifierData[] => (o.modifiers ?? []).filter((m) => m.kind === 'nodes')

/** The graph step meant: the one named, or the object's only (last) one. */
export function graphStep(o: ObjectData, id?: string): ModifierData {
  const all = graphSteps(o), m = id ? all.find((x) => x.id === id) : all[all.length - 1]
  if (!m) throw new Error(id ? `${o.name} has no geometry nodes step "${id}".` : `${o.name} has no geometry nodes.`)
  return m
}

/** Slider values, checked against the graph; names may differ in case and spaces. */
export function cleanInputs(g: GeoGraph, raw: Record<string, unknown>, color?: ColorReader): Values {
  const out: Values = {}, plain = (s: string): string => s.toLowerCase().replace(/[\s_-]/g, '')
  for (const [k, v] of Object.entries(raw)) {
    const p = g.inputs.find((x) => x.name === k) ?? g.inputs.find((x) => plain(x.name) === plain(k))
    const list = g.inputs.filter((x) => x.kind !== 'geometry').map((x) => x.name).join(', ') || 'none'
    if (!p || p.kind === 'geometry') throw new Error(`The graph has no input "${k}". It has: ${list}.`)
    if (v === null || v === undefined) continue
    let c = cleanValue(v, p.kind, p.name, color)
    if (typeof c === 'number') c = Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, c))
    out[p.name] = c
  }
  return out
}

/** A step that runs `g`. It works at the size the object has now. */
export function graphStepOf(o: ObjectData, g: GeoGraph, inputs?: Record<string, unknown>, color?: ColorReader): ModifierData {
  return { id: newId('mod'), kind: 'nodes', graph: addGraph(g), base: { ...o.size }, ...(inputs && Object.keys(inputs).length ? { inputs: cleanInputs(g, inputs, color) } : {}) }
}

export function readGraph(raw: { graph?: unknown; ready?: string }, color?: ColorReader): GeoGraph {
  if (raw.ready) return readyGraph(raw.ready)
  if (typeof raw.graph === 'string') {
    const g = getGraph(raw.graph)
    if (!g) throw new Error(`There is no graph "${raw.graph}" in this picture.`)
    return g
  }
  if (!raw.graph) return emptyGraph()
  const g = cleanGeoGraph(raw.graph, color)
  for (const level of [g, ...(g.groups ?? [])]) for (const n of level.nodes) refuseIdle(n, Object.keys(n.values ?? {}), g, level)
  return g
}

/** Values for inputs a node's settings hide would do nothing: said, rather than kept quiet. */
function refuseIdle(n: GeoNode, keys: string[], g: GeoGraph, level: GeoGroup): void {
  const shape = shapeOf(n.type)
  if (!shape) return
  const open = inputsOf(n, g, level).map((s) => s.name), set = paramsOf(n).map((p) => p.key)
  const idle = keys.find((k) => shape.inputs.some((s) => s.name === k) && !open.includes(k))
  if (idle) throw new Error(`${n.id} (${n.type}) doesn't use "${idle}" with these settings (${set.map((k) => `${k}: ${JSON.stringify(valuesOf(n)[k])}`).join(', ')}). Now it takes: ${open.join(', ')}.`)
}

/** Changes a step of an object, in place. */
export function patchStep(scene: SceneLayer, id: string, step: string, patch: Partial<ModifierData>): void {
  scene.updateObject(id, { modifiers: (scene.getObject(id)?.modifiers ?? []).map((m) => (m.id === step ? { ...m, ...patch } : m)) })
}

/** Everything on the layer that runs this graph. */
export const usersOf = (scene: SceneLayer, graph: string): { object: ObjectData; step: ModifierData }[] =>
  scene.objects.flatMap((object) => (object.modifiers ?? []).filter((m) => m.graph === graph).map((step) => ({ object, step })))

/** Puts a changed graph in the place of the one a step runs, on every object that shares it. Values of inputs that are gone go too. */
export function swapGraph(scene: SceneLayer, o: ObjectData, step: ModifierData, next: GeoGraph, alone = false): string {
  const id = addGraph(next), list = alone || !step.graph ? [{ object: o, step }] : usersOf(scene, step.graph)
  for (const u of list) {
    const inputs = u.step.inputs && Object.fromEntries(Object.entries(u.step.inputs).filter(([k, v]) => {
      const p = next.inputs.find((x) => x.name === k)
      if (!p || p.kind === 'geometry') return false
      try {
        cleanValue(v, p.kind, k)
        return true
      } catch {
        return false
      }
    }))
    patchStep(scene, u.object.id, u.step.id, { graph: id, ...(inputs ? { inputs } : {}) })
  }
  return id
}

// ── Changing a graph step by step ──────────────────────────────────────────

export interface GraphOp {
  op: string
  /** The group the change is in; the graph itself without it. */
  in?: string
  node?: unknown
  nodes?: unknown[]
  type?: string
  id?: string
  values?: Record<string, unknown>
  label?: string | null
  off?: boolean
  link?: unknown
  links?: unknown[]
  input?: unknown
  output?: unknown
  name?: string
  ready?: string
  to?: string
}

/** A graph as a node: the ready-made one, its groups and all, ready to be wired up. */
export function addAsGroup(g: GeoGraph, at: string | null, from: GeoGraph, x: number, y: number): { graph: GeoGraph; node: string } {
  const names = new Map<string, string>(), taken = new Set((g.groups ?? []).map((q) => q.id)), same = (a: GeoGroup, b: GeoGroup): boolean => JSON.stringify({ ...a, id: '' }) === JSON.stringify({ ...b, id: '' })
  const top: GeoGroup = { id: from.name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'group', name: from.name, ...(from.note ? { note: from.note } : {}), inputs: from.inputs, outputs: from.outputs, nodes: from.nodes, links: from.links, ...(from.frames ? { frames: from.frames } : {}) }
  const bring = [...(from.groups ?? []), top]
  for (const q of bring) {
    const twin = (g.groups ?? []).find((x2) => x2.id === q.id && same(x2, q))
    const id = twin ? twin.id : freeName(q.id, taken)
    names.set(q.id, id)
    taken.add(id)
  }
  const added = bring.filter((q) => !(g.groups ?? []).some((x2) => x2.id === names.get(q.id))).map((q): GeoGroup => ({ ...q, id: names.get(q.id)!, nodes: q.nodes.map((n) => (typeof n.values?.group === 'string' && names.has(n.values.group) ? { ...n, values: { ...n.values, group: names.get(n.values.group) } } : n)) }))
  const level = levelOf(g, at), node = freeName(top.id, level.nodes.map((n) => n.id))
  const next = { ...g, groups: [...(g.groups ?? []), ...added] }
  return { graph: withLevel(next, at, { nodes: [...level.nodes, { id: node, type: 'group', x, y, label: from.name, values: { group: names.get(top.id)! } }] }), node }
}

const idOf = (v: unknown): string => String((v && typeof v === 'object' ? (v as { id?: unknown }).id : v) ?? '')

function applyOp(g: GeoGraph, o: GraphOp, color?: ColorReader): GeoGraph {
  const at = o.in ? String(o.in) : null
  if (at !== null && !g.groups?.some((x) => x.id === at)) throw new Error(`there is no group "${at}". ${g.groups?.length ? `There are: ${g.groups.map((x) => x.id).join(', ')}.` : 'The graph has none.'}`)
  const level = levelOf(g, at), set = (next: Partial<GeoGroup>): GeoGraph => withLevel(g, at, next)
  const find = (v: unknown): GeoNode => {
    const n = level.nodes.find((x) => x.id === idOf(v))
    if (!n) throw new Error(`there is no node "${idOf(v)}". There are: ${level.nodes.map((x) => x.id).join(', ')}.`)
    return n
  }
  const place = (): { x: number; y: number } => ({ x: Math.max(0, ...level.nodes.map((n) => n.x)) , y: Math.max(0, ...level.nodes.map((n) => n.y)) + 180 })
  const tidy = (raw: GeoGraph): GeoGraph => cleanGeoGraph(raw, color)
  switch (o.op) {
    case 'add': {
      const raw = (o.node && typeof o.node === 'object' ? { ...o.node } : { type: o.type ?? o.node, ...(o.id ? { id: o.id } : {}), ...(o.values ? { values: o.values } : {}), ...(o.label ? { label: o.label } : {}) }) as GeoNode
      const here = place()
      const next = tidy(set({ nodes: [...level.nodes, { ...raw, x: raw.x ?? here.x, y: raw.y ?? here.y }] })), now = levelOf(next, at)
      refuseIdle(now.nodes.at(-1)!, Object.keys(raw.values ?? {}), next, now)
      return (o.links ?? (o.link ? [o.link] : [])).reduce<GeoGraph>((q, link) => applyOp(q, { op: 'connect', in: o.in, link }, color), next)
    }
    case 'set': {
      const n = find(o.node ?? o.id)
      const values = o.values && Object.fromEntries(Object.entries({ ...n.values, ...o.values }).filter(([, v]) => v !== null))
      const next: GeoNode = { ...n, ...(values ? { values } : {}), ...(o.label ? { label: o.label } : {}) }
      if (o.label === null || o.label === '') delete next.label
      if (o.off === true) next.off = true
      else if (o.off === false) delete next.off
      const done = tidy(dropDeadEverywhere(set({ nodes: level.nodes.map((x) => (x.id === n.id ? next : x)) }))), now = levelOf(done, at)
      refuseIdle(now.nodes.find((x) => x.id === n.id)!, Object.entries(o.values ?? {}).filter(([, v]) => v !== null).map(([k]) => k), done, now)
      return done
    }
    case 'remove': {
      const gone = new Set((o.nodes ?? [o.node ?? o.id]).map((x) => find(x).id))
      return dropUnused(set({ nodes: level.nodes.filter((n) => !gone.has(n.id)), links: level.links.filter((l) => !gone.has(l.from) && !gone.has(l.to)) }))
    }
    case 'connect': {
      let q = g
      for (const raw of o.links ?? [o.link]) {
        const now = levelOf(q, at), l = readLink(raw, 'link'), a = now.nodes.find((x) => x.id === l.from), b = now.nodes.find((x) => x.id === l.to)
        if (!a) throw new Error(`there is no node "${l.from}".`)
        if (!b) throw new Error(`there is no node "${l.to}".`)
        const t = l.in ? socket(inputsOf(b, q, now), l.in, l.to, 'input') : null
        // A new wire takes the place of the old one.
        const links = t && !t.multi ? now.links.filter((x) => !(x.to === b.id && x.in === t.name)) : now.links
        q = tidy(withLevel(q, at, { links: [...links, raw as never] }))
      }
      return q
    }
    case 'disconnect': {
      let links = level.links
      for (const raw of o.links ?? [o.link]) {
        const l = typeof raw === 'string' && !/>/.test(raw) ? { from: '', to: raw.split('.')[0].trim(), in: raw.split('.')[1]?.trim(), out: undefined } : readLink(raw, 'link')
        const left = links.filter((x) => !((!l.from || x.from === l.from) && x.to === l.to && (!l.in || x.in === l.in) && (!l.out || x.out === l.out)))
        if (left.length === links.length) throw new Error(`there is no such wire: ${typeof raw === 'string' ? raw : JSON.stringify(raw)}.`)
        links = left
      }
      return set({ links })
    }
    case 'input': case 'output': {
      const side = o.op === 'input' ? 'inputs' : 'outputs', raw = (o[o.op] ?? {}) as { name?: string; kind?: string }
      const had = level[side].findIndex((p) => p.name === (o.name ?? raw.name))
      const port = { ...(had >= 0 ? level[side][had] : {}), ...raw } as (typeof level)['inputs'][number]
      const ports = had >= 0 ? level[side].map((p, i) => (i === had ? port : p)) : [...level[side], port]
      // Renamed: the wires keep to it.
      const old = o.name && raw.name && had >= 0 && raw.name !== o.name ? o.name : null, type = side === 'inputs' ? 'group_input' : 'group_output'
      const links = !old ? level.links : level.links.map((l) => {
        if (side === 'inputs' && l.out === old && level.nodes.find((n) => n.id === l.from)?.type === type) return { ...l, out: raw.name! }
        if (side === 'outputs' && l.in === old && level.nodes.find((n) => n.id === l.to)?.type === type) return { ...l, in: raw.name! }
        return l
      })
      return tidy(dropDeadEverywhere(set({ [side]: ports, links })))
    }
    case 'remove_input': case 'remove_output': {
      const side = o.op === 'remove_input' ? 'inputs' : 'outputs'
      if (!level[side].some((p) => p.name === o.name)) throw new Error(`there is no ${side.slice(0, -1)} "${o.name}".`)
      return dropDeadEverywhere(set({ [side]: level[side].filter((p) => p.name !== o.name) }))
    }
    case 'group': return makeGroup(g, at, (o.nodes ?? []).map(idOf), o.name ?? 'Group').graph
    case 'ungroup': return openGroup(g, at, idOf(o.node ?? o.id))
    case 'use': {
      const here = place(), r = addAsGroup(g, at, readyGraph(String(o.ready ?? o.name ?? '')), here.x, here.y)
      const node = o.values || o.id ? { op: 'set', in: o.in, node: r.node, values: o.values } : null
      return node ? applyOp(r.graph, node, color) : r.graph
    }
    case 'rename': return o.in ? set({ name: String(o.name ?? 'Group').slice(0, 60) }) : { ...g, name: String(o.name ?? 'Geometry nodes').slice(0, 60) }
    default: throw new Error(`op must be one of: add, set, remove, connect, disconnect, input, output, remove_input, remove_output, group, ungroup, use, rename.`)
  }
}

/** Several changes in a row; one that can't be made stops them all, and says which. */
export function editGraph(g: GeoGraph, ops: GraphOp[], color?: ColorReader): GeoGraph {
  if (!Array.isArray(ops) || !ops.length) throw new Error('ops must be a list of changes: [{ op: "add", type: "cube", id: "box" }, ...].')
  const out = ops.reduce((q, o, i) => {
    try {
      return applyOp(q, o ?? ({} as GraphOp), color)
    } catch (err) {
      throw new Error(`ops[${i}] (${o?.op}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }, g)
  return cleanGeoGraph(out, color)
}

// ── Telling about one ──────────────────────────────────────────────────────

const short = (v: unknown): unknown => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)

/** A graph as the AI writes one: names instead of places, wires as "a.out > b.in". */
export function graphOut(g: GeoGraph): Record<string, unknown> {
  const level = (l: GeoGroup): Record<string, unknown> => ({
    inputs: l.inputs, outputs: l.outputs,
    nodes: l.nodes.map(({ x: _x, y: _y, ...n }) => n),
    links: l.links.map((w) => `${w.from}.${w.out} > ${w.to}.${w.in}`),
    ...(l.frames?.length ? { frames: l.frames } : {})
  })
  return { name: g.name, ...(g.note ? { note: g.note } : {}), ...level(g), ...(g.groups?.length ? { groups: g.groups.map((q) => ({ id: q.id, name: q.name, ...(q.note ? { note: q.note } : {}), ...level(q) })) } : {}) }
}

export const inputsOut = (g: GeoGraph, m: ModifierData): Record<string, unknown>[] =>
  g.inputs.filter((p) => p.kind !== 'geometry').map((p) => ({ name: p.name, kind: p.kind, value: short(m.inputs?.[p.name] ?? p.default), ...(p.min !== undefined ? { min: p.min } : {}), ...(p.max !== undefined ? { max: p.max } : {}), ...(p.note ? { note: p.note } : {}) }))

/** One node of the list, on one line: what goes in, what is set, what comes out. */
export function describeNode(s: NodeShape): Record<string, unknown> {
  const v = valuesOf({ id: '', type: s.type, x: 0, y: 0 }), sock = (list: NodeShape['inputs'], defs: boolean): string => list.map((i) => `${i.name}: ${typeof i.kind === 'function' ? `as ${String(v.data ?? 'given')}` : KIND_LABELS[kindOf(i, v)].toLowerCase()}${defs && i.def !== undefined && !i.implicit ? ` = ${JSON.stringify(i.def)}` : ''}${i.implicit ? ` (the ${i.implicit} unless wired)` : ''}${i.multi ? ' (several wires)' : ''}`).join('; ')
  return {
    type: s.type, label: s.label, note: s.note,
    ...(s.inputs.length ? { inputs: sock(s.inputs, true) } : {}),
    ...(s.params.length ? { settings: s.params.map((p) => `${p.key}: ${p.options ? p.options.map((o) => o[0]).join(' | ') : p.kind} = ${JSON.stringify(p.def)}`).join('; ') } : {}),
    ...(s.outputs.length ? { outputs: sock(s.outputs, false) } : {}),
    ...(s.body ? { runs: `values.group names one of the graph's groups; its inputs and outputs join these.${s.body === 'repeat' ? ' An input called Iteration gets the round, from 0.' : s.body === 'simulate' ? ' Inputs called Delta and Frame get the seconds since the last frame and its number.' : s.body === 'each' ? ' Inputs called Element, Index, Position and Normal get the piece it runs for.' : ''}` } : {})
  }
}

export function listNodes(find?: string): Record<string, unknown> {
  const words = (find ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean)
  if (!words.length) {
    const by = new Map<string, string[]>()
    for (const s of allShapes()) by.set(s.group, [...(by.get(s.group) ?? []), s.type])
    return { nodes: Object.fromEntries(by), ready: LIBRARY.map((r) => ({ id: r.id, label: r.label, note: r.note, ...(r.on ? { goes_on: 'the object' } : {}), inputs: readyGraph(r.id).inputs.filter((p) => p.kind !== 'geometry').map((p) => p.name) })) }
  }
  const hits = allShapes().map((s) => ({ s, n: words.reduce((n, w) => n + (s.type === w ? 10 : s.type.includes(w) || s.label.toLowerCase().includes(w) ? 3 : s.group.toLowerCase().includes(w) ? 2 : s.note.toLowerCase().includes(w) ? 1 : 0), 0) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n)
  return { nodes: hits.slice(0, 40).map((x) => describeNode(x.s)), ...(hits.length > 40 ? { more: hits.length - 40 } : {}) }
}
