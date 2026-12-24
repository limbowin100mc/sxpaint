// Renders the animation to MP4, WebM or GIF.
// Every frame is drawn for its own time and encoded with it, so the file is
// the same however busy the computer is (encode.ts, container.ts, gif.ts).

import { editor } from '../engine/editor'
import { baseName } from '../engine/io'
import { createCanvas, ctx2d } from '../engine/geom'
import type { FileFilter } from '@shared/ipc'
import { GifWriter, PaletteMapper, medianCut } from './gif'
import { renderFrame } from '../fx/compose'
import { yieldNow } from './yield'
import { canEncode, encodePictures, encodeSound, writeVideo } from './encode'
import { drawProgram, exportLength, exportMix, prepareFrame, sequenceOn, withPlayers } from './sequence-play'
import { hasPicture } from './sequence'

export type AnimFormat = 'mp4' | 'webm' | 'gif'

export const FORMATS: { id: AnimFormat; label: string; note: string }[] = [
  { id: 'mp4', label: 'MP4 video', note: 'Plays everywhere: social posts, slides, phones.' },
  { id: 'webm', label: 'WebM video', note: 'Small files for the web.' },
  { id: 'gif', label: 'GIF', note: 'Loops anywhere, even in chats and READMEs. Up to 256 colors.' }
]

/** Whether the last video export carried sound. */
export let lastExportHadSound = false

export { yieldNow }

export const formatSupported = (format: AnimFormat): boolean => format === 'gif' || canEncode()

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

/** Frame times for one pass of the timeline (or of the sequence, when it has clips). */
export function frameTimes(fps: number): number[] {
  if (sequenceOn()) {
    // A sequence plays once: every frame from its start up to (not on) its end.
    const len = exportLength()
    const n = Math.max(1, Math.round(len * fps))
    return Array.from({ length: n }, (_, i) => Math.min(len, i / fps))
  }
  const { duration, loop } = editor.motion
  const n = Math.max(1, Math.round(duration * fps))
  // A loop's last frame would repeat its first, so it's left out.
  const count = loop ? n : n + 1
  return Array.from({ length: count }, (_, i) => Math.min(duration, i / fps))
}

function painter(w: number, h: number, background: string | null, readback: boolean) {
  const program = hasPicture(editor.motion.sequence)
  const canvas = createCanvas(w, h)
  const ctx = ctx2d(canvas, readback)
  // What is exported is the animation as it was when the export began.
  const { layers, motion, width, height } = editor
  const sx = w / width, sy = h / height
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
      if (program) drawProgram(ctx, t, width, height, true)
      else renderFrame(ctx, layers, t, motion, width, height)
    }
  }
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
}

async function exportVideo(o: ExportOptions): Promise<Uint8Array> {
  const format = o.format as 'mp4' | 'webm'
  const { fps } = editor.motion
  const { w, h } = outputSize(format, o.scale)
  const p = painter(w, h, o.background ?? '#ffffff', false)
  const times = frameTimes(fps), passes = Math.max(1, o.repeat), program = sequenceOn()
  // The sound first: if it can't be read, that is said now and not left out of the file.
  const mix = await exportMix(exportLength())
  const sound = mix && (await encodeSound(mix, format, passes, times.length / fps))
  const pictures = await encodePictures({
    format, canvas: p.canvas, fps, count: times.length * passes,
    async draw(i) {
      aborted(o.signal)
      const t = times[i % times.length]
      if (program) await prepareFrame(t)
      p.draw(t)
      await yieldNow()
    },
    onFrame: o.onProgress
  })
  aborted(o.signal)
  lastExportHadSound = !!sound
  return writeVideo(format, pictures, sound)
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
    if (sequenceOn()) await prepareFrame(t)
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
    if (sequenceOn()) await prepareFrame(times[i])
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
  return withPlayers(() => (o.format === 'gif' ? exportGif(o) : exportVideo(o)))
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
