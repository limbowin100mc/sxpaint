// The sequence at run time: importing media, drawing the program (what the
// sequence shows at a moment) on the stage and into exports, keeping video
// elements in step with the playhead, and the clips' sound, played with the
// timeline and mixed down for video exports. The model is in sequence.ts.

import { yieldNow } from './yield'
import { create } from 'zustand'
import { editor } from '../engine/editor'
import { createCanvas, ctx2d } from '../engine/geom'
import { decodeImage } from '../engine/io'
import { composeLayers, renderFrame } from '../fx/compose'
import { addSound, assetBytes, audioContext, decodeSound } from './audio'
import { mixDown, peaksOf } from './beats'
import * as M from './motion'
import {
  docTime, framePlan, gainAt, hasPicture, isFill, mixPlan, sequenceEnd, sourceAt, type DrawItem, type MixSource, type SeqClip, type SeqMedia, type Sequence
} from './sequence'

// ── View state ────────────────────────────────────────────────────────────

export interface SeqUi {
  /** The timeline shows the sequence (and the stage its program) instead of keyframe rows. */
  view: boolean
  selected: string[]
}

export const useSeqUi = create<SeqUi>(() => ({ view: false, selected: [] }))

export const sequence = (): Sequence | undefined => editor.motion.sequence

/** The sequence has clips, so exports render it. */
export const sequenceOn = (): boolean => !!sequence()?.clips.length

/** How long an export runs: the sequence when it has pictures, else the animation (or the sound, if longer). */
export function exportLength(): number {
  const s = sequence()
  if (!s?.clips.length) return editor.motion.duration
  return hasPicture(s) ? sequenceEnd(s) : Math.max(editor.motion.duration, sequenceEnd(s))
}

/** The stage shows the program: the timeline is open on the sequence view and there are pictures. */
const showing = (): boolean => M.useMotion.getState().open && useSeqUi.getState().view && hasPicture(sequence())

// ── Media ─────────────────────────────────────────────────────────────────

const VIDEO: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', ogv: 'video/ogg' }
const IMAGE: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif' }
const SOUND: Record<string, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac' }

export const MEDIA_EXTENSIONS = [...Object.keys(VIDEO), ...Object.keys(IMAGE), ...Object.keys(SOUND)]

export class MediaError extends Error {}
const bad = (msg: string): never => {
  throw new MediaError(msg)
}

export function mediaKind(name: string): { kind: SeqMedia['kind']; mime: string } | null {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (VIDEO[ext]) return { kind: 'video', mime: VIDEO[ext] }
  if (IMAGE[ext]) return { kind: 'image', mime: IMAGE[ext] }
  if (SOUND[ext]) return { kind: 'audio', mime: SOUND[ext] }
  return null
}

const urls = new Map<string, string>()
function urlOf(id: string): string | null {
  const hit = urls.get(id)
  if (hit) return hit
  const a = assetBytes(id)
  if (!a) return null
  const url = URL.createObjectURL(new Blob([a.bytes as BlobPart], { type: a.mime }))
  urls.set(id, url)
  return url
}

const wait = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new MediaError(what)), ms))])

/** Loads a video element far enough to know its size and length. */
async function probeVideo(url: string, name: string): Promise<{ length: number; width: number; height: number }> {
  const el = document.createElement('video')
  el.muted = true
  el.preload = 'auto'
  try {
    await wait(
      new Promise<void>((res, rej) => {
        el.onloadedmetadata = () => res()
        el.onerror = () => rej(new MediaError(`${name} could not be read as a video (${el.error?.message || 'unsupported format'}). MP4 (H.264), WebM (VP8, VP9, AV1) and MOV holding H.264 work.`))
        el.src = url
      }),
      15000,
      `${name} took too long to open as a video.`
    )
    let length = el.duration
    // Recorded WebM files often leave the length out; seeking far ahead makes the player find it.
    if (!Number.isFinite(length)) {
      await wait(
        new Promise<void>((res) => {
          el.ondurationchange = () => Number.isFinite(el.duration) && res()
          el.currentTime = 1e7
        }),
        8000,
        `${name}: its length could not be found.`
      )
      length = el.duration
    }
    if (!(length > 0)) bad(`${name} has no frames.`)
    return { length, width: el.videoWidth, height: el.videoHeight }
  } finally {
    el.removeAttribute('src')
    el.load()
  }
}

/** Peaks of a decoded sound, for the waveform: at most 4000 slices. */
function peaksFor(buf: AudioBuffer): { peaks: number[]; peakRate: number } {
  const perSecond = Math.max(1, Math.min(50, Math.floor(4000 / Math.max(1, buf.duration))))
  const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i))
  return { peaks: peaksOf(mixDown(chans), buf.sampleRate, perSecond), peakRate: perSecond }
}

/** Reads a file into the asset store and works out what it is. */
export async function importMedia(path: string): Promise<SeqMedia> {
  const api = window.sxpaint
  if (!api) bad('Reading files needs the sxpaint desktop app.')
  const k = mediaKind(path)
  if (!k) bad(`${path.split(/[\\/]/).pop()} isn't a video, picture or sound. Videos: ${Object.keys(VIDEO).join(', ')}; pictures: ${Object.keys(IMAGE).join(', ')}; sounds: ${Object.keys(SOUND).join(', ')}.`)
  const file = await api!.readFile(path)
  if (!file) bad(`Couldn't read ${path}. Check that the file exists.`)
  if (file!.data.byteLength > 1024 * 1024 * 1024) bad(`${file!.name} is over 1 GB.`)
  return mediaFromBytes(file!.data, file!.name, k!)
}

export async function mediaFromBytes(bytes: Uint8Array, name: string, k: { kind: SeqMedia['kind']; mime: string }): Promise<SeqMedia> {
  const id = addSound(bytes, k.mime, k.kind === 'video' ? 'vid' : k.kind === 'image' ? 'img' : 'snd')
  const base: SeqMedia = { id, kind: k.kind, name: name.slice(0, 120), mime: k.mime, length: 0, width: 0, height: 0, hasAudio: false }
  if (k.kind === 'image') {
    const c = await decodeImage(bytes, k.mime).catch(() => bad(`${name} could not be read as a picture.`))
    images.set(id, c)
    return { ...base, width: c.width, height: c.height }
  }
  if (k.kind === 'video') {
    const info = await probeVideo(urlOf(id)!, name)
    const m: SeqMedia = { ...base, ...info }
    // The video's sound, when it has one.
    const buf = await decodeSound(id).catch(() => null)
    if (buf && buf.length > 0) Object.assign(m, { hasAudio: true }, peaksFor(buf))
    return m
  }
  const buf = await decodeSound(id).catch((e: Error) => bad(`${name}: ${e.message}`))
  return { ...base, length: buf.duration, hasAudio: true, ...peaksFor(buf) }
}

// ── Pictures and video elements ───────────────────────────────────────────

const images = new Map<string, HTMLCanvasElement>()
const decodingImages = new Set<string>()

function imageOf(id: string): HTMLCanvasElement | null {
  const hit = images.get(id)
  if (hit) return hit
  const a = assetBytes(id)
  if (a && !decodingImages.has(id)) {
    decodingImages.add(id)
    void decodeImage(a.bytes, a.mime)
      .then((c) => {
        images.set(id, c)
        redraw()
      })
      .catch(() => undefined)
      .finally(() => decodingImages.delete(id))
  }
  return null
}

interface Player {
  el: HTMLVideoElement
  media: string
  ready: Promise<void>
  /** Loaded, with a known length (so it can seek). */
  ok: boolean
  /** Source time of the frame the player shows now (it trails currentTime while playing). */
  shown: number
  /** Shortest time between two frames seen while exporting. */
  gap: number
}

/** One video element per clip that is on screen (or about to be). */
const players = new Map<string, Player>()

function playerFor(c: SeqClip): Player | null {
  if (!c.media) return null
  const have = players.get(c.id)
  if (have && have.media === c.media) return have
  have?.el.removeAttribute('src')
  const url = urlOf(c.media)
  if (!url) return null
  const el = document.createElement('video')
  el.muted = true
  el.preload = 'auto'
  el.playsInline = true
  const p: Player = { el, media: c.media, ready: Promise.resolve(), ok: false, shown: 0, gap: Infinity }
  p.ready = new Promise<void>((res) => {
    const done = (): void => {
      p.ok = true
      res()
      redraw()
    }
    el.addEventListener('error', done, { once: true })
    el.addEventListener(
      'loadeddata',
      () => {
        if (Number.isFinite(el.duration)) return done()
        // Recorded WebM files leave their length out, and can't seek until the player has found it.
        const found = (): void => {
          if (!Number.isFinite(el.duration)) return
          el.removeEventListener('durationchange', found)
          el.addEventListener('seeked', done, { once: true })
          el.currentTime = 0
        }
        el.addEventListener('durationchange', found)
        el.currentTime = 1e7
        setTimeout(done, 5000)
      },
      { once: true }
    )
  })
  el.addEventListener('seeked', () => {
    p.shown = el.currentTime
    redraw()
  })
  const onFrame = (_now: number, meta: VideoFrameCallbackMetadata): void => {
    p.shown = meta.mediaTime
    el.requestVideoFrameCallback(onFrame)
  }
  el.requestVideoFrameCallback(onFrame)
  el.src = url
  players.set(c.id, p)
  return p
}

/** Lets go of players whose clips are gone or far from now. */
function prunePlayers(keep: Set<string>): void {
  for (const [id, p] of players) {
    if (keep.has(id)) continue
    if (!p.el.paused) p.el.pause()
    if (players.size > 6) {
      p.el.removeAttribute('src')
      p.el.load()
      players.delete(id)
    }
  }
}

/** Exports under way. They own the players: the stage leaves them where the export puts them. */
let held = 0

/** Runs an export's work with the videos to itself. */
export async function withPlayers<T>(work: () => Promise<T>): Promise<T> {
  held++
  try {
    return await work()
  } finally {
    held--
    redraw()
  }
}

function redraw(): void {
  if (!held && showing()) editor.invalidate()
}

/** The time of the picture a video would draw now; null while it has none. */
function pictureTime(el: HTMLVideoElement): number | null {
  try {
    const f = new VideoFrame(el), t = f.timestamp / 1e6
    f.close()
    return t
  } catch {
    return null
  }
}

/**
 * Waits for the picture of a finished seek. On a busy computer a video can say
 * it is done while it still has no picture, or the one from before.
 */
async function pictureAt(p: Player, to: number, before: number | null, name: string): Promise<void> {
  const from = performance.now()
  for (;;) {
    const at = pictureTime(p.el), waited = performance.now() - from
    if (at !== null) {
      const fresh = at <= to + 1e-3 && (at !== before || to - at < p.gap - 1e-3)
      // The same picture can be right for longer (a still in a screen recording), so that is believed in the end.
      if (fresh || waited > 250) {
        if (before !== null && at !== before) p.gap = Math.min(p.gap, Math.abs(at - before))
        return
      }
    } else if (waited > 30000) bad(`${name}: the frame at ${to.toFixed(2)} s could not be read.`)
    // Not a timer: those run once a second while the window is hidden.
    await yieldNow()
  }
}

async function seekTo(p: Player, t: number, name: string): Promise<void> {
  const el = p.el
  await p.ready
  const to = Number.isFinite(el.duration) ? Math.min(t, el.duration) : t
  if (el.error) bad(`${name} could not be read as a video (${el.error.message || 'unsupported format'}).`)
  if (Math.abs(el.currentTime - to) < 1e-3 && !el.seeking && el.readyState >= 2) return pictureAt(p, to, null, name)
  const before = pictureTime(el)
  let done = (): void => undefined
  try {
    await wait(
      new Promise<void>((res) => {
        // A seek that was under way ends first; only the one to this frame counts.
        done = (): void => {
          if (!el.seeking && Math.abs(el.currentTime - to) < 1e-3) res()
        }
        el.addEventListener('seeked', done)
        el.currentTime = to
      }),
      30000,
      `${name}: the frame at ${t.toFixed(2)} s could not be read.`
    )
  } finally {
    el.removeEventListener('seeked', done)
  }
  await pictureAt(p, to, before, name)
}

/** Video items at t, and whether each holds a frame (its clip is past its source, or in a transition before it starts). */
function videoItems(s: Sequence, t: number): { item: DrawItem; hold: boolean }[] {
  const out: { item: DrawItem; hold: boolean }[] = []
  for (const f of framePlan(s, t)) {
    for (const i of f.items) {
      if (isFill(i) || i.clip.kind !== 'video') continue
      out.push({ item: i, hold: Math.abs(sourceAt(i.clip, t) - i.src) > 2e-3 })
    }
  }
  return out
}

/** Clips that start within `ahead` seconds, so their players can be ready at their first frame. */
function upcoming(s: Sequence, t: number, ahead: number): SeqClip[] {
  return s.clips.filter((c) => c.kind === 'video' && c.start > t && c.start - t < ahead)
}

/** The preview: players follow the playhead (playing along while the timeline plays, seeking while it is scrubbed). */
function syncPreview(s: Sequence, t: number, playing: boolean): void {
  const keep = new Set<string>()
  for (const { item, hold } of videoItems(s, t)) {
    const p = playerFor(item.clip)
    if (!p) continue
    keep.add(item.clip.id)
    if (!p.ok) continue
    const el = p.el
    if (playing && !hold) {
      if (el.playbackRate !== item.clip.speed) el.playbackRate = item.clip.speed
      if (el.paused) {
        el.currentTime = item.src
        void el.play().catch(() => undefined)
      } else if (Math.abs(el.currentTime - item.src) > 0.2) el.currentTime = item.src
    } else {
      if (!el.paused) el.pause()
      if (!el.seeking && Math.abs(el.currentTime - item.src) > 1 / 240) el.currentTime = item.src
    }
  }
  for (const c of upcoming(s, t, playing ? 1.5 : 0.5)) {
    const p = playerFor(c)
    if (!p) continue
    keep.add(c.id)
    if (!p.ok) continue
    if (!p.el.paused) p.el.pause()
    if (!p.el.seeking && Math.abs(p.el.currentTime - c.in) > 1e-3) p.el.currentTime = c.in
  }
  prunePlayers(keep)
}

/** A frame is looked for this far into its time: files round their times, some of them up. */
const INTO = 0.002

/** Gets every video on screen at t to its right frame, however long that takes, before it is drawn. */
export async function prepareFrame(t: number): Promise<void> {
  const s = sequence()
  if (!s || !hasPicture(s)) return
  const keep = new Set<string>()
  const jobs: Promise<void>[] = []
  for (const { item } of videoItems(s, t)) {
    const p = playerFor(item.clip)
    if (!p) continue
    keep.add(item.clip.id)
    if (!p.el.paused) p.el.pause()
    jobs.push(seekTo(p, item.src + INTO, s.media[item.clip.media!]?.name ?? 'A video'))
  }
  prunePlayers(keep)
  await Promise.all(jobs)
}

/** Stops the players the preview left running. */
export function stopPlayers(): void {
  for (const p of players.values()) if (!p.el.paused) p.el.pause()
}

// ── Drawing the program ───────────────────────────────────────────────────

const scratch: { track?: HTMLCanvasElement; docs: HTMLCanvasElement[] } = { docs: [] }

function sized(c: HTMLCanvasElement | undefined, w: number, h: number): HTMLCanvasElement {
  const out = c ?? createCanvas(w, h)
  if (out.width !== w || out.height !== h) {
    out.width = w
    out.height = h
  }
  return out
}

function drawFit(ctx: CanvasRenderingContext2D, src: CanvasImageSource, sw: number, sh: number, W: number, H: number): void {
  if (sw <= 0 || sh <= 0) return
  const k = Math.min(W / sw, H / sh)
  const dw = sw * k, dh = sh * k
  ctx.drawImage(src, (W - dw) / 2, (H - dh) / 2, dw, dh)
}

/**
 * Draws what the sequence shows at t over a W×H document-sized area: black
 * where nothing is, each video track over the ones below. `final` renders
 * document clips at full quality (exports).
 */
export function drawProgram(ctx: CanvasRenderingContext2D, t: number, W: number, H: number, final = false): void {
  const s = sequence()
  ctx.save()
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, W, H)
  if (!s) {
    ctx.restore()
    return
  }
  const track = (scratch.track = sized(scratch.track, W, H))
  const tc = ctx2d(track)
  for (const f of framePlan(s, t)) {
    tc.setTransform(1, 0, 0, 1, 0, 0)
    tc.globalAlpha = 1
    tc.globalCompositeOperation = 'source-over'
    tc.clearRect(0, 0, W, H)
    let docIndex = 0
    for (const item of f.items) {
      tc.save()
      tc.globalAlpha = item.alpha
      if (isFill(item)) {
        tc.fillStyle = item.fill
        tc.fillRect(0, 0, W, H)
        tc.restore()
        continue
      }
      tc.globalCompositeOperation = item.add ? 'lighter' : 'source-over'
      if (item.rect) {
        const [x0, y0, x1, y1] = item.rect
        tc.beginPath()
        tc.rect(x0 * W, y0 * H, (x1 - x0) * W, (y1 - y0) * H)
        tc.clip()
      }
      const c = item.clip
      if (c.kind === 'doc') {
        const d = (scratch.docs[docIndex] = sized(scratch.docs[docIndex], W, H))
        docIndex++
        const dc = ctx2d(d)
        dc.setTransform(1, 0, 0, 1, 0, 0)
        dc.globalAlpha = 1
        dc.globalCompositeOperation = 'source-over'
        // A document with see-through parts shows on white, as its exports do.
        dc.fillStyle = '#ffffff'
        dc.fillRect(0, 0, W, H)
        const at = docTime(item.src, editor.motion.duration, editor.motion.loop)
        if (final) renderFrame(dc, editor.layers, at, editor.motion, W, H)
        else composeLayers(dc, editor.layers, W, H, { t: at, doc: editor.motion })
        tc.drawImage(d, 0, 0, W, H)
      } else if (c.kind === 'image' && c.media) {
        const img = imageOf(c.media)
        if (img) drawFit(tc, img, img.width, img.height, W, H)
      } else if (c.kind === 'video') {
        const p = playerFor(c)
        if (p?.ok && p.el.readyState >= 2) drawFit(tc, p.el, p.el.videoWidth, p.el.videoHeight, W, H)
      }
      tc.restore()
    }
    ctx.drawImage(track, 0, 0, W, H)
  }
  ctx.restore()
}

/** The program at time t as a canvas (exact frames), for tests and the read tool. */
export function programFrame(t: number, w = editor.width, h = editor.height): Promise<HTMLCanvasElement> {
  return withPlayers(async () => {
    await prepareFrame(t)
    const c = createCanvas(w, h)
    const x = ctx2d(c, true)
    x.setTransform(w / editor.width, 0, 0, h / editor.height, 0, 0)
    drawProgram(x, t, editor.width, editor.height, true)
    return c
  })
}

// ── Sound ─────────────────────────────────────────────────────────────────

interface Live {
  nodes: AudioBufferSourceNode[]
  gains: GainNode[]
}

/** Schedules the mix from timeline time `from` at context time `c0`. */
function schedule(c: BaseAudioContext, dest: AudioNode, plan: MixSource[], buffers: (AudioBuffer | null)[], from: number, c0: number, live: Live): void {
  plan.forEach((m, i) => {
    const buf = buffers[i]
    if (!buf || m.until <= from) return
    const t0 = Math.max(m.at, from)
    const offset = m.offset + (t0 - m.at) * m.rate
    if (offset >= buf.duration) return
    const g = c.createGain()
    g.gain.setValueAtTime(gainAt(m, t0), c0 + (t0 - from))
    for (const [t, v] of m.gain) if (t > t0) g.gain.linearRampToValueAtTime(v, c0 + (t - from))
    g.connect(dest)
    const src = c.createBufferSource()
    src.buffer = buf
    src.playbackRate.value = m.rate
    src.connect(g)
    src.start(c0 + (t0 - from), Math.max(0, offset))
    src.stop(c0 + (m.until - from))
    live.nodes.push(src)
    live.gains.push(g)
  })
}

function release(live: Live): void {
  for (const s of live.nodes) {
    try {
      s.stop()
    } catch {
      // already stopped
    }
    s.disconnect()
  }
  for (const g of live.gains) g.disconnect()
  live.nodes = []
  live.gains = []
}

const playing: Live = { nodes: [], gains: [] }
let startToken = 0

async function startMix(): Promise<void> {
  const token = ++startToken
  release(playing)
  const s = sequence()
  const plan = s ? mixPlan(s) : []
  if (!plan.length) return
  const buffers = await Promise.all(plan.map((m) => decodeSound(m.media).catch(() => null)))
  if (token !== startToken || !M.useMotion.getState().playing) return
  const c = audioContext()
  if (c.state === 'suspended') await c.resume().catch(() => undefined)
  if (token !== startToken) return
  release(playing)
  const now = M.useMotion.getState().time
  schedule(c, c.destination, plan, buffers, now, c.currentTime + 0.03, playing)
}

function stopMix(): void {
  startToken++
  release(playing)
}

/**
 * The whole sound of an export, mixed offline (exactly): the clips and the
 * soundtrack. Null when there is nothing to hear; a sound that is there but
 * can't be read is an error, never silence.
 */
export async function exportMix(length: number): Promise<AudioBuffer | null> {
  const s = sequence()
  const plan = s ? mixPlan(s) : []
  const a = editor.motion.audio?.gain ? editor.motion.audio : undefined
  if (!plan.length && !a) return null
  const rate = 48000
  const off = new OfflineAudioContext(2, Math.max(1, Math.ceil(length * rate)), rate)
  const buffers = await Promise.all(plan.map((m) => decodeSound(m.media)))
  schedule(off, off.destination, plan, buffers, 0, 0, { nodes: [], gains: [] })
  if (a) {
    const g = off.createGain()
    g.gain.value = a.gain
    g.connect(off.destination)
    const src = off.createBufferSource()
    src.buffer = await decodeSound(a.asset)
    src.connect(g)
    if (a.offset >= 0) src.start(a.offset, 0)
    else src.start(0, -a.offset)
  }
  return off.startRendering()
}

// ── Start-up ──────────────────────────────────────────────────────────────

let started = false

/** Hooks the sequence into the stage and playback (once, at start-up). */
export function initSequence(): void {
  if (started) return
  started = true
  editor.frameOverride = (ctx, t) => {
    if (!showing()) return false
    const s = sequence()!
    const now = t ?? M.useMotion.getState().time
    if (!held) syncPreview(s, now, M.useMotion.getState().playing)
    drawProgram(ctx, now, editor.width, editor.height)
    return true
  }
  M.useMotion.subscribe((s, prev) => {
    if (s.playing && !prev.playing) void startMix()
    else if (!s.playing && prev.playing) {
      stopMix()
      if (showing()) syncPreview(sequence()!, s.time, false)
      else stopPlayers()
    } else if (s.playing && (s.time < prev.time - 1e-3 || s.time - prev.time > 0.35)) void startMix()
    if (s.open !== prev.open) editor.invalidate()
  })
  useSeqUi.subscribe((s, prev) => {
    if (s.view !== prev.view) {
      if (!s.view) stopPlayers()
      editor.invalidate()
    }
  })
  let last: Sequence | undefined
  editor.on('motion', () => {
    const s = sequence()
    if (s === last) return
    last = s
    const ids = new Set(s?.clips.map((c) => c.id) ?? [])
    const sel = useSeqUi.getState().selected.filter((id) => ids.has(id))
    if (sel.length !== useSeqUi.getState().selected.length) useSeqUi.setState({ selected: sel })
    if (M.useMotion.getState().playing) void startMix()
  })
  if (navigator.userAgent.includes('sxpaint-e2e')) Object.assign(window, { __sxpaintSeq: { useSeqUi, programFrame, exportMix, players, exportLength } })
}
