// One character, one mesh. Game engines make a separate skeletal mesh of
// every glTF mesh, so a character of ten parts would arrive in ten pieces.
// This rewrites the file as it is being made: the parts sharing a skeleton
// become the primitives (material slots) of one mesh, without copying their
// points. Each keeps its name in the primitive's extras, so sxpaint takes the
// model apart again on import.

import { BufferAttribute, type AnimationClip, type Mesh, type Object3D } from 'three'

interface Primitive { attributes: Record<string, number>; targets?: Record<string, number>[]; extras?: Record<string, unknown> }
interface MeshDef { name?: string; primitives: Primitive[]; weights?: number[]; extras?: Record<string, unknown> & { targetNames?: string[] } }
interface NodeDef { name?: string; mesh?: number; skin?: number; children?: number[]; extras?: Record<string, unknown> }
interface AnimationDef { name?: string; channels: { sampler: number; target: { node?: number; path: string } }[]; samplers: { output: number }[] }
export interface GltfJson {
  scenes?: { nodes?: number[] }[]
  nodes?: NodeDef[]
  meshes?: MeshDef[]
  skins?: { joints: number[]; skeleton?: number }[]
  accessors?: { count: number; [k: string]: unknown }[]
  animations?: AnimationDef[]
}

export interface CombineInput {
  json: GltfJson
  /** What each skin's mesh is called, by skin index. */
  nameOf(skin: number): string | undefined
  /** Writes numbers to the file; returns the accessor. */
  accessor(values: Float32Array, itemSize: number): number
  /** The keyframes of a part's shape keys in a clip: frames × its keys. */
  weightsOf(animation: string | undefined, node: number): Float32Array | undefined
}

/** The name a part of a combined mesh goes by in its primitive's extras. */
export const PART_KEY = 'part'

/** Joins the skinned meshes of each skeleton. Changes `json`. */
export function combineSkinned({ json, nameOf, accessor, weightsOf }: CombineInput): void {
  const nodes = json.nodes ?? [], meshes = json.meshes ?? []
  const groups = new Map<number, number[]>()
  nodes.forEach((n, i) => {
    if (n.mesh === undefined || n.skin === undefined) return
    const g = groups.get(n.skin)
    if (g) g.push(i)
    else groups.set(n.skin, [i])
  })
  const gone = new Set<number>(), goneMeshes = new Set<number>()
  const zeros = new Map<number, number>()
  const flat = (count: number): number => {
    let a = zeros.get(count)
    if (a === undefined) zeros.set(count, (a = accessor(new Float32Array(count * 3), 3)))
    return a
  }

  for (const [skin, list] of groups) {
    const defs = list.map((n) => meshes[nodes[n].mesh!])
    const lead = nodes[list[0]], into = defs[0]
    const own = defs.map((d) => d.extras?.targetNames ?? (d.primitives[0].targets ?? []).map((_, i) => `key_${i + 1}`))
    const names = [...new Set(own.flat())]
    const primitives: Primitive[] = []
    defs.forEach((d, i) => {
      for (const p of d.primitives) {
        p.extras = { ...p.extras, [PART_KEY]: nodes[list[i]].name ?? d.name ?? 'Part' }
        if (names.length) {
          const count = json.accessors![p.attributes['POSITION']].count
          const none: Record<string, number> = { POSITION: flat(count), ...(p.attributes['NORMAL'] !== undefined ? { NORMAL: flat(count) } : {}) }
          p.targets = names.map((n) => p.targets?.[own[i].indexOf(n)] ?? { ...none })
        }
        primitives.push(p)
      }
    })
    into.primitives = primitives
    if (names.length) {
      const first = names.map((n) => own.findIndex((o) => o.includes(n)))
      into.weights = names.map((n, k) => defs[first[k]].weights?.[own[first[k]].indexOf(n)] ?? 0)
      into.extras = { ...into.extras, targetNames: names }
      for (const a of json.animations ?? []) {
        const chans = a.channels.filter((c) => c.target.path === 'weights' && list.includes(c.target.node!))
        if (!chans.length) continue
        const parts = chans.map((c) => ({ i: list.indexOf(c.target.node!), values: weightsOf(a.name, c.target.node!) })).filter((x): x is { i: number; values: Float32Array } => !!x.values)
        if (!parts.length) continue
        const frames = parts[0].values.length / own[parts[0].i].length
        const all = new Float32Array(frames * names.length)
        names.forEach((n, k) => {
          const from = parts.find((x) => own[x.i].includes(n))
          const at = from ? own[from.i].indexOf(n) : -1
          for (let f = 0; f < frames; f++) all[f * names.length + k] = from ? from.values[f * own[from.i].length + at] : into.weights![k]
        })
        a.samplers[chans[0].sampler].output = accessor(all, 1)
        chans[0].target.node = list[0]
        a.channels = a.channels.filter((c) => c === chans[0] || !chans.includes(c))
      }
    }
    const name = nameOf(skin)
    if (name) lead.name = into.name = name
    if (list.length > 1) delete lead.extras
    list.slice(1).forEach((n) => {
      gone.add(n)
      goneMeshes.add(nodes[n].mesh!)
    })
  }
  if (!gone.size) return

  // Close the gaps the joined parts left.
  const node = renumber(nodes.length, gone), mesh = renumber(meshes.length, goneMeshes)
  const kept = (l: number[] | undefined): number[] | undefined => l?.filter((n) => !gone.has(n)).map((n) => node[n])
  json.nodes = nodes.filter((_, i) => !gone.has(i))
  json.meshes = meshes.filter((_, i) => !goneMeshes.has(i))
  for (const n of json.nodes) {
    if (n.mesh !== undefined) n.mesh = mesh[n.mesh]
    if (n.children) n.children = kept(n.children)
  }
  for (const s of json.scenes ?? []) if (s.nodes) s.nodes = kept(s.nodes)
  for (const s of json.skins ?? []) {
    s.joints = s.joints.map((j) => node[j])
    if (s.skeleton !== undefined) s.skeleton = node[s.skeleton]
  }
  for (const a of json.animations ?? []) for (const c of a.channels) if (c.target.node !== undefined) c.target.node = node[c.target.node]
}

function renumber(count: number, gone: Set<number>): number[] {
  let next = 0
  return Array.from({ length: count }, (_, i) => (gone.has(i) ? -1 : next++))
}

/** The same, as a plugin for three's GLTFExporter. */
export function combinePlugin(clips: AnimationClip[]): (writer: unknown) => { afterParse(): void } {
  return (writer) => {
    const w = writer as { json: GltfJson; nodeMap: Map<Object3D, number>; processAccessor(a: BufferAttribute): number }
    return {
      afterParse() {
        const objects = new Map([...w.nodeMap].map(([o, i]) => [i, o]))
        const bySkin = new Map<number, string>()
        w.json.nodes?.forEach((n, i) => {
          const holder = objects.get(i)?.parent
          if (n.skin !== undefined && holder?.name && !bySkin.has(n.skin)) bySkin.set(n.skin, holder.name)
        })
        combineSkinned({
          json: w.json,
          nameOf: (skin) => bySkin.get(skin),
          accessor: (v, size) => w.processAccessor(new BufferAttribute(v, size)),
          weightsOf: (name, n) => {
            const id = (objects.get(n) as Mesh | undefined)?.uuid
            const t = clips.find((c) => c.name === name)?.tracks.find((x) => x.name === `${id}.morphTargetInfluences`)
            return t ? new Float32Array(t.values) : undefined
          }
        })
      }
    }
  }
}
