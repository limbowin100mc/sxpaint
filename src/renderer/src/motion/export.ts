// Renders the animation to MP4, WebM or GIF.
// Video is recorded in real time through MediaRecorder (Chromium's own
// encoders); GIF is encoded frame by frame, so it is exact at any speed.

import { editor } from '../engine/editor'
import { baseName } from '../engine/io'
import { createCanvas, ctx2d } from '../engine/geom'
import type { FileFilter } from '@shared/ipc'
import { GifWriter, PaletteMapper, medianCut } from './gif'
import { renderFrame } from '../fx/compose'

export type AnimFormat = 'mp4' | 'webm' | 'gif'

export const FORMATS: { id: AnimFormat; label: string; note: string }[] = [
  { id: 'mp4', label: 'MP4 video', note: 'Plays everywhere: social posts, slides, phones.' },
  { id: 'webm', label: 'WebM video', note: 'Small files for the web.' },
  { id: 'gif', label: 'GIF', note: 'Loops anywhere, even in chats and READMEs. Up to 256 colors.' }
]

const MIMES: Record<'mp4' | 'webm', string[]> = {
  mp4: ['video/mp4;codecs=avc1.640033', 'video/mp4;codecs=avc1.42E01F', 'video/mp4;codecs=avc1', 'video/mp4'],
  webm: ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
}

export function videoMime(format: 'mp4' | 'webm'): string | null {
  if (typeof MediaRecorder === 'undefined') return null
  return MIMES[format].find((m) => MediaRecorder.isTypeSupported(m)) ?? null
}

export function formatSupported(format: AnimFormat): boolean {
  return format === 'gif' || videoMime(format) !== null
}

export interface ExportOptions {
  format: AnimFormat
  /** Output size relative to the canvas, 0.1 to 1. */
  scale: number
  /** Times the loop plays (video only). */
  repeat: number
  /** Fill for transparent areas; null keeps them clear (GIF only). */
  background: string | null
  onProgress?: (done: number) => void
  signal?: AbortSignal
}

export function outputSize(format: AnimFormat, scale: number): { w: number; h: number } {
  let w = Math.max(2, Math.round(editor.width * scale)), h = Math.max(2, Math.round(editor.height * scale))
  // H.264 and VP9 want even sizes.
  if (format !== 'gif') {
    w -= w % 2
    h -= h % 2
  }
  return { w, h }
}

/** Frame times for one pass of the timeline. */
export function frameTimes(fps: number): number[] {
  const { duration, loop } = editor.motion
  const n = Math.max(1, Math.round(duration * fps))
  // A loop's last frame would repeat its first, so it's left out.
  const count = loop ? n : n + 1
  return Array.from({ length: count }, (_, i) => Math.min(duration, i / fps))
}

function painter(w: number, h: number, background: string | null, readback: boolean) {
  const canvas = createCanvas(w, h)
  const ctx = ctx2d(canvas, readback)
  const sx = w / editor.width, sy = h / editor.height
  return {
    canvas,
    ctx,
    draw(t: number): void {
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      ctx.filter = 'none'
      ctx.clearRect(0, 0, w, h)
      if (background) {
        ctx.fillStyle = background
        ctx.fillRect(0, 0, w, h)
      }
      ctx.setTransform(sx, 0, 0, sy, 0, 0)
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      renderFrame(ctx, editor.layers, t, editor.motion, editor.width, editor.height)
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Lets the UI breathe between frames. A MessageChannel hop is not throttled
 * in background windows the way setTimeout is (one per second), so exports
 * driven by an AI from behind another window stay fast.
 */
export function yieldNow(): Promise<void> {
  return new Promise((resolve) => {
    const ch = new MessageChannel()
    ch.port1.onmessage = () => {
      ch.port1.close()
      resolve()
    }
    ch.port2.postMessage(0)
  })
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
}

async function exportVideo(o: ExportOptions): Promise<Uint8Array> {
  const format = o.format as 'mp4' | 'webm'
  const mime = videoMime(format)
  if (!mime) throw new Error(`This system can't record ${format.toUpperCase()} video. Try ${format === 'mp4' ? 'WebM' : 'MP4'} or GIF.`)
  const fps = editor.motion.fps
  const { w, h } = outputSize(format, o.scale)
  const p = painter(w, h, o.background ?? '#ffffff', false)
  const times = frameTimes(fps)
  const total = times.length * Math.max(1, o.repeat)
  p.draw(times[0])
  const stream = p.canvas.captureStream(0)
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack
  const rec = new MediaRecorder(stream, {
    mimeType: mime,
    videoBitsPerSecond: Math.round(Math.min(40e6, Math.max(4e6, w * h * fps * 0.2)))
  })
  const chunks: Blob[] = []
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data)
  }
  const stopped = new Promise<void>((resolve) => (rec.onstop = () => resolve()))
  rec.start(250)
  const start = performance.now()
  try {
    for (let i = 0; i < total; i++) {
      aborted(o.signal)
      p.draw(times[i % times.length])
      track.requestFrame()
      o.onProgress?.((i + 1) / total)
      // Frames are stamped as they arrive, so pace them in real time.
      const wait = start + ((i + 1) * 1000) / fps - performance.now()
      if (wait > 0) await sleep(wait)
    }
  } finally {
    if (rec.state !== 'inactive') rec.stop()
    await stopped
    track.stop()
  }
  aborted(o.signal)
  const blob = new Blob(chunks, { type: mime.split(';')[0] })
  return new Uint8Array(await blob.arrayBuffer())
}

async function exportGif(o: ExportOptions): Promise<Uint8Array> {
  // GIF timing is in hundredths of a second; above 50 fps players slow it down.
  const fps = editor.motion.fps > 50 ? editor.motion.fps / 2 : editor.motion.fps
  const { w, h } = outputSize('gif', o.scale)
  const p = painter(w, h, o.background, true)
  const times = frameTimes(fps)

  // One palette for the whole animation, from samples of up to 12 frames.
  const sampleFrames = times.filter((_, i) => i % Math.max(1, Math.ceil(times.length / 12)) === 0)
  const budget = 160_000
  const stride = Math.max(1, Math.floor((w * h * sampleFrames.length) / budget))
  const samples: number[] = []
  let transparent = false
  for (const t of sampleFrames) {
    aborted(o.signal)
    p.draw(t)
    const d = p.ctx.getImageData(0, 0, w, h).data
    for (let i = (samples.length * 7) % stride; i < w * h; i += stride) {
      const a = d[i * 4 + 3]
      if (a < 128) {
        transparent = true
        continue
      }
      samples.push((d[i * 4] << 16) | (d[i * 4 + 1] << 8) | d[i * 4 + 2])
    }
    await yieldNow()
  }
  const clear = o.background === null && transparent ? 255 : null
  const palette = medianCut(Uint32Array.from(samples.length ? samples : [0xffffff]), clear !== null ? 255 : 256)
  const mapper = new PaletteMapper(palette, clear)
  const gif = new GifWriter(w, h, palette)
  for (let i = 0; i < times.length; i++) {
    aborted(o.signal)
    p.draw(times[i])
    const img = p.ctx.getImageData(0, 0, w, h)
    const delay = Math.round(((i + 1) * 100) / fps) - Math.round((i * 100) / fps)
    gif.frame(mapper.map(img.data, w, true), delay, clear)
    o.onProgress?.((i + 1) / times.length)
    await yieldNow()
  }
  return gif.finish()
}

export function exportAnimation(o: ExportOptions): Promise<Uint8Array> {
  editor.commitPending()
  return o.format === 'gif' ? exportGif(o) : exportVideo(o)
}

export const FILE_FILTERS: Record<AnimFormat, FileFilter> = {
  mp4: { name: 'MP4 video', extensions: ['mp4'] },
  webm: { name: 'WebM video', extensions: ['webm'] },
  gif: { name: 'Animated GIF', extensions: ['gif'] }
}

/** Asks where to save; null if cancelled. */
export async function pickExportPath(format: AnimFormat): Promise<string | null> {
  const stem = editor.name.replace(/\.[^.]+$/, '') || 'Untitled'
  return (await window.sxpaint?.saveDialog(`${stem}.${format}`, [FILE_FILTERS[format]])) ?? null
}

export async function writeExport(path: string, bytes: Uint8Array): Promise<string> {
  const api = window.sxpaint
  if (!api) throw new Error('Saving needs the sxpaint desktop app.')
  await api.writeFile(path, bytes)
  return baseName(path)
}
