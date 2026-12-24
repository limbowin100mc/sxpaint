// 3D paint: an object's paint layers composited over its UV layout into the
// pictures its material reads (colour, roughness and metal, and a normal map
// from height). Layers work like Substance Painter's: each puts down values
// (colour, roughness, metal, height) where its mask says, from hand-painted
// strokes or from the model's shape (edges, cavities, occlusion), broken up
// by noise. Results are cached by the layers' content, so undo is instant.
//
// A model whose layout is spread over texture tiles (tiles.ts) gets one set of
// pictures per tile. Up to 1024 x 1024 texels are composited at once; more
// than that in the background, a few milliseconds at a time, with the last
// finished pictures showing until the new ones are in.

import { CanvasTexture, NoColorSpace, RepeatWrapping, SRGBColorSpace, Vector3, type BufferGeometry, type Texture } from 'three'
import { bakeMaps, bakeOcclusion, finish, occlusionSteps, texelNoise, type BakeData } from './bake'
import { resolveMaterial } from './materials'
import { getMesh, meshTexture, onMeshTexture } from './mesh-store'
import { needPictures, onPictureReady, pictureCanvas, trackPictures } from './pictures'
import { getRenderer, type BakedMaps } from './renderer'
import { holdVideo, limits } from './resources'
import { hop } from './slices'
import { graphNeedsObject, type EvalContext } from './nodes'
import { bakeTile, gridOf, tilePicture, tilesOf, usedTiles } from './tiles'
import type { ObjectData, PaintBlend, PaintLayer, PaintMask } from './types'

export const PAINT_SIZE = 1024
export const PAINT_SIZES = [256, 512, 1024, 2048, 4096]

/** One height step (height 1) raises the surface by this share of the object's longest side. */
const HEIGHT_UNIT = 0.012

export function paintSize(o: { paint?: { size?: number } }): number {
  const s = o.paint?.size ?? PAINT_SIZE
  return PAINT_SIZES.reduce((best, x) => (Math.abs(x - s) < Math.abs(best - s) ? x : best), PAINT_SIZE)
}

export function hasPaint(o: ObjectData): boolean {
  return !!o.paint?.layers.some((l) => l.visible !== false)
}

// A picture finishing decoding (or a model's own picture loading) changes what
// paint looks like: the epoch goes into the key, so materials are remade.
let epoch = 0
const inputListeners = new Set<() => void>()
const bumpEpoch = (): void => {
  epoch++
  for (const fn of inputListeners) fn()
}
/** Pictures that were still decoding when paint was composited without them. */
const missed = new Set<string>()
onPictureReady((id) => {
  if (missed.delete(id)) bumpEpoch()
})
function readPicture(id: string | undefined): HTMLCanvasElement | null {
  const c = pictureCanvas(id)
  if (id && !c) missed.add(id)
  return c
}
onMeshTexture(bumpEpoch)

/** Calls `fn` when a picture paint reads has come in, so scenes can draw again. */
export function onPaintInputs(fn: () => void): () => void {
  inputListeners.add(fn)
  return () => inputListeners.delete(fn)
}

/** Marks a key whose pictures are still being made. */
const WAIT = '|wait'

/** Whether an object's paint is too much to composite in one go. */
const isLarge = (o: ObjectData): boolean => paintSize(o) ** 2 * tilesOf(o) > 1024 * 1024

/**
 * Changes whenever the composited pictures would, and once more when large ones are done.
 * `raised` is how much of the painted height is real shape already (relief.ts), 0..1.
 */
export function paintKey(o: ObjectData, geoKey: string, raised = 0): string {
  const content = contentKey(o, geoKey)
  const key = content && raised ? `${content}|raised:${raised}` : content
  // Raised height is taken off the normals once its shape is in: nobody waits for that, so never in one go.
  return key && hasPaint(o) && (isLarge(o) || raised > 0) && (!composed.has(key) || jobs.has(key)) ? key + WAIT : key
}

/** What an object's composited pictures depend on, whether they are ready or not. */
export function contentKey(o: ObjectData, geoKey: string): string {
  if (!hasPaint(o)) {
    const g = o.material?.nodes
    if (!g || !graphNeedsObject(g)) return ''
    // A graph with shape or image nodes: baked over the object's UVs, like paint.
    const s = o.size
    return `graph|${geoKey}|${Math.round(s.w)}x${Math.round(s.h)}x${Math.round(s.d)}|${o.color}|${o.finish}|${JSON.stringify(o.material, (k, v) => (k === 'x' || k === 'y' || k === 'frames' ? undefined : v))}|${epoch}`
  }
  const s = o.size
  return `${geoKey}|${Math.round(s.w)}x${Math.round(s.h)}x${Math.round(s.d)}|${o.color}|${o.finish}|${JSON.stringify(o.material ?? {})}|${JSON.stringify(o.paint)}|${epoch}`
}

interface Composed {
  /** One set per tile (one in all without tiles). */
  full: BakedMaps[]
  /** Smaller copies for the live view, when the full ones would take too much video memory. */
  view?: BakedMaps[]
  /** Bytes of all pictures at full size. */
  bytes: number
}

const composed = new Map<string, Composed>()
/** The pictures each object wants, and the finished ones it shows (older ones while new ones are made), with the shape they are for. */
const showing = new Map<string, { key: string; shown?: string; geoKey?: string }>()

/** Pictures kept for undo and redo beyond the ones in use, bytes in ordinary memory. */
const SPARE_BYTES = 768 * 1048576
/** Share of the video memory paint may fill in the live view. */
const VIEW_SHARE = 0.4

const texturesOf = (m: BakedMaps): CanvasTexture[] => [m.map, m.rm, m.normal].filter((t): t is CanvasTexture => !!t)
const videoBytes = (maps: BakedMaps[]): number =>
  maps.flatMap(texturesOf).reduce((n, t) => n + ((t.image as HTMLCanvasElement).width ** 2 * 4 * 4) / 3, 0)

function inUse(): Set<string> {
  return new Set([...showing.values()].flatMap((s) => [s.key, ...(s.shown ? [s.shown] : [])]))
}

/** Frees what nothing shows: its video memory at once, its pictures when there are many. */
function sweep(): void {
  const used = inUse()
  let spare = 0, video = 0, count = 0
  for (const [key, c] of [...composed].reverse()) {
    if (used.has(key)) {
      video += videoBytes(c.view ?? c.full)
      continue
    }
    for (const t of [...c.full, ...(c.view ?? [])].flatMap(texturesOf)) t.dispose()
    spare += c.bytes
    if (++count > 24 || spare > SPARE_BYTES) composed.delete(key)
  }
  holdVideo('paint', video)
}

const keep = (key: string, full: BakedMaps[], tiled: boolean): void => finish(keepSteps(key, full, tiled))

function* keepSteps(key: string, full: BakedMaps[], tiled: boolean): Generator<void, void> {
  const c: Composed = { full, bytes: full.flatMap(texturesOf).reduce((n, t) => n + (t.image as HTMLCanvasElement).width ** 2 * 4, 0) }
  const used = inUse()
  const others = [...composed].filter(([k]) => k !== key && used.has(k)).reduce((n, [, x]) => n + videoBytes(x.view ?? x.full), 0)
  const room = limits().videoMB * VIEW_SHARE * 1048576 - others
  const size = Math.max(...full.flatMap(texturesOf).map((t) => (t.image as HTMLCanvasElement).width), 1)
  let k = 1
  while (videoBytes(full) / (k * k) > room && size / k > 1024) k *= 2
  if (k > 1) {
    const small = (t: Texture | null, color: boolean): CanvasTexture | null => t && texture(shrink(t.image as HTMLCanvasElement, k), color, tiled)
    c.view = []
    for (const m of full) {
      const map = small(m.map, true)
      yield
      const rm = small(m.rm, false)
      yield
      c.view.push({ ...m, map, rm, normal: small(m.normal, false) })
      yield
    }
  }
  composed.set(key, c)
}

/** Halved step by step, so every texel counts. */
function shrink(src: HTMLCanvasElement, k: number): HTMLCanvasElement {
  let from = src
  for (let left = k; left > 1; left /= 2) {
    const { canvas, ctx } = canvasOf(from.width / 2)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(from, 0, 0, canvas.width, canvas.height)
    from = canvas
  }
  return from
}

/** An object is gone or its scene closed: its pictures may go too. */
export function releasePaint(ids: Iterable<string>): void {
  let any = false
  for (const id of ids) {
    any = showing.delete(id) || any
    const job = [...jobs.values()].find((j) => j.object === id)
    job?.stop()
  }
  if (any) sweep()
}

/** Video memory an object's paint takes at a size and number of tiles, MB: colour, roughness-metal and, with height, normals, with their mipmaps. */
export function paintMemoryMB(o: ObjectData | undefined, size: number, tiles: number): number {
  const m = o?.mesh ? getMesh(o.mesh) : undefined
  const relief = !!o?.paint?.layers.some((l) => l.height !== undefined) || !!m?.normalMap || !!m?.tileMaps?.some((t) => t.normalMap)
  return (size * size * 4 * (4 / 3) * (relief ? 3 : 2) * tiles) / 1048576
}

function canvasOf(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  return { canvas, ctx: canvas.getContext('2d', { willReadFrequently: true })! }
}

/** A band of a picture's pixels: rows y to y + rows. */
type Pixels = (y: number, rows: number) => Uint8ClampedArray

function pixelsOf(img: CanvasImageSource, S: number): Pixels {
  const { ctx } = canvasOf(S)
  ctx.drawImage(img, 0, 0, S, S)
  return (y, rows) => ctx.getImageData(0, y, S, rows).data
}

/** The pixels of a loaded texture's picture at S x S, or null if it isn't in yet. */
function texturePixels(t: Texture | null, S: number): Pixels | null {
  const img = t?.image as (HTMLImageElement & { naturalWidth?: number }) | undefined
  if (!img || (img instanceof HTMLImageElement && (!img.complete || !img.naturalWidth))) return null
  return pixelsOf(img as CanvasImageSource, S)
}

type Place = ReturnType<NonNullable<NonNullable<EvalContext['mesh']>['place']>>

/** What shape and image nodes read for this object, at S x S, rows top to bottom (as procedural textures are). */
export function graphContext(o: ObjectData, geometry: BufferGeometry, geoKey: string, S: number, tile = 0): EvalContext {
  const ctx: EvalContext = { picture: pictureValues }
  if (!geometry.getAttribute('uv')) return ctx
  let bake: BakeData | null = null
  let place: Place | null = null
  const data = (): BakeData => (bake ??= bakeMaps(geoKey, geometry, o.size, S, bakeTile(tile, gridOf(o))))
  // The UV bake runs v down the picture; procedural canvases run it up. Flip rows, and fill texels off the model from their nearest neighbour.
  const fit = (src: Float32Array): Float32Array => {
    const { covered, fillFrom } = data()
    const out = new Float32Array(S * S)
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        let i = (S - 1 - y) * S + x
        if (!covered[i] && fillFrom[i] >= 0) i = fillFrom[i]
        out[y * S + x] = src[i]
      }
    }
    return out
  }
  const memo = new Map<string, Float32Array>()
  const once = (key: string, make: () => Float32Array): Float32Array => {
    let v = memo.get(key)
    if (!v) memo.set(key, (v = make()))
    return v
  }
  ctx.mesh = {
    edges: () => once('edges', () => fit(shapeSignal('edges', data(), geometry, o.size)!)),
    cavities: () => once('cavities', () => fit(shapeSignal('cavities', data(), geometry, o.size)!)),
    occlusion: () => once('occlusion', () => fit(bakeOcclusion(data(), geometry, o.size))),
    noise: (scale, seed) => once(`noise${scale}|${seed}`, () => fit(noiseFor(data(), scale, seed))),
    position: (axis) => once(`position${axis}`, () => fit(positionSignal(data(), axis, geometry, o.size))),
    place: () => (place ??= placeOf(data(), geometry, o.size)),
    bounds: () => {
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      const { min, max } = geometry.boundingBox!, { w, h, d } = o.size
      return { extent: Math.max(w, h, d, 1), lo: [min.x * w, min.y * h, min.z * d], hi: [max.x * w, max.y * h, max.z * d] }
    },
    *steps(what) {
      const d = data()
      yield
      if (d.need) {
        yield* d.need('fillFrom')
        if (what !== 'occlusion') yield* d.need(what === 'place' ? 'position' : 'curvature')
      }
      if (what === 'occlusion') yield* occlusionSteps(d, geometry, o.size)
      ctx.mesh![what]!()
      yield
    }
  }
  return ctx
}

/** Where each texel is on the object, rows top to bottom, and the bounds positionSignal measures it by. */
function placeOf(d: BakeData, geometry: BufferGeometry, size: ObjectData['size']): Place {
  const S = d.size
  const { covered, fillFrom, position: from } = d
  const position = new Float32Array(S * S * 3)
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let i = (S - 1 - y) * S + x
      if (!covered[i] && fillFrom[i] >= 0) i = fillFrom[i]
      const to = (y * S + x) * 3
      for (let c = 0; c < 3; c++) position[to + c] = from[i * 3 + c]
    }
  }
  const bounds = (['x', 'y', 'z'] as const).map((axis) => positionBounds(d, axis, geometry, size))
  return {
    position, extent: d.extent,
    lo: bounds.map((b) => b[0]) as [number, number, number], hi: bounds.map((b) => b[1]) as [number, number, number]
  }
}

/**
 * Each texel's place on the object along `axis`, 0..1 from the lowest to the
 * highest covered texel (the object's bounds as the UV layout covers it). The
 * bake's positions are object space, three.js axes: y up, z toward the viewer.
 * In the bake's own row order; graphContext's fit flips it like the others.
 */
function positionSignal(d: BakeData, axis: 'x' | 'y' | 'z', geometry: BufferGeometry, size: ObjectData['size']): Float32Array {
  const c = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
  const n = d.size * d.size
  const [lo, hi] = positionBounds(d, axis, geometry, size)
  const out = new Float32Array(n)
  if (!(hi > lo)) return out.fill(0.5)
  const k = 1 / (hi - lo)
  for (let i = 0; i < n; i++) out[i] = d.covered[i] ? Math.max(0, Math.min(1, (d.position[i * 3 + c] - lo) * k)) : 0
  return out
}

function positionBounds(d: BakeData, axis: 'x' | 'y' | 'z', geometry: BufferGeometry, size: ObjectData['size']): [number, number] {
  const c = axis === 'x' ? 0 : axis === 'y' ? 1 : 2
  const n = d.size * d.size
  const { covered, position } = d
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < n; i++) {
    if (!covered[i]) continue
    const v = position[i * 3 + c]
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  if (d.tile) {
    // One tile's own bounds would make a step at its border: the whole object's.
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    const k = [size.w, size.h, size.d][c]
    lo = geometry.boundingBox!.min.getComponent(c) * k
    hi = geometry.boundingBox!.max.getComponent(c) * k
  }
  return [lo, hi]
}

/** A picture's pixels as sRGB 0..1 at size x size, or null while it decodes. */
function pictureValues(id: string, size: number): Float32Array | null {
  const pic = readPicture(id)
  if (!pic) return null
  const { ctx } = canvasOf(size)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(pic, 0, 0, size, size)
  const d = ctx.getImageData(0, 0, size, size).data
  const out = new Float32Array(size * size * 3)
  for (let i = 0; i < size * size; i++) {
    out[i * 3] = d[i * 4] / 255
    out[i * 3 + 1] = d[i * 4 + 1] / 255
    out[i * 3 + 2] = d[i * 4 + 2] / 255
  }
  return out
}

/** What graphs read of each shape, so that changing a graph doesn't work the shape out again. */
const contexts = new Map<string, EvalContext>()

/** What a graph with shape or image nodes reads on this object, per tile. The material works the graph out itself (renderer.ts). */
function composeGraph(o: ObjectData, geometry: BufferGeometry, geoKey: string, key: string): BakedMaps[] | null {
  const g = o.material?.nodes
  if (!g || !graphNeedsObject(g)) return null
  const known = composed.get(key)
  if (known) return known.view ?? known.full
  const grid = gridOf(o)
  const maps: BakedMaps[] = Array.from({ length: grid * grid }, () => EMPTY)
  for (const tile of usedTiles(geometry, grid)) {
    const shape = `${geoKey}|${Math.round(o.size.w)}x${Math.round(o.size.h)}x${Math.round(o.size.d)}|${grid}:${tile}`
    const ctx = contexts.get(shape) ?? graphContext(o, geometry, geoKey, PAINT_SIZE, tile)
    contexts.delete(shape)
    contexts.set(shape, ctx)
    maps[tile] = { ...EMPTY, graph: { key: shape, ctx } }
  }
  while (contexts.size > 4) contexts.delete(contexts.keys().next().value!)
  keep(key, maps, grid > 1)
  return maps
}

const EMPTY: BakedMaps = { map: null, rm: null, normal: null }

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

function hexRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  const v = m ? parseInt(m[1], 16) : 0x888888
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255]
}

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a || 1e-6)))
  return t * t * (3 - 2 * t)
}

function seedOf(id: string): number {
  let h = 7
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 2654435761)
  return (h >>> 0) % 100000
}

const noiseCache = new WeakMap<BakeData, Map<string, Float32Array>>()

function* noiseSteps(bake: BakeData, scale: number, seed: number): Generator<void, Float32Array> {
  let m = noiseCache.get(bake)
  if (!m) noiseCache.set(bake, (m = new Map()))
  const key = `${scale}|${seed}`
  let v = m.get(key)
  if (!v) {
    v = yield* texelNoise(bake, scale, seed)
    m.set(key, v)
    while (m.size > (bake.size > 1024 ? 2 : 8)) m.delete(m.keys().next().value!)
  }
  return v
}

const noiseFor = (bake: BakeData, scale: number, seed: number): Float32Array => finish(noiseSteps(bake, scale, seed))

/** A generator mask's value from the model's shape, 0..1 per texel, before amount and sharpness. */
function shapeSignal(kind: PaintMask['kind'], bake: BakeData, geometry: BufferGeometry, size: ObjectData['size']): Float32Array | null {
  const n = bake.size * bake.size
  if (kind === 'edges' || kind === 'cavities') {
    const out = new Float32Array(n)
    // Scaled to the object's sharpest edges (or deepest creases), so a rounded box wears too.
    const k = kind === 'edges' ? 1 / bake.edgeScale : -1 / bake.cavityScale
    for (let i = 0; i < n; i++) out[i] = Math.max(0, Math.min(1, bake.curvature[i] * k))
    return out
  }
  if (kind === 'occlusion') {
    const occ = bakeOcclusion(bake, geometry, size)
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) out[i] = 1 - occ[i]
    return out
  }
  return null
}

/** Everything a layer's mask reads, ready for `coverage` to go through band by band. */
interface MaskInput {
  mask: PaintMask
  signal: ((i: number) => number) | null
  grain: Float32Array | null
  noise: number
  /** The layer's strokes on this tile. */
  strokes: Pixels | null
}

function* maskInput(layer: PaintLayer, bake: BakeData, geometry: BufferGeometry, size: ObjectData['size']): Generator<void, MaskInput> {
  const mask = layer.mask ?? { kind: layer.paint ? 'painted' : 'full' }
  const pic = readPicture(tilePicture(layer.paint, bake.tile?.index ?? 0))
  let signal: MaskInput['signal'] = null
  if (mask.kind === 'edges' || mask.kind === 'cavities') {
    if (bake.need) yield* bake.need('curvature')
    const { curvature } = bake
    // Scaled to the object's sharpest edges (or deepest creases), so a rounded box wears too.
    const k = mask.kind === 'edges' ? 1 / bake.edgeScale : -1 / bake.cavityScale
    signal = (i) => Math.fround(Math.max(0, Math.min(1, curvature[i] * k)))
  } else if (mask.kind === 'occlusion') {
    const occ = bakeOcclusion(bake, geometry, size)
    signal = (i) => Math.fround(1 - occ[i])
  }
  const noise = Math.max(0, Math.min(1, mask.noise ?? 0))
  const grain = noise > 0 ? yield* noiseSteps(bake, Math.max(0.5, mask.noiseScale ?? 8), mask.seed ?? seedOf(mask.kind)) : null
  return { mask, signal, grain, noise, strokes: pic ? pixelsOf(pic, bake.size) : null }
}

/** How much of the layer each texel in some rows gets, 0..1 (before the layer's opacity). */
function coverage(m: MaskInput, bake: BakeData, y: number, rows: number, strokes: Uint8ClampedArray | null): Float32Array {
  const { mask, signal, grain, noise } = m
  const n = bake.size * rows, from = y * bake.size
  const out = new Float32Array(n)
  if (signal) {
    // Amount moves the threshold: more amount, more of the surface. Noise
    // pushes the threshold about, so edges chip raggedly instead of evenly.
    const amount = Math.max(0, Math.min(1, mask.amount ?? 0.5))
    const sharp = Math.max(0, Math.min(1, mask.sharpness ?? 0.5))
    const t = 1 - amount
    const w = 0.02 + (1 - sharp) * 0.6
    for (let i = 0; i < n; i++) {
      const s = signal(from + i)
      out[i] = smooth(t - w / 2, t + w / 2, grain ? s + (grain[from + i] - 0.5) * 2.2 * noise : s)
    }
  } else if (mask.kind === 'full') {
    out.fill(1)
    // On an even mask, noise breaks it into patches.
    if (grain) for (let i = 0; i < n; i++) out[i] *= smooth(noise - 0.12, noise + 0.12, grain[from + i])
  }
  // Painted strokes add to a generated mask (paint extra wear by hand), or are the mask.
  if (strokes) for (let i = 0; i < n; i++) out[i] = Math.max(out[i], strokes[i * 4 + 3] / 255)
  if (mask.invert) for (let i = 0; i < n; i++) out[i] = 1 - out[i]
  for (let i = 0; i < n; i++) if (!bake.covered[from + i]) out[i] = 0
  return out
}

/** The surface a layer covers and the surface there is, in texels. Large pictures are looked at in every few rows. */
export function* layerShare(layer: PaintLayer, bake: BakeData, geometry: BufferGeometry, size: ObjectData['size']): Generator<void, { sum: number; count: number }> {
  const S = bake.size, step = Math.max(1, S / 1024)
  const m = yield* maskInput(layer, bake, geometry, size)
  let sum = 0, count = 0
  for (let y = 0; y < S; y += step) {
    const cov = coverage(m, bake, y, 1, m.strokes?.(y, 1) ?? null)
    for (let x = 0; x < S; x++) {
      if (!bake.covered[y * S + x]) continue
      sum += cov[x]
      count++
    }
    if (y % 32 === 0) yield
  }
  return { sum, count }
}

function blendChannel(mode: PaintBlend, base: number, top: number): number {
  switch (mode) {
    case 'multiply':
      return base * top
    case 'screen':
      return 1 - (1 - base) * (1 - top)
    case 'overlay':
      return base < 0.5 ? 2 * base * top : 1 - 2 * (1 - base) * (1 - top)
    case 'add':
      return Math.min(1, base + top)
    default:
      return top
  }
}

/** Whether a layer without a flat colour paints its strokes' own colours (see PaintLayer.strokeColors). */
export function strokeColors(l: PaintLayer): boolean {
  return l.strokeColors ?? (l.roughness === undefined && l.metalness === undefined && l.height === undefined)
}

/** One tile of an object's paint, composited. */
export interface PaintPictures {
  size: number
  /** sRGB colour, RGBA. */
  color: HTMLCanvasElement
  /** glTF layout: red occlusion (white), green roughness, blue metal. */
  orm: HTMLCanvasElement
  normal: HTMLCanvasElement | null
  /** Painted height per texel, when a layer has any. */
  height: Float32Array | null
  /** The orm picture's red channel holds occlusion. */
  occlusion: boolean
  bake: BakeData
}

/** Texels worked through between two places to stop. */
const BAND_TEXELS = 131072

/**
 * The object's paint layers over its base material, as pictures of one tile.
 * Works through the picture in bands of rows, so the exact (float) colours of
 * only one band are held at a time. `occlusion`: put into the pictures
 * instead of what the model has baked in. `raised`: the share of the painted
 * height that is real shape already, which the normals leave out. `heights`:
 * only the height is wanted, the pictures are left empty.
 */
export function* paintTile(o: ObjectData, geometry: BufferGeometry, geoKey: string, tile = 0, opts: { occlusion?: Float32Array; raised?: number; heights?: boolean } = {}): Generator<void, PaintPictures> {
  const { occlusion } = opts
  const S = paintSize(o), n = S * S
  const bake = bakeMaps(geoKey, geometry, o.size, S, bakeTile(tile, gridOf(o)))
  const p = resolveMaterial(o)
  const [r0, g0, b0] = hexRgb(o.color).map(toLinear)
  const own = o.mesh ? texturePixels(meshTexture(o.mesh, 'map', tile), S) : null
  const ownOrm = o.mesh ? texturePixels(meshTexture(o.mesh, 'ormMap', tile), S) : null
  const baseNormal = o.mesh ? texturePixels(meshTexture(o.mesh, 'normalMap', tile), S) : null
  const ownOcclusion = !occlusion && !!ownOrm && !!o.mesh && !!getMesh(o.mesh)?.occlusion
  yield
  const layers: { layer: PaintLayer; opacity: number; mode: PaintBlend; flat: number[] | null; own: boolean; m: MaskInput }[] = []
  for (const layer of o.paint?.layers ?? []) {
    const opacity = Math.max(0, Math.min(1, layer.opacity ?? 1))
    if (layer.visible === false || opacity <= 0) continue
    const m = yield* maskInput(layer, bake, geometry, o.size)
    const flat = layer.color ? hexRgb(layer.color).map(toLinear) : null
    // Strokes carry their own colour when the layer has none.
    layers.push({ layer, opacity, mode: layer.blend ?? 'normal', flat, own: !flat && !!layer.paint && strokeColors(layer) && !!m.strokes, m })
    yield
  }
  const height = layers.some((l) => l.layer.height !== undefined) ? new Float32Array(n) : null
  const spacing = height && !opts.heights ? yield* texelSpacing(bake, geometry, o.size) : 0
  bake.forget?.()

  const c = canvasOf(S), r = canvasOf(S)
  const ci = c.ctx.createImageData(S, S), ri = r.ctx.createImageData(S, S)
  const cd = ci.data, rd = ri.data
  const byte = (v: number): number => Math.round(Math.max(0, Math.min(1, v)) * 255)
  const ROWS = Math.max(1, Math.min(S, Math.round(BAND_TEXELS / S)))
  for (let y = 0; y < S; y += ROWS) {
    const rows = Math.min(ROWS, S - y), count = S * rows, from = y * S
    const color = new Float32Array(count * 3), roughness = new Float32Array(count), metalness = new Float32Array(count)
    const map = own?.(y, rows), orm = ownOrm?.(y, rows)
    for (let i = 0; i < count; i++) {
      // A model's own picture is tinted by its colour, as the material does.
      const k = i * 4
      color[i * 3] = r0 * (map ? toLinear(map[k] / 255) : 1)
      color[i * 3 + 1] = g0 * (map ? toLinear(map[k + 1] / 255) : 1)
      color[i * 3 + 2] = b0 * (map ? toLinear(map[k + 2] / 255) : 1)
      roughness[i] = p.roughness * (orm ? orm[k + 1] / 255 : 1)
      metalness[i] = p.metalness * (orm ? orm[k + 2] / 255 : 1)
    }
    for (const { layer, opacity, mode, flat, own: ownColors, m } of layers) {
      const strokes = m.strokes?.(y, rows) ?? null
      const cov = coverage(m, bake, y, rows, strokes)
      for (let i = 0; i < count; i++) {
        const a = cov[i] * opacity
        if (a <= 0) continue
        if (flat || ownColors) {
          for (let ch = 0; ch < 3; ch++) {
            const base = color[i * 3 + ch]
            const top = flat ? flat[ch] : toLinear(strokes![i * 4 + ch] / 255)
            color[i * 3 + ch] = base + (blendChannel(mode, base, top) - base) * a
          }
        }
        if (layer.roughness !== undefined) roughness[i] += (Math.max(0, Math.min(1, layer.roughness)) - roughness[i]) * a
        if (layer.metalness !== undefined) metalness[i] += (Math.max(0, Math.min(1, layer.metalness)) - metalness[i]) * a
        if (layer.height !== undefined) {
          const h = Math.max(-1, Math.min(1, layer.height)), at = from + i
          height![at] = mode === 'normal' ? height![at] + (h - height![at]) * a : height![at] + h * a
        }
      }
    }
    if (!opts.heights) for (let i = 0; i < count; i++) {
      const k = (from + i) * 4
      cd[k] = Math.round(toSrgb(Math.max(0, Math.min(1, color[i * 3]))) * 255)
      cd[k + 1] = Math.round(toSrgb(Math.max(0, Math.min(1, color[i * 3 + 1]))) * 255)
      cd[k + 2] = Math.round(toSrgb(Math.max(0, Math.min(1, color[i * 3 + 2]))) * 255)
      cd[k + 3] = 255
      rd[k] = occlusion ? byte(occlusion[from + i]) : ownOcclusion ? orm![i * 4] : 255
      rd[k + 1] = byte(roughness[i])
      rd[k + 2] = byte(metalness[i])
      rd[k + 3] = 255
    }
    yield
  }
  // Texels just off the islands copy their neighbours, so filtering finds paint, not black.
  if (bake.need) yield* bake.need('fillFrom')
  const { fillFrom } = bake
  const cw = new Uint32Array(cd.buffer)
  for (let i = 0; i < n; i++) {
    if ((i & 1048575) === 1048575) yield
    const j = fillFrom[i]
    if (j < 0) continue
    cw[i] = cw[j]
    if (occlusion) rd[i * 4] = rd[j * 4]
    rd[i * 4 + 1] = rd[j * 4 + 1]
    rd[i * 4 + 2] = rd[j * 4 + 2]
    if (height) height[i] = height[j]
  }
  if (height && opts.raised) for (let i = 0; i < n; i++) height[i] *= 1 - opts.raised
  yield
  c.ctx.putImageData(ci, 0, 0)
  yield
  r.ctx.putImageData(ri, 0, 0)
  yield
  const raised = !!height?.some((h) => h !== 0)
  const normal = !opts.heights && (raised || baseNormal) ? yield* heightNormals(raised ? height : null, baseNormal, bake, spacing) : null
  return { size: S, color: c.canvas, orm: r.canvas, normal, height: raised ? height : null, occlusion: !!occlusion || ownOcclusion, bake }
}

/** World units per texel, from neighbouring texels on the same island. */
function* texelSpacing(bake: BakeData, geometry: BufferGeometry, size: ObjectData['size']): Generator<void, number> {
  const S = bake.size
  // Every tile must raise its relief alike, or the border would show: from the whole layout instead.
  if (bake.tile) return layoutSpacing(geometry, size) / S || bake.extent / S
  if (bake.need) yield* bake.need('position')
  const { covered, position } = bake
  const samples: number[] = []
  const step = Math.max(1, Math.floor((S * S) / 4000))
  for (let i = 0; i < S * S - 1 && samples.length < 4000; i += step) {
    if (!covered[i] || !covered[i + 1] || (i + 1) % S === 0) continue
    const d = Math.hypot(position[i * 3] - position[i * 3 + 3], position[i * 3 + 1] - position[i * 3 + 4], position[i * 3 + 2] - position[i * 3 + 5])
    if (d > 0) samples.push(d)
  }
  if (!samples.length) return bake.extent / S
  samples.sort((a, b) => a - b)
  return samples[samples.length >> 1]
}

/** World units one picture's width covers: the whole surface against its share of the layout. */
function layoutSpacing(geometry: BufferGeometry, size: ObjectData['size']): number {
  const pos = geometry.getAttribute('position'), uv = geometry.getAttribute('uv'), index = geometry.index
  const count = index ? index.count : pos.count
  const v = [new Vector3(), new Vector3(), new Vector3()]
  let area = 0, flat = 0
  for (let t = 0; t + 2 < count; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => (index ? index.getX(t + k) : t + k))
    ;[a, b, c].forEach((i, k) => v[k].set(pos.getX(i) * size.w, pos.getY(i) * size.h, pos.getZ(i) * size.d))
    area += v[1].sub(v[0]).cross(v[2].sub(v[0])).length()
    flat += Math.abs((uv.getX(b) - uv.getX(a)) * (uv.getY(c) - uv.getY(a)) - (uv.getX(c) - uv.getX(a)) * (uv.getY(b) - uv.getY(a)))
  }
  return flat > 0 ? Math.sqrt(area / flat) : 0
}

/** A tangent-space normal map from the height channel, over the model's own normals. */
function* heightNormals(height: Float32Array | null, baseNormal: Pixels | null, bake: BakeData, spacing: number): Generator<void, HTMLCanvasElement> {
  const S = bake.size
  const { canvas, ctx } = canvasOf(S)
  // Slope = height step in world units over the texel spacing.
  const k = height ? (HEIGHT_UNIT * bake.extent) / spacing / 2 : 0
  const ROWS = Math.max(1, Math.min(S, Math.round(BAND_TEXELS / S)))
  const at = (i: number): number => (height ? height[i] : 0)
  for (let y0 = 0; y0 < S; y0 += ROWS) {
    const rows = Math.min(ROWS, S - y0)
    const img = ctx.createImageData(S, rows), out = img.data
    const base = baseNormal?.(y0, rows)
    for (let y = y0; y < y0 + rows; y++) {
      for (let x = 0; x < S; x++) {
        const i = (y - y0) * S + x
        const l = at(y * S + Math.max(0, x - 1)), r = at(y * S + Math.min(S - 1, x + 1))
        const u = at(Math.max(0, y - 1) * S + x), d = at(Math.min(S - 1, y + 1) * S + x)
        // x runs along u and y along v: a slope up toward +u tips the normal toward -u.
        let nx = -(r - l) * k, ny = -(d - u) * k, nz = 1
        if (base) {
          const bx = base[i * 4] / 127.5 - 1, by = base[i * 4 + 1] / 127.5 - 1, bz = Math.max(0.05, base[i * 4 + 2] / 127.5 - 1)
          // Add the slopes of the two surfaces (a partial-derivative blend).
          nx += bx / bz
          ny += by / bz
        }
        const len = Math.hypot(nx, ny, nz)
        out[i * 4] = Math.round((nx / len) * 127.5 + 127.5)
        out[i * 4 + 1] = Math.round((ny / len) * 127.5 + 127.5)
        out[i * 4 + 2] = Math.round((nz / len) * 127.5 + 127.5)
        out[i * 4 + 3] = 255
      }
    }
    ctx.putImageData(img, 0, y0)
    yield
  }
  return canvas
}

function texture(canvas: HTMLCanvasElement, color: boolean, tiled: boolean): CanvasTexture {
  const t = new CanvasTexture(canvas)
  // Pictures are laid out as glTF does: v runs down the picture.
  t.flipY = false
  t.colorSpace = color ? SRGBColorSpace : NoColorSpace
  t.anisotropy = 8
  // A layout over tiles runs past 1: each tile's picture repeats, and its material draws only its own square.
  if (tiled) t.wrapS = t.wrapT = RepeatWrapping
  t.userData.shared = true
  return t
}

function* composeSteps(o: ObjectData, geometry: BufferGeometry, geoKey: string, raised: number): Generator<void, BakedMaps[]> {
  const grid = gridOf(o)
  const out: BakedMaps[] = Array.from({ length: grid * grid }, () => EMPTY)
  for (const tile of usedTiles(geometry, grid)) {
    const p = yield* paintTile(o, geometry, geoKey, tile, { raised })
    out[tile] = { map: texture(p.color, true, grid > 1), rm: texture(p.orm, false, grid > 1), normal: p.normal ? texture(p.normal, false, grid > 1) : null, ao: p.occlusion }
  }
  return out
}

/** Longest the window is held up by one stretch of compositing, ms. */
const SLICE_MS = 8

/** Works through `steps` a few milliseconds at a time, handing control back in between. `stopped` ends it early (null). */
export async function sliced<T>(steps: Generator<void, T>, stopped?: () => boolean): Promise<T | null> {
  try {
    for (;;) {
      const start = performance.now()
      do {
        if (stopped?.()) return null
        const s = steps.next()
        if (s.done) return s.value
      } while (performance.now() - start < SLICE_MS)
      await hop()
    }
  } finally {
    // Lets the steps free what they hold when they were cut short.
    steps.return(undefined as T)
  }
}

interface Job {
  object: string
  stop(): void
  /** Does the rest at once. */
  finish(): void
}
const jobs = new Map<string, Job>()

/** Sends finished pictures to the graphics card one at a time: the first frame that shows them would send all at once, and stand still for it. */
async function sendAhead(key: string, stopped: () => boolean): Promise<void> {
  const c = composed.get(key), r = getRenderer()
  if (!c || !r) return
  for (const t of (c.view ?? c.full).flatMap(texturesOf)) {
    await hop()
    if (stopped() || !composed.has(key)) return
    r.initTexture(t)
  }
}

function startCompose(o: ObjectData, geometry: BufferGeometry, geoKey: string, key: string, raised: number): void {
  // Only the newest look matters.
  for (const [k, j] of jobs) if (j.object === o.id && k !== key) j.stop()
  if (jobs.has(key)) return
  const steps = composeSteps(o, geometry, geoKey, raised)
  const tiled = gridOf(o) > 1
  let over = false, kept = false, made: BakedMaps[] | null = null
  const done = (maps: BakedMaps[]): void => {
    over = true
    jobs.delete(key)
    if (!kept) keep(key, maps, tiled)
    for (const fn of inputListeners) fn()
  }
  jobs.set(key, {
    object: o.id,
    stop: () => {
      over = true
      jobs.delete(key)
    },
    finish: () => {
      if (!over) done(made ?? finish(steps))
    }
  })
  trackPictures(
    // Begins once the change that asked for it is through, so a dragged slider doesn't pay for each step.
    needPictures(o.paint!.layers.filter((l) => l.visible !== false).map((l) => l.paint))
      .then(() => sliced(steps, () => over))
      .then(async (maps) => {
        if (!maps || over) return
        made = maps
        await sliced(keepSteps(key, maps, tiled), () => over)
        if (over) return
        kept = true
        await sendAhead(key, () => over)
        if (!over) done(maps)
      })
      .catch((err) => {
        console.error('paint could not be composited', err)
        // Not tried again until something changes: keep what shows now.
        if (!over) done(shownMaps(o.id) ?? [EMPTY])
      })
  )
}

/** Finishes paint still being composited, at once: for files and renders that can't wait. */
export function finishPaint(): void {
  for (const j of [...jobs.values()]) j.finish()
}

/** Whether any paint is still being composited. */
export const paintPending = (): boolean => jobs.size > 0

function shownMaps(id: string, full = false): BakedMaps[] | null {
  const key = showing.get(id)?.shown
  const c = key ? composed.get(key) : undefined
  return c ? (full ? c.full : (c.view ?? c.full)) : null
}

/** Whether the live view shows an object's paint smaller than it is, to spare the graphics card. */
export const viewReduced = (id: string): boolean => {
  const key = showing.get(id)?.shown
  return !!key && !!composed.get(key)?.view
}

/**
 * The textures the object's material reads, composited (and cached) from its
 * paint layers: one set per texture tile. `raised` is how much of the painted
 * height is real shape already (relief.ts), 0..1: the normals show only the
 * rest. `full`: at full size, for the path tracer and files; the live view may
 * use smaller copies. Null when there is nothing to show (yet).
 */
export function composePaint(o: ObjectData, geometry: BufferGeometry, geoKey: string, key: string, raised = 0, full = false): BakedMaps[] | null {
  if (!geometry.getAttribute('uv')) return null
  const waiting = key.endsWith(WAIT)
  const at = waiting ? key.slice(0, -WAIT.length) : key
  const was = showing.get(o.id)
  // Finished but still on its way to the graphics card counts as not there: drawing it now would wait for all of it.
  if (!composed.has(at) || (waiting && jobs.has(at))) {
    showing.set(o.id, { ...was, key: at })
    if (!hasPaint(o)) composeGraph(o, geometry, geoKey, at)
    else if (waiting) {
      startCompose(o, geometry, geoKey, at, raised)
      // The last look goes on showing, if it is for the same layout.
      return was?.geoKey === geoKey ? shownMaps(o.id, full) : null
    } else keep(at, finish(composeSteps(o, geometry, geoKey, raised)), gridOf(o) > 1)
  }
  const c = composed.get(at)
  if (!c) return null
  // Used again: last to go.
  composed.delete(at)
  composed.set(at, c)
  showing.set(o.id, { key: at, shown: at, geoKey })
  if (was?.shown !== at) sweep()
  return full ? c.full : (c.view ?? c.full)
}
