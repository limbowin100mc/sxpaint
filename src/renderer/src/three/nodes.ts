// Material nodes: a graph of textures, colour ramps, mixes and maths that
// ends in an output node, like Blender's shader nodes. The quick views work
// the graph out for every pixel as they draw (node-shader.ts turns it into a
// shader); the path tracer and exports get it drawn into pictures over the
// object's paint coordinates (node-bake.ts). The evaluator here computes the
// same thing on the processor: it is what the shader is checked against, what
// the editor's previews show, and what stands in when a graph is too heavy.
// Plain math, no DOM. NodeEditor.tsx draws the graph.
//
// Each node computes a whole square at once: a value (one number a pixel,
// 0..1) or a colour (three, sRGB 0..1). A value plugged into a colour socket
// becomes grey; a colour plugged into a value socket becomes its brightness.

//
// Layout helpers change nothing in what is baked: a reroute passes what is
// plugged into it straight on (value or colour), and frames are labelled
// boxes around nodes in the editor.

import { rampAt, textureValues, VORONOI_RANDOM } from './procedural'
import type { TextureKind, TextureLayer } from './types'

export type SocketKind = 'value' | 'color'

export interface ParamDef {
  key: string
  label: string
  kind: 'number' | 'select' | 'color' | 'stops' | 'picture' | 'text'
  min?: number
  max?: number
  step?: number
  default: number | string | { at: number; color: string }[]
  options?: { id: string; label: string }[]
}

export interface InputDef {
  name: string
  label: string
  kind: SocketKind
}

export interface NodeDef {
  type: string
  label: string
  group: 'Input' | 'Texture' | 'Shape' | 'Colour' | 'Maths' | 'Layout' | 'Output'
  inputs: InputDef[]
  /** What it gives; null for the output node. */
  output: SocketKind | null
  params: ParamDef[]
  /** One line for the add menu and the MCP description. */
  note: string
}

export interface GraphNode {
  id: string
  type: string
  /** Where it sits in the editor, px. */
  x: number
  y: number
  params?: Record<string, unknown>
}

/** `from` node's output goes into `to` node's `input`. */
export interface GraphLink {
  from: string
  to: string
  input: string
}

/** A labelled box drawn behind some nodes in the editor; dragging it moves them. Bakes nothing. */
export interface GraphFrame {
  id: string
  label: string
  /** The nodes inside, by id. A node is in one frame at most. */
  nodes: string[]
}

/**
 * A node group: a graph of its own, used as one node (type `group`, params
 * `{ group: id }`). Its `group_input` nodes become the group node's inputs;
 * its one `group_output` node is what it gives. Groups may hold other
 * groups, but never themselves, at any depth.
 */
export interface NodeGroupDef {
  id: string
  name: string
  nodes: GraphNode[]
  links: GraphLink[]
  frames?: GraphFrame[]
}

export interface NodeGraph {
  nodes: GraphNode[]
  links: GraphLink[]
  frames?: GraphFrame[]
  groups?: NodeGroupDef[]
}

const SEED: ParamDef = { key: 'seed', label: 'Seed', kind: 'number', min: 0, max: 1e6, step: 1, default: 1 }
const SCALE: ParamDef = { key: 'scale', label: 'Scale', kind: 'number', min: 1, max: 256, step: 1, default: 4 }
const ANGLE: ParamDef = { key: 'angle', label: 'Angle', kind: 'number', min: -360, max: 360, step: 1, default: 0 }
const num = (key: string, label: string, min: number, max: number, def: number, step = 0.01): ParamDef => ({ key, label, kind: 'number', min, max, step, default: def })
const sel = (key: string, label: string, def: string, options: [string, string][]): ParamDef => ({
  key, label, kind: 'select', default: def, options: options.map(([id, l]) => ({ id, label: l }))
})
const val = (name: string, label: string): InputDef => ({ name, label, kind: 'value' })
const col = (name: string, label: string): InputDef => ({ name, label, kind: 'color' })

export const MIX_MODES: [string, string][] = [
  ['mix', 'Mix'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'], ['add', 'Add'], ['subtract', 'Subtract'], ['darken', 'Darken'], ['lighten', 'Lighten']
]
export const MATH_OPS: [string, string][] = [
  ['add', 'Add'], ['subtract', 'Subtract'], ['multiply', 'Multiply'], ['divide', 'Divide'], ['power', 'Power'],
  ['min', 'Minimum'], ['max', 'Maximum'], ['difference', 'Difference'], ['step', 'Greater than']
]

export const NODE_DEFS: NodeDef[] = [
  { type: 'value', label: 'Value', group: 'Input', inputs: [], output: 'value', params: [num('value', 'Value', 0, 1, 0.5)], note: 'A number from 0 to 1.' },
  { type: 'color', label: 'Colour', group: 'Input', inputs: [], output: 'color', params: [{ key: 'color', label: 'Colour', kind: 'color', default: '#808080' }], note: 'One colour.' },
  {
    type: 'gradient', label: 'Gradient', group: 'Input', inputs: [], output: 'value',
    params: [sel('mode', 'Type', 'linear', [['linear', 'Linear'], ['radial', 'Radial']]), ANGLE], note: 'Linear: 0 to 1 across the square. Radial: 1 in the middle, down to 0 at the edge.'
  },
  {
    type: 'image', label: 'Image', group: 'Input', inputs: [], output: 'color',
    params: [{ key: 'picture', label: 'Picture', kind: 'picture', default: '' }, num('repeat', 'Repeat', 1, 64, 1, 1)],
    note: 'A picture over the object’s UV layout, repeated. Set it from a file in the editor, or file: in set_material.'
  },
  {
    type: 'edges', label: 'Edges', group: 'Shape', inputs: [], output: 'value',
    params: [num('amount', 'Amount', 0, 4, 1, 0.05)], note: 'Bright on the object’s outer edges and corners: where paint wears first.'
  },
  {
    type: 'cavities', label: 'Cavities', group: 'Shape', inputs: [], output: 'value',
    params: [num('amount', 'Amount', 0, 4, 1, 0.05)], note: 'Bright in creases and inner corners: where dirt collects.'
  },
  { type: 'occlusion', label: 'Occlusion', group: 'Shape', inputs: [], output: 'value', params: [], note: '1 where the surface is open to the sky, darker where it is tucked in (ambient occlusion).' },
  {
    type: 'surface_noise', label: 'Surface noise', group: 'Shape', inputs: [], output: 'value',
    params: [num('scale', 'Scale', 0.5, 64, 6, 0.5), SEED], note: 'Noise over the object’s surface in 3D, so it has no seams where the UV layout is cut.'
  },
  {
    type: 'position', label: 'Position', group: 'Shape', inputs: [], output: 'value',
    params: [sel('axis', 'Axis', 'y', [['x', 'X (left to right)'], ['y', 'Y (bottom to top)'], ['z', 'Z (back to front)']])],
    note: 'Where on the object a point is, 0 to 1 across its bounds along x, y or z (fades, top coats, dipped ends).'
  },
  { type: 'noise', label: 'Noise', group: 'Texture', inputs: [], output: 'value', params: [SCALE, num('detail', 'Detail', 1, 8, 4, 1), SEED], note: 'Soft cloudy noise; detail adds finer layers.' },
  {
    type: 'voronoi', label: 'Voronoi', group: 'Texture', inputs: [], output: 'value',
    params: [SCALE, sel('mode', 'Output', 'cells', [['cells', 'Cells'], ['cracks', 'Cracks'], ['random', 'Random per cell']]), SEED],
    note: 'Cells, the cracks between them, or one random value per cell so each chip takes one colour (stone, leather, terrazzo).'
  },
  { type: 'wave', label: 'Wave', group: 'Texture', inputs: [], output: 'value', params: [SCALE, ANGLE, num('distortion', 'Distortion', 0, 8, 0, 0.1), SEED], note: 'Bands; distortion makes wood grain and marble veins.' },
  { type: 'checker', label: 'Checker', group: 'Texture', inputs: [], output: 'value', params: [SCALE, ANGLE], note: 'A chequerboard.' },
  { type: 'brick', label: 'Brick', group: 'Texture', inputs: [], output: 'value', params: [SCALE, num('mortar', 'Mortar', 0.2, 6, 1, 0.1), SEED], note: 'Bricks with mortar at 0, each brick a slightly different value.' },
  { type: 'scratches', label: 'Scratches', group: 'Texture', inputs: [], output: 'value', params: [SCALE, ANGLE, SEED], note: 'Fine scratches from use, mostly one way.' },
  {
    type: 'ramp', label: 'Colour ramp', group: 'Colour', inputs: [val('fac', 'Fac')], output: 'color',
    params: [{ key: 'stops', label: 'Stops', kind: 'stops', default: [{ at: 0, color: '#1a1a1a' }, { at: 1, color: '#f2f2f2' }] }],
    note: 'Runs a value through colour stops.'
  },
  {
    type: 'mix', label: 'Mix', group: 'Colour', inputs: [val('fac', 'Fac'), col('a', 'A'), col('b', 'B')], output: 'color',
    params: [sel('mode', 'Blend', 'mix', MIX_MODES), num('fac', 'Fac', 0, 1, 0.5), { key: 'a', label: 'A', kind: 'color', default: '#000000' }, { key: 'b', label: 'B', kind: 'color', default: '#ffffff' }],
    note: 'Blends B over A by fac.'
  },
  {
    type: 'math', label: 'Math', group: 'Maths', inputs: [val('a', 'A'), val('b', 'B')], output: 'value',
    params: [sel('op', 'Operation', 'multiply', MATH_OPS), num('a', 'A', -4, 4, 0.5), num('b', 'B', -4, 4, 0.5), sel('clamp', 'Clamp', 'on', [['on', 'On'], ['off', 'Off']])],
    note: 'Adds, multiplies, compares… two values.'
  },
  {
    type: 'map_range', label: 'Map range', group: 'Maths', inputs: [val('value', 'Value')], output: 'value',
    params: [num('from_min', 'From min', 0, 1, 0), num('from_max', 'From max', 0, 1, 1), num('to_min', 'To min', 0, 1, 0), num('to_max', 'To max', 0, 1, 1), num('value', 'Value', 0, 1, 0.5)],
    note: 'Stretches a range of values onto another (contrast, levels, invert).'
  },
  { type: 'invert', label: 'Invert', group: 'Maths', inputs: [val('value', 'Value')], output: 'value', params: [num('value', 'Value', 0, 1, 0.5)], note: '1 minus the value.' },
  {
    type: 'warp', label: 'Warp', group: 'Maths', inputs: [val('value', 'Value'), val('by', 'By')], output: 'value',
    params: [num('amount', 'Amount', 0, 1, 0.1), num('value', 'Value', 0, 1, 0.5), num('by', 'By', 0, 1, 0.5)], note: 'Pushes a pattern around by another (swirls, liquid marble).'
  },
  { type: 'blur', label: 'Blur', group: 'Maths', inputs: [val('value', 'Value')], output: 'value', params: [num('radius', 'Radius', 0, 64, 4, 1), num('value', 'Value', 0, 1, 0.5)], note: 'Softens a pattern; radius in pixels of a 1024 px bake.' },
  {
    type: 'reroute', label: 'Reroute', group: 'Layout', inputs: [{ name: 'in', label: 'In', kind: 'value' }], output: 'value', params: [],
    note: 'A dot that passes a value or a colour straight on, to tidy wires.'
  },
  {
    type: 'group', label: 'Group', group: 'Layout', inputs: [], output: 'value', params: [{ key: 'group', label: 'Group', kind: 'text', default: '' }],
    note: 'A node group used as one node (params.group names it in groups). Its inputs are the group’s group_input nodes.'
  },
  {
    type: 'group_input', label: 'Group input', group: 'Layout', inputs: [], output: 'value',
    params: [{ key: 'name', label: 'Name', kind: 'text', default: 'in' }, sel('kind', 'Kind', 'value', [['value', 'Value'], ['color', 'Colour']]), num('value', 'Value', 0, 1, 0.5), { key: 'color', label: 'Colour', kind: 'color', default: '#808080' }],
    note: 'Inside a group only: one of the group node’s inputs, by name; unplugged, it gives its own value or colour.'
  },
  {
    type: 'group_output', label: 'Group output', group: 'Layout', inputs: [{ name: 'value', label: 'Result', kind: 'value' }], output: null, params: [],
    note: 'Inside a group only, exactly one: what the group node gives.'
  },
  {
    type: 'output', label: 'Material output', group: 'Output',
    inputs: [col('color', 'Colour'), val('roughness', 'Roughness'), val('metalness', 'Metalness'), val('bump', 'Bump'), val('height', 'Height'), val('clearcoat', 'Clear coat'), col('emission', 'Glow'), val('opacity', 'Opacity')], output: null,
    params: [num('strength', 'Bump strength', 0, 1, 0.5)], note: 'What the graph drives. Inputs left empty keep the material’s own setting. Height raises the surface when Raised detail is on, and shades like bump when it is off.'
  }
]

const DEFS = new Map(NODE_DEFS.map((d) => [d.type, d]))
export const nodeDef = (type: string): NodeDef | undefined => DEFS.get(type)

/** A node's setting, or its default. */
export function param<T = number>(node: GraphNode, key: string): T {
  const v = node.params?.[key]
  if (v !== undefined) return v as T
  return DEFS.get(node.type)?.params.find((p) => p.key === key)?.default as T
}

// ── Checking ─────────────────────────────────────────────────────────────

export const MAX_NODES = 64
/** Groups a graph may define, and nodes once every group is opened out. */
export const MAX_GROUPS = 16
export const MAX_FRAMES = 24
const MAX_FLAT = 512

/** One graph of nodes and links: the material's own, or a group's. */
export interface GraphLevel {
  nodes: GraphNode[]
  links: GraphLink[]
  frames?: GraphFrame[]
}

/** The groups of a graph by id. */
export const groupMap = (g: NodeGraph): Map<string, NodeGroupDef> => new Map((g.groups ?? []).map((d) => [d.id, d]))

/** A group's inputs, from its group_input nodes in order. */
export function groupInputs(def: NodeGroupDef): InputDef[] {
  return def.nodes
    .filter((n) => n.type === 'group_input')
    .map((n) => {
      const name = String(param<string>(n, 'name'))
      return { name, label: name, kind: param<string>(n, 'kind') === 'color' ? 'color' : 'value' }
    })
}

/** A node's inputs: its type's, or for a group node its group's. */
export function nodeInputs(node: GraphNode, groups: Map<string, NodeGroupDef>): InputDef[] {
  if (node.type === 'group') {
    const def = groups.get(String(node.params?.group ?? ''))
    return def ? groupInputs(def) : []
  }
  return DEFS.get(node.type)?.inputs ?? []
}

/**
 * What a node gives: its type's output, except a reroute (what is plugged
 * into it), a group input (its kind) and a group node (what its group output
 * is fed). Null for the output nodes.
 */
export function outputKind(level: GraphLevel, id: string, groups: Map<string, NodeGroupDef>, depth = 0): SocketKind | null {
  const node = level.nodes.find((n) => n.id === id)
  if (!node) return null
  const def = DEFS.get(node.type)
  if (!def?.output) return null
  if (depth > 32) return def.output
  if (node.type === 'group_input') return param<string>(node, 'kind') === 'color' ? 'color' : 'value'
  if (node.type === 'reroute') {
    const l = level.links.find((x) => x.to === id)
    return l ? outputKind(level, l.from, groups, depth + 1) ?? 'value' : 'value'
  }
  if (node.type === 'group') {
    const g = groups.get(String(node.params?.group ?? ''))
    const out = g?.nodes.find((n) => n.type === 'group_output')
    const l = out && g!.links.find((x) => x.to === out.id)
    return l ? outputKind(g!, l.from, groups, depth + 1) ?? 'value' : 'value'
  }
  return def.output
}

/**
 * Checks and tidies a graph from a caller or a file: known types, settings
 * in range, links between sockets that exist, one output node, frames that
 * name real nodes, groups that hold one group output and never themselves,
 * and no loops (through groups too). `color` turns a CSS colour into #rrggbb
 * or throws.
 */
export function cleanGraph(input: unknown, color: (c: string, field: string) => string): NodeGraph {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('material.nodes must be { nodes: [...], links: [...] }.')
  const src = input as { nodes?: unknown; links?: unknown; frames?: unknown; groups?: unknown }
  const extra = Object.keys(src).filter((k) => !['nodes', 'links', 'frames', 'groups'].includes(k))
  if (extra.length) throw new Error(`material.nodes has no field "${extra[0]}". It takes nodes, links, frames and groups.`)
  // Groups first: their nodes say what inputs the group nodes outside have.
  if (src.groups !== undefined && src.groups !== null && !Array.isArray(src.groups)) throw new Error('material.nodes.groups must be an array of groups.')
  const rawGroups = (src.groups ?? []) as unknown[]
  if (rawGroups.length > MAX_GROUPS) throw new Error(`A node graph takes at most ${MAX_GROUPS} groups.`)
  const groupIds = new Set<string>()
  const groupNodes = rawGroups.map((raw, i) => {
    const at = `material.nodes.groups[${i}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${at} must be { id, name, nodes, links }.`)
    const r = raw as Record<string, unknown>
    const bad = Object.keys(r).filter((k) => !['id', 'name', 'nodes', 'links', 'frames'].includes(k))
    if (bad.length) throw new Error(`${at} has no field "${bad[0]}". Groups take id, name, nodes, links and frames.`)
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 40) : `group${i + 1}`
    if (groupIds.has(id)) throw new Error(`Two groups are called "${id}"; each needs its own id.`)
    groupIds.add(id)
    const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 40) : id
    const nodes = cleanNodes(r.nodes, `${at}.nodes`, color, true)
    const outs = nodes.filter((n) => n.type === 'group_output').length
    if (outs !== 1) throw new Error(`Group "${name}" needs exactly one group_output node; it has ${outs}.`)
    const names = new Set<string>()
    for (const n of nodes.filter((x) => x.type === 'group_input')) {
      const nm = String(param<string>(n, 'name'))
      if (names.has(nm)) throw new Error(`Group "${name}" has two inputs called "${nm}"; give each group_input its own name.`)
      names.add(nm)
    }
    return { id, name, nodes, raw: r, at }
  })
  const nodes = cleanNodes(src.nodes, 'material.nodes.nodes', color, false)
  const outputs = nodes.filter((n) => n.type === 'output')
  if (outputs.length !== 1) throw new Error(`A node graph needs exactly one output node; this one has ${outputs.length}.`)
  // A provisional map so links into group nodes see their inputs.
  const provisional = new Map<string, NodeGroupDef>(groupNodes.map((g) => [g.id, { id: g.id, name: g.name, nodes: g.nodes, links: [] }]))
  const checkRefs = (list: GraphNode[], at: string): void => {
    for (const n of list) {
      if (n.type !== 'group') continue
      const ref = String(n.params?.group ?? '')
      if (!provisional.has(ref)) {
        throw new Error(`${at}: group node "${n.id}" names no group${ref ? ` "${ref}"` : ''}. ${provisional.size ? `Groups: ${[...provisional.keys()].join(', ')}.` : 'Define it in material.nodes.groups.'}`)
      }
    }
  }
  checkRefs(nodes, 'material.nodes.nodes')
  for (const g of groupNodes) checkRefs(g.nodes, `${g.at}.nodes`)
  const groups: NodeGroupDef[] = groupNodes.map((g) => {
    const def: NodeGroupDef = { id: g.id, name: g.name, nodes: g.nodes, links: cleanLinks(g.nodes, g.raw.links, `${g.at}.links`, provisional) }
    const frames = cleanFrames(g.nodes, g.raw.frames, `${g.at}.frames`)
    if (frames.length) def.frames = frames
    return def
  })
  for (const d of groups) provisional.set(d.id, d)
  const graph: NodeGraph = { nodes, links: cleanLinks(nodes, src.links, 'material.nodes.links', provisional) }
  const frames = cleanFrames(nodes, src.frames, 'material.nodes.frames')
  if (frames.length) graph.frames = frames
  if (groups.length) graph.groups = groups
  const cycle = groupCycle(graph)
  if (cycle) throw new Error(`Group "${cycle[0]}" holds itself: ${cycle.join(' → ')}. A group can’t contain a group node of itself.`)
  const flat = flattenGraph(graph)
  if (flat.nodes.length > MAX_FLAT) throw new Error(`With its groups opened out the graph has ${flat.nodes.length} nodes; the most is ${MAX_FLAT}.`)
  const loop = findLoop(flat)
  if (loop) throw new Error(`The node graph goes round in a loop: ${loop.join(' → ')}.`)
  for (const g of groups) {
    const inner = findLoop(g)
    if (inner) throw new Error(`Group "${g.name}" goes round in a loop: ${inner.join(' → ')}.`)
  }
  return graph
}

/** Nodes of one level, checked. Group inputs and outputs belong inside groups; the material output outside. */
function cleanNodes(raw: unknown, at: string, color: (c: string, field: string) => string, inGroup: boolean): GraphNode[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error(`${at} must list the nodes.`)
  if (raw.length > MAX_NODES) throw new Error(`A node graph takes at most ${MAX_NODES} nodes${inGroup ? ' in each group' : ''}.`)
  const types = NODE_DEFS.filter((d) => (inGroup ? d.type !== 'output' : d.type !== 'group_input' && d.type !== 'group_output')).map((d) => d.type).join(', ')
  const ids = new Set<string>()
  return raw.map((r, i): GraphNode => {
    const here = `${at}[${i}]`
    if (!r || typeof r !== 'object') throw new Error(`${here} must be an object.`)
    const n = r as Record<string, unknown>
    const def = DEFS.get(String(n.type))
    if (!def) throw new Error(`${here}.type must be one of: ${types}.`)
    if (inGroup && def.type === 'output') throw new Error(`${here}: a group can’t hold the material output; give it a group_output node instead.`)
    if (!inGroup && (def.type === 'group_input' || def.type === 'group_output')) throw new Error(`${here}: ${def.type} nodes go inside a group (material.nodes.groups), not in the material’s own nodes.`)
    const id = typeof n.id === 'string' && n.id.trim() ? n.id.trim().slice(0, 40) : `${def.type}${i + 1}`
    // Opened-out groups name their copies "groupNode/inner".
    if (id.includes('/')) throw new Error(`${here}.id can’t hold "/"; it names the nodes inside a group.`)
    if (ids.has(id)) throw new Error(`Two nodes are called "${id}"; each needs its own id.`)
    ids.add(id)
    const extra = Object.keys(n).filter((k) => !['id', 'type', 'x', 'y', 'params'].includes(k))
    if (extra.length) throw new Error(`${here} has no field "${extra[0]}". Nodes take id, type, x, y and params.`)
    const out: GraphNode = {
      id, type: def.type,
      x: typeof n.x === 'number' && Number.isFinite(n.x) ? Math.round(n.x) : 40 + (i % 4) * 200,
      y: typeof n.y === 'number' && Number.isFinite(n.y) ? Math.round(n.y) : 40 + Math.floor(i / 4) * 180
    }
    const params = cleanParams(def, n.params, `${here}.params`, color)
    if (Object.keys(params).length) out.params = params
    return out
  })
}

function cleanLinks(nodes: GraphNode[], raw: unknown, at: string, groups: Map<string, NodeGroupDef>): GraphLink[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const links: GraphLink[] = []
  const taken = new Set<string>()
  for (const [i, r] of (Array.isArray(raw) ? raw : []).entries()) {
    const here = `${at}[${i}]`
    const l = r as Record<string, unknown>
    const from = byId.get(String(l?.from)), to = byId.get(String(l?.to))
    if (!from) throw new Error(`${here}.from must name a node; there is no "${String(l?.from)}".`)
    if (!to) throw new Error(`${here}.to must name a node; there is no "${String(l?.to)}".`)
    if (!DEFS.get(from.type)!.output) throw new Error(`${here}: the ${DEFS.get(from.type)!.label.toLowerCase()} node has nothing to give.`)
    const inputs = nodeInputs(to, groups)
    const input = typeof l.input === 'string' ? l.input : inputs.length === 1 ? inputs[0].name : ''
    if (!inputs.some((s) => s.name === input)) {
      throw new Error(`${here}.input must be one of ${to.type === 'group' ? `group node "${to.id}"` : to.type}'s inputs: ${inputs.map((s) => s.name).join(', ') || 'it has none'}.`)
    }
    const key = `${to.id}.${input}`
    if (taken.has(key)) throw new Error(`${key} has two links; an input takes one.`)
    taken.add(key)
    links.push({ from: from.id, to: to.id, input })
  }
  return links
}

function cleanFrames(nodes: GraphNode[], raw: unknown, at: string): GraphFrame[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error(`${at} must be an array of frames.`)
  if (raw.length > MAX_FRAMES) throw new Error(`A node graph takes at most ${MAX_FRAMES} frames.`)
  const ids = new Set(nodes.map((n) => n.id))
  const framed = new Set<string>()
  const seen = new Set<string>()
  return raw.map((r, i): GraphFrame => {
    const here = `${at}[${i}]`
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`${here} must be { label, nodes }.`)
    const f = r as Record<string, unknown>
    const bad = Object.keys(f).filter((k) => !['id', 'label', 'nodes'].includes(k))
    if (bad.length) throw new Error(`${here} has no field "${bad[0]}". Frames take id, label and nodes.`)
    const id = typeof f.id === 'string' && f.id.trim() ? f.id.trim().slice(0, 40) : `frame${i + 1}`
    if (seen.has(id)) throw new Error(`Two frames are called "${id}"; each needs its own id.`)
    seen.add(id)
    if (!Array.isArray(f.nodes)) throw new Error(`${here}.nodes must list node ids.`)
    const members = f.nodes.map(String)
    for (const m of members) {
      if (!ids.has(m)) throw new Error(`${here}.nodes names "${m}", which is not a node here.`)
      if (framed.has(m)) throw new Error(`Node "${m}" is in two frames; a node sits in one frame at most.`)
      framed.add(m)
    }
    return { id, label: typeof f.label === 'string' ? f.label.trim().slice(0, 60) : '', nodes: members }
  })
}

/** A group that holds itself (through other groups), as group names, or null. */
function groupCycle(g: NodeGraph): string[] | null {
  const groups = groupMap(g)
  const state = new Map<string, 1 | 2>()
  const path: string[] = []
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id].map((x) => groups.get(x)?.name ?? x)
    state.set(id, 1)
    path.push(id)
    for (const n of groups.get(id)?.nodes ?? []) {
      if (n.type !== 'group') continue
      const loop = visit(String(n.params?.group ?? ''))
      if (loop) return loop
    }
    path.pop()
    state.set(id, 2)
    return null
  }
  for (const id of groups.keys()) {
    const loop = visit(id)
    if (loop) return loop
  }
  return null
}

/**
 * The graph with every group node opened out into copies of its group's
 * nodes (named `groupNode/inner`), so it evaluates and is checked for loops
 * as one flat graph. The group node itself becomes a reroute from its group
 * output, so it keeps its id; each group input becomes a reroute from what is
 * plugged into the group node's input, or its own value if nothing is.
 * Frames are left out. Groups that hold themselves are not opened (cleanGraph
 * refuses them first).
 */
export function flattenGraph(g: NodeGraph): NodeGraph {
  if (!g.nodes.some((n) => n.type === 'group' || n.type === 'group_input' || n.type === 'group_output')) return { nodes: g.nodes, links: g.links }
  const groups = groupMap(g)
  const nodes: GraphNode[] = []
  const links: GraphLink[] = []
  const open = (level: GraphLevel, prefix: string, feeds: Map<string, string>, stack: string[]): void => {
    for (const n of level.nodes) {
      const id = prefix + n.id
      if (n.type === 'group') {
        const ref = String(n.params?.group ?? '')
        const def = groups.get(ref)
        nodes.push({ id, type: 'reroute', x: n.x, y: n.y })
        if (!def || stack.includes(ref) || stack.length > 16) continue
        // What feeds each of the group node's inputs, by input name.
        const inner = new Map<string, string>()
        for (const l of level.links) if (l.to === n.id) inner.set(l.input, prefix + l.from)
        open(def, `${id}/`, inner, [...stack, ref])
        const out = def.nodes.find((x) => x.type === 'group_output')
        if (out) links.push({ from: `${id}/${out.id}`, to: id, input: 'in' })
      } else if (n.type === 'group_input') {
        const from = feeds.get(String(param<string>(n, 'name')))
        if (from) {
          nodes.push({ id, type: 'reroute', x: n.x, y: n.y })
          links.push({ from, to: id, input: 'in' })
        } else if (param<string>(n, 'kind') === 'color') {
          nodes.push({ id, type: 'color', x: n.x, y: n.y, params: { color: param<string>(n, 'color') } })
        } else {
          nodes.push({ id, type: 'value', x: n.x, y: n.y, params: { value: param<number>(n, 'value') } })
        }
      } else if (n.type === 'group_output') {
        nodes.push({ id, type: 'reroute', x: n.x, y: n.y })
        const l = level.links.find((x) => x.to === n.id)
        if (l) links.push({ from: prefix + l.from, to: id, input: 'in' })
      } else {
        nodes.push(prefix ? { ...n, id } : n)
      }
    }
    for (const l of level.links) {
      const to = level.nodes.find((x) => x.id === l.to)
      // Into a group node: carried by its group inputs. Into a group output: carried above.
      if (!to || to.type === 'group' || to.type === 'group_output') continue
      links.push(prefix ? { from: prefix + l.from, to: prefix + l.to, input: l.input } : l)
    }
  }
  open(g, '', new Map(), [])
  return { nodes, links }
}

function cleanParams(def: NodeDef, raw: unknown, at: string, color: (c: string, field: string) => string): Record<string, unknown> {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${at} must be an object.`)
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    const p = def.params.find((d) => d.key === key)
    if (!p) throw new Error(`${at} has no setting "${key}". ${def.label} takes: ${def.params.map((d) => d.key).join(', ') || 'nothing'}.`)
    if (p.kind === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${at}.${key} must be a number.`)
      out[key] = Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, v))
    } else if (p.kind === 'select') {
      if (!p.options!.some((o) => o.id === v)) throw new Error(`${at}.${key} must be one of: ${p.options!.map((o) => o.id).join(', ')}.`)
      out[key] = v
    } else if (p.kind === 'text') {
      if (typeof v !== 'string' || !v.trim()) throw new Error(`${at}.${key} must be a name.`)
      out[key] = v.trim().slice(0, 40)
    } else if (p.kind === 'picture') {
      if (typeof v !== 'string' || !/^[pq][0-9a-z]{4,40}$/.test(v)) throw new Error(`${at}.${key} must be a picture id; give file (a path to a PNG or JPEG) instead to load one.`)
      out[key] = v
    } else if (p.kind === 'color') {
      if (typeof v !== 'string') throw new Error(`${at}.${key} must be a colour.`)
      out[key] = color(v, `${at}.${key}`)
    } else {
      if (!Array.isArray(v) || v.length < 2) throw new Error(`${at}.${key} needs at least two colours.`)
      if (v.length > 16) throw new Error(`${at}.${key} takes at most 16 stops.`)
      const last = v.length - 1
      out[key] = v.map((s, j) => {
        const stop = typeof s === 'string' ? { color: s } : (s as { at?: unknown; color?: unknown })
        if (typeof stop?.color !== 'string') throw new Error(`${at}.${key}[${j}] must be a colour or {at, color}.`)
        const a = typeof stop.at === 'number' && Number.isFinite(stop.at) ? Math.max(0, Math.min(1, stop.at)) : j / last
        return { at: a, color: color(stop.color, `${at}.${key}[${j}]`) }
      }).sort((a, b) => a.at - b.at)
    }
  }
  return out
}

/** A loop in the links, as node ids, or null. */
export function findLoop(g: GraphLevel): string[] | null {
  const into = new Map<string, string[]>()
  for (const l of g.links) into.set(l.to, [...(into.get(l.to) ?? []), l.from])
  const state = new Map<string, 1 | 2>()
  const path: string[] = []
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
  for (const n of g.nodes) {
    const loop = visit(n.id)
    if (loop) return loop
  }
  return null
}

// ── Evaluating ───────────────────────────────────────────────────────────

/** A node's result over the square: `n` = size², `data` n values or 3n colour channels. */
export interface Field {
  kind: SocketKind
  data: Float32Array
}

/** What the output node drives; inputs left empty are absent. Colour is sRGB 0..1, three a pixel. */
export interface BakedGraph {
  color?: Float32Array
  roughness?: Float32Array
  metalness?: Float32Array
  /** Heights 0..1 with the output's bump strength applied (0.5 is flat). */
  bump?: Float32Array
  /** Heights 0..1 for raised detail (three/displace.ts), as they come. */
  height?: Float32Array
  clearcoat?: Float32Array
  /** The colour the surface gives off, sRGB 0..1, three a pixel. */
  emission?: Float32Array
  /** 1 solid, 0 a hole. */
  opacity?: Float32Array
}

export function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0')
  return [parseInt(full.slice(0, 2), 16) / 255, parseInt(full.slice(2, 4), 16) / 255, parseInt(full.slice(4, 6), 16) / 255]
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

function asValue(f: Field): Float32Array {
  if (f.kind === 'value') return f.data
  const n = f.data.length / 3
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = 0.2126 * f.data[i * 3] + 0.7152 * f.data[i * 3 + 1] + 0.0722 * f.data[i * 3 + 2]
  return out
}

function asColor(f: Field): Float32Array {
  if (f.kind === 'color') return f.data
  const n = f.data.length
  const out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = f.data[i]
  return out
}

const TEXTURES: Record<string, TextureKind> = { noise: 'noise', voronoi: 'voronoi', wave: 'wave', checker: 'checker', brick: 'brick', scratches: 'scratches' }

/** The texture layer a texture node bakes as (textures share their bake cache with the texture stack). */
export function nodeTexture(node: GraphNode): TextureLayer | null {
  const kind = TEXTURES[node.type]
  if (!kind) return null
  const t: TextureLayer = { kind, channel: 'color', scale: param(node, 'scale') }
  if (node.type === 'noise') t.detail = param(node, 'detail')
  if (node.type === 'voronoi') {
    const mode = param<string>(node, 'mode')
    t.detail = mode === 'random' ? VORONOI_RANDOM : mode === 'cracks' ? 1 : 0
  }
  if (node.type === 'wave') t.detail = param(node, 'distortion')
  if (node.type === 'brick') t.detail = param(node, 'mortar')
  if (node.type === 'wave' || node.type === 'checker' || node.type === 'scratches') t.angle = param(node, 'angle')
  if (node.type !== 'checker') t.seed = param(node, 'seed')
  return t
}

/** Shape nodes need the object they are on; image nodes need pictures. Rows top to bottom, like textures. */
export interface MeshFields {
  /** Convex curvature scaled to the object's sharpest edges, 0..1. */
  edges: () => Float32Array
  /** Concave curvature, 0..1. */
  cavities: () => Float32Array
  /** 1 open, 0 hidden. */
  occlusion: () => Float32Array
  /** Value noise at each texel's place on the object, 0..1. */
  noise: (scale: number, seed: number) => Float32Array
  /** The object's longest side and its bounds, px. Quick to ask for. */
  bounds?: () => { extent: number; lo: [number, number, number]; hi: [number, number, number] }
  /** Works one of the fields here out a little at a time: once done, asking for it is quick. */
  steps?: (what: 'place' | 'edges' | 'cavities' | 'occlusion') => Generator<void>
  /** Where each texel is on the object, px, three a texel, with the object's longest side and its bounds: what live materials work positions and noise out from. */
  place?: () => { position: Float32Array; extent: number; lo: [number, number, number]; hi: [number, number, number] }
  /** Where each texel is on the object along an axis, 0..1 over its bounds (x left to right, y bottom to top, z back to front). */
  position: (axis: 'x' | 'y' | 'z') => Float32Array
}

export interface EvalContext {
  mesh?: MeshFields
  /** A picture as sRGB 0..1, three a pixel, `size` square; null while it loads or if unknown. */
  picture?: (id: string, size: number) => Float32Array | null
  /** The object's own gradient or pattern, sRGB 0..1, three a pixel: what a texture stack paints over. */
  paint?: () => Float32Array
}

const OBJECT_NODES = new Set(['edges', 'cavities', 'occlusion', 'surface_noise', 'position', 'image'])

/** Every node of a graph, its groups' included. */
const allNodes = (g: NodeGraph): GraphNode[] => [...g.nodes, ...(g.groups ?? []).flatMap((d) => d.nodes)]

/** Whether the graph needs the object (its shape or pictures) to bake, not just the square. */
export const graphNeedsObject = (g: NodeGraph): boolean => allNodes(g).some((n) => OBJECT_NODES.has(n.type))

/** The pictures a graph uses, for saving. */
export const graphPictures = (g: NodeGraph): string[] =>
  allNodes(g).flatMap((n) => (n.type === 'image' && typeof n.params?.picture === 'string' && n.params.picture ? [n.params.picture] : []))

/**
 * Evaluates the graph over a `size` x `size` square. `texture` bakes a
 * texture node's pattern (renderer.ts passes a cached one); the default
 * bakes it fresh. Rows run top to bottom, as in textureValues.
 */
export class GraphEval {
  private memo = new Map<string, Field>()
  private byId: Map<string, GraphNode>
  private into = new Map<string, Map<string, string>>()

  constructor(
    private graph: NodeGraph,
    readonly size: number,
    private texture: (t: TextureLayer, size: number) => Float32Array = textureValues,
    private ctx: EvalContext = {}
  ) {
    // Groups are opened out first: a group node keeps its id, so its result is still field(id).
    this.graph = graph = flattenGraph(graph)
    this.byId = new Map(graph.nodes.map((n) => [n.id, n]))
    for (const l of graph.links) {
      if (!this.into.has(l.to)) this.into.set(l.to, new Map())
      this.into.get(l.to)!.set(l.input, l.from)
    }
  }

  /** A node's result. */
  field(id: string, depth = 0): Field {
    const hit = this.memo.get(id)
    if (hit) return hit
    if (depth > MAX_FLAT) throw new Error('The node graph goes round in a loop.')
    const node = this.byId.get(id)
    if (!node) throw new Error(`There is no node "${id}".`)
    const f = this.compute(node, depth)
    this.memo.set(id, f)
    return f
  }

  /** What is plugged into `input`, or null. */
  private linked(node: GraphNode, input: string, depth: number): Field | null {
    const from = this.into.get(node.id)?.get(input)
    return from ? this.field(from, depth + 1) : null
  }

  private value(node: GraphNode, input: string, depth: number): Float32Array {
    const f = this.linked(node, input, depth)
    if (f) return asValue(f)
    return new Float32Array(this.size * this.size).fill(Number(param(node, input) ?? 0.5))
  }

  private color(node: GraphNode, input: string, depth: number): Float32Array {
    const f = this.linked(node, input, depth)
    if (f) return asColor(f)
    const [r, g, b] = hexRgb(String(param(node, input) ?? '#808080'))
    const out = new Float32Array(this.size * this.size * 3)
    for (let i = 0; i < out.length; i += 3) {
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
    }
    return out
  }

  private compute(node: GraphNode, depth: number): Field {
    const S = this.size, n = S * S
    const tex = nodeTexture(node)
    // A copy: the bake may be cached and shared.
    if (tex) return { kind: 'value', data: Float32Array.from(this.texture(tex, S)) }
    switch (node.type) {
      case 'value':
        return { kind: 'value', data: new Float32Array(n).fill(clamp01(param(node, 'value'))) }
      case 'edges':
      case 'cavities': {
        const src = this.ctx.mesh?.[node.type]()
        const k = param<number>(node, 'amount')
        const out = new Float32Array(n)
        if (src) for (let i = 0; i < n; i++) out[i] = clamp01(src[i] * k)
        return { kind: 'value', data: out }
      }
      case 'occlusion':
        return { kind: 'value', data: this.ctx.mesh ? Float32Array.from(this.ctx.mesh.occlusion()) : new Float32Array(n).fill(1) }
      case 'surface_noise': {
        const scale = param<number>(node, 'scale'), seed = param<number>(node, 'seed')
        // Off the object (in the editor's previews) it falls back to noise over the square.
        const v = this.ctx.mesh ? this.ctx.mesh.noise(scale, seed) : this.texture({ kind: 'noise', channel: 'color', scale: Math.max(1, Math.round(scale)), detail: 4, seed }, S)
        return { kind: 'value', data: Float32Array.from(v) }
      }
      // Only in stacks turned into graphs (stackGraph in node-shader.ts), never saved.
      case '__paint':
        return { kind: 'color', data: this.ctx.paint?.() ?? new Float32Array(n * 3).fill(0.5) }
      case 'image': {
        const id = param<string>(node, 'picture')
        const rep = Math.max(1, Math.round(param<number>(node, 'repeat')))
        const pic = id && this.ctx.picture ? this.ctx.picture(id, S) : null
        const out = new Float32Array(n * 3)
        if (!pic) {
          out.fill(0.5)
          return { kind: 'color', data: out }
        }
        for (let y = 0; y < S; y++) {
          const sy = (y * rep) % S
          for (let x = 0; x < S; x++) {
            const si = (sy * S + ((x * rep) % S)) * 3, di = (y * S + x) * 3
            out[di] = pic[si]
            out[di + 1] = pic[si + 1]
            out[di + 2] = pic[si + 2]
          }
        }
        return { kind: 'color', data: out }
      }
      case 'position': {
        const axis = param<string>(node, 'axis') as 'x' | 'y' | 'z'
        if (this.ctx.mesh) return { kind: 'value', data: Float32Array.from(this.ctx.mesh.position(axis)) }
        // Off the object (previews): across the square, x left to right, y bottom to top; z has no depth here.
        const out = new Float32Array(n)
        for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) out[y * S + x] = axis === 'x' ? (x + 0.5) / S : axis === 'y' ? 1 - (y + 0.5) / S : 0.5
        return { kind: 'value', data: out }
      }
      case 'reroute':
      case 'group_output':
        // Passed straight on, value or colour; unplugged, mid grey.
        return this.linked(node, node.type === 'reroute' ? 'in' : 'value', depth) ?? { kind: 'value', data: new Float32Array(n).fill(0.5) }
      case 'color':
        return { kind: 'color', data: this.color(node, 'color', depth) }
      case 'gradient': {
        const out = new Float32Array(n)
        const radial = param<string>(node, 'mode') === 'radial'
        const a = (param<number>(node, 'angle') * Math.PI) / 180
        const ca = Math.cos(a), sa = Math.sin(a)
        for (let y = 0; y < S; y++) {
          for (let x = 0; x < S; x++) {
            const u = (x + 0.5) / S - 0.5, v = (y + 0.5) / S - 0.5
            out[y * S + x] = radial ? clamp01(1 - Math.hypot(u, v) * 2) : clamp01(0.5 + (u * ca + v * sa) / (Math.abs(ca) + Math.abs(sa)))
          }
        }
        return { kind: 'value', data: out }
      }
      case 'ramp': {
        const fac = this.value(node, 'fac', depth)
        const stops = param<{ at: number; color: string }[]>(node, 'stops').map((s) => ({ at: s.at, rgb: hexRgb(s.color) }))
        const out = new Float32Array(n * 3)
        for (let i = 0; i < n; i++) {
          const c = rampAt(stops, clamp01(fac[i]))
          out[i * 3] = c[0]
          out[i * 3 + 1] = c[1]
          out[i * 3 + 2] = c[2]
        }
        return { kind: 'color', data: out }
      }
      case 'mix': {
        const fac = this.value(node, 'fac', depth), a = this.color(node, 'a', depth), b = this.color(node, 'b', depth)
        const mode = param<string>(node, 'mode')
        const blend = BLENDS[mode] ?? BLENDS.mix
        const out = new Float32Array(n * 3)
        for (let i = 0; i < n; i++) {
          const k = clamp01(fac[i])
          for (let c = 0; c < 3; c++) {
            const x = a[i * 3 + c], y = b[i * 3 + c]
            out[i * 3 + c] = clamp01(x + (blend(x, y) - x) * k)
          }
        }
        return { kind: 'color', data: out }
      }
      case 'math': {
        const a = this.value(node, 'a', depth), b = this.value(node, 'b', depth)
        const op = MATHS[param<string>(node, 'op')] ?? MATHS.multiply
        const clamp = param<string>(node, 'clamp') !== 'off'
        const out = new Float32Array(n)
        for (let i = 0; i < n; i++) {
          const v = op(a[i], b[i])
          out[i] = clamp ? clamp01(v) : Number.isFinite(v) ? v : 0
        }
        return { kind: 'value', data: out }
      }
      case 'map_range': {
        const v = this.value(node, 'value', depth)
        const f0 = param<number>(node, 'from_min'), f1 = param<number>(node, 'from_max')
        const t0 = param<number>(node, 'to_min'), t1 = param<number>(node, 'to_max')
        const span = f1 - f0 || 1e-6
        const out = new Float32Array(n)
        for (let i = 0; i < n; i++) out[i] = clamp01(t0 + (t1 - t0) * clamp01((v[i] - f0) / span))
        return { kind: 'value', data: out }
      }
      case 'invert': {
        const v = this.value(node, 'value', depth)
        const out = new Float32Array(n)
        for (let i = 0; i < n; i++) out[i] = 1 - v[i]
        return { kind: 'value', data: out }
      }
      case 'warp': {
        const v = this.value(node, 'value', depth), by = this.value(node, 'by', depth)
        const amt = param<number>(node, 'amount') * S
        const out = new Float32Array(n)
        for (let y = 0; y < S; y++) {
          for (let x = 0; x < S; x++) {
            const i = y * S + x
            // The push turns with the value pushing it: high goes one way, low the other, at right angles.
            const d = (by[i] - 0.5) * 2 * amt
            out[i] = sampleWrap(v, S, x + d, y + d * 0.7)
          }
        }
        return { kind: 'value', data: out }
      }
      case 'blur': {
        const v = this.value(node, 'value', depth)
        const r = Math.round((param<number>(node, 'radius') * S) / 1024)
        return { kind: 'value', data: r > 0 ? boxBlur(boxBlur(boxBlur(v, S, r), S, r), S, r) : Float32Array.from(v) }
      }
      default:
        return { kind: 'value', data: new Float32Array(n).fill(0.5) }
    }
  }

  /** The output node's inputs, baked. */
  bake(): BakedGraph {
    const out = this.graph.nodes.find((x) => x.type === 'output')
    if (!out) return {}
    const res: BakedGraph = {}
    const c = this.linked(out, 'color', 0)
    if (c) res.color = Float32Array.from(asColor(c))
    const r = this.linked(out, 'roughness', 0)
    if (r) res.roughness = Float32Array.from(asValue(r))
    const m = this.linked(out, 'metalness', 0)
    if (m) res.metalness = Float32Array.from(asValue(m))
    const b = this.linked(out, 'bump', 0)
    if (b) {
      const h = asValue(b), k = param<number>(out, 'strength')
      res.bump = new Float32Array(h.length)
      for (let i = 0; i < h.length; i++) res.bump[i] = 0.5 + (h[i] - 0.5) * k
    }
    for (const key of ['height', 'clearcoat', 'opacity'] as const) {
      const f = this.linked(out, key, 0)
      if (f) res[key] = Float32Array.from(asValue(f), clamp01)
    }
    const e = this.linked(out, 'emission', 0)
    if (e) res.emission = Float32Array.from(asColor(e), clamp01)
    return res
  }
}

const overlay = (a: number, b: number): number => (a < 0.5 ? 2 * a * b : 1 - 2 * (1 - a) * (1 - b))
const BLENDS: Record<string, (a: number, b: number) => number> = {
  mix: (_a, b) => b,
  multiply: (a, b) => a * b,
  screen: (a, b) => 1 - (1 - a) * (1 - b),
  overlay,
  add: (a, b) => a + b,
  subtract: (a, b) => a - b,
  darken: (a, b) => Math.min(a, b),
  lighten: (a, b) => Math.max(a, b)
}
const MATHS: Record<string, (a: number, b: number) => number> = {
  add: (a, b) => a + b,
  subtract: (a, b) => a - b,
  multiply: (a, b) => a * b,
  divide: (a, b) => (Math.abs(b) < 1e-6 ? 0 : a / b),
  power: (a, b) => Math.pow(Math.max(0, a), b),
  min: Math.min,
  max: Math.max,
  difference: (a, b) => Math.abs(a - b),
  step: (a, b) => (a > b ? 1 : 0)
}

/** Bilinear look-up with the edges wrapping, so warped patterns still tile. */
function sampleWrap(v: Float32Array, S: number, x: number, y: number): number {
  const fx = Math.floor(x), fy = Math.floor(y)
  const tx = x - fx, ty = y - fy
  const at = (xx: number, yy: number): number => v[(((yy % S) + S) % S) * S + (((xx % S) + S) % S)]
  const a = at(fx, fy) + (at(fx + 1, fy) - at(fx, fy)) * tx
  const b = at(fx, fy + 1) + (at(fx + 1, fy + 1) - at(fx, fy + 1)) * tx
  return a + (b - a) * ty
}

/** A box blur both ways with the edges wrapping; three in a row look Gaussian. */
function boxBlur(v: Float32Array, S: number, r: number): Float32Array {
  const tmp = new Float32Array(v.length), out = new Float32Array(v.length)
  const w = 2 * r + 1
  for (let y = 0; y < S; y++) {
    let s = 0
    for (let k = -r; k <= r; k++) s += v[y * S + (((k % S) + S) % S)]
    for (let x = 0; x < S; x++) {
      tmp[y * S + x] = s / w
      s += v[y * S + ((x + r + 1) % S)] - v[y * S + (((x - r) % S) + S) % S]
    }
  }
  for (let x = 0; x < S; x++) {
    let s = 0
    for (let k = -r; k <= r; k++) s += tmp[(((k % S) + S) % S) * S + x]
    for (let y = 0; y < S; y++) {
      out[y * S + x] = s / w
      s += tmp[((y + r + 1) % S) * S + x] - tmp[((((y - r) % S) + S) % S) * S + x]
    }
  }
  return out
}

// ── From the texture stack ───────────────────────────────────────────────

/**
 * The graph a texture stack amounts to, so opening the node editor on a
 * textured material shows what it already does: each layer a texture node
 * driving its channel, colour layers through a ramp and mixed in turn over
 * the object's colour.
 */
export function graphFromStack(layers: TextureLayer[], color: string, roughness: number, metalness: number): NodeGraph {
  const nodes: GraphNode[] = []
  const links: GraphLink[] = []
  let row = 0
  const add = (n: Omit<GraphNode, 'x' | 'y'>, col: number): GraphNode => {
    const node = { ...n, x: 40 + col * 230, y: 40 + row * 170 }
    nodes.push(node)
    return node
  }
  let colour: GraphNode | null = null
  const scalar: Record<'roughness' | 'metalness', GraphNode | null> = { roughness: null, metalness: null }
  const bumps: { node: GraphNode; k: number }[] = []
  layers.forEach((t, i) => {
    const params: Record<string, unknown> = { scale: t.scale ?? 4 }
    if (t.seed !== undefined && t.kind !== 'checker') params.seed = t.seed
    if (t.angle !== undefined && (t.kind === 'wave' || t.kind === 'checker' || t.kind === 'scratches')) params.angle = t.angle
    if (t.kind === 'noise' && t.detail !== undefined) params.detail = Math.max(1, Math.round(t.detail))
    if (t.kind === 'voronoi') params.mode = (t.detail ?? 0) >= 0.5 ? 'cracks' : 'cells'
    if (t.kind === 'wave' && t.detail !== undefined) params.distortion = t.detail
    if (t.kind === 'brick' && t.detail !== undefined) params.mortar = Math.max(0.2, t.detail)
    const tex = add({ id: `tex${i + 1}`, type: t.kind, params }, 0)
    const k = t.strength ?? (t.channel === 'bump' ? 0.5 : 1)
    if (t.channel === 'color') {
      // The stack's default ramp: the colour darkened, to the colour a quarter of the way to white.
      const stops = t.colors ?? [{ at: 0, color: shade(color, 0.45) }, { at: 1, color: towardWhite(color, 0.25) }]
      const ramp = add({ id: `ramp${i + 1}`, type: 'ramp', params: { stops } }, 1)
      links.push({ from: tex.id, to: ramp.id, input: 'fac' })
      const mix = add({ id: `mix${i + 1}`, type: 'mix', params: { mode: 'mix', fac: k, a: color } }, 2)
      if (colour) links.push({ from: colour.id, to: mix.id, input: 'a' })
      links.push({ from: ramp.id, to: mix.id, input: 'b' })
      colour = mix
    } else if (t.channel === 'bump') {
      bumps.push({ node: tex, k })
    } else {
      const ch = t.channel
      const cur = ch === 'roughness' ? roughness : metalness
      const lo = t.low ?? (ch === 'metalness' ? 0 : Math.max(0, cur - 0.25))
      const hi = t.high ?? (ch === 'metalness' ? 1 : Math.min(1, cur + 0.25))
      const prev = scalar[ch]
      if (!prev) {
        // The first layer over a flat value: the mix folds into the range.
        const map = add({ id: `map${i + 1}`, type: 'map_range', params: { to_min: cur + (lo - cur) * k, to_max: cur + (hi - cur) * k } }, 1)
        links.push({ from: tex.id, to: map.id, input: 'value' })
        scalar[ch] = map
      } else {
        const map = add({ id: `map${i + 1}`, type: 'map_range', params: { to_min: lo, to_max: hi } }, 1)
        links.push({ from: tex.id, to: map.id, input: 'value' })
        const mix = add({ id: `mix${i + 1}`, type: 'mix', params: { mode: 'mix', fac: k } }, 2)
        links.push({ from: prev.id, to: mix.id, input: 'a' }, { from: map.id, to: mix.id, input: 'b' })
        scalar[ch] = mix
      }
    }
    row++
  })
  // Bumps add up around flat: one layer is exact; several are averaged and the strength scaled to match.
  let bump: GraphNode | null = null
  let strength = 0.5
  if (bumps.length === 1) {
    bump = bumps[0].node
    strength = bumps[0].k
  } else if (bumps.length > 1) {
    const total = bumps.reduce((s, b) => s + b.k, 0) || 1
    let acc = bumps[0].node, weight = bumps[0].k
    bumps.slice(1).forEach((b, j) => {
      const mix = add({ id: `bumpmix${j + 1}`, type: 'mix', params: { mode: 'mix', fac: b.k / (weight + b.k || 1) } }, 2)
      links.push({ from: acc.id, to: mix.id, input: 'a' }, { from: b.node.id, to: mix.id, input: 'b' })
      acc = mix
      weight += b.k
      row++
    })
    bump = acc
    strength = Math.min(1, total)
  }
  const out: GraphNode = { id: 'output', type: 'output', x: 40 + 3 * 230, y: 40 }
  if (bump) out.params = { strength }
  nodes.push(out)
  if (colour) links.push({ from: (colour as GraphNode).id, to: 'output', input: 'color' })
  if (scalar.roughness) links.push({ from: scalar.roughness.id, to: 'output', input: 'roughness' })
  if (scalar.metalness) links.push({ from: scalar.metalness.id, to: 'output', input: 'metalness' })
  if (bump) links.push({ from: (bump as GraphNode).id, to: 'output', input: 'bump' })
  return { nodes, links }
}

/** A hex colour `by` of the way to white. */
function towardWhite(hex: string, by: number): string {
  const [r, g, b] = hexRgb(hex)
  const h = (v: number): string => Math.round(clamp01(v + (1 - v) * by) * 255).toString(16).padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}`
}

/** A hex colour, each channel times `k` (clamped). */
function shade(hex: string, k: number): string {
  const [r, g, b] = hexRgb(hex)
  const h = (v: number): string => Math.round(clamp01(v * k) * 255).toString(16).padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}`
}

/** An empty graph: just the output node, for a material with no textures yet. */
export function emptyGraph(): NodeGraph {
  return { nodes: [{ id: 'output', type: 'output', x: 520, y: 60 }], links: [] }
}
