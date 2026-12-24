// Graphics work in short slices, so the desktop and other programs get their
// turn on the card between them.
//
// WebGL only queues what it is told to draw. Thousands of draws queued in one
// go keep the card from everybody else until the last is done, and Windows
// can't break up a single long draw either. So long work goes through a gate:
// it hands over one slice (limits().gpuSliceMs of drawing at most), waits
// until the card has finished it, leaves the card free for a moment
// (limits().gpuRest) and only then hands over the next. How long each draw
// took comes from the card's own timer, and the next draws are sized by it.
//
// While it waits the page is free: the window keeps answering.

import { Camera, Mesh, PlaneGeometry, WebGLRenderTarget, type ShaderMaterial, type WebGLRenderer } from 'three'
import { limits } from './resources'

/** The graphics driver was reset (or took the page's context away) while something was being drawn. */
export class ContextLostError extends Error {
  constructor() {
    super('The graphics card was reset while sxpaint was drawing, so the picture could not be finished.')
    this.name = 'ContextLostError'
  }
}

// ── Waiting without holding up the window ──────────────────────────────────

let channel: MessageChannel | null = null
const hops: (() => void)[] = []

/** Lets waiting input and drawing go first. Runs at full speed in hidden windows, where animation frames stop and timers slow down. */
export function hop(): Promise<void> {
  if (!channel) {
    channel = new MessageChannel()
    channel.port1.onmessage = () => hops.shift()?.()
  }
  return new Promise((resolve) => {
    hops.push(resolve)
    channel!.port2.postMessage(0)
  })
}

let breathed = 0

/** Between steps that may each take a while: once they add up to something, a moment in which all that waits gets its turn. */
export async function breathe(): Promise<void> {
  if (performance.now() - breathed < 12) return
  await pause(2)
  breathed = performance.now()
}

/** Starts compiling full-screen passes for a target (null: the renderer's canvas), so their first use needn't wait. */
export function warmPasses(r: WebGLRenderer, passes: ShaderMaterial[], target: WebGLRenderTarget | null): void {
  const before = r.getRenderTarget(), face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel()
  const mesh = new Mesh(new PlaneGeometry()), camera = new Camera()
  r.setRenderTarget(target)
  try {
    for (const p of passes) {
      mesh.material = p
      r.compile(mesh, camera)
    }
  } finally {
    r.setRenderTarget(before, face, level)
    mesh.geometry.dispose()
  }
}

/** A compile that takes longer than this was not saved by an earlier launch, ms. */
const SAVED_WITHIN = 800
/** Batches of clears kept on their way, and clears in each. */
const BATCHES = 4
const CLEARS = 3000
/** A real sleep this often and this long, ms: a page that is never idle puts work off (a picture to save waits a whole second). */
const NAP_EVERY = 100
const NAP = 4
/** They stop for this long after any other work on the card, ms: that would wait in line behind them. */
const ASIDE = 200
/** When the gate last had work. */
let lastWork = -Infinity
let tiny: WebGLRenderTarget | null = null
let feeding = false

async function nap(): Promise<void> {
  // Without the timer's worker, at least the page's other work gets its turn.
  if (!(await ask(NAP))) await hop()
}

/**
 * Waits for a background compile while `going`, and returns whether it is done.
 *
 * Chromium saves a compiled program for later launches only if the context
 * that owns it is at work at the moment the compile ends. Just waiting, the
 * path tracer's shader was never saved, and every session compiled it again
 * for ten seconds and more. So a compile that turns out to be a long one gets
 * company: a steady row of clears of a single pixel until it is done.
 */
export async function compiled(r: WebGLRenderer, ready: () => boolean, going: () => boolean): Promise<boolean> {
  const gl = r.getContext() as WebGL2RenderingContext
  const from = performance.now(), since = resets
  const batches: WebGLSync[] = []
  let asked = -Infinity, napped = from, feeds = false
  try {
    for (;;) {
      if (gl.isContextLost() || since !== resets) throw new ContextLostError()
      if (!going()) return false
      const now = performance.now()
      if (now - asked > 8) {
        asked = now
        if (ready()) return true
      }
      if (!feeds && !feeding && now - from > SAVED_WITHIN) feeds = feeding = true
      if (!feeds || now - lastWork < ASIDE) {
        await nap()
        continue
      }
      while (batches.length && gl.getSyncParameter(batches[0], gl.SYNC_STATUS) === gl.SIGNALED) gl.deleteSync(batches.shift()!)
      if (batches.length < BATCHES) {
        const before = r.getRenderTarget(), face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel()
        r.setRenderTarget((tiny ??= new WebGLRenderTarget(1, 1, { depthBuffer: false })))
        while (batches.length < BATCHES) {
          for (let i = 0; i < CLEARS; i++) gl.clear(gl.COLOR_BUFFER_BIT)
          batches.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!)
          gl.flush()
        }
        r.setRenderTarget(before, face, level)
      }
      // Refilled at once: with longer batches and sleeps in between, only every other program was saved.
      if (now - napped > NAP_EVERY) {
        await nap()
        napped = performance.now()
      } else await hop()
    }
  } finally {
    if (feeds) feeding = false
    if (!gl.isContextLost() && since === resets) for (const b of batches) gl.deleteSync(b)
  }
}

/** A timer in a worker: a page's own slow to one a second when its window is hidden. */
let clock: Worker | null | undefined
const ticks = new Map<number, () => void>()
let tickId = 0
/**
 * How much later than asked the timer answers, ms. Windows only counts in
 * steps of 15.6 ms for programs whose window is covered or hidden.
 */
let lateness = 0
let lastTry = -Infinity

function tick(ms: number): Promise<void> | null {
  if (clock === undefined) {
    try {
      clock = new Worker(URL.createObjectURL(new Blob(['onmessage=(e)=>setTimeout(()=>postMessage(e.data[0]),e.data[1])'], { type: 'text/javascript' })))
      clock.onmessage = (e: MessageEvent<number>) => {
        const fn = ticks.get(e.data)
        ticks.delete(e.data)
        fn?.()
      }
      clock.onerror = () => {
        clock = null
        for (const fn of ticks.values()) fn()
        ticks.clear()
      }
    } catch {
      clock = null
    }
  }
  if (!clock) return null
  const id = ++tickId
  return new Promise((resolve) => {
    ticks.set(id, resolve)
    clock!.postMessage([id, ms])
  })
}

/** Asks the timer, and hears how punctual it is. */
async function ask(ms: number): Promise<boolean> {
  const start = (lastTry = performance.now()), waiting = tick(ms)
  if (!waiting) return false
  await waiting
  const late = Math.max(0, performance.now() - start - ms)
  // Late counts at once, punctual slowly: the timer's steps are sometimes hit by luck.
  lateness = Math.max(late, lateness * 0.8)
  return true
}

/**
 * Waits `ms` in any window, hidden ones too: as much of it as the timer can be
 * trusted with asleep, and the last bit by passing the page's turn around.
 */
export async function pause(ms: number): Promise<void> {
  const until = performance.now() + ms
  if (ms - lateness >= 1) await ask(ms - lateness)
  // Now and then, to notice when the window is in front again.
  else if (ms >= 1 && performance.now() - lastTry > 500) void ask(1)
  while (performance.now() < until) await hop()
}

// ── Sizing ─────────────────────────────────────────────────────────────────

/**
 * Cuts a picture into runs of small units (rows, or tiles when a single row is
 * already long) by what each unit cost the last time it was drawn. The first
 * runs are short and grow as their times come in.
 */
export class StripSizer {
  /** ms a unit, 0 where it was never drawn. */
  private cost: Float64Array
  private lastCount = 0
  private lastPer = 0

  /** `start`: units in the very first run, when nothing is known about their cost. */
  constructor(readonly units: number, private start: number) {
    this.cost = new Float64Array(Math.max(1, units))
  }

  /**
   * How many units from `at` fit in `room` ms, and what they should take:
   * `most` at most, one at least when it is the `first` in its slice, else 0
   * when only a sliver fits. A run with units never drawn before fills its
   * slice, so what they cost is known before more of them follow.
   */
  fit(at: number, room: number, first = true, most = Infinity): { count: number; guess: number } {
    // Many short runs rather than one long: each is timed by itself, so a dear part of the picture shows where it is.
    const left = Math.min(most, this.units - at, Math.max(this.start, Math.ceil(this.units / 32)))
    if (left <= 0) return { count: 0, guess: 0 }
    if (!this.lastCount) {
      // Nothing is known: a short run, alone in its slice.
      return first ? { count: Math.max(1, Math.min(left, this.start)), guess: room } : { count: 0, guess: 0 }
    }
    if (!first && !this.cost[at]) return { count: 0, guess: 0 }
    let n = 0, guess = 0, unknown = 0
    while (n < left) {
      const known = this.cost[at + n]
      // Units never drawn may be dearer than the last ones, so only twice as many are tried at a time.
      if (!known && ++unknown > this.lastCount * 2) break
      const c = known || this.lastPer * 1.5
      if (guess + c > room && (n > 0 || !first)) break
      guess += c
      n++
    }
    if (!first && n < left && n < this.lastCount / 4) return { count: 0, guess: 0 }
    return { count: n, guess: unknown ? Math.max(guess, room) : guess }
  }

  learn(at: number, count: number, ms: number): void {
    const per = Math.max(ms, 1e-4) / count
    this.lastCount = count
    this.lastPer = per
    for (let i = at; i < Math.min(this.units, at + count); i++) {
      const had = this.cost[i]
      // Dearer counts at once, cheaper only half: a slice that runs over is worse than one that stops short.
      this.cost[i] = had ? Math.max(per, (had + per) / 2) : per
    }
  }

  /** The dearest unit so far, ms. */
  get dearest(): number {
    return this.cost.reduce((a, b) => Math.max(a, b), 0)
  }
}

/**
 * How many strips a whole scene is drawn in. Every strip sends all the
 * geometry again, so it is cut finer only while that makes the strips shorter.
 */
export class PartSizer {
  parts: number
  /** What the longest part took at each count tried, ms. */
  private took = new Map<number, number>()
  private worst = 0
  private seen = 0

  constructor(start = 1, readonly most = 16) {
    this.parts = Math.max(1, Math.min(most, start))
  }

  /** What one part should take, ms (0 unknown). */
  get guess(): number {
    return this.took.get(this.parts) ?? (this.took.get(this.parts / 2) ?? 0) / 2
  }

  learn(ms: number, target: number): void {
    this.worst = Math.max(this.worst, ms)
    if (++this.seen < this.parts) return
    const worst = this.worst
    this.worst = this.seen = 0
    this.took.set(this.parts, worst)
    if (worst > target && this.parts < this.most) {
      const coarser = this.took.get(this.parts / 2)
      // Cutting did little: the time is in the geometry, and more strips would only add to it.
      if (coarser && worst > coarser * 0.8) return
      this.parts *= 2
    } else if (this.parts > 1 && worst < target * 0.35) {
      this.took.clear()
      this.parts /= 2
    }
  }
}

// ── The gate ───────────────────────────────────────────────────────────────

/** What a slice is filled with. */
export interface SliceRoom {
  /** ms still free in this slice, by what the work was expected to take. */
  readonly left: number
  /** Whether nothing has been drawn in it yet. */
  readonly empty: boolean
  /** Draws one piece. `guess` is what it should take, ms; `learn` hears what it took once the card is done with it. */
  draw(kind: string, guess: number, fn: () => void, learn?: (ms: number) => void): void
}

interface Piece {
  kind: string
  guess: number
  query: WebGLQuery | null
  learn?: (ms: number) => void
}

interface Ticket {
  sync: WebGLSync
  pieces: Piece[]
  start: number
  /** Whether the guesses come from draws like these. */
  sure: boolean
}

/** One finished slice, for the log. */
export interface SliceRecord {
  /** When it was handed over, ms since the page started. */
  at: number
  /** Time on the graphics card. */
  ms: number
  /** Its longest single draw. */
  longest: number
  kinds: string
  /** From handing it over until the card said it was done. */
  wait: number
}

let log: SliceRecord[] | null = null

/** Records every slice from now on (for checks of how much the card is kept busy). */
export function startSliceLog(): void {
  log = []
}

/** What was recorded, and stops recording. */
export function stopSliceLog(): { slices: SliceRecord[]; longestSlice: number; longestDraw: number; busy: number; seconds: number } {
  const slices = log ?? []
  log = null
  const last = slices[slices.length - 1]
  const span = last ? last.at + last.ms - slices[0].at : 0
  const round = (v: number): number => Math.round(v * 100) / 100
  return {
    slices,
    longestSlice: round(slices.reduce((m, s) => Math.max(m, s.ms), 0)),
    longestDraw: round(slices.reduce((m, s) => Math.max(m, s.longest), 0)),
    busy: span > 0 ? round(slices.reduce((n, s) => n + s.ms, 0) / span) : 0,
    seconds: round(span / 1000)
  }
}

/** The part of EXT_disjoint_timer_query_webgl2 used here. */
interface TimerExt {
  TIME_ELAPSED_EXT: number
  GPU_DISJOINT_EXT: number
}

const sum = (list: number[]): number => list.reduce((a, b) => a + b, 0)

/** Rest after `ms` of work so that `limits().gpuRest` of the time stays free. */
const restAfter = (ms: number): number => {
  const free = Math.min(0.9, limits().gpuRest)
  return (ms * free) / (1 - free)
}

export class GpuGate {
  private tickets: Ticket[] = []
  /** No slice starts before this time. */
  private restUntil = 0
  private timer: TimerExt | null | undefined
  private probe: WebGLRenderTarget | null = null
  /** Slices are handed over one job at a time, in the order they were asked for. */
  private turn: Promise<void> = Promise.resolve()
  /** The reset this gate last started over at. */
  private since = resets

  constructor(private r: WebGLRenderer) {}

  private get gl(): WebGL2RenderingContext {
    return this.r.getContext() as WebGL2RenderingContext
  }

  /** Throws when the graphics context is gone. */
  alive(): void {
    const gone = this.gl.isContextLost()
    if (gone || this.since !== resets) {
      // What was under way is gone, and the card's timer has to be asked for again.
      const cut = this.tickets.length > 0
      this.tickets = []
      this.timer = undefined
      this.restUntil = 0
      this.since = resets
      if (gone || cut) throw new ContextLostError()
    }
  }

  /**
   * Waits for a turn, lets `fill` draw, and resolves when the next slice may be
   * prepared: once the card has finished this one (in full mode one more is
   * kept waiting, so the card never runs dry). Whatever `fill` changes in the
   * renderer must be put back before it returns: other drawing happens between slices.
   */
  slice(fill: (room: SliceRoom) => void): Promise<void> {
    const mine = this.turn.then(() => this.runSlice(fill))
    this.turn = mine.catch(() => {})
    return mine
  }

  /** Waits until the card has finished everything handed over. */
  drain(): Promise<void> {
    const mine = this.turn.then(() => this.settleTo(0))
    this.turn = mine.catch(() => {})
    return mine
  }

  private async runSlice(fill: (room: SliceRoom) => void): Promise<void> {
    this.alive()
    const ahead = limits().gpuRest > 0 ? 0 : 1
    await this.settleTo(ahead)
    const rest = this.restUntil - performance.now()
    if (rest > 0.2) await pause(rest)
    this.alive()
    const start = performance.now()
    const pieces = this.fill(fill, true)
    if (pieces.length) {
      const sync = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      this.alive()
      this.gl.flush()
      this.tickets.push({ sync: sync!, pieces, start, sure: sum(pieces.map((p) => p.guess)) < limits().gpuSliceMs * 0.99 })
    }
    await this.settleTo(ahead)
  }

  /**
   * The same for callers that need the result now. It holds up the page until
   * the card is done, but the desktop still gets its turns.
   */
  sliceSync(fill: (room: SliceRoom) => void): void {
    this.alive()
    while (performance.now() < this.restUntil);
    const start = performance.now()
    const pieces = this.fill(fill, false)
    if (!pieces.length) return
    this.waitNow()
    const ms = performance.now() - start
    const guessed = sum(pieces.map((p) => p.guess))
    this.finished(pieces, pieces.map((p) => (guessed > 0 ? (ms * p.guess) / guessed : ms / pieces.length)), start)
  }

  /** Holds up the page until the card has done all it was given. */
  waitNow(): void {
    const { r } = this
    const before = r.getRenderTarget(), face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel()
    this.probe ??= new WebGLRenderTarget(1, 1, { depthBuffer: false })
    // Reading a pixel back is the only wait WebGL has: it comes after everything drawn before it.
    r.setRenderTarget(this.probe)
    this.gl.clear(this.gl.COLOR_BUFFER_BIT)
    r.readRenderTargetPixels(this.probe, 0, 0, 1, 1, new Uint8Array(4))
    r.setRenderTarget(before, face, level)
    this.alive()
  }

  private fill(fill: (room: SliceRoom) => void, timed: boolean): Piece[] {
    const gl = this.gl
    lastWork = performance.now()
    if (timed && this.timer === undefined) this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null
    const timer = timed ? this.timer : null
    const pieces: Piece[] = []
    let left = limits().gpuSliceMs
    fill({
      get left() {
        return left
      },
      get empty() {
        return pieces.length === 0
      },
      draw: (kind, guess, fn, learn) => {
        const query = timer ? gl.createQuery() : null
        if (query) gl.beginQuery(timer!.TIME_ELAPSED_EXT, query)
        try {
          fn()
        } finally {
          if (query) gl.endQuery(timer!.TIME_ELAPSED_EXT)
        }
        left -= guess
        pieces.push({ kind, guess, query, learn })
      }
    })
    return pieces
  }

  private async settleTo(waiting: number): Promise<void> {
    const gl = this.gl
    while (this.tickets.length > waiting) {
      const t = this.tickets[0]
      // Asleep for most of what it should take (a guess is only a guess), then asking.
      const early = t.start + sum(t.pieces.map((p) => p.guess)) * 0.7 - performance.now()
      if (early > 1.5 && t.sure) await pause(early)
      const last = t.pieces[t.pieces.length - 1].query
      let signalled = 0
      for (let tries = 0; ; tries++) {
        // The answer only changes between tasks: ask, let go, ask again.
        await (tries < 40 ? hop() : pause(1))
        this.alive()
        if (gl.getSyncParameter(t.sync, gl.SYNC_STATUS) !== gl.SIGNALED) continue
        // The timers' answers come with the fence or just after it.
        if (!last || gl.getQueryParameter(last, gl.QUERY_RESULT_AVAILABLE) || ++signalled > 50) break
      }
      this.tickets.shift()
      this.collect(t)
    }
  }

  private collect(t: Ticket): void {
    const gl = this.gl
    gl.deleteSync(t.sync)
    const wall = performance.now() - t.start
    // A clock change on the card (power saving) makes its timers worthless for once.
    const broken = !this.timer || !!gl.getParameter(this.timer.GPU_DISJOINT_EXT)
    const guessed = sum(t.pieces.map((p) => p.guess))
    const times = t.pieces.map((p) => {
      let ms = -1
      if (p.query) {
        if (!broken && gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) ms = (gl.getQueryParameter(p.query, gl.QUERY_RESULT) as number) / 1e6
        gl.deleteQuery(p.query)
      }
      return ms >= 0 ? ms : guessed > 0 ? (wall * p.guess) / guessed : wall / t.pieces.length
    })
    this.finished(t.pieces, times, t.start)
  }

  private finished(pieces: Piece[], times: number[], start: number): void {
    pieces.forEach((p, i) => p.learn?.(times[i]))
    const ms = sum(times)
    // Between handing over and hearing back the card was free for others too, apart from the work itself: that counts.
    const free = Math.max(0, performance.now() - start - ms)
    this.restUntil = performance.now() + Math.max(0, restAfter(ms) - free)
    log?.push({ at: start, wait: performance.now() - start, ms, longest: Math.max(...times), kinds: [...new Set(pieces.map((p) => p.kind))].join('+') })
  }
}

const gates = new WeakMap<WebGLRenderer, GpuGate>()

/** The renderer's one gate: everything long goes through it, so two jobs never add up to one long slice. */
export function gpuGate(r: WebGLRenderer): GpuGate {
  let g = gates.get(r)
  if (!g) gates.set(r, (g = new GpuGate(r)))
  return g
}

/**
 * For loops of many small draws that can't be spread over tasks (a simulation
 * stepped to a frame, a bake's gather): call `after` behind each step, and
 * about once a slice it waits for the card and gives it a rest.
 */
export class Pacer {
  private steps = 0
  private every = 1
  private start = performance.now()

  constructor(private r: WebGLRenderer) {}

  after(): void {
    if (++this.steps < this.every) return
    gpuGate(this.r).waitNow()
    const ms = Math.max(0.05, performance.now() - this.start)
    // At most twice as many next time, and straight down when these took too long.
    this.every = Math.max(1, Math.min(this.every * 2, Math.floor((this.every * limits().gpuSliceMs) / ms)))
    this.steps = 0
    const until = performance.now() + restAfter(ms)
    while (performance.now() < until);
    this.start = performance.now()
  }
}

/** Reads a half-float target without holding up the page. */
export async function readHalfSoon(r: WebGLRenderer, target: WebGLRenderTarget): Promise<Uint16Array> {
  const gl = r.getContext() as WebGL2RenderingContext
  const w = target.width, h = target.height, reset = resets
  const out = new Uint16Array(w * h * 4)
  const buffer = gl.createBuffer()
  const before = r.getRenderTarget(), face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel()
  r.setRenderTarget(target)
  // A smoothed (multisampled) target can't be read; three.js keeps the finished picture in this one.
  r.state.bindFramebuffer(gl.FRAMEBUFFER, (r.properties.get(target) as { __webglFramebuffer: WebGLFramebuffer }).__webglFramebuffer)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer)
  gl.bufferData(gl.PIXEL_PACK_BUFFER, out.byteLength, gl.STREAM_READ)
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.HALF_FLOAT, 0)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
  r.setRenderTarget(before, face, level)
  await gpuGate(r).drain()
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
  gl.flush()
  for (let tries = 0; sync && reset === resets && !gl.isContextLost() && gl.getSyncParameter(sync, gl.SYNC_STATUS) !== gl.SIGNALED; tries++) await (tries < 40 ? hop() : pause(1))
  gpuGate(r).alive()
  if (reset !== resets) throw new ContextLostError()
  gl.deleteSync(sync)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer)
  gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out)
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
  gl.deleteBuffer(buffer)
  return out
}

// ── The card given back after a reset ──────────────────────────────────────

let resets = 0

/** How many times the graphics context has been lost: what was drawn before the last time is gone. */
export const resetCount = (): number => resets

export const countReset = (): void => {
  resets++
}
