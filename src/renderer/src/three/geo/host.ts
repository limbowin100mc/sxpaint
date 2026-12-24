// Has graphs worked out beside the app and keeps what came back. Every 3D
// layer asks for what its objects need each time something changes and gets
// the newest finished answer at once; the wanted one follows, and the layer is
// told. Only the last wish of an object is ever worked on, so a slider being
// dragged never leaves a queue behind.

import { BufferAttribute, BufferGeometry } from 'three'
import { manifoldNow } from '../manifold'
import { fontBytes } from '../outlines'
import { onPressure } from '../resources'
import type { AttributeInfo, DrawArrays, Joined } from './draw'
import { Bench, type GeoAnswer, type GeoJob, type Reads } from './job'
import type { SetCounts } from './data'
import { simplifierReady } from './mesh'
import type { NodeReport } from './eval'
import type { FromWorker, ToWorker } from './geo-worker'
import type { GeoLook } from './looks'
import type { Font } from 'opentype.js'
import wasmUrl from 'manifold-3d/manifold.wasm?url'

export interface GraphWant {
  /** Names everything the answer hangs on. */
  key: string
  reads: Reads
  /** The job; geometry goes along only for shapes `known` doesn't have. */
  job: (known: (key: string) => boolean) => GeoJob
}
export interface GeoPart {
  /** Names the piece: the same one keeps its geometry. */
  piece: string
  geometry: BufferGeometry
  /** Null for the object's own material. */
  look: GeoLook | null
  colored: boolean
  /** Seen from both sides. */
  open: boolean
  copies?: Float32Array
  tints?: Float32Array
}
export interface GeoResult {
  key: string
  parts: GeoPart[]
  joined?: Joined
  counts: SetCounts
  issues: string[]
  reports: Record<string, NodeReport>
  attributes: AttributeInfo[]
  ms: number
}

const NOTHING: SetCounts = { points: 0, faces: 0, curves: 0, curvePoints: 0, loose: 0, copies: 0 }
/** A graph that takes longer than this is stopped. */
const LONGEST = 90_000
/** One nobody waits for any more is stopped after this. */
const PATIENCE = 2500

// ── Finished answers ───────────────────────────────────────────────────────

const answers = new Map<string, GeoResult>()
const pieces = new Map<string, BufferGeometry>()
const layers = new Set<GraphRuns>()
/** Worker pieces let go of, to be told with the next job. */
let gone: number[] = []
let keepBytes = 256e6

const bytesOf = (r: GeoResult): number => r.parts.reduce((n, p) => n + (p.copies?.byteLength ?? 0) + (p.tints?.byteLength ?? 0) + p.geometry.userData.bytes, (r.joined?.pos.byteLength ?? 0) * 3 + 2000)

function store(r: GeoResult): void {
  answers.delete(r.key)
  answers.set(r.key, r)
  let sum = 0
  for (const a of answers.values()) sum += bytesOf(a)
  for (const [k, a] of answers) {
    if (sum <= keepBytes || answers.size <= 1) break
    answers.delete(k)
    sum -= bytesOf(a)
  }
}

/** Frees the pieces nothing shows or remembers. */
function sweepPieces(): void {
  const used = new Set<string>()
  for (const r of [...answers.values(), ...[...layers].flatMap((l) => l.showing())]) for (const p of r.parts) used.add(p.piece)
  for (const [id, g] of pieces) {
    if (used.has(id)) continue
    g.dispose()
    pieces.delete(id)
    if (id[0] === 'w') gone.push(+id.slice(1))
    else here?.sent.delete(+id.slice(1))
  }
}
onPressure((level) => {
  keepBytes = level === 'critical' ? 32e6 : 96e6
  for (const k of [...answers.keys()].slice(0, -4)) answers.delete(k)
  sweepPieces()
})

function geometryOf(a: DrawArrays): BufferGeometry {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(a.position, 3))
  g.setAttribute('normal', new BufferAttribute(a.normal, 3))
  g.setAttribute('uv', new BufferAttribute(a.uv, 2))
  if (a.color) g.setAttribute('color', new BufferAttribute(a.color, 3))
  g.setIndex(new BufferAttribute(a.index, 1))
  g.userData.shared = true
  g.userData.open = !!a.open
  g.userData.bytes = a.position.byteLength + a.normal.byteLength + a.uv.byteLength + (a.color?.byteLength ?? 0) + a.index.byteLength
  return g
}

/** `from`: which bench numbered the pieces, the worker's or the one here. */
function take(a: GeoAnswer, from: 'w' | 'm'): GeoResult {
  for (const [id, arrays] of Object.entries(a.pieces)) pieces.set(from + id, geometryOf(arrays))
  const parts: GeoPart[] = []
  for (const p of a.parts) {
    const geometry = pieces.get(from + p.piece)
    if (geometry) parts.push({ piece: from + p.piece, geometry, look: p.look ? a.looks[p.look] ?? {} : null, colored: !!geometry.getAttribute('color'), open: !!geometry.userData.open, copies: p.copies, tints: p.tints })
  }
  return { key: a.key, parts, joined: a.joined, counts: a.counts, issues: a.issues, reports: a.reports, attributes: a.attributes, ms: a.ms }
}

const failed = (key: string, why: string): GeoResult => ({ key, parts: [], counts: NOTHING, issues: [why], reports: {}, attributes: [], ms: 0 })

// ── Fonts ──────────────────────────────────────────────────────────────────

const fonts = new Map<string, ArrayBuffer | Error | null>()
const parsed = new Map<string, Font>()
let sentFonts = new Set<string>()
/** True once all are in; starts loading what is missing. */
function fontsIn(names: string[]): boolean {
  let all = true
  for (const n of names) {
    if (fonts.has(n)) {
      if (fonts.get(n) === null) all = false
      continue
    }
    all = false
    fonts.set(n, null)
    fontBytes(n).then(async (b) => {
      // Read here, too: a caller that can't wait has no worker to ask.
      parsed.set(n, (await import('opentype.js')).parse(b))
      fonts.set(n, b)
    }).catch((err: unknown) => fonts.set(n, err instanceof Error ? err : new Error(String(err)))).finally(pump)
  }
  return all
}

// ── The worker ─────────────────────────────────────────────────────────────

let worker: Worker | null = null
let wasm: Promise<ArrayBuffer> | null = null
let sentSolids = false
let known = new Map<string, true>()
let count = 0
let busy: { n: number; want: GraphWant; at: number; timer: number } | null = null
let pumping = false

function stop(): void {
  worker?.terminate()
  worker = null
  sentSolids = false
  sentFonts = new Set()
  known = new Map()
  if (busy) clearTimeout(busy.timer)
  busy = null
  // A new worker numbers its pieces from the start: the old ones get names it can't give.
  const old = `x${++count}:`
  for (const [id, g] of [...pieces]) {
    if (id[0] !== 'w') continue
    pieces.delete(id)
    pieces.set(old + id, g)
    for (const r of [...answers.values(), ...[...layers].flatMap((l) => l.showing())]) for (const p of r.parts) if (p.piece === id) p.piece = old + id
  }
  gone = []
}

function start(): Worker {
  const w = new Worker(new URL('./geo-worker.ts', import.meta.url), { type: 'module' })
  w.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (!busy || data.n !== busy.n) return
    const { want, timer } = busy
    clearTimeout(timer)
    busy = null
    const wrong = want.reads.fonts.flatMap((f) => (fonts.get(f) instanceof Error ? [(fonts.get(f) as Error).message] : []))
    arrive(data.answer ? take({ ...data.answer, issues: [...wrong, ...data.answer.issues] }, 'w') : failed(want.key, data.error ?? 'It could not be worked out.'))
  }
  w.onerror = (e) => {
    const want = busy?.want
    stop()
    if (want) arrive(failed(want.key, `The graph stopped: ${e.message || 'its worker failed'}.`))
  }
  return w
}

function arrive(r: GeoResult): void {
  store(r)
  for (const l of [...layers]) l.landed(r)
  sweepPieces()
  pump()
}

/** Whatever is wanted most: the first wish of any layer that has no answer yet. */
function next(): GraphWant | null {
  for (const l of layers) for (const w of l.wishes()) if (!answers.has(w.key) && fontsIn(w.reads.fonts)) return w
  return null
}

function pump(): void {
  if (busy) {
    const still = [...layers].some((l) => l.wishes().some((w) => w.key === busy!.want.key))
    if (still || performance.now() - busy.at < PATIENCE) return
    stop()
  }
  if (pumping) return
  const want = next()
  if (!want) return
  pumping = true
  void send(want).catch((err: unknown) => arrive(failed(want.key, err instanceof Error ? err.message : String(err)))).finally(() => {
    pumping = false
    if (!busy) pump()
  })
}

async function send(want: GraphWant): Promise<void> {
  const msg: ToWorker = { n: ++count, job: want.job((k) => known.has(k)) }
  if (want.reads.solids && !sentSolids) {
    wasm ??= fetch(wasmUrl).then((r) => r.arrayBuffer())
    msg.wasm = await wasm
  }
  worker ??= start()
  if (msg.wasm) sentSolids = true
  for (const n of want.reads.fonts) {
    const f = fonts.get(n)
    if (sentFonts.has(n) || !(f instanceof ArrayBuffer)) continue
    ;(msg.fonts ??= {})[n] = f
    sentFonts.add(n)
  }
  const used = [msg.job.self, ...msg.job.objects].map((s) => s.key)
  for (const k of used) {
    known.delete(k)
    known.set(k, true)
  }
  const old = [...known.keys()].slice(0, Math.max(0, known.size - 64)).filter((k) => !used.includes(k))
  for (const k of old) known.delete(k)
  if (old.length || gone.length) msg.forget = { shapes: old, pieces: gone }
  gone = []
  const n = msg.n
  busy = {
    n, want, at: performance.now(),
    timer: window.setTimeout(() => {
      if (busy?.n !== n) return
      stop()
      arrive(failed(want.key, `The graph was stopped after ${LONGEST / 1000} seconds. Use fewer copies, points or steps.`))
    }, LONGEST)
  }
  worker.postMessage(msg)
}

// ── Here and now, for a caller that can't wait ─────────────────────────────

let here: Bench | null = null

function workOut(want: GraphWant): GeoResult {
  here ??= new Bench()
  here.solids = manifoldNow()
  here.fonts = parsed
  const bench = here
  try {
    return take(bench.run(want.job((k) => bench.shapes.has(k))), 'm')
  } catch (err) {
    return failed(want.key, err instanceof Error ? err.message : String(err))
  } finally {
    for (const k of [...bench.shapes.keys()].slice(0, -32)) bench.shapes.delete(k)
  }
}

// ── What a layer asks ──────────────────────────────────────────────────────

interface Slot { want: GraphWant; shown?: GeoResult; seen: boolean }

export class GraphRuns {
  private slots = new Map<string, Slot>()
  private waiting = new Set<() => void>()

  /** `arrived` is called when an answer some object waits for came in. */
  constructor(private arrived: () => void) {
    layers.add(this)
    void simplifierReady()
  }

  /** The newest answer there is for `slot`, which from now on wants `want`. */
  ask(slot: string, want: GraphWant): GeoResult | null {
    const hit = answers.get(want.key), s = this.slots.get(slot)
    if (hit) {
      answers.delete(want.key)
      answers.set(want.key, hit)
    }
    if (s) {
      s.seen = true
      if (s.want.key !== want.key) s.want = want
      if (hit) s.shown = hit
    } else this.slots.set(slot, { want, shown: hit, seen: true })
    if (!hit && this.slots.get(slot)!.shown?.key !== want.key) pump()
    return this.slots.get(slot)!.shown ?? null
  }

  /** Around one look at the whole scene: slots nobody asked for in between go. */
  begin(): void {
    for (const s of this.slots.values()) s.seen = false
  }
  end(): void {
    let went = false
    for (const [k, s] of this.slots) if (!s.seen) went = this.slots.delete(k) || went
    if (went) sweepPieces()
  }

  private late(): Slot[] {
    return [...this.slots.values()].filter((s) => s.shown?.key !== s.want.key)
  }
  wishes(): GraphWant[] {
    return this.late().map((s) => s.want)
  }
  showing(): GeoResult[] {
    return [...this.slots.values()].flatMap((s) => (s.shown ? [s.shown] : []))
  }
  shown(slot: string): { result: GeoResult | null; pending: boolean } | null {
    const s = this.slots.get(slot)
    return s ? { result: s.shown ?? null, pending: s.shown?.key !== s.want.key } : null
  }

  landed(r: GeoResult): void {
    let mine = false
    for (const s of this.slots.values()) if (s.want.key === r.key) {
      // What failed leaves the last good shape standing, with the reason.
      s.shown = !r.parts.length && !r.joined && r.issues.length && s.shown ? { ...s.shown, key: r.key, issues: r.issues, reports: r.reports } : r
      mine = true
    }
    if (mine) this.arrived()
    for (const fn of [...this.waiting]) fn()
  }

  pending(): boolean {
    return this.late().length > 0
  }
  ready(): Promise<void> {
    pump()
    return new Promise((resolve) => {
      const done = (): void => {
        this.waiting.delete(done)
        resolve()
      }
      this.waiting.add(done)
    })
  }
  /** Works out here whatever is still missing. True when that changed anything. */
  finish(): boolean {
    const late = this.late()
    for (const s of late) {
      const r = answers.get(s.want.key) ?? workOut(s.want)
      store(r)
      s.shown = r
    }
    return late.length > 0
  }
  dispose(): void {
    layers.delete(this)
    this.slots.clear()
    for (const fn of [...this.waiting]) fn()
    sweepPieces()
  }
}
