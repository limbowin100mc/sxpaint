// Raised detail in a scene: which objects have it, how fine it is, and the
// shapes that are ready. The work itself is displace.ts, in a worker, so the
// app never waits: while a slider moves the object shows a coarse version,
// and the fine one follows when it stops. Pictures, files and renders ask for
// `ready()` (or `finish()`, which works it out on the spot) and so never see
// anything but the fine one.
//
// Shapes are kept by what they are made from, not by object: undo, a second
// scene and ten copies of a brick all find the same one.

import { BufferAttribute, BufferGeometry, Box3, DataTexture, FloatType, LinearFilter, Matrix4, Mesh, Ray, RedFormat, Sphere, Vector3, type Intersection, type Raycaster } from 'three'
import { CHUNK, heightGraph, heightInput, heightsOf, raiseAgain, reliefStrength, spreadValues, surfaceMeasure, type HeightMap, type HeightSource, type Raised, type RaiseRecipe, type RaiseSettings, type RaiseView } from './displace'
import { finish } from './bake'
import { runRaise, type RaiseAnswer, type RaiseJob } from './displace-worker'
import { fieldsFor, fieldSteps } from './node-worker'
import { graphNeedsObject } from './nodes'
import { contentKey, graphContext, hasPaint, paintSize, paintTile, sliced } from './paint'
import { gridOf } from './tiles'
import { holdVideo, limits, onPressure } from './resources'
import type { MaterialSpec } from './renderer'
import type { DisplacementData, ObjectData } from './types'

/** Triangles of a coarse version: worked out in a few hundredths of a second. */
const DRAFT_TRIANGLES = 60_000
/** Bending more than this for every frame holds the window up: a coarse version moves instead. */
const MOVING_TRIANGLES = 120_000
/** How long a change must have stopped before the fine version starts, ms. */
const PAUSE = 160
/** Finished shapes kept besides the ones on show, bytes. */
const KEPT_BYTES = 256 * 1024 * 1024
/** Heights that read the object's shape are worked out on the UI thread, so no larger than this. */
const SHAPE_HEIGHTS = 1024

/** What the app picks by itself: faces this many canvas pixels long, and this many triangles in a scene. */
const AUTO = {
  gentle: { detail: 4, triangles: 600_000 },
  balanced: { detail: 3, triangles: 1_000_000 },
  full: { detail: 2, triangles: 2_000_000 }
}

export interface RaisedShape {
  key: string
  /** The geometry it was raised from. */
  geoKey: string
  geometry: BufferGeometry
  coarse: NonNullable<MaterialSpec['coarse']>
  /** For skins, shape keys and cloth. */
  recipe?: RaiseRecipe
  index: Uint32Array
  detail: number
  reduced: boolean
  /** The limit it was made under. */
  cap: number
  triangles: number
  bytes: number
  users: number
  /** How much of the painted height the geometry has, 0..1. */
  paint: number
  /** What it shows, however finely. */
  content: string
  /** The coarse version shown while something changes. */
  draft?: boolean
}

export interface RaiseWish {
  id: string
  object: ObjectData
  /** The object's plain geometry (after its modifiers) and its key. */
  geometry: BufferGeometry
  geoKey: string
  /** With the amount in the object's own pixels (its groups' scale taken out). */
  displacement: DisplacementData
  /** From the object's own space, in its own pixels, to the camera's. */
  view: RaiseView
  /** Something bends it: say what the new points are made of. */
  bends: boolean
}

export interface RaisedInfo {
  triangles: number
  /** Size of the faces in canvas pixels: asked for (or picked by the app) and reached. */
  asked: number
  used: number
  /** The triangle limit made it coarser than asked. */
  reduced: boolean
  /** The finished shape is still being made. */
  working: boolean
}

// ── Finished shapes ────────────────────────────────────────────────────────

const shapes = new Map<string, RaisedShape>()
/** Raising these changes nothing (a flat height). */
const flat = new Set<string>()

/** Drops the shapes nobody shows, oldest first, down to `keep` bytes. */
function trim(keep = KEPT_BYTES): void {
  let idle = 0
  for (const s of shapes.values()) if (!s.users) idle += s.bytes
  for (const [key, s] of shapes) {
    if (idle <= keep) return
    if (s.users) continue
    shapes.delete(key)
    s.geometry.dispose()
    s.coarse.texture.dispose()
    idle -= s.bytes
  }
}
onPressure(() => trim(0))

function use(s: RaisedShape): void {
  if (s.users++ === 0) holdVideo(`raised:${s.key}`, s.bytes)
}

function drop(s: RaisedShape): void {
  if (--s.users > 0) return
  // Off the graphics card at once; the numbers stay in case it comes back (undo).
  s.geometry.dispose()
  s.coarse.texture.dispose()
  holdVideo(`raised:${s.key}`, 0)
  trim()
}

function shapeOf(r: Raised, w: Want, cap: number, colors: BufferAttribute | null, draft = false): RaisedShape {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(r.position, 3))
  g.setAttribute('normal', new BufferAttribute(r.normal, 3))
  g.setAttribute('uv', new BufferAttribute(r.uv, 2))
  if (colors && r.recipe) g.setAttribute('color', new BufferAttribute(spreadValues(r.recipe, colors.array, colors.itemSize), colors.itemSize))
  g.setIndex(new BufferAttribute(r.index, 1))
  g.groups = r.groups
  const [x0, y0, z0, x1, y1, z1] = r.box
  g.boundingBox = new Box3(new Vector3(x0, y0, z0), new Vector3(x1, y1, z1))
  g.boundingSphere = g.boundingBox.getBoundingSphere(new Sphere())
  // Owned here: whoever swaps it out must not dispose it.
  g.userData.shared = true
  g.userData.chunks = r.chunks
  const texture = new DataTexture(r.coarse.data, r.coarse.size, r.coarse.size, RedFormat, FloatType)
  texture.minFilter = texture.magFilter = LinearFilter
  texture.needsUpdate = true
  texture.userData.shared = true
  const bends = r.recipe
  let bytes = r.index.byteLength + r.coarse.data.byteLength + (bends ? bends.from.byteLength * 3 : 0)
  for (const a of Object.values(g.attributes)) bytes += (a.array as Float32Array).byteLength
  return {
    key: w.key, geoKey: w.geoKey, geometry: g, recipe: bends, index: r.index, detail: r.detail, reduced: r.reduced, cap, triangles: r.index.length / 3, bytes, users: 0,
    coarse: { texture, amount: w.share, key: `${w.sourceKey}|${r.coarse.size}|${w.share}` },
    paint: w.paint, content: w.content, draft
  }
}

// ── The worker ─────────────────────────────────────────────────────────────

/** One worker with one job at a time. Each owner has one job waiting at most: the last asked for. */
class Lane {
  private worker: Worker | null = null
  private broken = false
  private waiting = new Map<object, { make: () => Generator<void, RaiseJob>; done: (r: Raised | null | undefined) => void }>()
  /** `sent`: the worker has it; before that it is still being put together here. */
  private running: { owner: object; done: (r: Raised | null | undefined) => void; sent?: boolean } | null = null
  private n = 0

  /** `done` gets the surface, null when there is nothing to raise, or undefined when it was called off. */
  ask(owner: object, make: () => Generator<void, RaiseJob>, done: (r: Raised | null | undefined) => void): void {
    this.waiting.get(owner)?.done(undefined)
    this.waiting.set(owner, { make, done })
    this.next()
  }

  /** Forgets an owner's jobs. One that is under way is stopped for good: the worker starts afresh. */
  cancel(owner: object): void {
    const w = this.waiting.get(owner)
    this.waiting.delete(owner)
    w?.done(undefined)
    if (this.running?.owner !== owner) return
    const { done, sent } = this.running
    if (sent) {
      this.worker?.terminate()
      this.worker = null
    }
    this.running = null
    done(undefined)
    this.next()
  }

  private next(): void {
    if (this.running) return
    const first = this.waiting.entries().next().value
    if (!first) return
    const [owner, { make, done }] = first
    this.waiting.delete(owner)
    const mine = (this.running = { owner, done, sent: false })
    const gone = (): boolean => this.running !== mine
    sliced(make(), gone).then((job) => {
      if (job && !gone()) this.send(job, mine)
    }).catch((err: unknown) => {
      if (gone()) return
      console.error('Raised detail:', err)
      this.running = null
      done(null)
      this.next()
    })
  }

  private send(job: RaiseJob, mine: NonNullable<Lane['running']>): void {
    const { done } = mine
    const worker = this.start()
    if (!worker) {
      // No worker here (never in the app itself): work it out in place.
      this.running = null
      done(runRaise(job))
      this.next()
      return
    }
    const id = ++this.n
    mine.sent = true
    const end = (r: Raised | null): void => {
      if (this.running !== mine) return
      this.running = null
      done(r)
      this.next()
    }
    worker.onmessage = ({ data }: MessageEvent<RaiseAnswer>) => {
      if (data.id !== id) return
      if (data.error) console.error(`Raised detail: ${data.error}`)
      end(data.raised ?? null)
    }
    worker.onerror = (e) => {
      e.preventDefault()
      this.broken = true
      this.worker = null
      end(runRaise(job))
    }
    worker.postMessage({ ...job, id })
  }

  private start(): Worker | null {
    if (this.worker || this.broken || typeof Worker === 'undefined') return this.worker
    try {
      this.worker = new Worker(new URL('./displace-worker.ts', import.meta.url), { type: 'module' })
    } catch {
      this.broken = true
    }
    return this.worker
  }
}

// Two, so a long fine version never holds up the coarse one under a slider.
const drafts = new Lane(), finals = new Lane()

// ── Where an object's heights come from ────────────────────────────────────

interface Source {
  key: string
  /** The shading's relief, over the source's own swing. */
  strength: number
  painted: boolean
  /** For a worker. What it needs of the object is read on the UI thread, a little at a time and only as the job starts. */
  steps: (draft: boolean) => Generator<void, HeightSource>
}

/** What was read of objects lately, and what is being read: the coarse and the finished version of a shape read the same. */
const readings = new Map<string, { steps: Generator<void, HeightSource>; got?: HeightSource; bytes: number }>()
const READINGS_BYTES = 64 * 1024 * 1024
onPressure(() => {
  for (const [key, r] of readings) if (r.got) readings.delete(key)
})

/** Runs `steps` once for everybody who asks for `key`, each doing the next bit of it. */
function* together(key: string, steps: () => Generator<void, HeightSource>): Generator<void, HeightSource> {
  let r = readings.get(key)
  if (!r) readings.set(key, (r = { steps: steps(), bytes: 0 }))
  try {
    while (!r.got) {
      const s = r.steps.next()
      if (s.done) {
        r.got = s.value
        const { paint, fields: f } = s.value
        for (const a of [paint?.data, paint?.covered, f?.place?.position, f?.edges, f?.cavities, f?.occlusion]) r.bytes += a?.byteLength ?? 0
      } else yield
    }
  } catch (err) {
    readings.delete(key)
    throw err
  }
  let sum = 0
  for (const x of readings.values()) sum += x.bytes
  for (const [k, x] of readings) {
    if (sum <= READINGS_BYTES && readings.size <= 6) break
    readings.delete(k)
    sum -= x.bytes
  }
  return r.got
}

const noPlace = (k: string, v: unknown): unknown => (k === 'x' || k === 'y' || k === 'frames' ? undefined : v)

function sourceOf(o: ObjectData, geometry: BufferGeometry, geoKey: string): Source | null {
  const graph = o.material?.nodes
  // Over texture tiles each tile has pictures of its own, and a shape is raised from one: there height stays shading.
  const tiled = gridOf(o) > 1
  const layers = graph ? [] : (o.material?.textures ?? []).filter((t) => t.channel === 'bump')
  const usable = graph && heightInput(graph) && !(tiled && graphNeedsObject(reached(heightGraph(graph)))) ? graph : null
  const painted = !tiled && hasPaint(o) && o.paint!.layers.some((l) => l.visible !== false && l.height)
  if (!usable && !layers.length && !painted) return null
  // What the heights read, and nothing else: a new colour must not raise it all again.
  const look: ObjectData = { ...o, color: '#808080', finish: 'matte', paint: undefined, material: undefined }
  let key = 'none', reads = painted, base: Source['steps'] = function* () { return {} }
  if (usable) {
    const g = heightGraph(usable)
    // Only what leads to the height decides whether the object is needed.
    if (graphNeedsObject(reached(g))) {
      key = contentKey({ ...look, material: { nodes: g } }, geoKey)
      const needs = reached(g)
      reads = true
      base = function* () {
        const size = SHAPE_HEIGHTS, ctx = graphContext(o, geometry, geoKey, size)
        yield* fieldSteps(needs, ctx)
        return { graph: needs, size, fields: fieldsFor(needs, size, ctx) }
      }
    } else {
      key = `graph|${JSON.stringify(reached(g), noPlace)}`
      base = function* () { return { graph: usable } }
    }
  } else if (layers.length) {
    key = `stack|${JSON.stringify(layers)}`
    base = function* () { return { layers } }
  }
  if (painted) {
    const under = base
    const p = { ...look, paint: { ...o.paint!, layers: o.paint!.layers.filter((l) => l.height) } }
    key += `|${contentKey(p, geoKey)}`
    base = function* (draft) {
      // Up to this size it is read a little at a time (bake.ts), so a coarse version gains nothing from less.
      const small = draft && paintSize(p) > SHAPE_HEIGHTS ? { ...p, paint: { ...p.paint, size: SHAPE_HEIGHTS } } : p
      const from = yield* under(draft), t = yield* paintTile(small, geometry, geoKey, 0, { heights: true })
      return { ...from, paint: { size: t.size, data: t.height ?? new Float32Array(t.size * t.size), covered: t.bake.covered } }
    }
  }
  const steps: Source['steps'] = (draft) => (reads ? together(`${key}|${draft && painted && paintSize(o) > SHAPE_HEIGHTS}`, () => base(draft)) : base(draft))
  return { key, strength: usable || layers.length ? reliefStrength(usable ? { graph: usable } : { layers }) : 0, painted, steps }
}

/** The heights an object is raised by, 0..1 over its texture coordinates (more with paint on top), to carry them to another layout. Null without any. */
export function reliefHeights(o: ObjectData, geometry: BufferGeometry, geoKey: string): HeightMap | null {
  const s = sourceOf(o, geometry, geoKey)
  return s && heightsOf(finish(s.steps(false)), SHAPE_HEIGHTS)
}

/** The graph without the nodes that lead nowhere. */
function reached(g: ReturnType<typeof heightGraph>): ReturnType<typeof heightGraph> {
  const out = g.nodes.find((n) => n.type === 'output')
  if (!out) return g
  const keep = new Set([out.id]), todo = [out.id]
  while (todo.length) {
    const at = todo.pop()!
    for (const l of g.links) if (l.to === at && !keep.has(l.from)) {
      keep.add(l.from)
      todo.push(l.from)
    }
  }
  const nodes = g.nodes.filter((n) => keep.has(n.id))
  const groups = g.groups?.length && nodes.some((n) => n.type === 'group') ? g.groups : undefined
  return { ...g, nodes, links: g.links.filter((l) => keep.has(l.to) && keep.has(l.from)), groups }
}

// ── One scene's raised objects ─────────────────────────────────────────────

/** What an object should look like now. */
interface Want {
  key: string
  /** The key without how finely it is made. */
  content: string
  geoKey: string
  sourceKey: string
  cap: number
  share: number
  paint: number
  settings: RaiseSettings
  source: Source
  geometry: BufferGeometry
  /** Few enough triangles that a coarse version first would be a waste. */
  small: boolean
}

interface Slot {
  want?: Want
  shape?: RaisedShape
  /** A coarse version of a large shape that bends, for while it moves. */
  light?: RaisedShape
  /** The finished shape for `want` is on its way. */
  pending: boolean
  timer: ReturnType<typeof setTimeout> | null
  started: boolean
  heard: (() => void)[]
  issue?: string
}

/** Whether a raised shape can stand in for what is wanted: of the same model, and able to follow whatever bends it. */
const fits = (s: Pick<RaisedShape, 'geoKey' | 'recipe'>, want: Want): boolean => s.geoKey === want.geoKey && (!want.settings.track || !!s.recipe)

const measures = new WeakMap<BufferGeometry, { size: string; area: number; perUv: number }>()

function measure(g: BufferGeometry, size: [number, number, number]): { area: number; perUv: number } {
  const key = size.join()
  let m = measures.get(g)
  if (m?.size !== key) measures.set(g, (m = { size: key, ...surfaceMeasure({ position: g.getAttribute('position').array, uv: g.getAttribute('uv').array, index: g.index?.array }, size) }))
  return m
}

const plain = (g: BufferGeometry, name: string): Float32Array | null => {
  const a = g.getAttribute(name) as BufferAttribute | undefined
  if (!a) return null
  if (a.array instanceof Float32Array && !(a as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute) return a.array
  const out = new Float32Array(a.count * a.itemSize)
  for (let i = 0; i < a.count; i++) for (let c = 0; c < a.itemSize; c++) out[i * a.itemSize + c] = a.getComponent(i, c)
  return out
}

/** A number rounded to steps of `step`. */
const near = (v: number, step: number): number => Math.round(v / step) * step

export class RaisedDetail {
  private slots = new Map<string, Slot>()

  /** `arrived` is called when a shape came in, to draw it. */
  constructor(private arrived: () => void) {}

  /** Takes what the scene wants raised, starts what is missing, and gives back what can be shown now. */
  update(wishes: RaiseWish[]): Map<string, RaisedShape> {
    const seen = new Set(wishes.map((w) => w.id))
    for (const id of [...this.slots.keys()]) if (!seen.has(id)) this.forget(id)
    const out = new Map<string, RaisedShape>()
    if (!wishes.length) return out
    const auto = AUTO[limits().mode]
    const measured = wishes.map((w) => {
      const s = w.object.size
      const size: [number, number, number] = [Math.max(0.5, s.w), Math.max(0.5, s.h), Math.max(0.5, s.d)]
      const m = w.geometry.getAttribute('uv') ? measure(w.geometry, size) : { area: 0, perUv: 0 }
      const v = w.view, depth = Math.max(1, -v.matrix[14])
      // By half steps, so a small zoom keeps the shape it has.
      const scale = Math.max(0.5, 2 ** near(Math.log2(v.focal / depth), 0.5))
      return { ...m, size, scale, seen: m.area * scale * scale }
    })
    const all = measured.reduce((n, m) => n + m.seen, 0) || 1
    wishes.forEach((w, i) => {
      const m = measured[i]
      const slot = this.slots.get(w.id) ?? { pending: false, started: false, timer: null, heard: [] }
      this.slots.set(w.id, slot)
      const source = m.perUv > 0 ? sourceOf(w.object, w.geometry, w.geoKey) : null
      if (!source) {
        this.halt(slot)
        this.show(slot, undefined)
        this.lighten(slot, undefined)
        slot.want = undefined
        slot.issue = m.perUv > 0
          ? 'Raised detail: the material has no height yet. Add a bump texture, plug something into the graph\'s Height or Bump, or paint some height.'
          : 'Raised detail: the model has no texture coordinates. Unwrap it first.'
        return
      }
      const d = w.displacement
      const detail = d.detail ?? auto.detail
      const most = Math.min(limits().maxTriangles, d.detail === undefined ? auto.triangles : Infinity)
      // Each object's part of the limit by how large it shows, in steps, so a neighbour's small change leaves it alone.
      const cap = Math.max(4000, Math.round(2 ** near(Math.log2((most * m.seen) / all) - 0.125, 0.25)))
      const evenly = (3 * m.seen) / (detail * detail)
      // More than fits everywhere: fine where the camera looks.
      const view = evenly > cap ? steady(w.view, m.size) : undefined
      const settings: RaiseSettings = {
        size: m.size, amount: d.amount, mid: d.mid ?? 0.5, detail, scale: view ? nearest(view, m.size, m.scale) : m.scale, view,
        weld: d.weld !== false, maxTriangles: cap, track: w.bends || !!w.geometry.getAttribute('color')
      }
      const { maxTriangles: _, ...rest } = settings
      const content = `${w.geoKey}|${source.key}|${[...m.size, settings.amount, settings.mid, settings.weld, settings.track].join()}`
      const key = `${content}|${JSON.stringify(rest)}`
      // The material's own relief stands a twenty-fifth of a repeat high at full strength.
      const share = source.strength ? near(Math.min(source.strength, Math.abs(d.amount) / (0.04 * m.perUv)), 1 / 32) : 0
      this.ask(slot, {
        key, content, geoKey: w.geoKey, sourceKey: source.key, cap, share, settings, source, geometry: w.geometry,
        paint: source.painted ? near(Math.min(1, Math.abs(d.amount) / 2 / (0.012 * Math.max(...m.size))), 1 / 32) : 0,
        small: Math.min(cap, evenly) <= DRAFT_TRIANGLES
      })
      slot.issue = undefined
      if (slot.shape) out.set(w.id, slot.shape)
    })
    return out
  }

  private ask(slot: Slot, want: Want): void {
    const was = slot.want
    // Under way already: the same request stays, or its answer would not be recognised.
    if (was && slot.pending && was.key === want.key && was.cap === want.cap) return
    slot.want = want
    const known = shapes.get(want.key)
    if (flat.has(want.key) || (known && (known.reduced ? known.cap === want.cap : known.triangles <= want.cap))) {
      this.halt(slot)
      if (known) {
        // To the back of the queue for being forgotten.
        shapes.delete(want.key)
        shapes.set(want.key, known)
      }
      this.show(slot, known)
      this.keepLight(slot)
      return
    }
    const first = !slot.shape && !slot.pending
    // A coarse version that is under way may finish: it keeps the object moving under a slider.
    this.rest(slot)
    finals.cancel(slot)
    slot.pending = true
    // Another model altogether, or bound to bones since: its old raised shape would be the wrong one.
    if (slot.shape && !fits(slot.shape, want)) this.show(slot, undefined)
    if (want.small) {
      this.start(slot, drafts)
      return
    }
    // Only finer or coarser than what shows (the view moved): that will do until the new one is in.
    const same = slot.shape && !slot.shape.draft && slot.shape.content === want.content
    const quick = { ...want, settings: { ...want.settings, detail: want.settings.detail * 2, maxTriangles: Math.min(want.cap, DRAFT_TRIANGLES) } }
    if (!same) drafts.ask(slot, () => jobOf(quick, true), (r) => {
      // A coarse version from a moment ago is still better than none, but never over the finished one.
      if (!r || !slot.pending || !slot.want || !fits({ geoKey: want.geoKey, recipe: r.recipe }, slot.want)) return
      const s = shapeOf(r, { ...quick, key: `draft${++draftCount}` }, quick.settings.maxTriangles, colorsOf(want.geometry), true)
      this.show(slot, s)
      if (want.settings.track) this.lighten(slot, s)
      this.arrived()
    })
    if (first) this.start(slot, finals)
    else slot.timer = setTimeout(() => this.start(slot, finals), PAUSE)
  }

  /** Starts the finished version of what the slot wants. */
  private start(slot: Slot, lane: Lane): void {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    const want = slot.want
    if (!want || slot.started) return
    slot.started = true
    lane.ask(slot, () => jobOf(want, false), (r) => {
      if (slot.want === want && r !== undefined) this.land(slot, want, r)
      // Late, but nearer to what is wanted now than what shows.
      else if (r && slot.pending && slot.want && fits({ geoKey: want.geoKey, recipe: r.recipe }, slot.want)) this.show(slot, shapeOf(r, want, want.cap, colorsOf(want.geometry), true))
      else return
      this.arrived()
    })
  }

  private land(slot: Slot, want: Want, r: Raised | null): void {
    const old = shapes.get(want.key)
    if (r) {
      const s = shapeOf(r, want, want.cap, colorsOf(want.geometry))
      // Made again under another limit: whoever still shows the old one keeps it till they ask again.
      shapes.delete(want.key)
      shapes.set(want.key, s)
      if (old && !old.users) old.geometry.dispose()
      this.show(slot, s)
    } else {
      if (flat.size > 200) flat.clear()
      flat.add(want.key)
      this.show(slot, undefined)
    }
    this.halt(slot)
    this.keepLight(slot)
  }

  /** Has a coarse version ready for when a large shape that bends starts to move. */
  private keepLight(slot: Slot): void {
    const s = slot.shape, want = slot.want
    if (!want || !s?.recipe || s.draft || s.triangles <= MOVING_TRIANGLES) {
      this.lighten(slot, undefined)
      return
    }
    if (slot.light?.content === want.content) return
    this.lighten(slot, undefined)
    const quick = { ...want, settings: { ...want.settings, detail: want.settings.detail * 2, maxTriangles: DRAFT_TRIANGLES } }
    drafts.ask(slot, () => jobOf(quick, true), (r) => {
      if (r?.recipe && slot.want?.content === want.content && !slot.pending) this.lighten(slot, shapeOf(r, { ...quick, key: `draft${++draftCount}` }, DRAFT_TRIANGLES, colorsOf(want.geometry), true))
    })
  }

  private lighten(slot: Slot, s: RaisedShape | undefined): void {
    if (slot.light === s) return
    if (s) use(s)
    if (slot.light) drop(slot.light)
    slot.light = s
  }

  /** What to bend while an object moves, if its own shape is too large for that. */
  light(id: string): RaisedShape | undefined {
    const slot = this.slots.get(id), s = slot?.light
    return s && slot.want && s.content === slot.want.content && slot.shape && !slot.shape.draft && slot.shape.triangles > MOVING_TRIANGLES ? s : undefined
  }

  /** Stops whatever is on its way for a slot. */
  private halt(slot: Slot): void {
    this.rest(slot)
    drafts.cancel(slot)
    finals.cancel(slot)
  }

  private rest(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer)
    slot.timer = null
    slot.pending = slot.started = false
    for (const fn of slot.heard.splice(0)) fn()
  }

  private show(slot: Slot, s: RaisedShape | undefined): void {
    if (slot.shape === s) return
    if (s) use(s)
    if (slot.shape) drop(slot.shape)
    slot.shape = s
  }

  private forget(id: string): void {
    const slot = this.slots.get(id)
    if (!slot) return
    this.slots.delete(id)
    this.halt(slot)
    this.show(slot, undefined)
    this.lighten(slot, undefined)
  }

  /** Whether anything is raised here. */
  any(): boolean {
    return this.slots.size > 0
  }

  /** Whether a finished shape is still being made. */
  pending(): boolean {
    for (const s of this.slots.values()) if (s.pending) return true
    return false
  }

  /** Resolves once every finished shape is in (or was called off). Starts what was waiting for a pause. */
  async ready(): Promise<void> {
    await Promise.all([...this.slots.values()].filter((s) => s.pending).map((s) => new Promise<void>((done) => {
      s.heard.push(done)
      this.start(s, finals)
    })))
  }

  /** Works out what is missing here and now, for a picture that can't wait. Returns whether anything changed. */
  finish(): boolean {
    let changed = false
    for (const slot of this.slots.values()) {
      if (!slot.pending || !slot.want) continue
      this.land(slot, slot.want, runRaise(finish(jobOf(slot.want, false))))
      changed = true
    }
    return changed
  }

  info(id: string): RaisedInfo | null {
    const slot = this.slots.get(id)
    if (!slot?.want) return null
    const s = slot.shape
    return { triangles: s?.triangles ?? 0, asked: slot.want.settings.detail, used: s?.detail ?? slot.want.settings.detail, reduced: !slot.pending && !!s?.reduced, working: slot.pending }
  }

  issues(id: string): string[] {
    const slot = this.slots.get(id)
    if (slot?.issue) return [slot.issue]
    const i = this.info(id)
    // What the app picked by itself is nobody's request, so only a detail that was asked for is reported.
    if (!i?.reduced || !slot?.want) return []
    const px = (n: number): string => String(Math.round(n * 10) / 10)
    return [`Raised detail is coarser than ${px(i.asked)} px (${px(i.used)} px at best): finer would pass its part of the triangle limit, ${slot.want.cap.toLocaleString('en')}.`]
  }

  dispose(): void {
    for (const id of [...this.slots.keys()]) this.forget(id)
  }
}

let draftCount = 0

const colorsOf = (g: BufferGeometry): BufferAttribute | null => (g.getAttribute('color') as BufferAttribute | undefined) ?? null

function* jobOf(w: Want, draft: boolean): Generator<void, RaiseJob> {
  const g = w.geometry, source = yield* w.source.steps(draft)
  return {
    mesh: { position: plain(g, 'position')!, normal: plain(g, 'normal'), uv: plain(g, 'uv')!, index: g.index ? Uint32Array.from(g.index.array) : null, groups: g.groups },
    source,
    sourceKey: `${draft ? 'd' : 'f'}|${w.source.key}`,
    settings: w.settings
  }
}

/** The camera in steps: a small move keeps the shape, and the same view always gives the same one. */
function steady(v: RaiseView, size: [number, number, number]): RaiseView {
  const m = v.matrix.map((x, i) => (i < 12 ? near(x, 1 / 16) : x))
  const reach = Math.max(Math.hypot(...size) / 2, -v.matrix[14])
  const step = 2 ** Math.floor(Math.log2(reach / 12))
  for (const i of [12, 13, 14]) m[i] = near(m[i], step)
  return { matrix: m, focal: near(v.focal, 8), width: v.width, height: v.height }
}

/** Canvas pixels per pixel of the object where it is closest to the camera. */
function nearest(v: RaiseView, size: [number, number, number], scale: number): number {
  const depth = -v.matrix[14] - Math.hypot(...size) / 2
  return Math.min(scale * 8, Math.max(scale, 2 ** near(Math.log2(v.focal / Math.max(1, depth)), 0.5)))
}

/** The raised shape over a bent version of its plain one (a cloth's frame, a shape key), or null if they don't belong together. The caller disposes it. */
export function raisedOver(s: RaisedShape, bent: BufferGeometry): BufferGeometry | null {
  const pos = plain(bent, 'position'), nor = plain(bent, 'normal')
  if (!s.recipe || !pos || !nor) return null
  const r = raiseAgain(s.recipe, s.index, pos, nor)
  const g = new BufferGeometry()
  for (const [name, a] of Object.entries(s.geometry.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'tangent') g.setAttribute(name, a)
  g.setAttribute('position', new BufferAttribute(r.position, 3))
  g.setAttribute('normal', new BufferAttribute(r.normal, 3))
  g.setIndex(s.geometry.index)
  g.groups = s.geometry.groups
  return g
}

const localRay = new Ray(), toLocal = new Matrix4(), chunkBox = new Box3()

/**
 * Mesh.raycast that looks only at the parts of a raised shape the ray passes
 * (a million triangles take tens of milliseconds otherwise, on every click).
 */
export function raycastRaised(this: Mesh, ray: Raycaster, hits: Intersection[]): void {
  const g = this.geometry
  const chunks = g.userData.chunks as Float32Array | undefined
  if (!chunks || !g.index) {
    Mesh.prototype.raycast.call(this, ray, hits)
    return
  }
  localRay.copy(ray.ray).applyMatrix4(toLocal.copy(this.matrixWorld).invert())
  const { start, count } = g.drawRange
  const n = chunks.length / 6
  try {
    for (let i = 0; i < n; i++) {
      if (!hit(chunks, i)) continue
      const from = i
      while (i + 1 < n && hit(chunks, i + 1)) i++
      g.setDrawRange(from * CHUNK * 3, Math.min(g.index.count, (i + 1) * CHUNK * 3) - from * CHUNK * 3)
      Mesh.prototype.raycast.call(this, ray, hits)
    }
  } finally {
    g.setDrawRange(start, count)
  }
}

const hit = (c: Float32Array, i: number): boolean => {
  chunkBox.min.fromArray(c, i * 6)
  chunkBox.max.fromArray(c, i * 6 + 3)
  return localRay.intersectsBox(chunkBox)
}
