// Photo edit: finds every object in the picture (in a background process),
// keeps the results as named cut-outs, and turns them into selections,
// layers or PNG files.

import { create } from 'zustand'
import type { RawSegment, SegmentProgress } from '@shared/ipc'
import { editor } from '../engine/editor'
import { createCanvas, ctx2d } from '../engine/geom'
import { IMAGE_EXTENSIONS, baseName, openBytes } from '../engine/io'
import { Layer } from '../engine/layer'
import { Selection } from '../engine/selection'
import { ui } from '../state/store'
import { confirmDiscard } from '../app/session'

/** The models see the picture at up to this many pixels on its long side. */
const ANALYSIS_SIDE = 2048

export interface Segment {
  id: string
  label: string
  kind: 'object' | 'text'
  /** Bounding box in document pixels. */
  x: number
  y: number
  w: number
  h: number
  area: number
  /** Coverage as the alpha channel of a white image, at analysis resolution. */
  mask: HTMLCanvasElement
  /** Small preview of the cut-out. */
  thumb: string
  /** The mask as an image URL, for highlighting on the canvas. */
  maskUrl: string
}

export type PhotoStatus = 'idle' | 'working' | 'done' | 'error'

interface PhotoState {
  status: PhotoStatus
  progress: SegmentProgress | null
  segments: Segment[]
  error: string | null
  /** e.g. "59 segments in 41 s". */
  summary: string
  hover: string | null
  selected: string | null
  /** Labels of groups the user has folded. */
  folded: Record<string, boolean>
}

export const usePhoto = create<PhotoState>(() => ({
  status: 'idle',
  progress: null,
  segments: [],
  error: null,
  summary: '',
  hover: null,
  selected: null,
  folded: {}
}))

const set = usePhoto.setState
const get = usePhoto.getState

/** The picture as it was when it was analysed; cut-outs are taken from it. */
let source: HTMLCanvasElement | null = null
/** Layers that existed at analysis time, to notice when the document is replaced. */
let sourceLayers = new Set<string>()
let run = 0
let idSeq = 0

export function clearSegments(): void {
  run++
  if (get().status === 'working') window.sxpaint?.cancelSegment()
  source = null
  sourceLayers = new Set()
  set({ status: 'idle', progress: null, segments: [], error: null, summary: '', hover: null, selected: null })
}

/** Drops the results when the picture they describe is gone. */
export function installPhotoWatcher(): () => void {
  const offDoc = editor.on('doc', () => {
    if (!source) return
    const sameSize = editor.width === source.width && editor.height === source.height
    const sameDoc = editor.layers.some((l) => sourceLayers.has(l.id))
    if (!sameSize || !sameDoc) clearSegments()
  })
  const offProgress = window.sxpaint?.onSegmentProgress((progress) => {
    if (get().status === 'working') set({ progress })
  })
  return () => {
    offDoc()
    offProgress?.()
  }
}

function buildSegment(raw: RawSegment, scale: number, src: HTMLCanvasElement): Segment {
  const mask = createCanvas(raw.w, raw.h)
  const mc = ctx2d(mask)
  const img = mc.createImageData(raw.w, raw.h)
  for (let i = 0; i < raw.alpha.length; i++) {
    const o = i * 4
    img.data[o] = img.data[o + 1] = img.data[o + 2] = 255
    img.data[o + 3] = raw.alpha[i]
  }
  mc.putImageData(img, 0, 0)

  const x = Math.round(raw.x / scale), y = Math.round(raw.y / scale)
  const w = Math.max(1, Math.round(raw.w / scale)), h = Math.max(1, Math.round(raw.h / scale))

  // Thumbnail: the cut-out, fitted into a small square at 2× for sharp displays.
  const side = 80
  const k = Math.min(side / w, side / h, 4)
  const tw = Math.max(1, Math.round(w * k)), th = Math.max(1, Math.round(h * k))
  const t = createCanvas(tw, th)
  const tc = ctx2d(t)
  tc.imageSmoothingQuality = 'high'
  tc.drawImage(src, x, y, w, h, 0, 0, tw, th)
  tc.globalCompositeOperation = 'destination-in'
  tc.drawImage(mask, 0, 0, tw, th)

  return {
    id: `seg${++idSeq}`,
    label: raw.label,
    kind: raw.kind,
    x, y, w, h,
    area: raw.area / (scale * scale),
    mask,
    thumb: t.toDataURL('image/png'),
    maskUrl: mask.toDataURL('image/png')
  }
}

/** Finds the segments of the current picture. */
export async function analyzeDocument(): Promise<void> {
  const api = window.sxpaint
  if (!api) {
    ui().toast('Finding segments needs the desktop app.', 'error')
    return
  }
  editor.commitPending()
  const flat = editor.flattened()
  const scale = Math.min(1, ANALYSIS_SIDE / Math.max(flat.width, flat.height))
  const w = Math.max(1, Math.round(flat.width * scale)), h = Math.max(1, Math.round(flat.height * scale))
  let small = flat
  if (scale < 1) {
    small = createCanvas(w, h)
    const sc = ctx2d(small)
    sc.imageSmoothingQuality = 'high'
    sc.drawImage(flat, 0, 0, w, h)
  }
  const rgba = new Uint8Array(ctx2d(small, true).getImageData(0, 0, w, h).data.buffer)

  const mine = ++run
  source = flat
  sourceLayers = new Set(editor.layers.map((l) => l.id))
  set({ status: 'working', progress: { stage: 'load', progress: 0 }, segments: [], error: null, summary: '', hover: null, selected: null })
  // The list needs the room, so the colour picker folds away (one click reopens it).
  ui().set({ rightTab: 'segments', collapsed: { ...ui().collapsed, color: true } })

  try {
    const result = await api.segmentImage({ width: w, height: h, rgba })
    if (mine !== run) return
    const segments = result.segments.map((raw) => buildSegment(raw, scale, flat))
    const secs = Math.max(1, Math.round(result.ms / 1000))
    set({
      status: 'done',
      progress: null,
      segments,
      summary: `${segments.length} ${segments.length === 1 ? 'segment' : 'segments'} in ${secs} s`
    })
  } catch (err) {
    if (mine !== run) return
    const message = (err as Error).message ?? ''
    if (message.includes('cancelled')) {
      source = null
      set({ status: 'idle', progress: null })
      return
    }
    set({ status: 'error', progress: null, error: friendlyError(message) })
  }
}

function friendlyError(message: string): string {
  if (/fetch|network|ENOTFOUND|ECONN|getaddrinfo|Unauthorized|404/i.test(message)) {
    return "The segment models couldn't be downloaded. Check your internet connection and try again; this is only needed once."
  }
  // Electron prefixes errors that cross the process boundary.
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || 'Something went wrong while finding segments.'
}

export function cancelAnalysis(): void {
  if (get().status !== 'working') return
  window.sxpaint?.cancelSegment()
  run++
  source = null
  set({ status: 'idle', progress: null })
}

/** Opens an image as a new picture and finds its segments. */
export async function openPhotoBytes(bytes: Uint8Array, name: string, path: string | null): Promise<void> {
  if (!(await confirmDiscard())) return
  try {
    await openBytes(bytes, name, path)
  } catch (err) {
    ui().toast(`Couldn't open ${name}. ${(err as Error).message}`, 'error')
    return
  }
  editor.fitToWindow()
  await analyzeDocument()
}

export async function openPhotoWithDialog(): Promise<void> {
  const f = await window.sxpaint?.openFile([{ name: 'Photos', extensions: IMAGE_EXTENSIONS }])
  if (f) await openPhotoBytes(f.data, f.name, f.path)
}

export async function openPhotoPath(path: string): Promise<void> {
  const f = await window.sxpaint?.readFile(path)
  if (!f) {
    ui().toast(`Couldn't read ${baseName(path)}.`, 'error')
    return
  }
  await openPhotoBytes(f.data, f.name, f.path)
}

const byId = (id: string): Segment | undefined => get().segments.find((s) => s.id === id)

/** The segment's pixels on a transparent background, at document resolution. */
function cutout(seg: Segment): HTMLCanvasElement | null {
  if (!source) return null
  const c = createCanvas(seg.w, seg.h)
  const cx = ctx2d(c)
  cx.drawImage(source, seg.x, seg.y, seg.w, seg.h, 0, 0, seg.w, seg.h)
  cx.globalCompositeOperation = 'destination-in'
  cx.imageSmoothingQuality = 'high'
  cx.drawImage(seg.mask, 0, 0, seg.w, seg.h)
  return c
}

/** Selects the segment on the canvas, ready to move, copy or delete. */
export function selectSegment(id: string): void {
  const seg = byId(id)
  if (!seg) return
  editor.commitPending()
  const mask = createCanvas(editor.width, editor.height)
  const mc = ctx2d(mask)
  mc.imageSmoothingQuality = 'high'
  mc.drawImage(seg.mask, seg.x, seg.y, seg.w, seg.h)
  const sel = Selection.fromMask(mask)
  if (!sel) return
  if (editor.tool?.id !== 'select') editor.setTool('select')
  editor.setSelection(sel)
  set({ selected: id })
}

/** Copies the segment onto its own layer, above the active one. */
export function segmentToLayer(id: string): void {
  const seg = byId(id)
  const piece = seg && cutout(seg)
  if (!seg || !piece) return
  const layer = new Layer(editor.width, editor.height, seg.label)
  layer.ctx.drawImage(piece, seg.x, seg.y)
  editor.structural(`Segment to layer: ${seg.label}`, () => {
    const idx = editor.layers.indexOf(editor.activeLayer)
    editor.layers.splice(idx + 1, 0, layer)
    editor.activeId = layer.id
  })
  sourceLayers.add(layer.id)
  ui().toast(`"${seg.label}" is now its own layer.`)
}

async function pngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'))
  if (!blob) throw new Error('This segment could not be encoded as PNG.')
  return new Uint8Array(await blob.arrayBuffer())
}

function fileStem(label: string): string {
  const stem = label.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '')
  return stem.slice(0, 60) || 'segment'
}

export async function downloadSegment(id: string): Promise<void> {
  const seg = byId(id)
  const piece = seg && cutout(seg)
  if (!seg || !piece) return
  const path = await window.sxpaint?.saveDialog(`${fileStem(seg.label)}.png`, [{ name: 'PNG', extensions: ['png'] }])
  if (!path) return
  try {
    await window.sxpaint?.writeFile(path, await pngBytes(piece))
    ui().toast(`Saved ${baseName(path)}`)
  } catch (err) {
    ui().toast(`Couldn't save. ${(err as Error).message}`, 'error')
  }
}

/** Saves every segment as a transparent PNG into a folder the user picks. */
export async function downloadAllSegments(): Promise<void> {
  const { segments } = get()
  if (!segments.length) return
  const dir = await window.sxpaint?.pickFolder('Save all segments to a folder')
  if (!dir) return
  const sep = window.sxpaint?.platform === 'win32' ? '\\' : '/'
  const used = new Map<string, number>()
  let saved = 0
  try {
    for (const seg of segments) {
      const piece = cutout(seg)
      if (!piece) continue
      const stem = fileStem(seg.label)
      const n = (used.get(stem) ?? 0) + 1
      used.set(stem, n)
      await window.sxpaint?.writeFile(`${dir}${sep}${stem}${n > 1 ? ` ${n}` : ''}.png`, await pngBytes(piece))
      saved++
    }
    ui().toast(`Saved ${saved} segments to ${baseName(dir)}`)
  } catch (err) {
    ui().toast(`Saved ${saved} of ${segments.length}. ${(err as Error).message}`, 'error')
  }
}

export function renameSegment(id: string, label: string): void {
  const name = label.trim()
  if (!name) return
  set({ segments: get().segments.map((s) => (s.id === id ? { ...s, label: name } : s)) })
}

export function setHover(id: string | null): void {
  if (get().hover !== id) set({ hover: id })
}

export function toggleFold(label: string): void {
  const folded = get().folded
  set({ folded: { ...folded, [label]: !folded[label] } })
}

export interface SegmentGroup {
  label: string
  items: Segment[]
}

/** Segments that share a name are listed together, biggest group member first. */
export function groupSegments(segments: Segment[]): SegmentGroup[] {
  const groups = new Map<string, SegmentGroup>()
  for (const s of segments) {
    const key = `${s.kind}:${s.label.toLowerCase()}`
    const g = groups.get(key)
    if (g) g.items.push(s)
    else groups.set(key, { label: s.label, items: [s] })
  }
  return [...groups.values()]
}
