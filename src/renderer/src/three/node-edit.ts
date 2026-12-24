// Edits to a material node graph that the node editor makes: copy and paste,
// grouping and ungrouping, frames. Plain data in, plain data out, so they are
// unit-tested; NodeEditor.tsx runs the result through cleanGraph and makes it
// one undo step. A `scope` is the group being edited (null: the material's
// own graph).

import { groupMap, nodeDef, outputKind, param, type GraphFrame, type GraphLevel, type GraphLink, type GraphNode, type NodeGraph, type NodeGroupDef } from './nodes'

/** The nodes, links and frames being edited: the graph's own, or a group's. */
export function levelOf(g: NodeGraph, scope: string | null): GraphLevel {
  if (!scope) return g
  const d = g.groups?.find((x) => x.id === scope)
  return d ?? { nodes: [], links: [] }
}

/** The graph with one level replaced. */
export function withLevel(g: NodeGraph, scope: string | null, level: GraphLevel): NodeGraph {
  const frames = level.frames?.length ? level.frames : undefined
  if (!scope) {
    const out: NodeGraph = { ...g, nodes: level.nodes, links: level.links, frames }
    if (!frames) delete out.frames
    return out
  }
  return {
    ...g,
    groups: (g.groups ?? []).map((d) => {
      if (d.id !== scope) return d
      const next: NodeGroupDef = { ...d, nodes: level.nodes, links: level.links, frames }
      if (!frames) delete next.frames
      return next
    })
  }
}

/** An id like `base1`, `base2`… that `taken` doesn't have yet. */
export function freeId(base: string, taken: Set<string>): string {
  const stem = base.replace(/\d+$/, '') || 'node'
  let i = 1
  while (taken.has(`${stem}${i}`)) i++
  return `${stem}${i}`
}

/** The groups `nodes` use, and the groups those use, by id. */
function usedGroups(nodes: GraphNode[], groups: Map<string, NodeGroupDef>, into = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.type !== 'group') continue
    const ref = String(n.params?.group ?? '')
    if (!groups.has(ref) || into.has(ref)) continue
    into.add(ref)
    usedGroups(groups.get(ref)!.nodes, groups, into)
  }
  return into
}

/** What Copy holds: nodes, the links between them, and the groups they need. */
export interface NodeClip {
  nodes: GraphNode[]
  links: GraphLink[]
  groups: NodeGroupDef[]
}

/** Copies the nodes `ids` with the links among them. The material output and group outputs stay (there is one of each). */
export function copyNodes(g: NodeGraph, scope: string | null, ids: Iterable<string>): NodeClip | null {
  const want = new Set(ids)
  const level = levelOf(g, scope)
  const nodes = level.nodes.filter((n) => want.has(n.id) && n.type !== 'output' && n.type !== 'group_output')
  if (!nodes.length) return null
  const picked = new Set(nodes.map((n) => n.id))
  const links = level.links.filter((l) => picked.has(l.from) && picked.has(l.to))
  const groups = groupMap(g)
  const needed = usedGroups(nodes, groups)
  return structuredClone({ nodes, links, groups: [...needed].map((id) => groups.get(id)!) })
}

/**
 * Pastes a clip into a level, moved by (dx, dy): fresh ids, links kept
 * between the pasted nodes, groups brought along (one already here with the
 * same content is reused; another under the same id gets a new id). Group
 * inputs only paste inside a group. Returns the graph and the new nodes' ids.
 */
export function pasteNodes(g: NodeGraph, scope: string | null, clip: NodeClip, dx: number, dy: number): { graph: NodeGraph; ids: string[] } {
  let groups = [...(g.groups ?? [])]
  const rename = new Map<string, string>()
  const same = (a: NodeGroupDef, b: NodeGroupDef): boolean => JSON.stringify({ ...a, name: '' }) === JSON.stringify({ ...b, name: '' })
  for (const d of clip.groups) {
    const here = groups.find((x) => x.id === d.id)
    if (here && same(here, d)) continue
    const id = here ? freeId(d.id, new Set(groups.map((x) => x.id))) : d.id
    if (id !== d.id) rename.set(d.id, id)
    groups.push({ ...structuredClone(d), id })
  }
  // Group nodes inside the groups brought along name the renamed groups too.
  const remap = (n: GraphNode): GraphNode =>
    n.type === 'group' && rename.has(String(n.params?.group)) ? { ...n, params: { ...n.params, group: rename.get(String(n.params!.group)) } } : n
  groups = groups.map((d) => (clip.groups.some((c) => (rename.get(c.id) ?? c.id) === d.id) ? { ...d, nodes: d.nodes.map(remap) } : d))
  const base: NodeGraph = { ...g, ...(groups.length ? { groups } : {}) }
  const level = levelOf(base, scope)
  const taken = new Set(level.nodes.map((n) => n.id))
  const names = new Set(level.nodes.filter((n) => n.type === 'group_input').map((n) => String(param<string>(n, 'name'))))
  const ids = new Map<string, string>()
  const nodes: GraphNode[] = []
  for (const n of clip.nodes) {
    if (n.type === 'group_input' && !scope) continue
    const id = freeId(n.type === 'group' ? 'group' : n.type, taken)
    taken.add(id)
    ids.set(n.id, id)
    let node: GraphNode = remap({ ...structuredClone(n), id, x: Math.round(n.x + dx), y: Math.round(n.y + dy) })
    if (node.type === 'group_input') {
      // Each group input needs its own name.
      let name = String(param<string>(node, 'name'))
      for (let k = 2; names.has(name); k++) name = `${String(param<string>(n, 'name'))} ${k}`
      names.add(name)
      node = { ...node, params: { ...node.params, name } }
    }
    nodes.push(node)
  }
  const links = clip.links.filter((l) => ids.has(l.from) && ids.has(l.to)).map((l) => ({ from: ids.get(l.from)!, to: ids.get(l.to)!, input: l.input }))
  const graph = withLevel(base, scope, { ...level, nodes: [...level.nodes, ...nodes], links: [...level.links, ...links] })
  return { graph, ids: [...ids.values()] }
}

/** Removes nodes from frames, dropping frames left empty. */
function unframe(frames: GraphFrame[] | undefined, ids: Set<string>): GraphFrame[] | undefined {
  const out = (frames ?? []).map((f) => ({ ...f, nodes: f.nodes.filter((n) => !ids.has(n)) })).filter((f) => f.nodes.length)
  return out.length ? out : undefined
}

/** Puts the nodes `ids` in a new frame (out of any frame they were in). */
export function frameNodes(g: NodeGraph, scope: string | null, ids: Iterable<string>, label = 'Frame'): { graph: NodeGraph; id: string } {
  const level = levelOf(g, scope)
  const present = new Set(level.nodes.map((n) => n.id))
  const members = [...new Set(ids)].filter((id) => present.has(id))
  if (!members.length) throw new Error('Select the nodes to frame first.')
  const frames = unframe(level.frames, new Set(members)) ?? []
  const id = freeId('frame', new Set((level.frames ?? []).map((f) => f.id)))
  return { graph: withLevel(g, scope, { ...level, frames: [...frames, { id, label, nodes: members }] }), id }
}

/** Moves a node into a frame, or out of every frame (frame null). */
export function setFrame(g: NodeGraph, scope: string | null, node: string, frame: string | null): NodeGraph {
  const level = levelOf(g, scope)
  const frames = (level.frames ?? []).map((f) => ({ ...f, nodes: f.nodes.filter((n) => n !== node) }))
  if (frame) frames.find((f) => f.id === frame)?.nodes.push(node)
  return withLevel(g, scope, { ...level, frames: frames.filter((f) => f.nodes.length || f.id === frame) })
}

/** Takes nodes out of a level with their links and frame places (the material output stays). */
export function removeNodes(g: NodeGraph, scope: string | null, ids: Iterable<string>): NodeGraph {
  const gone = new Set(ids)
  const level = levelOf(g, scope)
  for (const n of level.nodes) if (n.type === 'output') gone.delete(n.id)
  return withLevel(g, scope, {
    nodes: level.nodes.filter((n) => !gone.has(n.id)),
    links: level.links.filter((l) => !gone.has(l.from) && !gone.has(l.to)),
    frames: unframe(level.frames, gone)
  })
}

/**
 * Makes the nodes `ids` a node group, in their place: each node outside that
 * feeds them becomes one of the group's inputs, and what they give outside
 * becomes its result (a group gives one, so at most one of them may feed
 * nodes outside). Frames wholly inside go along. Returns the graph and the
 * new group node's id.
 */
export function groupNodes(g: NodeGraph, scope: string | null, ids: Iterable<string>, name?: string): { graph: NodeGraph; node: string; group: string } {
  const level = levelOf(g, scope)
  const groups = groupMap(g)
  const want = new Set(ids)
  const inside = level.nodes.filter((n) => want.has(n.id) && n.type !== 'output' && n.type !== 'group_output' && n.type !== 'group_input')
  if (!inside.length) throw new Error('Select the nodes to group first (the outputs and group inputs stay where they are).')
  const S = new Set(inside.map((n) => n.id))
  const incoming = level.links.filter((l) => !S.has(l.from) && S.has(l.to))
  const outgoing = level.links.filter((l) => S.has(l.from) && !S.has(l.to))
  const results = [...new Set(outgoing.map((l) => l.from))]
  if (results.length > 1) {
    throw new Error(`A group gives one result, but ${results.slice(0, 2).map((r) => `"${r}"`).join(' and ')} both feed nodes outside it. Group fewer nodes, or mix their results first.`)
  }
  const label = (id: string): string => {
    const n = level.nodes.find((x) => x.id === id)!
    return n.type === 'group' ? groups.get(String(n.params?.group))?.name ?? 'Group' : nodeDef(n.type)?.label ?? n.type
  }
  // The group: its nodes moved to start near the top left, inputs to their left, the result to their right.
  const minX = Math.min(...inside.map((n) => n.x)), minY = Math.min(...inside.map((n) => n.y))
  const maxX = Math.max(...inside.map((n) => n.x))
  const innerTaken = new Set(S)
  const groupId = freeId('group', new Set(groups.keys()))
  const nodes: GraphNode[] = inside.map((n) => ({ ...n, x: n.x - minX + 260, y: n.y - minY + 40 }))
  const links: GraphLink[] = level.links.filter((l) => S.has(l.from) && S.has(l.to))
  const sources = [...new Set(incoming.map((l) => l.from))]
  const names = new Set<string>()
  const inputName = new Map<string, string>()
  sources.forEach((src, k) => {
    let nm = label(src)
    for (let j = 2; names.has(nm); j++) nm = `${label(src)} ${j}`
    names.add(nm)
    inputName.set(src, nm)
    const id = freeId('input', innerTaken)
    innerTaken.add(id)
    const kind = outputKind(level, src, groups) ?? 'value'
    nodes.push({ id, type: 'group_input', x: 20, y: 40 + k * 140, params: { name: nm, ...(kind === 'color' ? { kind: 'color' } : {}) } })
    for (const l of incoming.filter((x) => x.from === src)) links.push({ from: id, to: l.to, input: l.input })
  })
  const resultId = freeId('result', innerTaken)
  nodes.push({ id: resultId, type: 'group_output', x: maxX - minX + 520, y: 40 })
  if (results[0]) links.push({ from: results[0], to: resultId, input: 'value' })
  const framesIn = (level.frames ?? []).filter((f) => f.nodes.every((n) => S.has(n)))
  const def: NodeGroupDef = { id: groupId, name: (name ?? '').trim() || `Group ${groups.size + 1}`, nodes, links, ...(framesIn.length ? { frames: framesIn } : {}) }
  // Where they were: the group node at their middle.
  const outerTaken = new Set(level.nodes.filter((n) => !S.has(n.id)).map((n) => n.id))
  const node = freeId('group', outerTaken)
  const cx = inside.reduce((s, n) => s + n.x, 0) / inside.length, cy = inside.reduce((s, n) => s + n.y, 0) / inside.length
  const outerLinks = level.links.filter((l) => !S.has(l.from) && !S.has(l.to))
  for (const src of sources) outerLinks.push({ from: src, to: node, input: inputName.get(src)! })
  for (const l of outgoing) outerLinks.push({ from: node, to: l.to, input: l.input })
  const outerFrames = unframe((level.frames ?? []).filter((f) => !framesIn.includes(f)), S)
  const withGroup: NodeGraph = { ...g, groups: [...(g.groups ?? []), def] }
  const graph = withLevel(withGroup, scope, {
    nodes: [...level.nodes.filter((n) => !S.has(n.id)), { id: node, type: 'group', x: Math.round(cx), y: Math.round(cy), params: { group: groupId } }],
    links: outerLinks,
    frames: outerFrames
  })
  return { graph, node, group: groupId }
}

/**
 * Opens a group node back out into the nodes it holds, wired as they were;
 * an input with nothing plugged in becomes a value or colour node. The group
 * itself goes once no group node uses it. Returns the graph and the new ids.
 */
export function ungroupNode(g: NodeGraph, scope: string | null, id: string): { graph: NodeGraph; ids: string[] } {
  const level = levelOf(g, scope)
  const inst = level.nodes.find((n) => n.id === id)
  if (!inst || inst.type !== 'group') throw new Error('Select a group node to ungroup.')
  const ref = String(inst.params?.group ?? '')
  const def = groupMap(g).get(ref)
  if (!def) throw new Error(`The group "${ref}" is missing.`)
  const taken = new Set(level.nodes.filter((n) => n.id !== id).map((n) => n.id))
  const inner = def.nodes.filter((n) => n.type !== 'group_input' && n.type !== 'group_output')
  const all = inner.length ? inner : def.nodes
  const cx = all.reduce((s, n) => s + n.x, 0) / all.length, cy = all.reduce((s, n) => s + n.y, 0) / all.length
  const ids = new Map<string, string>()
  const nodes: GraphNode[] = []
  for (const n of inner) {
    const nid = freeId(n.type === 'group' ? 'group' : n.type, taken)
    taken.add(nid)
    ids.set(n.id, nid)
    nodes.push({ ...structuredClone(n), id: nid, x: Math.round(inst.x + n.x - cx), y: Math.round(inst.y + n.y - cy) })
  }
  // What each group input stands for outside: the node plugged into the group node, or a constant made for it.
  const feeds = new Map<string, string | null>()
  const feedOf = (gi: GraphNode): string | null => {
    if (feeds.has(gi.id)) return feeds.get(gi.id)!
    const nm = String(param<string>(gi, 'name'))
    let from: string | null = level.links.find((l) => l.to === id && l.input === nm)?.from ?? null
    if (!from) {
      const colour = param<string>(gi, 'kind') === 'color'
      from = freeId(colour ? 'color' : 'value', taken)
      taken.add(from)
      nodes.push({ id: from, type: colour ? 'color' : 'value', x: Math.round(inst.x + gi.x - cx), y: Math.round(inst.y + gi.y - cy), params: colour ? { color: param<string>(gi, 'color') } : { value: param<number>(gi, 'value') } })
    }
    feeds.set(gi.id, from)
    return from
  }
  const outer = (innerId: string): string | null => {
    const n = def.nodes.find((x) => x.id === innerId)
    if (!n) return null
    if (n.type === 'group_input') return feedOf(n)
    return ids.get(innerId) ?? null
  }
  const links: GraphLink[] = level.links.filter((l) => l.to !== id && l.from !== id)
  for (const l of def.links) {
    const to = def.nodes.find((x) => x.id === l.to)
    if (!to || to.type === 'group_output') continue
    const from = outer(l.from)
    if (from && ids.has(l.to)) links.push({ from, to: ids.get(l.to)!, input: l.input })
  }
  const out = def.nodes.find((x) => x.type === 'group_output')
  const fed = out && def.links.find((l) => l.to === out.id)
  const result = fed ? outer(fed.from) : null
  if (result) for (const l of level.links.filter((x) => x.from === id)) links.push({ from: result, to: l.to, input: l.input })
  const frames = (level.frames ?? []).map((f) => (f.nodes.includes(id) ? { ...f, nodes: [...f.nodes.filter((n) => n !== id), ...ids.values()] } : f))
  let graph = withLevel(g, scope, { nodes: [...level.nodes.filter((n) => n.id !== id), ...nodes], links, frames })
  // The group goes when nothing uses it any more.
  const stillUsed = [...graph.nodes, ...(graph.groups ?? []).flatMap((d) => d.nodes)].some((n) => n.type === 'group' && n.params?.group === ref)
  if (!stillUsed) {
    graph = { ...graph, groups: (graph.groups ?? []).filter((d) => d.id !== ref) }
    if (!graph.groups!.length) delete graph.groups
  }
  return { graph, ids: [...ids.values()] }
}
