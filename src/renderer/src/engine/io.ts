// Opening, saving and exporting. The native .sxp format keeps layers and 3D
// scenes; everything else is a flat raster export.

import { editor } from './editor'
import { createCanvas, ctx2d } from './geom'
import {
  Layer, BLEND_IDS, cloneFx, cloneGenerator, type BlendMode, type LayerFx, type LayerGenerator, type MatteMode
} from './layer'
import { ui } from '../state/store'
import type { FileFilter } from '@shared/ipc'
import { readDocMotion, readLayerMotion } from '../motion/codec'
import { loadSounds, saveSounds } from '../motion/audio'
import { cloneDocMotion, cloneMotion, type DocMotion, type LayerMotion } from '../motion/model'

/** Live effects from a file, keeping only well-formed entries. */
function readFx(raw: unknown): LayerFx[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((f): f is LayerFx => !!f && typeof f.type === 'string' && typeof f.id === 'string' && !!f.params && typeof f.params === 'object')
    .map((f) => ({ id: f.id, type: f.type, on: f.on !== false, params: { ...f.params } }))
}

export type ExportFormat = 'png' | 'jpg' | 'webp' | 'bmp'

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp', 'svg', 'ico', 'avif']

export const OPEN_FILTERS: FileFilter[] = [
  { name: 'All supported', extensions: ['sxp', ...IMAGE_EXTENSIONS] },
  { name: 'sxpaint project', extensions: ['sxp'] },
  { name: 'Images', extensions: IMAGE_EXTENSIONS }
]

const SAVE_FILTERS: Record<ExportFormat | 'sxp', FileFilter> = {
  sxp: { name: 'sxpaint project (keeps layers)', extensions: ['sxp'] },
  png: { name: 'PNG', extensions: ['png'] },
  jpg: { name: 'JPEG', extensions: ['jpg', 'jpeg'] },
  webp: { name: 'WebP', extensions: ['webp'] },
  bmp: { name: 'Bitmap', extensions: ['bmp'] }
}

/** Hooks for the 3D module to (de)serialize scene layers in .sxp files. */
export const sceneCodec: {
  restore: ((layer: Layer, data: unknown) => void) | null
} = { restore: null }

interface SxpLayer {
  name: string
  kind: 'raster' | '3d'
  visible: boolean
  opacity: number
  blend: BlendMode
  locked: boolean
  paper?: boolean
  png: string
  scene?: unknown
  motion?: LayerMotion
  fx?: LayerFx[]
  clip?: boolean
  /** Track matte: the index of the matte layer in `layers`. */
  matte?: { index: number; mode: MatteMode }
  generator?: LayerGenerator
}

interface SxpFile {
  format: 'sxpaint'
  version: 1
  width: number
  height: number
  activeIndex: number
  layers: SxpLayer[]
  /** Timeline settings; present when any layer is animated. */
  motion?: DocMotion
  /** The soundtrack's bytes and the sequence's videos, pictures and sounds, by asset id. */
  sounds?: Record<string, { mime: string; data: string }>
}

function extOf(path: string): string {
  return path.split('.').pop()?.toLowerCase() ?? ''
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

async function canvasToBytes(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, type, quality))
  if (!blob) throw new Error(`This image could not be encoded as ${type}.`)
  return new Uint8Array(await blob.arrayBuffer())
}

/** 32-bit BMP with alpha (BITMAPV4HEADER), which Paint and browsers read. */
function encodeBmp(canvas: HTMLCanvasElement): Uint8Array {
  const w = canvas.width, h = canvas.height
  const px = ctx2d(canvas, true).getImageData(0, 0, w, h).data
  const headerSize = 14 + 108
  const size = headerSize + w * h * 4
  const buf = new ArrayBuffer(size)
  const v = new DataView(buf)
  v.setUint8(0, 0x42)
  v.setUint8(1, 0x4d)
  v.setUint32(2, size, true)
  v.setUint32(10, headerSize, true)
  v.setUint32(14, 108, true)
  v.setInt32(18, w, true)
  v.setInt32(22, -h, true) // top-down rows
  v.setUint16(26, 1, true)
  v.setUint16(28, 32, true)
  v.setUint32(30, 3, true) // BI_BITFIELDS
  v.setUint32(34, w * h * 4, true)
  v.setUint32(38, 2835, true)
  v.setUint32(42, 2835, true)
  v.setUint32(54, 0x00ff0000, true)
  v.setUint32(58, 0x0000ff00, true)
  v.setUint32(62, 0x000000ff, true)
  v.setUint32(66, 0xff000000, true)
  v.setUint32(70, 0x57696e20, true) // 'Win '
  const out = new Uint8Array(buf)
  let o = headerSize
  for (let i = 0; i < px.length; i += 4) {
    out[o++] = px[i + 2]
    out[o++] = px[i + 1]
    out[o++] = px[i]
    out[o++] = px[i + 3]
  }
  return out
}

/** Finishes 3D layers' pending renders, so a file never holds a preview. */
async function settle3d(): Promise<void> {
  const { threeApi } = await import('../three/api')
  await threeApi.settle()
}

/** Encodes the flattened image. JPEG and BMP get a white background where transparent. */
export async function exportImageBytes(format: ExportFormat, quality = 0.92): Promise<Uint8Array> {
  editor.commitPending()
  await settle3d()
  const opaque = format === 'jpg'
  const flat = editor.flattened(opaque ? { r: 255, g: 255, b: 255, a: 1 } : null)
  switch (format) {
    case 'png':
      return canvasToBytes(flat, 'image/png')
    case 'jpg':
      return canvasToBytes(flat, 'image/jpeg', quality)
    case 'webp':
      return canvasToBytes(flat, 'image/webp', quality)
    case 'bmp':
      return encodeBmp(flat)
  }
}

export async function encodeProject(): Promise<Uint8Array> {
  editor.commitPending()
  await settle3d()
  const layers: SxpLayer[] = []
  for (const l of editor.layers) {
    const png = await canvasToBytes(l.canvas, 'image/png')
    layers.push({
      name: l.name,
      kind: l.kind,
      visible: l.visible,
      opacity: l.opacity,
      blend: l.blend,
      locked: l.locked,
      paper: l.paper,
      png: bytesToBase64(png),
      scene: l.scene?.serialize(),
      motion: cloneMotion(l.motion) ?? undefined,
      ...(l.fx.length ? { fx: cloneFx(l.fx) } : {}),
      ...(l.clip ? { clip: true } : {}),
      ...(l.matte && editor.layers.some((m) => m.id === l.matte!.layer)
        ? { matte: { index: editor.layers.findIndex((m) => m.id === l.matte!.layer), mode: l.matte.mode } }
        : {}),
      ...(l.generator ? { generator: cloneGenerator(l.generator)! } : {})
    })
  }
  const animated = layers.some((l) => l.motion || l.generator) || !!editor.motion.camera || !!editor.motion.audio || !!editor.motion.actions?.length || !!editor.motion.sequence
  const sounds = animated ? saveSounds() : undefined
  const file: SxpFile = {
    format: 'sxpaint',
    version: 1,
    width: editor.width,
    height: editor.height,
    activeIndex: editor.layers.indexOf(editor.activeLayer),
    layers,
    motion: animated ? cloneDocMotion(editor.motion) : undefined,
    ...(sounds ? { sounds } : {})
  }
  return new TextEncoder().encode(JSON.stringify(file))
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(s)
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

export async function decodeImage(bytes: Uint8Array, mime?: string): Promise<HTMLCanvasElement> {
  const blob = new Blob([bytes as BlobPart], mime ? { type: mime } : undefined)
  let bitmap: ImageBitmap | HTMLImageElement
  try {
    bitmap = await createImageBitmap(blob)
  } catch {
    // SVG and a few formats only decode through <img>.
    const url = URL.createObjectURL(blob)
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      bitmap = img
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  const w = 'naturalWidth' in bitmap ? bitmap.naturalWidth || 800 : bitmap.width
  const h = 'naturalHeight' in bitmap ? bitmap.naturalHeight || 600 : bitmap.height
  const c = createCanvas(w, h)
  ctx2d(c).drawImage(bitmap, 0, 0, w, h)
  if ('close' in bitmap) bitmap.close()
  return c
}

async function decodeProject(bytes: Uint8Array): Promise<{ layers: Layer[]; active: number; motion: DocMotion | null }> {
  const file = JSON.parse(new TextDecoder().decode(bytes)) as SxpFile
  if (file.format !== 'sxpaint') throw new Error('This file is not an sxpaint project.')
  loadSounds(file.sounds)
  const layers: Layer[] = []
  for (const sl of file.layers) {
    const layer = new Layer(file.width, file.height, sl.name, sl.kind === '3d' ? '3d' : 'raster')
    const img = await decodeImage(base64ToBytes(sl.png), 'image/png')
    layer.ctx.drawImage(img, 0, 0)
    layer.visible = sl.visible
    layer.opacity = sl.opacity
    layer.blend = BLEND_IDS.includes(sl.blend) ? sl.blend : 'source-over'
    layer.locked = sl.locked
    layer.paper = !!sl.paper
    if (layer.kind === '3d') {
      if (sceneCodec.restore && sl.scene) sceneCodec.restore(layer, sl.scene)
      else layer.kind = 'raster'
    }
    layer.motion = readLayerMotion(sl.motion, layer.kind === '3d')
    layer.fx = readFx(sl.fx)
    layer.clip = sl.clip === true
    if (sl.generator && typeof sl.generator.type === 'string' && sl.generator.params && typeof sl.generator.params === 'object') {
      layer.generator = { type: sl.generator.type, params: { ...sl.generator.params } }
    }
    layers.push(layer)
  }
  if (layers.length === 0) throw new Error('This project has no layers.')
  // Mattes point at layers by index in the file.
  file.layers.forEach((sl, i) => {
    const m = sl.matte
    if (m && Number.isInteger(m.index) && layers[m.index] && m.index !== i) {
      layers[i].matte = { layer: layers[m.index].id, mode: (['alpha', 'alpha-inverted', 'luma', 'luma-inverted'] as MatteMode[]).includes(m.mode) ? m.mode : 'alpha' }
    }
  })
  return {
    layers,
    active: Math.max(0, Math.min(layers.length - 1, file.activeIndex)),
    motion: file.motion ? readDocMotion(file.motion) : null
  }
}

const MIME: Record<string, string> = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif' }

/** Opens bytes as a new document. */
export async function openBytes(bytes: Uint8Array, name: string, path: string | null): Promise<void> {
  const ext = extOf(name)
  if (ext === 'sxp') {
    const { layers, active, motion } = await decodeProject(bytes)
    editor.replaceDocument(layers, name, path)
    if (motion) {
      editor.motion = motion
      editor.emit('motion')
    }
    editor.setActiveLayer(layers[active].id)
  } else {
    const img = await decodeImage(bytes, MIME[ext])
    const layer = new Layer(img.width, img.height, 'Background')
    layer.ctx.drawImage(img, 0, 0)
    layer.paper = isFullyOpaque(img)
    editor.replaceDocument([layer], name, path)
  }
  if (path) void window.sxpaint?.addRecentFile(path)
}

export async function openPath(path: string): Promise<void> {
  const f = await window.sxpaint?.readFile(path)
  if (!f) throw new Error(`Couldn't read ${path}. Check that the file exists.`)
  await openBytes(f.data, f.name, f.path)
}

export async function openWithDialog(): Promise<void> {
  const f = await window.sxpaint?.openFile(OPEN_FILTERS)
  if (!f) return
  try {
    await openBytes(f.data, f.name, f.path)
  } catch (err) {
    ui().toast(`Couldn't open ${f.name}. ${(err as Error).message}`, 'error')
  }
}

/** Inserts an image file as floating content (Paint's "Paste from"). */
export async function importAsFloating(): Promise<void> {
  const f = await window.sxpaint?.openFile([{ name: 'Images', extensions: IMAGE_EXTENSIONS }])
  if (!f) return
  try {
    const img = await decodeImage(f.data, MIME[extOf(f.name)])
    editor.placeFloating(img, null, `Insert ${f.name}`)
  } catch (err) {
    ui().toast(`Couldn't insert ${f.name}. ${(err as Error).message}`, 'error')
  }
}

function isFullyOpaque(c: HTMLCanvasElement): boolean {
  const d = ctx2d(c, true).getImageData(0, 0, c.width, c.height).data
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return false
  return true
}

export function formatFromPath(path: string): ExportFormat | 'sxp' | null {
  const ext = extOf(path)
  if (ext === 'jpeg') return 'jpg'
  return (['sxp', 'png', 'jpg', 'webp', 'bmp'] as const).find((f) => f === ext) ?? null
}

/** Writes the document to `path`, choosing the encoder from the extension. */
export async function saveToPath(path: string, quality = 0.92): Promise<void> {
  const format = formatFromPath(path) ?? 'png'
  const bytes = format === 'sxp' ? await encodeProject() : await exportImageBytes(format, quality)
  await window.sxpaint?.writeFile(path, bytes)
  if (format === 'sxp' || (editor.layers.length === 1 && !editor.layers[0].motion)) {
    editor.setDocInfo(baseName(path), path)
    editor.markSaved()
  } else {
    // Flattened exports don't keep layers, so the document stays "unsaved".
    editor.setDocInfo(editor.name, editor.path)
  }
  void window.sxpaint?.addRecentFile(path)
}

export async function save(): Promise<boolean> {
  const path = editor.path
  const fmt = path ? formatFromPath(path) : null
  // Layered or animated work saved to a flat format would lose it, so ask where to save.
  if (!path || !fmt || (fmt !== 'sxp' && (editor.layers.length > 1 || editor.layers.some((l) => l.motion)))) return saveAs()
  try {
    await saveToPath(path)
    ui().toast(`Saved ${baseName(path)}`)
    return true
  } catch (err) {
    ui().toast(`Couldn't save. ${(err as Error).message}`, 'error')
    return false
  }
}

export async function saveAs(preferred?: ExportFormat | 'sxp'): Promise<boolean> {
  const layered = editor.layers.length > 1 || editor.layers.some((l) => l.kind === '3d' || l.motion)
  const first = preferred ?? (layered ? 'sxp' : 'png')
  const order: (ExportFormat | 'sxp')[] = [first, ...(['sxp', 'png', 'jpg', 'webp', 'bmp'] as const).filter((f) => f !== first)]
  const stem = editor.name.replace(/\.[^.]+$/, '') || 'Untitled'
  const path = await window.sxpaint?.saveDialog(`${stem}.${first}`, order.map((f) => SAVE_FILTERS[f]))
  if (!path) return false
  try {
    await saveToPath(path)
    ui().toast(`Saved ${baseName(path)}`)
    return true
  } catch (err) {
    ui().toast(`Couldn't save. ${(err as Error).message}`, 'error')
    return false
  }
}

/** Copies pixels to the system clipboard as PNG. */
export async function copyToClipboard(cut = false): Promise<void> {
  const piece = editor.copyPixels()
  if (!piece) return
  const bytes = await canvasToBytes(piece.canvas, 'image/png')
  await window.sxpaint?.clipboardWriteImage(bytes)
  if (cut) editor.deleteSelection()
}

export async function pasteFromClipboard(asLayer = false): Promise<void> {
  const bytes = await window.sxpaint?.clipboardReadImage()
  if (!bytes) {
    ui().toast('The clipboard has no image to paste.')
    return
  }
  const img = await decodeImage(bytes, 'image/png')
  if (img.width > editor.width || img.height > editor.height) {
    editor.resizeCanvas(Math.max(editor.width, img.width), Math.max(editor.height, img.height), { x: 0, y: 0 }, null, 'Enlarge canvas for paste')
    ui().toast('The canvas was enlarged to fit the pasted image.')
  }
  if (asLayer) editor.addLayer({ name: 'Pasted layer' })
  editor.placeFloating(img, asLayer ? { x: 0, y: 0 } : null, 'Paste')
}

/** Small preview PNG (data URL) of the flattened image. */
export function snapshotDataUrl(maxSize = 1024): string {
  const flat = editor.flattened()
  const k = Math.min(1, maxSize / Math.max(flat.width, flat.height))
  if (k >= 1) return flat.toDataURL('image/png')
  const c = createCanvas(flat.width * k, flat.height * k)
  const cx = ctx2d(c)
  cx.imageSmoothingQuality = 'high'
  cx.drawImage(flat, 0, 0, c.width, c.height)
  return c.toDataURL('image/png')
}
