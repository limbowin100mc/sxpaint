// A graph to work out, with everything it reads: the object it is on, other
// objects, fonts, the time. The worker runs these (geo-worker.ts); a caller
// that can't wait runs them where it is (results.ts).

import { Matrix4 } from 'three'
import type { ManifoldToplevel } from 'manifold-3d'
import type { Font } from 'opentype.js'
import { countSet, type GeoCurves, type GeoSet, type SetCounts } from './data'
import { groupOf, inputsOf, kindOf, valuesOf, type GeoGraph, type GeoGroup, type Values } from './graph'
import { attributeNames, Cache, evaluate, type Env, type GivenObject, type NodeReport, type ShowNode } from './eval'
import { drawParts, joinedOf, type AttributeInfo, type DrawArrays, type Joined } from './draw'
import { lookOf, type GeoLook } from './looks'
import './nodes'

/** A shape by name. Its geometry comes along the first time; after that the name will do. */
export interface JobShape { key: string; set?: GeoSet; curves?: GeoCurves }
export interface JobObject extends JobShape { id: string; name: string; matrix: number[]; size: [number, number, number] }

export interface GeoJob {
  key: string
  graph: GeoGraph
  given: Values
  time: number
  fps: number
  self: JobShape
  objects: JobObject[]
  /** The objects each name stands for: itself, or all of a group. */
  members: Record<string, string[]>
  /** Wanted as one plain mesh, for the steps after it. */
  joined?: boolean
  show?: ShowNode
}

export interface AnswerPart { piece: number; look: number; copies?: Float32Array; tints?: Float32Array }
export interface GeoAnswer {
  key: string
  parts: AnswerPart[]
  /** The pieces not sent before. */
  pieces: Record<number, DrawArrays>
  looks: Record<number, GeoLook>
  joined?: Joined
  counts: SetCounts
  issues: string[]
  reports: Record<string, NodeReport>
  attributes: AttributeInfo[]
  ms: number
}

// ── What a graph reads ─────────────────────────────────────────────────────

export interface Reads { objects: string[]; time: boolean; solids: boolean; fonts: string[]; self: boolean }

/** Everything outside itself a graph with these inputs may ask for. */
export function readsOf(g: GeoGraph, given: Values): Reads {
  const objects = new Set<string>(), fonts = new Set<string>(), r: Reads = { objects: [], time: false, solids: false, fonts: [], self: false }
  const own = g.inputs.find((p) => p.kind === 'geometry')?.name
  const level = (l: GeoGroup, top: boolean): void => {
    for (const p of l.inputs) if (p.kind === 'object') objects.add(String((top ? given[p.name] : undefined) ?? p.default ?? ''))
    for (const n of l.nodes) {
      const v = valuesOf(n)
      if (n.type === 'scene_time' || n.type === 'simulate') r.time = true
      if (n.type === 'mesh_boolean') r.solids = true
      if (n.type === 'self') r.self = true
      if (n.type === 'text_curves') fonts.add(String(v.font ?? ''))
      if (n.type === 'object') objects.add(String(v.value ?? ''))
      // A material that looks like another object needs its look, not its shape.
      if (n.type !== 'set_material') for (const i of inputsOf(n, g, l)) if (kindOf(i, v) === 'object') objects.add(String(v[i.name] ?? ''))
    }
    if (top && own && l.links.some((x) => x.out === own && l.nodes.find((n) => n.id === x.from)?.type === 'group_input')) r.self = true
  }
  level(g, true)
  // Only groups in use count.
  const seen = new Set<string>(), visit = (l: GeoGroup): void => {
    for (const n of l.nodes) {
      const d = groupOf(g, n.values?.group)
      if (d && !seen.has(d.id)) { seen.add(d.id); level(d, false); visit(d) }
    }
  }
  visit(g)
  objects.delete('')
  r.objects = [...objects]
  r.fonts = [...fonts]
  return r
}

// ── Running ────────────────────────────────────────────────────────────────

/** What stays from job to job: results so far, other objects' shapes, fonts. */
export class Bench {
  cache = new Cache()
  shapes = new Map<string, { set: GeoSet; curves?: GeoCurves }>()
  sent = new Set<number>()
  solids: ManifoldToplevel | null = null
  fonts = new Map<string, Font>()

  private shape(s: JobShape): { set: GeoSet; curves?: GeoCurves } {
    if (s.set) this.shapes.set(s.key, { set: s.set, curves: s.curves })
    return this.shapes.get(s.key) ?? { set: {} }
  }

  /** Only names whose geometry is here; the others have to come along. */
  forget(keys: string[]): void {
    for (const k of keys) this.shapes.delete(k)
  }

  run(job: GeoJob): GeoAnswer {
    const self = this.shape(job.self), objects = new Map<string, GivenObject>()
    for (const o of job.objects) {
      const s = this.shape(o)
      objects.set(o.id, { id: o.id, name: o.name, key: o.key, set: s.set, curves: s.curves, matrix: new Matrix4().fromArray(o.matrix), size: o.size })
    }
    const members = (id: string): GivenObject[] => (job.members[id] ?? []).map((x) => objects.get(x)).filter((x): x is GivenObject => !!x)
    const env: Env = {
      time: job.time, fps: job.fps, self: self.set, selfKey: job.self.key, selfCurves: self.curves,
      // A group by name counts as its first object.
      object: (id) => objects.get(id) ?? members(id)[0] ?? null, members, solids: this.solids, font: (n) => this.fonts.get(n) ?? null
    }
    const a = evaluate(job.graph, job.given, env, this.cache, job.show)
    const out: GeoAnswer = { key: job.key, parts: [], pieces: {}, looks: {}, counts: countSet(a.set), issues: a.issues, reports: a.reports, attributes: attributeNames(a.set), ms: a.ms }
    try {
      if (job.joined) out.joined = joinedOf(a.set)
      else {
        for (const p of drawParts(a.set)) {
          out.parts.push({ piece: p.piece.id, look: p.piece.look, copies: p.copies, tints: p.tints })
          if (p.piece.look) out.looks[p.piece.look] = lookOf(p.piece.look)
          if (this.sent.has(p.piece.id)) continue
          this.sent.add(p.piece.id)
          out.pieces[p.piece.id] = p.piece.arrays
        }
      }
    } catch (err) {
      out.issues.push(err instanceof Error ? err.message : String(err))
    }
    return out
  }
}
