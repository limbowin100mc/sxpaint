// Works a geometry graph out. Every result has a key made from what went into
// it (the node's settings and the keys of whatever is plugged in), so a key
// can be known without doing the work: whatever was worked out before, for
// this object or another, is used again, and a slider redoes only what hangs
// on it. Inputs are asked for one at a time, so a branch nobody uses is never
// worked out.
//
// A number on a wire is either one value or a field: a recipe that gives a
// value for every point (or face, or copy) of whatever geometry asks.

import type { Matrix4 } from 'three'
import type { ManifoldToplevel } from 'manifold-3d'
import type { Font } from 'opentype.js'
import {
  adapt, castData, compAttrs, countSet, domainSize, eulerQuat, faceNormalsOf, joinSets, keepCurves, keepParts, islandsOf, pickInstances, pickPoints, setBytes, startsOf, vertexNormalsOf, WIDTH,
  type Attr, type Comp, type Domain, type GeoCurves, type GeoSet, type NumKind, type SetCounts
} from './data'
import {
  fits, groupOf, inputsOf, kindOf, outputsOf, registerShape, shapeOf, valuesOf, ZERO,
  type GeoGraph, type GeoGroup, type GeoLink, type GeoNode, type Kind, type NodeShape, type Socket, type Values
} from './graph'

// ── Values on wires ────────────────────────────────────────────────────────

/** Whose values a field is asked for. */
export interface Ctx {
  set: GeoSet
  comp: Comp
  domain: Domain
  n: number
  memo: Map<string, Float32Array>
}
export type FieldFn = (ctx: Ctx) => Float32Array

export type Val =
  | { kind: NumKind; key: string; c: Float32Array; f?: undefined }
  | { kind: NumKind; key: string; f: FieldFn; c?: undefined }
  | { kind: 'geometry'; key: string; g: GeoSet }
  | { kind: 'string' | 'object'; key: string; s: string }
export type NumVal = Extract<Val, { kind: NumKind }>

/** Numbers to step through: `s` is 0 when one value goes for all. */
export interface Arg { d: Float32Array; s: number }

const contexts = new WeakMap<object, Map<string, Ctx>>()
/** The same geometry asked twice keeps what its fields already worked out. */
export function ctxOf(set: GeoSet, comp: Comp, domain: Domain): Ctx {
  const part = set[comp]
  let map = part && contexts.get(part)
  if (part && !map) contexts.set(part, (map = new Map()))
  let ctx = map?.get(domain)
  if (!ctx) {
    ctx = { set: { [comp]: part }, comp, domain, n: domainSize(set, comp, domain), memo: new Map() }
    map?.set(domain, ctx)
  }
  return ctx
}

export function run(v: NumVal, ctx: Ctx): Arg {
  if (v.c) return { d: v.c, s: 0 }
  let d = ctx.memo.get(v.key)
  if (!d) {
    d = v.f!(ctx)
    ctx.memo.set(v.key, d)
  }
  return { d, s: WIDTH[v.kind] }
}

/** The same, always one value per element. */
export function runAll(v: NumVal, ctx: Ctx): Float32Array {
  const a = run(v, ctx)
  if (a.s) return a.d
  const w = WIDTH[v.kind], out = new Float32Array(ctx.n * w)
  for (let i = 0; i < ctx.n; i++) for (let k = 0; k < w; k++) out[i * w + k] = a.d[k]
  return out
}

export function castVal(v: Val, to: Kind): Val {
  if (v.kind === to || v.kind === 'geometry' || v.kind === 'string' || v.kind === 'object') return v
  const kind = to as NumKind, n = v as NumVal, key = `${v.key}>${to}`
  return n.c ? { kind, key, c: castData(n.c, n.kind, kind) } : { kind, key, f: (ctx) => castData(run(n, ctx).d, n.kind, kind) }
}

const hexColor = (h: string): [number, number, number] => {
  const x = parseInt(h.replace('#', ''), 16) || 0
  return [((x >> 16) & 255) / 255, ((x >> 8) & 255) / 255, (x & 255) / 255]
}

/** One value as the editor keeps it, as numbers. */
export function constant(kind: Kind, v: unknown): Val {
  if (kind === 'geometry') return { kind, key: 'none', g: {} }
  if (kind === 'string' || kind === 'object') return { kind, key: `s:${String(v ?? '')}`, s: String(v ?? '') }
  let c: number[]
  if (kind === 'color') c = Array.isArray(v) ? v.map(Number) : hexColor(typeof v === 'string' ? v : '#ffffff')
  else if (kind === 'rotation') {
    const l = Array.isArray(v) ? v : [0, 0, 0]
    c = eulerQuat(Number(l[0]) || 0, Number(l[1]) || 0, Number(l[2]) || 0)
  } else if (kind === 'vector') c = Array.isArray(v) ? v.map((x) => Number(x) || 0) : typeof v === 'number' ? [v, v, v] : [0, 0, 0]
  else c = [typeof v === 'boolean' ? (v ? 1 : 0) : Number(v) || 0]
  if (kind === 'int') c[0] = Math.round(c[0])
  const d = Float32Array.from(c)
  return { kind, key: `c:${d.join()}`, c: d }
}

// ── Built-in fields ────────────────────────────────────────────────────────

export const FIELDS: Record<'position' | 'index' | 'normal' | 'id', { kind: NumKind; f: FieldFn }> = {
  position: {
    kind: 'vector',
    f: (ctx) => {
      const { set, comp, domain } = ctx
      if (comp === 'instances') {
        const m = set.instances!.mat, out = new Float32Array(ctx.n * 3)
        for (let i = 0; i < ctx.n; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = m[i * 16 + 12 + k]
        return out
      }
      const pos = set[comp]?.pos
      return pos ? adapt(set, comp, pos, 3, 'point', domain, false) : new Float32Array(ctx.n * 3)
    }
  },
  index: {
    kind: 'int',
    f: (ctx) => {
      const out = new Float32Array(ctx.n)
      for (let i = 0; i < ctx.n; i++) out[i] = i
      return out
    }
  },
  normal: {
    kind: 'vector',
    f: (ctx) => {
      const { set, comp, domain, n } = ctx, out = new Float32Array(n * 3)
      if (comp === 'mesh' && set.mesh) {
        const m = set.mesh
        if (domain === 'face') out.set(faceNormalsOf(m))
        else out.set(domain === 'point' ? vertexNormalsOf(m) : adapt(set, 'mesh', vertexNormalsOf(m), 3, 'point', domain, false))
      } else if (comp === 'instances' && set.instances) {
        const m = set.instances.mat
        for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = m[i * 16 + 4 + k]
      } else {
        const a = attrField(ctx, 'normal', 'vector')
        if (a) return a
        for (let i = 0; i < n; i++) out[i * 3 + 1] = 1
      }
      for (let i = 0; i < n; i++) {
        const l = Math.hypot(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]) || 1
        for (let k = 0; k < 3; k++) out[i * 3 + k] /= l
      }
      return out
    }
  },
  id: { kind: 'int', f: (ctx) => attrField(ctx, 'id', 'int') ?? FIELDS.index.f(ctx) }
}

/** An attribute by name, wherever it is kept, as the asked-for kind; null when the geometry has none. */
export function attrField(ctx: Ctx, name: string, kind: NumKind): Float32Array | null {
  const a = compAttrs(ctx.set, ctx.comp)?.get(name)
  if (!a) return null
  const d = adapt(ctx.set, ctx.comp, a.data, WIDTH[a.kind], a.domain, ctx.domain, a.kind === 'bool')
  return castData(d, a.kind, kind)
}

const implicit = (name: 'position' | 'index' | 'normal' | 'id'): NumVal => ({ kind: FIELDS[name].kind, key: `@${name}`, f: FIELDS[name].f })

// ── What a node may ask for ────────────────────────────────────────────────

/** Another object of the scene, in this object's own frame. */
export interface GivenObject {
  id: string
  name: string
  key: string
  set: GeoSet
  /** The line a curve object was made from. */
  curves?: GeoCurves
  matrix: Matrix4
  size: [number, number, number]
}

export interface Env {
  /** Seconds on the timeline. */
  time: number
  fps: number
  /** The object the graph is on, and what names its shape. */
  self: GeoSet
  selfKey: string
  selfCurves?: GeoCurves
  object: (id: string) => GivenObject | null
  /** A group's objects, or the one object. */
  members: (id: string) => GivenObject[]
  solids: ManifoldToplevel | null
  font: (name: string) => Font | null
}

/** One value, a field, an attribute by name, or something handed on as it came. */
export type Raw = GeoSet | Val | { f: FieldFn } | { attr: string } | Float32Array | number[] | number | boolean | string | null | undefined
export type Outs = Record<string, Raw>

export interface GeoDef extends NodeShape {
  run: (c: Call) => Outs
  /** What else the result hangs on: the time, another object's shape. */
  stamp?: (c: Call) => string
  /** Marks parts of its geometry (which faces are the new sides), only when somebody asks. */
  marks?: boolean
}

const defs = new Map<string, GeoDef>()
export function define(d: GeoDef): void {
  if (defs.has(d.type)) throw new Error(`Two nodes are called "${d.type}".`)
  defs.set(d.type, d)
  registerShape(d)
}
export const defOf = (type: string): GeoDef | undefined => defs.get(type)

// ── Keys ───────────────────────────────────────────────────────────────────

/** A 106-bit fingerprint of a text. */
export function hash(s: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57, c = 0x9e3779b9, d = 0x85ebca6b
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i)
    a = Math.imul(a ^ ch, 2654435761)
    b = Math.imul(b ^ ch, 1597334677)
    c = Math.imul(c ^ ch, 951274213)
    d = Math.imul(d ^ ch, 2716044179)
    a ^= d >>> 15
    c ^= b >>> 13
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  c = Math.imul(c ^ (c >>> 16), 2246822507) ^ Math.imul(d ^ (d >>> 13), 3266489909)
  d = Math.imul(d ^ (d >>> 16), 2246822507) ^ Math.imul(c ^ (c >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36) + (4294967296 * (2097151 & d) + (c >>> 0)).toString(36)
}

const groupKeys = new WeakMap<object, string>()
function groupsKey(g: GeoGraph): string {
  if (!g.groups) return ''
  let k = groupKeys.get(g.groups)
  if (!k) groupKeys.set(g.groups, (k = hash(JSON.stringify(g.groups, (key, v) => (key === 'x' || key === 'y' || key === 'frames' ? undefined : v)))))
  return k
}

// ── What was worked out before ─────────────────────────────────────────────

interface Entry {
  outs: Record<string, Val>
  error?: string
  warnings: string[]
  ms: number
  bytes: number
  counts?: SetCounts
}

export class Cache {
  private map = new Map<string, Entry>()
  private bytes = 0
  sims = new Map<string, { frames: Record<string, Val>[]; bytes: number }>()
  constructor(private limit = 500e6) {}
  get(key: string): Entry | undefined {
    const e = this.map.get(key)
    if (e) {
      // To the back of the queue for being forgotten.
      this.map.delete(key)
      this.map.set(key, e)
    }
    return e
  }
  peek(key: string): Entry | undefined {
    return this.map.get(key)
  }
  set(key: string, e: Entry): void {
    this.map.set(key, e)
    this.bytes += e.bytes
    while (this.bytes > this.limit && this.map.size > 1) {
      const [k, old] = this.map.entries().next().value!
      this.map.delete(k)
      this.bytes -= old.bytes
    }
  }
  sim(key: string): { frames: Record<string, Val>[]; bytes: number } {
    let s = this.sims.get(key)
    if (s) this.sims.delete(key)
    else s = { frames: [], bytes: 0 }
    this.sims.set(key, s)
    // Old runs go first; the one in use may take what it needs.
    let total = 0
    for (const x of this.sims.values()) total += x.bytes
    for (const [k, x] of this.sims) {
      if (total <= this.limit || k === key) break
      total -= x.bytes
      this.sims.delete(k)
    }
    return s
  }
  clear(): void {
    this.map.clear()
    this.sims.clear()
    this.bytes = 0
  }
}

// ── Running ────────────────────────────────────────────────────────────────

export interface Pull {
  key: string
  get(): Val
}

/** What the editor shows on a node, by its path (group nodes' ids and its own, joined by /). */
export interface NodeReport {
  ms: number
  /** Worked out this time, not taken from before. */
  fresh: boolean
  error?: string
  warnings?: string[]
  counts?: SetCounts
}

class Runner {
  reports = new Map<string, NodeReport>()
  /** Time spent in the nodes a node asked, to take off its own. */
  inner = [0]
  started = performance.now()
  constructor(public graph: GeoGraph, public env: Env, public cache: Cache) {}
}

type Feed = (port: string, time: number) => Pull | null

class Scope {
  private nodes: Map<string, GeoNode>
  private into = new Map<string, GeoLink[]>()
  private used = new Map<string, Set<string>>()
  private pulls = new Map<string, Pull>()
  private evals = new Map<string, NodeEval>()
  private times: Map<number, Scope>
  constructor(public r: Runner, public level: GeoGroup, public path: string, private feed: Feed, public time: number, public depth: number, times?: Map<number, Scope>) {
    this.nodes = new Map(level.nodes.map((n) => [n.id, n]))
    for (const l of level.links) {
      const k = `${l.to}.${l.in}`
      this.into.set(k, [...(this.into.get(k) ?? []), l])
      if (!this.used.has(l.from)) this.used.set(l.from, new Set())
      this.used.get(l.from)!.add(l.out)
    }
    this.times = times ?? new Map()
    this.times.set(time, this)
    if (depth > 24) throw new Error('Groups are nested too deep.')
  }

  /** The same graph at another time. */
  at(time: number): Scope {
    let s = this.times.get(time)
    if (!s) {
      s = new Scope(this.r, this.level, this.path, this.feed, time, this.depth, this.times)
      if (this.times.size > 64) this.times.delete(this.times.keys().next().value!)
    }
    return s
  }

  wants(id: string, out: string): boolean {
    return this.used.get(id)?.has(out) ?? false
  }

  links(id: string, name: string): GeoLink[] {
    return this.into.get(`${id}.${name}`) ?? []
  }

  /** What an input holds: whatever is plugged in, or its own value. */
  input(n: GeoNode, s: Socket, v: Values): Pull {
    const kind = kindOf(s, v), l = this.links(n.id, s.name)[0]
    if (l) return cast(this.out(l.from, l.out), kind)
    const given = n.values?.[s.name]
    if (s.implicit && given === undefined) return { key: `@${s.implicit}`, get: () => castVal(implicit(s.implicit!), kind) }
    const c = constant(kind, given ?? s.def ?? ZERO[kind])
    return { key: c.key, get: () => c }
  }

  out(id: string, name: string): Pull {
    const k = `${id}.${name}`
    let p = this.pulls.get(k)
    if (!p) this.pulls.set(k, (p = this.makePull(id, name)))
    return p
  }

  private makePull(id: string, name: string): Pull {
    const n = this.nodes.get(id)
    if (!n) return none
    if (n.type === 'group_input') {
      const fed = this.feed(name, this.time)
      if (fed) return fed
      const p = this.level.inputs.find((x) => x.name === name)
      const c = p ? constant(p.kind, p.default ?? ZERO[p.kind]) : constant('float', 0)
      return { key: c.key, get: () => c }
    }
    if (n.type === 'reroute') {
      const l = this.links(id, 'in')[0]
      return l ? this.out(l.from, l.out) : none
    }
    const g = this.r.graph, v = valuesOf(n)
    if (n.off) {
      // Switched off: the first input of the same kind goes straight through.
      const o = outputsOf(n, g, this.level).find((x) => x.name === name), kind = o ? kindOf(o, v) : 'float'
      const i = inputsOf(n, g, this.level).filter((x) => fits(kindOf(x, v), kind)).sort((a, b) => Number(kindOf(b, v) === kind) - Number(kindOf(a, v) === kind))[0]
      return i ? cast(this.input(n, i, v), kind) : { key: 'off', get: () => constant(kind, ZERO[kind]) }
    }
    if (n.type === 'group') {
      const def = groupOf(g, v.group)
      if (!def) return none
      return this.enter(n, def, (port, t) => {
        const s = inputsOf(n, g, this.level).find((x) => x.name === port)
        return s && (this.links(n.id, port).length || n.values?.[port] !== undefined) ? this.at(t).input(n, s, v) : null
      }).result(name)
    }
    let e = this.evals.get(id)
    if (!e) this.evals.set(id, (e = new NodeEval(this, n, v)))
    return { key: `${e.key}.${name}`, get: () => e!.get(name) }
  }

  private inside = new Map<string, Scope>()
  enter(n: GeoNode, def: GeoGroup, feed: Feed, tag = '', time = this.time): Scope {
    const k = `${n.id}${tag}`
    let s = tag ? undefined : this.inside.get(k)
    if (!s) {
      s = new Scope(this.r, def, `${this.path}${n.id}/`, feed, time, this.depth + 1)
      if (!tag) this.inside.set(k, s)
    }
    return s
  }

  /** What the level's output node is fed. */
  result(port: string): Pull {
    const out = this.level.nodes.find((n) => n.type === 'group_output'), p = this.level.outputs.find((x) => x.name === port)
    if (!out || !p) return none
    const l = this.links(out.id, port)[0]
    if (l) return cast(this.out(l.from, l.out), p.kind)
    const c = constant(p.kind, out.values?.[port] ?? p.default ?? ZERO[p.kind])
    return { key: c.key, get: () => c }
  }
}

const none: Pull = { key: 'none', get: () => ({ kind: 'geometry', key: 'none', g: {} }) }
function cast(p: Pull, kind: Kind): Pull {
  let v: Val | undefined
  return { key: `${p.key}>${kind}`, get: () => (v ??= castVal(p.get(), kind)) }
}

class NodeEval {
  def: GeoDef
  key: string
  call: Call
  constructor(private s: Scope, private n: GeoNode, v: Values) {
    const def = defs.get(n.type)
    if (!def) throw new Error(`There is no node "${n.type}".`)
    this.def = def
    const g = s.r.graph, open = inputsOf(n, g, s.level)
    this.call = new Call(s, n, v, open)
    const parts = [n.type]
    for (const p of def.params) if (!p.when || p.when(v)) parts.push(`${p.key}=${JSON.stringify(v[p.key])}`)
    for (const i of open) {
      const links = i.multi ? s.links(n.id, i.name) : []
      parts.push(`${i.name}:${links.length ? links.map((l) => s.out(l.from, l.out).key).join('+') : s.input(n, i, v).key}`)
    }
    if (def.marks) parts.push(`marks:${def.outputs.filter((o) => s.wants(n.id, o.name)).map((o) => o.name).join()}`)
    if (def.body) parts.push(`${String(v.group)}@${groupsKey(g)}`)
    // What it stamps may take working an input out; a problem there shows when the node runs.
    try {
      if (def.stamp) parts.push(`stamp:${def.stamp(this.call)}`)
    } catch {
      parts.push('stamp:?')
    }
    this.key = this.call.key = hash(parts.join('|'))
  }

  get(name: string): Val {
    const { r, path } = this.s, at = path + this.n.id
    let e = r.cache.get(this.key)
    if (!e) {
      e = this.work()
      r.cache.set(this.key, e)
      this.report(at, e, true)
    } else if (!r.reports.has(at)) this.report(at, e, false)
    const v = e.outs[name]
    if (v) return v
    const o = outputsOf(this.n, r.graph, this.s.level).find((x) => x.name === name)
    return constant(o ? kindOf(o, valuesOf(this.n)) : 'float', o ? ZERO[kindOf(o, valuesOf(this.n))] : 0)
  }

  private report(at: string, e: Entry, fresh: boolean): void {
    const was = this.s.r.reports.get(at)
    this.s.r.reports.set(at, {
      ms: (fresh ? e.ms : 0) + (was?.ms ?? 0), fresh: fresh || !!was?.fresh, ...(e.error ?? was?.error ? { error: e.error ?? was?.error } : {}),
      ...(e.warnings.length ? { warnings: e.warnings } : {}), ...(e.counts ? { counts: e.counts } : {})
    })
  }

  private work(): Entry {
    const { r } = this.s, t0 = performance.now(), g = r.graph, v = valuesOf(this.n)
    r.inner.push(0)
    const outs: Record<string, Val> = {}, shown = outputsOf(this.n, g, this.s.level)
    let error: string | undefined
    try {
      const raw = this.def.run(this.call)
      for (const o of shown) if (raw[o.name] !== undefined) outs[o.name] = wrap(raw[o.name], kindOf(o, v), `${this.key}.${o.name}`)
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
      // The rest of the graph goes on with the geometry as it came in.
      for (const o of shown) {
        const kind = kindOf(o, v)
        if (kind !== 'geometry') continue
        const i = inputsOf(this.n, g, this.s.level).find((x) => kindOf(x, v) === 'geometry')
        try {
          outs[o.name] = { kind: 'geometry', key: `${this.key}.${o.name}`, g: i ? this.call.geo(i.name) : {} }
        } catch {
          outs[o.name] = { kind: 'geometry', key: 'none', g: {} }
        }
      }
    }
    const total = performance.now() - t0, inside = r.inner.pop()!
    r.inner[r.inner.length - 1] += total
    let bytes = 200, counts: SetCounts | undefined
    for (const x of Object.values(outs)) if (x.kind === 'geometry') {
      bytes += setBytes(x.g)
      counts ??= countSet(x.g)
    }
    return { outs, ...(error ? { error } : {}), warnings: this.call.warnings, ms: Math.max(0, total - inside), bytes, ...(counts ? { counts } : {}) }
  }
}

function wrap(raw: Raw, kind: Kind, key: string): Val {
  if (kind === 'geometry') return raw && typeof raw === 'object' && 'kind' in raw ? (raw as Val) : { kind, key, g: (raw ?? {}) as GeoSet }
  if (raw && typeof raw === 'object' && 'kind' in raw && 'key' in raw) return castVal(raw as Val, kind)
  if (kind === 'string' || kind === 'object') return { kind, key, s: String(raw ?? '') }
  if (raw && typeof raw === 'object' && 'f' in raw) return { kind, key, f: raw.f }
  if (raw && typeof raw === 'object' && 'attr' in raw) {
    const name = raw.attr
    return { kind, key, f: (ctx) => attrField(ctx, name, kind) ?? new Float32Array(ctx.n * WIDTH[kind]) }
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') return { kind, key, c: Float32Array.of(...(WIDTH[kind] === 3 ? [+raw, +raw, +raw] : [+raw])) }
  return { kind, key, c: Float32Array.from((raw ?? []) as number[]) }
}

/** What a node's `run` gets to work with. */
export class Call {
  key = ''
  warnings: string[] = []
  constructor(private s: Scope, public node: GeoNode, public v: Values, private open: Socket[]) {}
  get env(): Env {
    return this.s.r.env
  }
  /** Seconds, as this part of the graph sees them (a simulation runs its past again). */
  get time(): number {
    return this.s.time
  }
  warn(msg: string): void {
    if (this.warnings.length < 8 && !this.warnings.includes(msg)) this.warnings.push(msg)
  }
  p<T = string>(key: string): T {
    return this.v[key] as T
  }
  has(name: string): boolean {
    return this.s.links(this.node.id, name).length > 0
  }
  wants(out: string): boolean {
    return this.s.wants(this.node.id, out)
  }
  private socket(name: string): Socket {
    const s = this.open.find((x) => x.name === name)
    if (!s) throw new Error(`${this.node.type} has no input "${name}" now.`)
    return s
  }
  val(name: string): Val {
    return this.s.input(this.node, this.socket(name), this.v).get()
  }
  num(name: string): NumVal {
    return this.val(name) as NumVal
  }
  geo(name = 'geometry'): GeoSet {
    const v = this.val(name)
    return v.kind === 'geometry' ? v.g : {}
  }
  /** Every geometry plugged into an input that takes several. */
  geos(name = 'geometry'): GeoSet[] {
    return this.s.links(this.node.id, name).map((l) => {
      const v = this.s.out(l.from, l.out).get()
      return v.kind === 'geometry' ? v.g : {}
    })
  }
  str(name: string): string {
    const v = this.val(name)
    return 's' in v ? v.s : ''
  }
  /** One number for everything. */
  one(name: string): number {
    return this.three(name)[0]
  }
  int(name: string): number {
    return Math.round(this.one(name))
  }
  bool(name: string): boolean {
    return this.one(name) > 0
  }
  three(name: string): Float32Array {
    const v = this.num(name)
    if (!v.c) throw new Error(`${this.socket(name).label} takes one value for everything, not one per point.`)
    return v.c
  }
  /** An input's values over a part of some geometry. */
  on(name: string, ctx: Ctx): Arg {
    return run(this.num(name), ctx)
  }
  all(name: string, ctx: Ctx): Float32Array {
    return runAll(this.num(name), ctx)
  }
  /** Which elements an on/off input picks, or null for all of them. */
  picked(name: string, ctx: Ctx): Uint8Array | null {
    const v = this.num(name)
    if (v.c) return v.c[0] > 0 ? null : new Uint8Array(ctx.n)
    const d = run(v, ctx).d, out = new Uint8Array(ctx.n)
    let every = true
    for (let i = 0; i < ctx.n; i++) {
      out[i] = d[i] > 0 ? 1 : 0
      if (!out[i]) every = false
    }
    return every ? null : out
  }
  /** Worked out value by value: one number when every input is one, a field otherwise. */
  each(kind: NumKind, names: string[], fn: (a: Arg[], n: number, out: Float32Array) => void): Raw {
    const vals = names.map((x) => this.num(x)), w = WIDTH[kind]
    if (vals.every((v) => v.c)) {
      const out = new Float32Array(w)
      fn(vals.map((v) => ({ d: v.c!, s: 0 })), 1, out)
      return out
    }
    return {
      f: (ctx) => {
        const out = new Float32Array(ctx.n * w)
        fn(vals.map((v) => run(v, ctx)), ctx.n, out)
        return out
      }
    }
  }
  /** A name for a mark this node leaves on its geometry, its own whatever else the graph does. */
  mark(out: string): string {
    return `.${this.key}.${out}`
  }

  // ── Groups run over and over ──

  private body(): GeoGroup {
    const d = groupOf(this.s.r.graph, this.v.group)
    if (!d) throw new Error('Pick the group it runs.')
    return d
  }
  private looped(def: GeoGroup): string[] {
    return def.inputs.filter((i) => def.outputs.some((o) => o.name === i.name && o.kind === i.kind)).map((i) => i.name)
  }
  private pass(def: GeoGroup, state: Record<string, Val>, given: Record<string, Val>, tag: string, time: number): Record<string, Val> {
    const outer = this.s.at(time)
    const inner = this.s.enter(this.node, def, (port, t) => {
      const v = given[port] ?? state[port]
      if (v) return { key: v.key, get: () => v }
      const s = this.open.find((x) => x.name === port)
      return s && (this.s.links(this.node.id, port).length || this.node.values?.[port] !== undefined) ? (t === time ? outer : this.s.at(t)).input(this.node, s, this.v) : null
    }, tag, time)
    return Object.fromEntries(def.outputs.map((o) => [o.name, inner.result(o.name).get()]))
  }
  private start(def: GeoGroup, time: number): Record<string, Val> {
    const s = this.s.at(time), out: Record<string, Val> = {}
    for (const name of this.looped(def)) {
      const i = this.open.find((x) => x.name === name)
      if (i) out[name] = s.input(this.node, i, this.v).get()
    }
    return out
  }

  repeat(times: number): Outs {
    const def = this.body(), n = Math.max(0, Math.min(10_000, times))
    let state = this.start(def, this.time)
    let last: Record<string, Val> = state
    for (let i = 0; i < n; i++) {
      last = this.pass(def, state, { Iteration: constant('int', i) }, `#${i}`, this.time)
      state = Object.fromEntries(Object.keys(state).map((k) => [k, last[k]]))
    }
    return last
  }

  /** Runs the group once a frame from the first frame to now; what it worked out before stays. */
  simulate(from: number): Outs {
    const def = this.body(), fps = this.env.fps, dt = 1 / fps
    const frame = Math.min(20_000, Math.max(0, Math.round(this.time * fps) - from))
    const t = (k: number): number => (from + k) * dt
    const first = this.s.at(t(0))
    const key = hash(['sim', groupsKey(this.s.r.graph), String(this.v.group), fps, from, ...this.open.map((i) => `${i.name}:${first.input(this.node, i, this.v).key}`)].join('|'))
    const run = this.s.r.cache.sim(key)
    for (let k = run.frames.length; k <= frame; k++) {
      const next = k ? this.pass(def, run.frames[k - 1], { Delta: constant('float', dt), Frame: constant('int', k) }, `#${k}`, t(k)) : this.start(def, t(0))
      const kept: Record<string, Val> = {}
      for (const [name, v] of Object.entries(next)) {
        if ('f' in v && v.f) throw new Error(`"${name}" differs from point to point: store it on the geometry to keep it from frame to frame.`)
        kept[name] = { ...v, key: `${key}:${k}.${name}` } as Val
        if (v.kind === 'geometry') run.bytes += setBytes(v.g)
      }
      run.frames.push(kept)
    }
    return run.frames[frame]
  }

  /** Runs the group once for every face, piece, curve, point or copy, and joins what comes out. */
  forEach(over: string): Outs {
    const def = this.body(), s = this.geo('geometry')
    const parts: { set: GeoSet; at: number[]; n: number[] }[] = []
    const ctx = (comp: Comp, d: Domain): { p: Float32Array; n: Float32Array; size: number } => {
      const c = ctxOf(s, comp, d)
      return { p: FIELDS.position.f(c), n: FIELDS.normal.f(c), size: c.n }
    }
    const three = (d: Float32Array, i: number): number[] => [d[i * 3], d[i * 3 + 1], d[i * 3 + 2]]
    if (over === 'face' && s.mesh) {
      const c = ctx('mesh', 'face')
      if (c.size <= 5000) for (let i = 0; i < c.size; i++) parts.push({ set: { mesh: keepParts(s.mesh, (f) => f === i) }, at: three(c.p, i), n: three(c.n, i) })
      else throw new Error(`${c.size.toLocaleString('en')} faces are too many to run a group for each: 5,000 at most.`)
    } else if (over === 'island' && s.mesh) {
      const isl = islandsOf(s.mesh), m = s.mesh, st = startsOf(m)
      if (isl.count > 5000) throw new Error(`${isl.count.toLocaleString('en')} pieces are too many to run a group for each: 5,000 at most.`)
      for (let i = 0; i < isl.count; i++) {
        const one = keepParts(m, (f) => isl.of[m.verts[st[f]]] === i, (v) => isl.of[v] === i), n = one.pos.length / 3, at = [0, 0, 0]
        for (let k = 0; k < one.pos.length; k++) at[k % 3] += one.pos[k] / n
        parts.push({ set: { mesh: one }, at, n: [0, 1, 0] })
      }
    } else {
      const pick: [Comp, Domain] = over === 'curve' ? ['curves', 'curve'] : over === 'instance' ? ['instances', 'instance'] : [s.points ? 'points' : s.mesh ? 'mesh' : 'curves', 'point']
      const c = s[pick[0]] ? ctx(...pick) : null
      if (c && c.size > 5000) throw new Error(`${c.size.toLocaleString('en')} are too many to run a group for each: 5,000 at most.`)
      for (let i = 0; i < (c?.size ?? 0); i++) {
        const set: GeoSet = over === 'curve' ? { curves: keepCurves(s.curves!, (k) => k === i) } : over === 'instance' ? { instances: pickInstances(s.instances!, [i]) }
          : { points: s.points ? pickPoints(s.points, [i]) : { pos: Float32Array.from(three(c!.p, i)), attrs: new Map() } }
        parts.push({ set, at: three(c!.p, i), n: three(c!.n, i) })
      }
    }
    const got: Record<string, GeoSet[]> = {}
    parts.forEach((p, i) => {
      const out = this.pass(def, {}, {
        Element: { kind: 'geometry', key: `${this.key}:${i}`, g: p.set }, Index: constant('int', i), Position: constant('vector', p.at), Normal: constant('vector', p.n)
      }, `#${i}`, this.time)
      for (const [name, v] of Object.entries(out)) if (v.kind === 'geometry') (got[name] ??= []).push(v.g)
    })
    return Object.fromEntries(Object.entries(got).map(([k, l]) => [k, joinSets(l)]))
  }
}

// ── The whole graph ────────────────────────────────────────────────────────

export interface GeoAnswer {
  set: GeoSet
  /** Names the result: the same key, the same geometry. */
  key: string
  reports: Record<string, NodeReport>
  /** Problems anywhere in the graph, each with the node it comes from. */
  issues: string[]
  ms: number
}

/** A node whose geometry is shown instead of the graph's result: the group nodes on the way to it, and the node. */
export interface ShowNode { path: string[]; node: string }

export function evaluate(graph: GeoGraph, given: Values, env: Env, cache: Cache, show?: ShowNode): GeoAnswer {
  const r = new Runner(graph, env, cache)
  const own = graph.inputs.find((p) => p.kind === 'geometry')?.name
  const root = new Scope(r, graph, '', (port) => {
    const p = graph.inputs.find((x) => x.name === port)
    if (!p) return null
    if (port === own) return { key: `self:${env.selfKey}`, get: () => ({ kind: 'geometry', key: `self:${env.selfKey}`, g: env.self }) }
    const c = constant(p.kind, given[port] ?? p.default ?? ZERO[p.kind])
    return { key: c.key, get: () => c }
  }, env.time, 0)
  const issues: string[] = []
  let v: Val = { kind: 'geometry', key: 'none', g: {} }
  try {
    let pull: Pull | null = null
    if (show) {
      let s: Scope | null = root
      for (const id of show.path) {
        const n: GeoNode | undefined = s?.level.nodes.find((x) => x.id === id), d: GeoGroup | undefined = n && groupOf(graph, n.values?.group), at: Scope | null = s
        s = n && d && at && n.type === 'group' ? at.enter(n, d, (port, t) => {
          const i = inputsOf(n, graph, at.level).find((x) => x.name === port)
          return i && (at.links(n.id, port).length || n.values?.[port] !== undefined) ? at.at(t).input(n, i, valuesOf(n)) : null
        }) : null
      }
      const n = s?.level.nodes.find((x) => x.id === show.node), o = n && s && outputsOf(n, graph, s.level).find((x) => kindOf(x, valuesOf(n)) === 'geometry')
      if (s && n && o) pull = s.out(n.id, o.name)
    }
    if (!pull) {
      const port = graph.outputs.find((p) => p.kind === 'geometry')
      const out = graph.nodes.find((n) => n.type === 'group_output')
      if (!port || !out) issues.push('The graph has no geometry output.')
      else if (!graph.links.some((l) => l.to === out.id && l.in === port.name)) issues.push('Nothing is plugged into the graph\'s output yet.')
      else pull = root.result(port.name)
    }
    if (pull) v = pull.get()
  } catch (err) {
    issues.push(err instanceof RangeError && /stack/i.test(err.message) ? 'The graph is too long a chain to work out.' : err instanceof Error ? err.message : String(err))
  }
  const name = (path: string): string => {
    const ids = path.split('/')
    let level: GeoGroup = graph, label = ''
    for (const id of ids) {
      const n = level.nodes.find((x) => x.id === id)
      if (!n) break
      label = n.label ?? (n.type === 'group' ? groupOf(graph, n.values?.group)?.name : undefined) ?? shapeOf(n.type)?.label ?? n.type
      level = groupOf(graph, n.values?.group) ?? level
    }
    return label
  }
  for (const [path, rep] of r.reports) {
    if (rep.error) issues.push(`${name(path)}: ${rep.error}`)
    for (const w of rep.warnings ?? []) issues.push(`${name(path)}: ${w}`)
  }
  return { set: v.kind === 'geometry' ? v.g : {}, key: v.key, reports: Object.fromEntries(r.reports), issues, ms: performance.now() - r.started }
}

/** The attributes of a set by name, for the editor's lists and answers. */
export function attributeNames(s: GeoSet): { name: string; on: string; kind: NumKind }[] {
  const out: { name: string; on: string; kind: NumKind }[] = []
  for (const comp of ['mesh', 'curves', 'points', 'instances'] as Comp[]) {
    for (const [name, a] of (s[comp]?.attrs ?? new Map<string, Attr>())) if (!name.startsWith('.')) out.push({ name, on: `${comp} ${a.domain}`, kind: a.kind })
  }
  return out
}
