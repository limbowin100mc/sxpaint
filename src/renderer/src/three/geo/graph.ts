// The geometry graph as it is saved and edited: nodes, wires, groups with
// their own inputs and outputs, and the checks that keep a graph from a file,
// the editor or an AI tool sound. What each node does is in defs.ts.

import type { NumKind } from './data'

export type Kind = NumKind | 'geometry' | 'string' | 'object'
export const KINDS: Kind[] = ['geometry', 'float', 'int', 'bool', 'vector', 'rotation', 'color', 'string', 'object']
export const KIND_LABELS: Record<Kind, string> = {
  geometry: 'Geometry', float: 'Number', int: 'Whole number', bool: 'Yes or no', vector: 'Vector', rotation: 'Turn', color: 'Colour', string: 'Text', object: 'Object'
}

export type Values = Record<string, unknown>

export interface GeoNode {
  id: string
  type: string
  x: number
  y: number
  /** Settings, and what its inputs hold while nothing is plugged in. */
  values?: Values
  label?: string
  /** Switched off: passes its first matching input on. */
  off?: boolean
}

export interface GeoLink { from: string; out: string; to: string; in: string }
export interface GeoFrame { id: string; label: string; nodes: string[] }

/** An input or output of a graph or group. A graph's own inputs show as sliders in the 3D panel. */
export interface GeoPort {
  name: string
  kind: Kind
  label?: string
  default?: unknown
  min?: number
  max?: number
  step?: number
  note?: string
}

export interface GeoGroup {
  id: string
  name: string
  note?: string
  inputs: GeoPort[]
  outputs: GeoPort[]
  nodes: GeoNode[]
  links: GeoLink[]
  frames?: GeoFrame[]
}

export interface GeoGraph extends GeoGroup {
  groups?: GeoGroup[]
}

// ── What a node type looks like ────────────────────────────────────────────

export interface Socket {
  name: string
  label: string
  kind: Kind | ((v: Values) => Kind)
  /** A number, a yes/no, three numbers, a colour as #rrggbb, or text. */
  def?: number | boolean | number[] | string
  min?: number
  max?: number
  step?: number
  unit?: string
  /** May differ from point to point; without this it takes one value for everything. */
  field?: boolean
  /** Takes several wires. */
  multi?: boolean
  /** With nothing plugged in it uses the point's own position, number, ... : no box to type in. */
  implicit?: 'position' | 'index' | 'normal' | 'id'
  when?: (v: Values) => boolean
}

export interface Param {
  key: string
  label: string
  kind: 'select' | 'bool' | 'number' | 'text' | 'stops' | 'curve' | 'color'
  def: unknown
  options?: [string, string][]
  min?: number
  max?: number
  step?: number
  when?: (v: Values) => boolean
}

export interface NodeShape {
  type: string
  label: string
  group: string
  note: string
  inputs: Socket[]
  outputs: Socket[]
  params: Param[]
  /** Runs one of the graph's groups. */
  body?: 'group' | 'repeat' | 'simulate' | 'each'
}

const shapes = new Map<string, NodeShape>()
export const registerShape = (s: NodeShape): void => void shapes.set(s.type, s)
export const shapeOf = (type: string): NodeShape | undefined => shapes.get(type)
export const allShapes = (): NodeShape[] => [...shapes.values()]

export const groupOf = (g: GeoGraph, id: unknown): GeoGroup | undefined => g.groups?.find((x) => x.id === id)

/** A node's settings with the defaults filled in. */
export function valuesOf(n: GeoNode): Values {
  const s = shapes.get(n.type), out: Values = {}
  for (const p of s?.params ?? []) out[p.key] = p.def
  for (const i of s?.inputs ?? []) if (i.def !== undefined) out[i.name] = i.def
  return { ...out, ...(n.values ?? {}) }
}

export const kindOf = (s: Socket, v: Values): Kind => (typeof s.kind === 'function' ? s.kind(v) : s.kind)
export const ZERO: Record<Kind, unknown> = { geometry: null, float: 0, int: 0, bool: false, vector: [0, 0, 0], rotation: [0, 0, 0], color: '#ffffff', string: '', object: '' }

const portSocket = (p: GeoPort): Socket => ({ name: p.name, label: p.label ?? p.name, kind: p.kind, def: (p.default ?? ZERO[p.kind] ?? undefined) as Socket['def'], min: p.min, max: p.max, step: p.step, field: true })

/** The inputs a node shows now, given its settings (and its group's, for a group). */
export function inputsOf(n: GeoNode, g: GeoGraph, level: GeoGroup): Socket[] {
  const s = shapes.get(n.type)
  if (!s) return []
  if (n.type === 'group_output') return level.outputs.map(portSocket)
  const v = valuesOf(n), own = s.inputs.filter((i) => !i.when || i.when(v))
  if (!s.body) return own
  const reserved = new Set(own.map((i) => i.name))
  const given = s.body === 'repeat' ? ['Iteration'] : s.body === 'simulate' ? ['Delta', 'Frame'] : s.body === 'each' ? ['Element', 'Index', 'Position', 'Normal'] : []
  return [...own, ...(groupOf(g, v.group)?.inputs ?? []).filter((p) => !given.includes(p.name) && !reserved.has(p.name)).map(portSocket)]
}

export function outputsOf(n: GeoNode, g: GeoGraph, level: GeoGroup): Socket[] {
  const s = shapes.get(n.type)
  if (!s) return []
  if (n.type === 'group_input') return level.inputs.map(portSocket)
  if (s.body) return (groupOf(g, valuesOf(n).group)?.outputs ?? []).map(portSocket)
  const v = valuesOf(n)
  return s.outputs.filter((o) => !o.when || o.when(v))
}

/** What comes out of a socket; a reroute gives what goes into it. */
export function outKind(n: GeoNode, out: string, g: GeoGraph, level: GeoGroup, depth = 0): Kind | null {
  if (n.type === 'reroute') {
    const l = level.links.find((x) => x.to === n.id), from = l && level.nodes.find((x) => x.id === l.from)
    return from && depth < 64 ? outKind(from, l!.out, g, level, depth + 1) : 'float'
  }
  const s = outputsOf(n, g, level).find((o) => o.name === out)
  return s ? kindOf(s, valuesOf(n)) : null
}

/** Whether a wire of one kind may go into a socket of another. */
export function fits(from: Kind, to: Kind): boolean {
  if (from === to) return true
  const solid = (k: Kind): boolean => k === 'geometry' || k === 'string' || k === 'object'
  return !solid(from) && !solid(to)
}

// ── Checking ───────────────────────────────────────────────────────────────

export const MAX_NODES = 400
export const MAX_GROUPS = 64

const name = (v: unknown, at: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${at} must be a name.`)
  return v.trim().slice(0, 60)
}
const num = (v: unknown, at: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${at} must be a number.`)
  return v
}
const only = (o: object, keys: string[], at: string): void => {
  const bad = Object.keys(o).find((k) => !keys.includes(k))
  if (bad) throw new Error(`${at} has no field "${bad}". It takes ${keys.join(', ')}.`)
}
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export type ColorReader = (c: string, at: string) => string
const hex: ColorReader = (c, at) => {
  if (!/^#[0-9a-f]{6}$/i.test(c)) throw new Error(`${at} must be a colour like #c04a2a.`)
  return c.toLowerCase()
}

/** A socket's constant, checked for its kind. */
export function cleanValue(v: unknown, kind: Kind, at: string, color: ColorReader = hex): unknown {
  switch (kind) {
    case 'float': return typeof v === 'boolean' ? (v ? 1 : 0) : num(v, at)
    case 'int': return Math.round(num(v, at))
    case 'bool':
      if (typeof v !== 'boolean') throw new Error(`${at} must be true or false.`)
      return v
    case 'vector': case 'rotation': {
      const l = typeof v === 'number' ? [v, v, v] : isObj(v) ? [v.x ?? 0, v.y ?? 0, v.z ?? 0] : v
      if (!Array.isArray(l) || l.length !== 3) throw new Error(`${at} must be three numbers, [x, y, z]${kind === 'rotation' ? ', in degrees' : ''}.`)
      return l.map((x, i) => num(x, `${at}[${i}]`))
    }
    case 'color':
      if (typeof v !== 'string') throw new Error(`${at} must be a colour.`)
      return color(v, at)
    case 'string': return String(v ?? '').slice(0, 2000)
    case 'object': return String(v ?? '').slice(0, 80)
    default: throw new Error(`${at} is geometry: it takes a wire, not a value.`)
  }
}

function cleanParam(v: unknown, p: Param, at: string, color: ColorReader): unknown {
  switch (p.kind) {
    case 'select':
      if (!p.options!.some(([id]) => id === v)) throw new Error(`${at} must be one of: ${p.options!.map(([id]) => id).join(', ')}.`)
      return v
    case 'bool': return cleanValue(v, 'bool', at)
    case 'number': return Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, num(v, at)))
    case 'text': return String(v ?? '').slice(0, 2000)
    case 'color': return cleanValue(v, 'color', at, color)
    case 'stops': {
      if (!Array.isArray(v) || v.length < 1 || v.length > 32) throw new Error(`${at} needs 1 to 32 colours: [{ at: 0, color: "#..." }, ...].`)
      return v.map((s, i) => {
        const o = typeof s === 'string' ? { at: i / Math.max(1, v.length - 1), color: s } : (s as { at?: unknown; color?: unknown })
        return { at: Math.max(0, Math.min(1, num(o.at, `${at}[${i}].at`))), color: cleanValue(o.color, 'color', `${at}[${i}].color`, color) as string }
      }).sort((a, b) => a.at - b.at)
    }
    case 'curve': {
      if (!Array.isArray(v) || v.length < 2 || v.length > 32) throw new Error(`${at} needs 2 to 32 points: [[x, y], ...].`)
      return v.map((s, i) => {
        if (!Array.isArray(s) || s.length !== 2) throw new Error(`${at}[${i}] must be [x, y].`)
        return [num(s[0], `${at}[${i}][0]`), num(s[1], `${at}[${i}][1]`)]
      }).sort((a, b) => a[0] - b[0])
    }
  }
}

function cleanPort(raw: unknown, at: string, color: ColorReader): GeoPort {
  if (typeof raw === 'string') return { name: name(raw, at), kind: 'geometry' }
  if (!isObj(raw)) throw new Error(`${at} must be { name, kind, default, min, max }.`)
  only(raw, ['name', 'kind', 'label', 'default', 'min', 'max', 'step', 'note'], at)
  const kind = (raw.kind ?? 'float') as Kind
  if (!KINDS.includes(kind)) throw new Error(`${at}.kind must be one of: ${KINDS.join(', ')}.`)
  const out: GeoPort = { name: name(raw.name, `${at}.name`), kind }
  if (raw.label !== undefined && raw.label !== null) out.label = name(raw.label, `${at}.label`)
  if (raw.note) out.note = String(raw.note).slice(0, 200)
  if (raw.default !== undefined && raw.default !== null && kind !== 'geometry') out.default = cleanValue(raw.default, kind, `${at}.default`, color)
  for (const k of ['min', 'max', 'step'] as const) if (raw[k] !== undefined && raw[k] !== null) out[k] = num(raw[k], `${at}.${k}`)
  return out
}

/** `"a.out > b.in"`, or `{ from: "a.out", to: "b.in" }`, or the saved form. */
export function readLink(raw: unknown, at: string): { from: string; out?: string; to: string; in?: string } {
  const split = (s: string): [string, string?] => {
    const i = s.indexOf('.')
    return i < 0 ? [s.trim()] : [s.slice(0, i).trim(), s.slice(i + 1).trim()]
  }
  if (typeof raw === 'string') {
    const [a, b] = raw.split(/\s*->\s*|\s*>\s*/)
    if (!a || !b) throw new Error(`${at} must be "node.output > node.input".`)
    const [from, out] = split(a), [to, into] = split(b)
    return { from, out, to, in: into }
  }
  if (!isObj(raw) || typeof raw.from !== 'string' || typeof raw.to !== 'string') throw new Error(`${at} must be "node.output > node.input" or { from, out, to, in }.`)
  only(raw, ['from', 'out', 'to', 'in'], at)
  if (raw.out !== undefined || raw.in !== undefined) return { from: raw.from, out: raw.out as string | undefined, to: raw.to, in: raw.in as string | undefined }
  const [from, out] = split(raw.from), [to, into] = split(raw.to)
  return { from, out, to, in: into }
}

const same = (a: string, b: string): boolean => a.toLowerCase().replace(/[\s_-]/g, '') === b.toLowerCase().replace(/[\s_-]/g, '')
export function socket(list: Socket[], want: string | undefined, at: string, what: string): Socket {
  if (!list.length) throw new Error(`${at} has no ${what}.`)
  if (want === undefined || want === '') return list[0]
  const s = list.find((x) => x.name === want) ?? list.find((x) => same(x.name, want) || same(x.label, want))
  if (!s) throw new Error(`${at} has no ${what} "${want}". It has: ${list.map((x) => x.name).join(', ')}.`)
  return s
}

function cleanLevel(raw: Record<string, unknown>, at: string, ports: { inputs: GeoPort[]; outputs: GeoPort[] }, id: string, title: string, groups: GeoGroup[], color: ColorReader): GeoGroup {
  // Nodes may also come as { id: { type, values } }.
  if (isObj(raw.nodes)) raw = { ...raw, nodes: Object.entries(raw.nodes).map(([k, n]) => (isObj(n) ? { id: k, ...n } : { id: k, type: n })) }
  if (!Array.isArray(raw.nodes)) throw new Error(`${at}.nodes must be a list of nodes.`)
  let given: unknown[] = raw.nodes
  // Wires from "in" and to "out" mean the graph's own ends, there or not.
  if (Array.isArray(raw.links)) {
    const have = given as { id?: unknown; type?: unknown }[], used = raw.links.flatMap((l) => {
      try {
        const w = readLink(l, at)
        return [w.from, w.to]
      } catch {
        return []
      }
    })
    const add = ([['in', 'group_input'], ['out', 'group_output']] as const).filter(([k, type]) => used.includes(k) && !have.some((n) => isObj(n) && (n.id === k || n.type === type)))
    given = [...have, ...add.map(([k, type]) => ({ id: k, type }))]
  }
  if (given.length > MAX_NODES) throw new Error(`${at} takes at most ${MAX_NODES} nodes; put some in groups.`)
  const ids = new Set<string>()
  const level: GeoGroup = { id, name: title, ...(raw.note ? { note: String(raw.note).slice(0, 400) } : {}), ...ports, nodes: [], links: [] }
  const g: GeoGraph = { ...level, groups }
  let laid = true
  level.nodes = given.map((r, i): GeoNode => {
    const where = `${at}.nodes[${i}]`
    if (!isObj(r)) throw new Error(`${where} must be { id, type, values }.`)
    only(r, ['id', 'type', 'x', 'y', 'values', 'label', 'off'], where)
    const type = String(r.type ?? '')
    const s = shapes.get(type)
    if (!s) {
      const near = allShapes().filter((x) => type.length > 2 && (x.type.includes(type) || type.includes(x.type) || same(x.label, type))).slice(0, 5)
      throw new Error(`${where}.type "${type}" isn't a node.${near.length ? ` Did you mean ${near.map((x) => x.type).join(', ')}?` : ''}`)
    }
    let nid = r.id === undefined ? '' : name(r.id, `${where}.id`)
    if (!nid) for (let k = 1; ; k++) if (!ids.has((nid = `${type}${k}`))) break
    if (/[.>]/.test(nid)) throw new Error(`${where}.id can't hold "." or ">".`)
    if (ids.has(nid)) throw new Error(`${where}: there are two nodes called "${nid}".`)
    ids.add(nid)
    if (typeof r.x !== 'number' || typeof r.y !== 'number') laid = false
    const n: GeoNode = { id: nid, type, x: typeof r.x === 'number' && Number.isFinite(r.x) ? r.x : 0, y: typeof r.y === 'number' && Number.isFinite(r.y) ? r.y : 0 }
    if (r.label) n.label = name(r.label, `${where}.label`)
    if (r.off === true) n.off = true
    if (r.values !== undefined && r.values !== null) {
      if (!isObj(r.values)) throw new Error(`${where}.values must be an object.`)
      const out: Values = {}
      const given = r.values
      // Settings first: they decide which inputs there are, and of what kind.
      for (const p of s.params) if (given[p.key] !== undefined) out[p.key] = cleanParam(given[p.key], p, `${where}.values.${p.key}`, color)
      if (s.body && given.group !== undefined) out.group = String(given.group)
      n.values = out
      const v = valuesOf(n), open = inputsOf(n, g, level)
      for (const [k, val] of Object.entries(given)) {
        if (k in out) continue
        const i = s.inputs.find((x) => x.name === k) ?? open.find((x) => x.name === k) ?? open.find((x) => same(x.name, k) || same(x.label, k))
        if (!i) throw new Error(`${where} (${type}) has no input or setting "${k}". It takes: ${[...s.params.map((p) => p.key), ...open.map((x) => x.name)].join(', ') || 'nothing'}.`)
        if (val === null || val === undefined) continue
        const kind = kindOf(i, v)
        if (kind === 'geometry') continue
        out[i.name] = cleanValue(val, kind, `${where}.values.${k}`, color)
      }
      if (!Object.keys(out).length) delete n.values
    }
    if (s.body) {
      const ref = n.values?.group
      if (ref && !groups.some((x) => x.id === ref)) throw new Error(`${where} uses a group "${String(ref)}" the graph doesn't have.${groups.length ? ` It has: ${groups.map((x) => x.id).join(', ')}.` : ''}`)
    }
    return n
  })
  const byId = new Map(level.nodes.map((n) => [n.id, n]))
  if (raw.links !== undefined && !Array.isArray(raw.links)) throw new Error(`${at}.links must be a list.`)
  const taken = new Set<string>()
  // Reroutes take on the kind of what goes in, so they are wired up before kinds are compared.
  const links = ((raw.links ?? []) as unknown[]).map((r, i) => {
    const where = `${at}.links[${i}]`, l = readLink(r, where)
    const from = byId.get(l.from), to = byId.get(l.to)
    if (!from) throw new Error(`${where}: there is no node "${l.from}".`)
    if (!to) throw new Error(`${where}: there is no node "${l.to}".`)
    const o = socket(outputsOf(from, g, level), l.out, `${where}: ${l.from}`, 'output')
    // Without a name, the first input of the same kind.
    const inputs = inputsOf(to, g, level), kind = outKind(from, o.name, g, level)
    const t = l.in ? socket(inputs, l.in, `${where}: ${l.to}`, 'input') : (inputs.find((x) => kindOf(x, valuesOf(to)) === kind) ?? socket(inputs, undefined, `${where}: ${l.to}`, 'input'))
    return { link: { from: l.from, out: o.name, to: l.to, in: t.name }, multi: t.multi, where }
  })
  level.links = links.filter(({ link, multi, where }, i) => {
    const key = `${link.to}.${link.in}`
    if (links.findIndex((x) => JSON.stringify(x.link) === JSON.stringify(link)) < i) return false
    if (!multi) {
      if (taken.has(key)) throw new Error(`${where}: ${key} already has a wire.`)
      taken.add(key)
    }
    return true
  }).map((x) => x.link)
  for (const { link, where } of links) {
    const from = byId.get(link.from)!, to = byId.get(link.to)!
    if (to.type === 'reroute') continue
    const a = outKind(from, link.out, g, level) ?? 'float', b = kindOf(inputsOf(to, g, level).find((x) => x.name === link.in)!, valuesOf(to))
    if (!fits(a, b)) throw new Error(`${where}: ${link.from}.${link.out} gives ${KIND_LABELS[a].toLowerCase()}, but ${link.to}.${link.in} takes ${KIND_LABELS[b].toLowerCase()}.`)
  }
  const loop = findLoop(level)
  if (loop) throw new Error(`${at} goes round in a circle: ${loop.join(' > ')}.`)
  if (raw.frames !== undefined && raw.frames !== null) {
    if (!Array.isArray(raw.frames)) throw new Error(`${at}.frames must be a list.`)
    const framed = new Set<string>()
    const frames = raw.frames.slice(0, 64).map((f, i): GeoFrame => {
      if (!isObj(f) || !Array.isArray(f.nodes)) throw new Error(`${at}.frames[${i}] must be { id, label, nodes }.`)
      const nodes = f.nodes.map(String).filter((x) => byId.has(x) && !framed.has(x))
      nodes.forEach((x) => framed.add(x))
      return { id: f.id ? String(f.id) : `frame${i + 1}`, label: String(f.label ?? 'Frame').slice(0, 60), nodes }
    }).filter((f) => f.nodes.length)
    if (frames.length) level.frames = frames
  }
  if (!laid) layOut(level, g)
  return level
}

function uniquePorts(raw: unknown, at: string, fallback: GeoPort[], color: ColorReader): GeoPort[] {
  if (raw === undefined || raw === null) return fallback
  if (!Array.isArray(raw)) throw new Error(`${at} must be a list.`)
  const out = raw.slice(0, 64).map((p, i) => cleanPort(p, `${at}[${i}]`, color))
  const seen = new Set<string>()
  for (const p of out) {
    if (seen.has(p.name)) throw new Error(`${at}: there are two called "${p.name}".`)
    seen.add(p.name)
  }
  return out
}

const GEOMETRY: GeoPort = { name: 'Geometry', kind: 'geometry' }

/** Checks and tidies a graph from the editor, a file or a tool; throws a plain sentence when it can't be. */
export function cleanGeoGraph(raw: unknown, color: ColorReader = hex): GeoGraph {
  if (!isObj(raw)) throw new Error('A geometry graph must be { name, inputs, nodes, links }.')
  only(raw, ['id', 'name', 'note', 'inputs', 'outputs', 'nodes', 'links', 'frames', 'groups'], 'The graph')
  const rawGroups = raw.groups ?? []
  if (!Array.isArray(rawGroups)) throw new Error('groups must be a list.')
  if (rawGroups.length > MAX_GROUPS) throw new Error(`A graph takes at most ${MAX_GROUPS} groups.`)
  // Every group's inputs and outputs first: the nodes that use them need to know.
  const heads = rawGroups.map((r, i): GeoGroup => {
    const at = `groups[${i}]`
    if (!isObj(r)) throw new Error(`${at} must be { id, name, inputs, outputs, nodes, links }.`)
    only(r, ['id', 'name', 'note', 'inputs', 'outputs', 'nodes', 'links', 'frames'], at)
    const title = name(r.name ?? r.id, `${at}.name`), id = r.id === undefined ? title : name(r.id, `${at}.id`)
    return { id, name: title, inputs: uniquePorts(r.inputs, `${at}.inputs`, [], color), outputs: uniquePorts(r.outputs, `${at}.outputs`, [GEOMETRY], color), nodes: [], links: [] }
  })
  if (new Set(heads.map((h) => h.id)).size < heads.length) throw new Error('Two groups have the same id.')
  const groups = heads.map((h, i) => cleanLevel(rawGroups[i] as Record<string, unknown>, `groups[${i}]`, { inputs: h.inputs, outputs: h.outputs }, h.id, h.name, heads, color))
  // A group may hold others, never itself.
  const uses = new Map(groups.map((x) => [x.id, x.nodes.map((n) => n.values?.group).filter((v): v is string => typeof v === 'string' && !!v)]))
  const visit = (id: string, path: string[]): void => {
    if (path.includes(id)) throw new Error(`The group "${id}" holds itself.`)
    for (const u of uses.get(id) ?? []) visit(u, [...path, id])
  }
  for (const x of groups) visit(x.id, [])
  const own = cleanLevel(raw, 'graph', { inputs: uniquePorts(raw.inputs, 'inputs', [], color), outputs: uniquePorts(raw.outputs, 'outputs', [GEOMETRY], color) },
    raw.id ? String(raw.id) : newUid(), raw.name ? name(raw.name, 'name') : 'Geometry nodes', groups, color)
  if (!own.nodes.some((n) => n.type === 'group_output')) throw new Error('The graph needs an output node (type "group_output") that its result is wired into.')
  return { ...own, ...(groups.length ? { groups } : {}) }
}

export const newUid = (): string => `g${Math.random().toString(36).slice(2, 10)}`

export function findLoop(level: GeoGroup): string[] | null {
  const into = new Map<string, string[]>()
  for (const l of level.links) into.set(l.to, [...(into.get(l.to) ?? []), l.from])
  const state = new Map<string, 1 | 2>(), path: string[] = []
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id]
    state.set(id, 1)
    path.push(id)
    for (const from of into.get(id) ?? []) {
      const loop = visit(from)
      if (loop) return loop
    }
    path.pop()
    state.set(id, 2)
    return null
  }
  for (const n of level.nodes) {
    const loop = visit(n.id)
    if (loop) return loop
  }
  return null
}

// ── Laying out ─────────────────────────────────────────────────────────────

export const NODE_W = 208
export const NODE_HEAD = 24
export const NODE_ROW = 22

/** Settings the box shows. */
export const paramsOf = (n: GeoNode): Param[] => {
  const v = valuesOf(n)
  return (shapes.get(n.type)?.params ?? []).filter((p) => !p.when || p.when(v))
}
export const paramHeight = (p: Param): number => (p.kind === 'curve' ? 96 : p.kind === 'stops' ? 44 : NODE_ROW)

export function nodeHeight(n: GeoNode, g: GeoGraph, level: GeoGroup): number {
  if (n.type === 'reroute') return 16
  const s = shapes.get(n.type)
  return NODE_HEAD + 8 + (outputsOf(n, g, level).length + inputsOf(n, g, level).length + (s?.body ? 1 : 0)) * NODE_ROW + paramsOf(n).reduce((h, p) => h + paramHeight(p), 0)
}

/** Columns by how far from the output a node is, each column stacked in the order its wires go. */
export function layOut(level: GeoGroup, g: GeoGraph): void {
  const next = new Map<string, string[]>()
  for (const l of level.links) next.set(l.from, [...(next.get(l.from) ?? []), l.to])
  const depth = new Map<string, number>()
  const deep = (id: string): number => {
    const known = depth.get(id)
    if (known !== undefined) return known
    depth.set(id, 0)
    const d = Math.max(-1, ...(next.get(id) ?? []).map(deep)) + 1
    depth.set(id, d)
    return d
  }
  level.nodes.forEach((n) => deep(n.id))
  const most = Math.max(0, ...depth.values())
  const cols: GeoNode[][] = Array.from({ length: most + 1 }, () => [])
  for (const n of level.nodes) cols[most - (n.type === 'group_input' ? most : depth.get(n.id)!)].push(n)
  const row = new Map<string, number>()
  for (let c = cols.length - 1; c >= 0; c--) {
    const wish = (n: GeoNode): number => {
      const t = (next.get(n.id) ?? []).map((x) => row.get(x)).filter((x): x is number => x !== undefined)
      return t.length ? t.reduce((a, b) => a + b, 0) / t.length : 0
    }
    const col = cols[c].map((n) => ({ n, w: wish(n) })).sort((a, b) => a.w - b.w)
    let y = 0
    for (const { n } of col) {
      n.x = c * (NODE_W + 60)
      n.y = y
      row.set(n.id, y)
      y += nodeHeight(n, g, level) + 24
    }
    const shift = col.length ? Math.round(col.reduce((s, { w }) => s + w, 0) / col.length - col.reduce((s, { n }) => s + n.y, 0) / col.length) : 0
    for (const { n } of col) {
      n.y += shift
      row.set(n.id, n.y)
    }
  }
}

// ── Changing ───────────────────────────────────────────────────────────────

export const levelOf = (g: GeoGraph, id: string | null): GeoGroup => (id === null ? g : groupOf(g, id) ?? g)

export function withLevel(g: GeoGraph, id: string | null, next: Partial<GeoGroup>): GeoGraph {
  return id === null ? { ...g, ...next } : { ...g, groups: (g.groups ?? []).map((x) => (x.id === id ? { ...x, ...next } : x)) }
}

export function freeName(want: string, taken: Iterable<string>): string {
  const t = new Set(taken)
  if (!t.has(want)) return want
  const base = want.replace(/\s*\d+$/, '')
  for (let k = 2; ; k++) if (!t.has(`${base}${k}`)) return `${base}${k}`
}

/** Drops wires whose sockets are gone, after a setting or a group's inputs changed. */
export function dropDead(level: GeoGroup, g: GeoGraph): GeoGroup {
  const byId = new Map(level.nodes.map((n) => [n.id, n]))
  const links = level.links.filter((l) => {
    const a = byId.get(l.from), b = byId.get(l.to)
    if (!a || !b || !outputsOf(a, g, level).some((o) => o.name === l.out)) return false
    const i = inputsOf(b, g, level).find((x) => x.name === l.in)
    if (!i) return false
    return b.type === 'reroute' || fits(outKind(a, l.out, g, level) ?? 'float', kindOf(i, valuesOf(b)))
  })
  return links.length === level.links.length ? level : { ...level, links }
}

export function dropDeadEverywhere(g: GeoGraph): GeoGraph {
  const groups = g.groups?.map((x) => dropDead(x, g))
  return { ...g, ...dropDead(g, g), ...(groups ? { groups } : {}) }
}

/** Puts nodes into a group of their own; what crossed the edge becomes its inputs and outputs. */
export function makeGroup(g: GeoGraph, at: string | null, ids: string[], title: string): { graph: GeoGraph; node: string; group: string } {
  const level = levelOf(g, at)
  const set = new Set(ids.filter((id) => !['group_input', 'group_output'].includes(level.nodes.find((n) => n.id === id)?.type ?? 'group_input')))
  if (!set.size) throw new Error('Pick the nodes to put in a group (the input and output nodes stay outside).')
  const picked = level.nodes.filter((n) => set.has(n.id)), byId = new Map(level.nodes.map((n) => [n.id, n]))
  const inputs: GeoPort[] = [], outputs: GeoPort[] = []
  const inner: GeoLink[] = level.links.filter((l) => set.has(l.from) && set.has(l.to))
  const outer: GeoLink[] = level.links.filter((l) => !set.has(l.from) && !set.has(l.to))
  const x0 = Math.min(...picked.map((n) => n.x)), x1 = Math.max(...picked.map((n) => n.x)), y0 = Math.min(...picked.map((n) => n.y))
  const id = freeName('group', (g.groups ?? []).map((x) => x.id)), node = freeName('group', level.nodes.map((n) => n.id))
  const inAt = new Map<string, string>(), outAt = new Map<string, string>()
  for (const l of level.links) {
    if (set.has(l.to) && !set.has(l.from)) {
      const src = `${l.from}.${l.out}`
      let port = inAt.get(src)
      if (!port) {
        const s = inputsOf(byId.get(l.to)!, g, level).find((x) => x.name === l.in)!
        port = freeName(s.label, inputs.map((p) => p.name))
        inAt.set(src, port)
        const kind = outKind(byId.get(l.from)!, l.out, g, level) ?? 'float'
        inputs.push({ name: port, kind, ...(s.min !== undefined ? { min: s.min } : {}), ...(s.max !== undefined ? { max: s.max } : {}) })
        outer.push({ from: l.from, out: l.out, to: node, in: port })
      }
      inner.push({ from: 'in', out: port, to: l.to, in: l.in })
    } else if (set.has(l.from) && !set.has(l.to)) {
      const src = `${l.from}.${l.out}`
      let port = outAt.get(src)
      if (!port) {
        const s = outputsOf(byId.get(l.from)!, g, level).find((x) => x.name === l.out)
        port = freeName(s?.label ?? 'Value', outputs.map((p) => p.name))
        outAt.set(src, port)
        outputs.push({ name: port, kind: outKind(byId.get(l.from)!, l.out, g, level) ?? 'float' })
        inner.push({ from: l.from, out: l.out, to: 'out', in: port })
      }
      outer.push({ from: node, out: port, to: l.to, in: l.in })
    }
  }
  const names = new Map<string, string>()
  for (const n of picked) names.set(n.id, freeName(n.id === 'in' || n.id === 'out' ? `${n.id}1` : n.id, names.values()))
  const re = (x: string): string => names.get(x) ?? x
  const def: GeoGroup = {
    id, name: title, inputs, outputs,
    nodes: [
      { id: 'in', type: 'group_input', x: x0 - NODE_W - 80, y: y0 }, ...picked.map((n) => ({ ...n, id: re(n.id) })), { id: 'out', type: 'group_output', x: x1 + NODE_W + 80, y: y0 }
    ],
    links: inner.map((l) => ({ ...l, from: l.from === 'in' && !set.has('in') ? 'in' : re(l.from), to: l.to === 'out' && !set.has('out') ? 'out' : re(l.to) }))
  }
  const next: Partial<GeoGroup> = {
    nodes: [...level.nodes.filter((n) => !set.has(n.id)), { id: node, type: 'group', x: Math.round((x0 + x1) / 2), y: y0, values: { group: id } }],
    links: outer,
    frames: level.frames?.map((f) => ({ ...f, nodes: f.nodes.filter((x) => !set.has(x)) })).filter((f) => f.nodes.length)
  }
  return { graph: withLevel({ ...g, groups: [...(g.groups ?? []), def] }, at, next), node, group: id }
}

/** Puts a group's nodes back where it was used. */
export function openGroup(g: GeoGraph, at: string | null, nodeId: string): GeoGraph {
  const level = levelOf(g, at), node = level.nodes.find((n) => n.id === nodeId), def = node && groupOf(g, node.values?.group)
  if (!node || node.type !== 'group' || !def) throw new Error('Only a group node can be opened back out.')
  const taken = new Set(level.nodes.map((n) => n.id)), names = new Map<string, string>()
  const inner = def.nodes.filter((n) => n.type !== 'group_input' && n.type !== 'group_output')
  for (const n of inner) {
    const id = freeName(n.id, taken)
    taken.add(id)
    names.set(n.id, id)
  }
  const cx = inner.length ? inner.reduce((s, n) => s + n.x, 0) / inner.length : 0, cy = inner.length ? inner.reduce((s, n) => s + n.y, 0) / inner.length : 0
  const nodes = inner.map((n) => ({ ...n, id: names.get(n.id)!, x: Math.round(n.x - cx + node.x), y: Math.round(n.y - cy + node.y), values: n.values && { ...n.values } }))
  const links = level.links.filter((l) => l.from !== nodeId && l.to !== nodeId)
  const isIn = (id: string): boolean => def.nodes.find((n) => n.id === id)?.type === 'group_input'
  const isOut = (id: string): boolean => def.nodes.find((n) => n.id === id)?.type === 'group_output'
  const feed = (port: string): GeoLink | undefined => level.links.find((l) => l.to === nodeId && l.in === port)
  for (const l of def.links) {
    if (isOut(l.to)) continue
    if (!isIn(l.from)) links.push({ ...l, from: names.get(l.from)!, to: names.get(l.to)! })
    else {
      const f = feed(l.out)
      if (f) links.push({ from: f.from, out: f.out, to: names.get(l.to)!, in: l.in })
      else {
        // Nothing plugged in: the group's own number moves into the node.
        const n = nodes.find((x) => x.id === names.get(l.to))!, p = def.inputs.find((x) => x.name === l.out)
        const v = node.values?.[l.out] ?? p?.default
        if (v !== undefined) n.values = { ...(n.values ?? {}), [l.in]: v }
      }
    }
  }
  for (const l of level.links) {
    if (l.from !== nodeId) continue
    const src = def.links.find((x) => isOut(x.to) && x.in === l.out)
    if (!src) continue
    if (isIn(src.from)) {
      const f = feed(src.out)
      if (f) links.push({ from: f.from, out: f.out, to: l.to, in: l.in })
    } else links.push({ from: names.get(src.from)!, out: src.out, to: l.to, in: l.in })
  }
  const next = withLevel(g, at, { nodes: [...level.nodes.filter((n) => n.id !== nodeId), ...nodes], links })
  return dropUnused(next)
}

/** Without the groups nothing uses any more. */
export function dropUnused(g: GeoGraph): GeoGraph {
  if (!g.groups?.length) return g
  const used = new Set<string>()
  const visit = (level: GeoGroup): void => {
    for (const n of level.nodes) {
      const ref = n.values?.group
      if (typeof ref !== 'string' || used.has(ref)) continue
      used.add(ref)
      const d = groupOf(g, ref)
      if (d) visit(d)
    }
  }
  visit(g)
  const groups = g.groups.filter((x) => used.has(x.id))
  const { groups: _, ...rest } = g
  return groups.length ? { ...rest, groups } : rest
}
