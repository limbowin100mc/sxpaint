// Copying nodes within a graph and to another one, putting a dot on a wire,
// and frames: changes to a graph that only the editor makes.

import { freeName, levelOf, newUid, withLevel, type GeoFrame, type GeoGraph, type GeoGroup, type GeoLink, type GeoNode } from './graph'

export interface GeoClip {
  nodes: GeoNode[]
  links: GeoLink[]
  /** The groups the nodes use, and those these use. */
  groups: GeoGroup[]
}

export function copyNodes(g: GeoGraph, at: string | null, ids: string[]): GeoClip | null {
  const level = levelOf(g, at), pick = new Set(ids)
  const nodes = level.nodes.filter((n) => pick.has(n.id) && n.type !== 'group_output')
  if (!nodes.length) return null
  const need = new Map<string, GeoGroup>()
  const visit = (list: GeoNode[]): void => {
    for (const n of list) {
      const q = g.groups?.find((x) => x.id === n.values?.group)
      if (!q || need.has(q.id)) continue
      need.set(q.id, q)
      visit(q.nodes)
    }
  }
  visit(nodes)
  const has = new Set(nodes.map((n) => n.id))
  return { nodes, links: level.links.filter((l) => has.has(l.from) && has.has(l.to)), groups: [...need.values()] }
}

export function pasteNodes(g: GeoGraph, at: string | null, clip: GeoClip, dx: number, dy: number): { graph: GeoGraph; ids: string[] } {
  // Groups another graph brings: the same one is used again, another under the same name gets its own.
  const same = (a: GeoGroup, b: GeoGroup): boolean => JSON.stringify(a) === JSON.stringify(b)
  const groupNames = new Map<string, string>(), taken = new Set((g.groups ?? []).map((q) => q.id))
  for (const q of clip.groups) {
    const twin = g.groups?.find((x) => x.id === q.id)
    const id = twin && same(twin, q) ? q.id : freeName(q.id, taken)
    groupNames.set(q.id, id)
    taken.add(id)
  }
  const inside = (n: GeoNode): GeoNode => (typeof n.values?.group === 'string' && groupNames.has(n.values.group) ? { ...n, values: { ...n.values, group: groupNames.get(n.values.group) } } : n)
  const groups = [...(g.groups ?? []), ...clip.groups.filter((q) => !g.groups?.some((x) => x.id === groupNames.get(q.id))).map((q) => ({ ...q, id: groupNames.get(q.id)!, nodes: q.nodes.map(inside) }))]
  const level = levelOf(g, at), used = new Set(level.nodes.map((n) => n.id)), names = new Map<string, string>()
  const nodes = clip.nodes.map((n) => {
    const id = freeName(n.id, used)
    used.add(id)
    names.set(n.id, id)
    return { ...inside(n), id, x: Math.round(n.x + dx), y: Math.round(n.y + dy) }
  })
  const links = clip.links.map((l) => ({ ...l, from: names.get(l.from)!, to: names.get(l.to)! }))
  const next = withLevel({ ...g, ...(groups.length ? { groups } : {}) }, at, { nodes: [...level.nodes, ...nodes], links: [...level.links, ...links] })
  return { graph: next, ids: nodes.map((n) => n.id) }
}

/** Takes nodes out; a wire through one whose input and output match is mended. */
export function dissolve(g: GeoGraph, at: string | null, ids: string[]): GeoGraph {
  const level = levelOf(g, at), gone = new Set(ids)
  let links = level.links
  for (const id of ids) {
    const into = links.filter((l) => l.to === id), out = links.filter((l) => l.from === id)
    links = links.filter((l) => l.to !== id && l.from !== id)
    // The first wire in stands for the node: geometry through a node that is taken out, or a dot.
    if (into[0]) links = [...links, ...out.filter((l) => !links.some((x) => x.to === l.to && x.in === l.in)).map((l) => ({ ...l, from: into[0].from, out: into[0].out }))]
  }
  const frames = level.frames?.map((f) => ({ ...f, nodes: f.nodes.filter((n) => !gone.has(n)) })).filter((f) => f.nodes.length)
  return withLevel(g, at, { nodes: level.nodes.filter((n) => !gone.has(n.id)), links, ...(level.frames ? { frames } : {}) })
}

export function removeNodes(g: GeoGraph, at: string | null, ids: string[]): GeoGraph {
  const level = levelOf(g, at), gone = new Set(ids)
  const frames = level.frames?.map((f) => ({ ...f, nodes: f.nodes.filter((n) => !gone.has(n)) })).filter((f) => f.nodes.length)
  return withLevel(g, at, { nodes: level.nodes.filter((n) => !gone.has(n.id)), links: level.links.filter((l) => !gone.has(l.from) && !gone.has(l.to)), ...(level.frames ? { frames } : {}) })
}

export function frameNodes(g: GeoGraph, at: string | null, ids: string[]): { graph: GeoGraph; id: string } {
  const level = levelOf(g, at), pick = new Set(ids), id = newUid()
  const frames: GeoFrame[] = [...(level.frames ?? []).map((f) => ({ ...f, nodes: f.nodes.filter((n) => !pick.has(n)) })).filter((f) => f.nodes.length), { id, label: 'Frame', nodes: ids }]
  return { graph: withLevel(g, at, { frames }), id }
}
