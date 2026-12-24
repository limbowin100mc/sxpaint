// The operations behind 3D painting, shared by the MCP tools and the panel:
// unwrapping, adding and changing paint layers, projecting brush strokes onto
// a model, and baking paint (and ambient occlusion) into the model's own
// pictures, for export or for files.

import { newId } from '../engine/geom'
import { Matrix4, type PerspectiveCamera } from 'three'
import { nativeHasEmbree } from '../engine/native'
import { bakeMaps, bakeNormalsFromNative, bakeOcclusion, bakeOcclusionNative, bakeThicknessNative, lastNativeOcclusion, type BakeData, type BakeSource, type Occluder } from './bake'
import { addMesh, getMesh, meshTexture, meshTexturesReady, type MeshAsset } from './mesh-store'
import { layerShare, paintSize, paintTile, PAINT_SIZES, sliced, strokeColors, type PaintPictures } from './paint'
import { projectStroke } from './paint-brush'
import { addPictureSoon, needPictures, pictureCanvas, picturesReady, pngUrl } from './pictures'
import { bakeTile, gridOf, joinPictures, tilePicture, tilesOf, TILE_COUNTS, usedTiles } from './tiles'
import { getRenderer } from './renderer'
import type { SceneLayer } from './scene-layer'
import { commitSceneEdit } from './state'
import { PAINT_BLENDS, PAINT_MASKS, type ObjectData, type PaintBlend, type PaintData, type PaintLayer, type PaintMask, type PaintMaskKind } from './types'
import { lookState, paintableUvs, unwrapObject, type UnwrapResult } from './uv-tools'

export interface PaintLayerSpec {
  /** Picks the layer to change (id or name); new layers get a fresh id. */
  id?: string
  name?: string
  visible?: boolean
  opacity?: number
  blend?: PaintBlend
  /** A flat colour, or null to take it away. */
  color?: string | null
  /** Without a flat colour, paint each stroke's own colour (see PaintLayer.strokeColors). */
  stroke_colors?: boolean
  strokeColors?: boolean
  roughness?: number | null
  metalness?: number | null
  height?: number | null
  /** A mask kind, or its settings. */
  mask?: PaintMaskKind | (Partial<Omit<PaintMask, 'noiseScale'>> & { noise_scale?: number; noiseScale?: number })
}

export interface StrokeInput {
  /** The stroke drawn flat on a canvas the size of the document (straight alpha). */
  canvas: HTMLCanvasElement
  /** Takes paint away instead of adding it. */
  erase?: boolean
  /** What it was drawn through, if not the scene's own camera. */
  camera?: PerspectiveCamera
}

export interface PaintRequest {
  /** Texture size; changing it resamples painted strokes. */
  size?: number
  /** Texture tiles of that size to spread the model over: 1, 4, 9 or 16. A different number unwraps the model again (its paint is kept as pictures). */
  tiles?: number
  add?: PaintLayerSpec[]
  update?: PaintLayerSpec[]
  remove?: string[]
  /** Layer ids or names, bottom to top; layers left out keep their place after these. */
  order?: string[]
  /** Clears the strokes painted on these layers. */
  clear?: string[]
  /** The layer strokes go on (id or name). Default: the top layer that takes strokes, or a new "Paint" layer. */
  target?: string
  strokes?: StrokeInput[]
  /** Re-unwrap even when the model's own UVs would do. */
  unwrap?: boolean
}

export interface PaintResult {
  object: string
  unwrap?: UnwrapResult
  size: number
  /** Texture tiles, when there is more than one. */
  tiles?: number
  layers: Record<string, unknown>[]
  /** Where strokes landed: the layer, and the share of the model's surface it now covers. */
  painted?: { layer: string; id: string; coverage: number }
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

function bad(msg: string): never {
  throw new Error(msg)
}

function checkColor(c: string, at: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(c)) bad(`${at} must be a colour like "#c8a04a".`)
  return c.toLowerCase()
}

function maskFrom(m: PaintLayerSpec['mask'], base: PaintMask | undefined, at: string): PaintMask | undefined {
  if (m === undefined) return base
  const spec = typeof m === 'string' ? { kind: m } : m
  const kind = spec.kind ?? base?.kind ?? 'full'
  if (!PAINT_MASKS.includes(kind)) bad(`${at}.kind "${String(kind)}" is unknown. Use one of: ${PAINT_MASKS.join(', ')}.`)
  const out: PaintMask = { ...(base && base.kind === kind ? base : {}), kind }
  const num = (v: unknown, key: string, lo: number, hi: number): number | undefined => {
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) bad(`${at}.${key} must be a number.`)
    return clamp(v, lo, hi)
  }
  const amount = num(spec.amount, 'amount', 0, 1)
  const sharpness = num(spec.sharpness, 'sharpness', 0, 1)
  const noise = num(spec.noise, 'noise', 0, 1)
  const noiseScale = num(spec.noise_scale ?? spec.noiseScale, 'noise_scale', 0.5, 200)
  if (amount !== undefined) out.amount = amount
  if (sharpness !== undefined) out.sharpness = sharpness
  if (noise !== undefined) out.noise = noise
  if (noiseScale !== undefined) out.noiseScale = noiseScale
  const seed = num(spec.seed, 'seed', 0, 99999)
  if (seed !== undefined) out.seed = Math.round(seed)
  if (spec.invert !== undefined) out.invert = !!spec.invert
  return out
}

function applySpec(layer: PaintLayer, s: PaintLayerSpec, at: string): PaintLayer {
  const out: PaintLayer = { ...layer }
  if (s.name !== undefined) out.name = String(s.name).slice(0, 60) || layer.name
  if (s.visible !== undefined) out.visible = !!s.visible
  if (s.opacity !== undefined) out.opacity = clamp(Number(s.opacity), 0, 1)
  if (s.blend !== undefined) {
    if (!PAINT_BLENDS.includes(s.blend)) bad(`${at}.blend "${String(s.blend)}" is unknown. Use one of: ${PAINT_BLENDS.join(', ')}.`)
    out.blend = s.blend
  }
  if (s.color === null) delete out.color
  else if (s.color !== undefined) out.color = checkColor(String(s.color), `${at}.color`)
  const sc = s.stroke_colors ?? s.strokeColors
  if (sc !== undefined) out.strokeColors = !!sc
  for (const key of ['roughness', 'metalness', 'height'] as const) {
    const v = s[key]
    if (v === null) delete out[key]
    else if (v !== undefined) {
      if (typeof v !== 'number' || !Number.isFinite(v)) bad(`${at}.${key} must be a number.`)
      out[key] = key === 'height' ? clamp(v, -1, 1) : clamp(v, 0, 1)
    }
  }
  out.mask = maskFrom(s.mask, layer.mask, `${at}.mask`)
  return out
}

function findLayer(layers: PaintLayer[], ref: string, at: string): number {
  const i = layers.findIndex((l) => l.id === ref)
  const j = i >= 0 ? i : layers.findIndex((l) => l.name.toLowerCase() === ref.toLowerCase())
  if (j < 0) bad(`${at}: there is no paint layer "${ref}". Layers: ${layers.map((l) => l.name).join(', ') || 'none yet'}.`)
  return j
}

/** A layer as answers show it. */
export function layerOut(l: PaintLayer): Record<string, unknown> {
  return {
    id: l.id,
    name: l.name,
    ...(l.visible === false ? { visible: false } : {}),
    ...(l.opacity !== undefined && l.opacity !== 1 ? { opacity: l.opacity } : {}),
    ...(l.blend && l.blend !== 'normal' ? { blend: l.blend } : {}),
    ...(l.color ? { color: l.color } : l.paint && strokeColors(l) ? { color: 'from strokes' } : {}),
    ...(l.roughness !== undefined ? { roughness: l.roughness } : {}),
    ...(l.metalness !== undefined ? { metalness: l.metalness } : {}),
    ...(l.height !== undefined ? { height: l.height } : {}),
    mask: l.mask ? { ...l.mask } : { kind: l.paint ? 'painted' : 'full' },
    ...(l.paint ? { strokes: true } : {})
  }
}

/** Where a layer applies, as a share of the model's surface (0..1). */
async function coverageOf(scene: SceneLayer, o: ObjectData, layer: PaintLayer): Promise<number> {
  const drawn = scene.objectMesh(o.id)
  if (!drawn) return 0
  const grid = gridOf(o)
  let sum = 0, n = 0
  for (const tile of usedTiles(drawn.geometry, grid)) {
    const bake = bakeMaps(drawn.key, drawn.geometry, o.size, paintSize(o), bakeTile(tile, grid))
    const part = await sliced(layerShare(layer, bake, drawn.geometry, o.size))
    sum += part!.sum
    n += part!.count
  }
  return n ? Math.round((sum / n) * 1000) / 1000 : 0
}

/** A UV layout fit for painting, over `tiles` texture tiles when given, unless the object has one. The caller puts `patch` on the scene. */
async function ensurePaintable(scene: SceneLayer, id: string, force: boolean, tiles?: number, size?: number): Promise<{ result: UnwrapResult; patch: Partial<ObjectData> | null } | undefined> {
  const drawn = scene.objectMesh(id)
  const o = scene.getObject(id)
  const other = !!o && tiles !== undefined && tiles !== tilesOf(o)
  if (!force && !other && drawn && paintableUvs(drawn.geometry, o ? gridOf(o) : 1)) return undefined
  return unwrapObject(scene, id, { force: force || other, tiles, size })
}

/** A layer's pictures while strokes go onto them, one per texture tile: they become stored pictures once, at the end. */
class StrokePictures {
  private canvases = new Map<number, CanvasRenderingContext2D>()
  private tmp: CanvasRenderingContext2D

  constructor(private had: string | undefined, private S: number) {
    this.tmp = this.blank()
  }

  private blank(): CanvasRenderingContext2D {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = this.S
    return canvas.getContext('2d')!
  }

  /** Puts a projected stroke onto one tile's picture. */
  add(tile: number, x: number, y: number, landed: ImageData, erase: boolean): void {
    let ctx = this.canvases.get(tile)
    if (!ctx) {
      this.canvases.set(tile, (ctx = this.blank()))
      const base = pictureCanvas(tilePicture(this.had, tile))
      if (base) ctx.drawImage(base, 0, 0, this.S, this.S)
    }
    const w = landed.width, h = landed.height
    this.tmp.putImageData(landed, 0, 0)
    ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over'
    ctx.drawImage(this.tmp.canvas, 0, 0, w, h, x, y, w, h)
  }

  /** The layer's picture name now; tiles no stroke reached keep theirs. */
  async store(tiles: number): Promise<string | undefined> {
    const ids: (string | undefined)[] = []
    for (let tile = 0; tile < tiles; tile++) {
      const ctx = this.canvases.get(tile)
      ids.push(ctx ? await addPictureSoon(ctx.canvas) : tilePicture(this.had, tile))
    }
    return joinPictures(ids)
  }
}

/** Has every painted picture of an object at hand: strokes added to one that is still decoding would lose what was there. */
async function strokesReady(scene: SceneLayer, id: string): Promise<void> {
  await needPictures(scene.getObject(id)?.paint?.layers.map((l) => l.paint) ?? [])
  await picturesReady()
}

function checkTiles(n: number): number {
  if (!TILE_COUNTS.includes(n)) bad('tiles must be 1, 4, 9 or 16.')
  return n
}

/** Unwraps an object for painting, as one undo step. */
export async function unwrapForPaint(scene: SceneLayer, id: string, opts: { force?: boolean; size?: number; tiles?: number } = {}): Promise<UnwrapResult> {
  const tiles = opts.tiles === undefined ? undefined : checkTiles(opts.tiles)
  const o = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  await strokesReady(scene, id)
  const size = opts.size === undefined ? undefined : closestSize(opts.size)
  const { result, patch } = await unwrapObject(scene, id, { force: opts.force || (tiles !== undefined && tiles !== tilesOf(o)), size, tiles })
  // Taken only now: whatever else was edited while the layout was made is a step of its own.
  const before = scene.snapshot()
  try {
    if (patch) scene.updateObject(id, patch)
    else if (size !== undefined) scene.updateObject(id, { paint: { ...(o.paint ?? { layers: [] }), size } })
    commitSceneEdit(scene, `Unwrap ${o.name}`, before)
    return result
  } catch (err) {
    // Nothing half-done stays behind.
    scene.load(before)
    throw err
  }
}

function closestSize(s: number): number {
  return PAINT_SIZES.reduce((best, x) => (Math.abs(x - s) < Math.abs(best - s) ? x : best), PAINT_SIZES[0])
}

/** Changes an object's paint: layers, then strokes, as one undo step. */
export async function paintObject(scene: SceneLayer, id: string, req: PaintRequest, label = 'Paint 3D'): Promise<PaintResult> {
  const o0 = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  if (o0.locked) bad(`"${o0.name}" is locked.`)
  const tiles = req.tiles === undefined ? undefined : checkTiles(req.tiles)
  await strokesReady(scene, id)
  const wantsSurface = !!(req.strokes?.length || req.add?.length || req.unwrap) || (tiles !== undefined && tiles !== tilesOf(o0))
  // With new tiles, a new size counts from the start: the layout is packed for it.
  const made = wantsSurface ? await ensurePaintable(scene, id, !!req.unwrap, tiles, req.size !== undefined && tiles !== undefined ? closestSize(req.size) : undefined) : undefined
  const unwrap = made?.result
  // Taken only now, and again after strokes that changed nothing else yet: whatever else was edited meanwhile is a step of its own.
  let before = scene.snapshot()
  try {
    if (made?.patch) scene.updateObject(id, made.patch)
    const o = scene.getObject(id)!
    const paint: PaintData = { ...(o.paint ?? {}), layers: [...(o.paint?.layers ?? [])] }
    if (req.size !== undefined) paint.size = closestSize(req.size)
    const layers = paint.layers
    for (const [k, ref] of (req.remove ?? []).entries()) layers.splice(findLayer(layers, String(ref), `remove[${k}]`), 1)
    // New layers without a mask cover everything, unless the strokes of this call go on them.
    const open = new Set<string>()
    for (const [k, s] of (req.add ?? []).entries()) {
      const name = s.name ? String(s.name) : `Layer ${layers.length + 1}`
      const layer = applySpec({ id: newId(), name, mask: { kind: 'full' } }, s, `add[${k}]`)
      if (s.mask === undefined) open.add(layer.id)
      layers.push(layer)
    }
    for (const [k, s] of (req.update ?? []).entries()) {
      const ref = s.id ?? s.name
      if (!ref) bad(`update[${k}] needs the id or name of the layer to change.`)
      const i = findLayer(layers, String(ref), `update[${k}]`)
      // A name given only to pick the layer doesn't rename it.
      layers[i] = applySpec(layers[i], s.id ? s : { ...s, name: undefined }, `update[${k}]`)
    }
    if (req.order?.length) {
      const picked = req.order.map((ref, k) => layers[findLayer(layers, String(ref), `order[${k}]`)])
      const rest = layers.filter((l) => !picked.includes(l))
      paint.layers = [...picked, ...rest]
    }
    for (const [k, ref] of (req.clear ?? []).entries()) {
      const i = findLayer(paint.layers, String(ref), `clear[${k}]`)
      const { paint: _gone, ...rest } = paint.layers[i]
      void _gone
      paint.layers[i] = rest
    }
    // An occlusion mask reads the bake at once: ray trace it first when the core can.
    if (paint.layers.some((l) => l.mask?.kind === 'occlusion')) await primeOcclusion(scene, id)
    let painted: PaintResult['painted']
    let paintedId = ''
    if (req.strokes?.length) {
      let i: number
      if (req.target) i = findLayer(paint.layers, req.target, 'target')
      else if (open.size) i = paint.layers.findLastIndex((l) => open.has(l.id))
      else {
        i = -1
        for (let j = paint.layers.length - 1; j >= 0; j--) {
          const kind = paint.layers[j].mask?.kind ?? (paint.layers[j].paint ? 'painted' : 'full')
          if (kind === 'painted') {
            i = j
            break
          }
        }
        if (i < 0) {
          paint.layers.push({ id: newId(), name: 'Paint', mask: { kind: 'painted' } })
          i = paint.layers.length - 1
        }
      }
      if (open.has(paint.layers[i].id)) paint.layers[i] = { ...paint.layers[i], mask: { kind: 'painted' } }
      const asked = lookState(o)
      const onlyStrokes = !made?.patch && !req.add?.length && !req.update?.length && !req.remove?.length && !req.order?.length && !req.clear?.length && req.size === undefined
      if (!onlyStrokes) scene.updateObject(id, { paint })
      const view = scene.paintView()
      const drawn = scene.objectMesh(id) ?? bad(`"${o.name}" isn't built yet.`)
      const S = paintSize({ paint })
      const { paint: had, ...rest } = paint.layers[i]
      const grid = gridOf(o), pictures = new StrokePictures(had, S)
      for (const st of req.strokes) {
        await projectStroke({
          camera: st.camera ?? view.camera, meshes: view.meshes, target: drawn.mesh, stroke: st.canvas, size: S, grid,
          land: (tile, x, y, piece) => pictures.add(tile, x, y, piece, !!st.erase)
        })
        if (req.strokes.length > 1) await breathe()
      }
      const ids = await pictures.store(grid * grid)
      if (onlyStrokes) {
        before = scene.snapshot()
        if (lookState(scene.getObject(id)) !== asked) bad(`"${o.name}" was changed while the stroke was being put on it. Try again.`)
      }
      const layer: PaintLayer = ids ? { ...rest, paint: ids } : rest
      paint.layers[i] = layer
      painted = { layer: layer.name, id: layer.id, coverage: 0 }
      paintedId = layer.id
    }
    scene.updateObject(id, { paint })
    const after = scene.getObject(id)!
    commitSceneEdit(scene, label, before)
    // The step is done: what comes next only looks, and must not take edits made meanwhile back with it.
    if (painted) painted.coverage = await coverageOf(scene, after, after.paint!.layers.find((l) => l.id === paintedId)!).catch(() => 0)
    return { object: id, ...(unwrap ? { unwrap } : {}), size: paintSize(after), ...(tilesOf(after) > 1 ? { tiles: tilesOf(after) } : {}), layers: (after.paint?.layers ?? []).map(layerOut), ...(painted ? { painted } : {}) }
  } catch (err) {
    // Nothing half-done stays behind.
    scene.load(before)
    throw err
  }
}

/**
 * The other visible objects on the layer, as occluders in object `id`'s own
 * space (true size, around its centre), for occlusion that includes them.
 */
export function occludersFor(scene: SceneLayer, id: string, hiddenToo = false): Array<Occluder & { id: string }> {
  const me = scene.objectMesh(id)
  const o = scene.getObject(id)
  if (!me || !o) return []
  me.mesh.updateWorldMatrix(true, false)
  const toMe = new Matrix4().makeScale(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d)).multiply(me.mesh.matrixWorld.clone().invert())
  const out: Array<Occluder & { id: string }> = []
  for (const other of scene.objects) {
    if (other.id === id || (!hiddenToo && other.visible === false)) continue
    const e = scene.objectMesh(other.id)
    if (!e || (!hiddenToo && !e.mesh.visible)) continue
    e.mesh.updateWorldMatrix(true, false)
    const matrix = toMe.clone().multiply(e.mesh.matrixWorld)
    out.push({ id: other.id, geometry: e.geometry, matrix, key: `${e.key}@${matrix.elements.map((v) => v.toFixed(3)).join(' ')}` })
  }
  return out
}

/** Object `from` as a bake source in object `id`'s own space. */
function bakeSource(scene: SceneLayer, id: string, from: string): BakeSource {
  if (from === id) bad('from must name another object: the detailed one to bake from.')
  if (!scene.getObject(from)) bad(`There is no object "${from}" on this 3D layer to bake from.`)
  const all = occludersFor(scene, id, true)
  return all.find((o) => o.id === from) ?? bad(`"${from}" isn't built yet.`)
}

/**
 * Makes the object's occlusion ray traced in the native core, when it has
 * Embree, before paint masks or node graphs read it (they read it at once,
 * and would otherwise use the GPU bake).
 */
export async function primeOcclusion(scene: SceneLayer, id: string): Promise<void> {
  const o = scene.getObject(id)
  const drawn = scene.objectMesh(id)
  if (!o || !drawn || !drawn.geometry.getAttribute('uv')) return
  const sizes = new Set([paintSize(o), 1024])
  const grid = gridOf(o)
  for (const S of sizes) for (const tile of usedTiles(drawn.geometry, grid)) {
    const d = bakeMaps(drawn.key, drawn.geometry, o.size, S, bakeTile(tile, grid))
    await bakeOcclusionNative(d, drawn.geometry, o.size, drawn.key, 96)
    d.forget?.()
  }
}

export interface BakeRequest {
  /** Bakes ambient occlusion into the model (glTF's occlusion map). Default false. */
  occlusion?: boolean
  /** Merges the paint layers into the model's own pictures. Default true. */
  flatten?: boolean
  /** Also saves the maps as PNG files here. */
  folder?: string
  /** Which maps to save: color, roughness, metalness, orm, normal, height, occlusion, curvature. Default all that exist. */
  maps?: string[]
  /** Ambient occlusion quality: directions sampled. Default 96. */
  rays?: number
  /** Other visible objects on the layer shade the occlusion too (contact shadows where parts touch). Needs the native core's Embree. Default false. */
  neighbours?: boolean
  /** A detailed object whose shape is baked into this one's normal map (high to low poly). Needs Embree. */
  from?: string
  /** How far out from this surface the rays start, and so how far the detail may lie from it, in canvas pixels. Default 4% of the longest side. */
  cage?: number
  /** Hides the detailed object after baking from it. Default true. */
  hideFrom?: boolean
}

export interface BakeResult {
  object: string
  size: number
  tiles?: number
  flattened: boolean
  occlusion: boolean
  /** How the occlusion was made: "embree" (ray traced in the native core) or "gpu". */
  occlusionEngine?: 'embree' | 'gpu'
  occlusionMs?: number
  /** A bake from a detailed object: the share of texels that found it, and how far the furthest lay. */
  fromDetail?: { object: string; hitShare: number; reach: number; ms: number }
  files?: string[]
  pictures: string[]
}

const MAP_NAMES = ['color', 'roughness', 'metalness', 'orm', 'normal', 'height', 'occlusion', 'curvature', 'thickness']

async function pngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
  if (!blob) throw new Error('Could not encode the map as PNG.')
  return new Uint8Array(await blob.arrayBuffer())
}

/** Lets the window draw and answer between two heavy steps. */
const breathe = (): Promise<void> => new Promise((done) => setTimeout(done, 0))

function greyCanvas(S: number, v: (i: number) => number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = c.height = S
  const ctx = c.getContext('2d')!
  const img = ctx.createImageData(S, S)
  for (let i = 0; i < S * S; i++) {
    const g = Math.round(clamp(v(i), 0, 1) * 255)
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = g
    img.data[i * 4 + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  return c
}

/**
 * Bakes the object's paint into its model's own pictures (colour, roughness
 * and metal, normal) and, if asked, ambient occlusion; then the paint layers
 * are gone and the model carries the look on its own, as one undo step.
 */
export async function bakeObject(scene: SceneLayer, id: string, req: BakeRequest = {}): Promise<BakeResult> {
  const o0 = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  await strokesReady(scene, id)
  const made = await ensurePaintable(scene, id, false)
  const before = scene.snapshot()
  try {
    if (made?.patch) scene.updateObject(id, made.patch)
    let fromDetail: BakeResult['fromDetail']
    if (req.from !== undefined) fromDetail = await bakeFromDetail(scene, id, String(req.from), req)
    const o = scene.getObject(id)!
    const drawn = scene.objectMesh(id) ?? bad(`"${o0.name}" isn't built yet.`)
    const S = paintSize(o), grid = gridOf(o)
    const flatten = req.flatten !== false
    const mesh = o.mesh ? getMesh(o.mesh) : undefined
    if (flatten && !mesh) bad(`"${o.name}" has no model to bake into.`)
    const api = req.folder ? (window.sxpaint ?? bad('Saving maps needs the sxpaint desktop app.')) : null
    const want = req.maps?.length ? req.maps.map(String) : MAP_NAMES
    for (const m of want) if (!MAP_NAMES.includes(m)) bad(`maps: "${m}" is unknown. Use any of: ${MAP_NAMES.join(', ')}.`)
    const rays = Math.max(16, Math.min(512, Math.round(req.rays ?? 96)))
    const others = req.occlusion && req.neighbours ? occludersFor(scene, id) : []
    const files: string[] = []
    const tileMaps: NonNullable<MeshAsset['tileMaps']> = Array.from({ length: grid * grid }, () => ({}))
    const names = new Set(['color', 'roughness-metal'])
    let occlusionEngine: BakeResult['occlusionEngine'], occlusionMs: number | undefined, occluded = false
    // One tile at a time, and nothing of it kept but its pictures.
    for (const tile of usedTiles(drawn.geometry, grid)) {
      let occ: Float32Array | undefined
      if (req.occlusion) {
        const bake = bakeMaps(drawn.key, drawn.geometry, o.size, S, bakeTile(tile, grid))
        const t0 = performance.now()
        let raw = await bakeOcclusionNative(bake, drawn.geometry, o.size, drawn.key, rays, others)
        if (raw) occlusionEngine = 'embree'
        else {
          if (req.neighbours) bad("Occlusion from neighbours needs the native core's Embree, which isn't installed.")
          raw = bakeOcclusion(bake, drawn.geometry, o.size, rays)
          occlusionEngine = 'gpu'
        }
        occlusionMs = (occlusionMs ?? 0) + Math.round(occlusionEngine === 'embree' ? lastNativeOcclusion.ms : performance.now() - t0)
        occ = raw
      }
      const pics = (await sliced(paintTile(o, drawn.geometry, drawn.key, tile, { occlusion: occ })))!
      occluded ||= pics.occlusion
      if (pics.normal) names.add('normal')
      if (flatten) {
        tileMaps[tile] = { map: await pngUrl(pics.color), ormMap: await pngUrl(pics.orm), ...(pics.normal ? { normalMap: await pngUrl(pics.normal) } : {}) }
      }
      if (api) files.push(...(await saveMaps(scene, id, req, want, pics, grid > 1 ? `-tile${tile + 1}` : '', occ, api)))
      await breathe()
    }
    const pictures = [...names, ...(occluded ? ['occlusion'] : [])]
    // flatten: false only saves the maps, occlusion included.
    if (flatten) {
      const { map: _map, ormMap: _orm, tileMaps: _tiles, occlusion: _occ, ...rest } = mesh!
      const one = grid === 1
      const asset: MeshAsset = { ...rest, ...(one ? { map: tileMaps[0].map, ormMap: tileMaps[0].ormMap } : { tileMaps }), ...(occluded ? { occlusion: true } : { occlusion: undefined }) }
      if (one && tileMaps[0].normalMap) asset.normalMap = tileMaps[0].normalMap
      if (names.has('normal')) asset.normalScale = undefined
      // The pictures hold the whole look now: the material's own colour and numbers step aside.
      const baked = addMesh(asset)
      await sendMeshTextures(baked)
      scene.updateObject(id, {
        mesh: baked,
        color: '#ffffff',
        material: { ...(o.material ?? {}), roughness: 1, metalness: 1, textures: undefined },
        paint: { ...(o.paint?.size ? { size: o.paint.size } : {}), ...(grid > 1 ? { tiles: grid * grid } : {}), layers: [] }
      })
    }
    commitSceneEdit(scene, `Bake ${o.name}`, before)
    return {
      object: id, size: S, ...(grid > 1 ? { tiles: grid * grid } : {}), flattened: flatten, occlusion: occluded, ...(occlusionEngine ? { occlusionEngine, occlusionMs } : {}),
      ...(fromDetail ? { fromDetail } : {}), ...(req.folder ? { files } : {}), pictures: flatten ? pictures : []
    }
  } catch (err) {
    scene.load(before)
    throw err
  }
}

/** Loads a mesh's pictures and sends them to the graphics card one at a time, so the first frame with them doesn't stand still. */
async function sendMeshTextures(id: string): Promise<void> {
  const textures = Array.from({ length: getMesh(id)?.tileMaps?.length ?? 1 }, (_, tile) => (['map', 'ormMap', 'normalMap'] as const).map((which) => meshTexture(id, which, tile))).flat()
  await meshTexturesReady()
  for (const t of textures) {
    if (!t?.image) continue
    getRenderer()?.initTexture(t)
    await breathe()
  }
}

/** Saves one tile's maps as PNG files and returns their paths. */
async function saveMaps(
  scene: SceneLayer, id: string, req: BakeRequest, want: string[], pics: PaintPictures, suffix: string, occ: Float32Array | undefined, api: NonNullable<Window['sxpaint']>
): Promise<string[]> {
  const S = pics.size, { bake, height } = pics
  const o = scene.getObject(id)!
  const folder = req.folder!.replace(/[\\/]+$/, '')
  const sep = folder.includes('\\') ? '\\' : '/'
  const stem = (o.name || 'model').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'model'
  const near = (i: number): number => (bake.fillFrom[i] >= 0 ? bake.fillFrom[i] : i)
  const channel = (c: number): HTMLCanvasElement => {
    const d = pics.orm.getContext('2d')!.getImageData(0, 0, S, S).data
    return greyCanvas(S, (i) => d[i * 4 + c] / 255)
  }
  // Made one after another as they are saved: a set of 4096 px pictures is a lot to hold at once.
  const outs: [string, () => HTMLCanvasElement | null | Promise<HTMLCanvasElement | null>][] = [
    ['color', () => pics.color],
    ['orm', () => pics.orm],
    ['roughness', () => channel(1)],
    ['metalness', () => channel(2)],
    ['normal', () => pics.normal],
    ['height', () => (height ? greyCanvas(S, (i) => 0.5 + height[i] / 2) : null)],
    ['occlusion', () => (occ ? greyCanvas(S, (i) => occ[near(i)]) : pics.occlusion ? channel(0) : null)],
    ['curvature', () => { const c = bake.curvature; return greyCanvas(S, (i) => { const v = c[near(i)]; return 0.5 + 0.5 * (v > 0 ? v / bake.edgeScale : v / bake.cavityScale) }) }],
    ['thickness', () => thicknessCanvas(scene, id, bake, !!req.maps?.includes('thickness'))]
  ]
  const files: string[] = []
  for (const [name, make] of outs) {
    if (!want.includes(name)) continue
    const canvas = await make()
    if (!canvas) continue
    const file = `${folder}${sep}${stem}${suffix}-${name}.png`
    await api.writeFile(file, await pngBytes(canvas))
    files.push(file)
    await breathe()
  }
  return files
}

/** The thickness map as a picture (white thick), or null without Embree, unless it was asked for by name. */
async function thicknessCanvas(scene: SceneLayer, id: string, d: BakeData, asked: boolean): Promise<HTMLCanvasElement | null> {
  const o = scene.getObject(id)!
  const drawn = scene.objectMesh(id)!
  const t = await bakeThicknessNative(d, drawn.geometry, o.size, drawn.key)
  if (!t) return asked ? bad("A thickness map needs the native core's Embree, which isn't installed.") : null
  return greyCanvas(d.size, (i) => t.value[d.fillFrom[i] >= 0 ? d.fillFrom[i] : i])
}

/**
 * Bakes a detailed object's shape into object `id`'s normal map (high to low
 * poly) and, unless asked not to, hides the detailed one. Part of the bake's
 * undo step.
 */
async function bakeFromDetail(scene: SceneLayer, id: string, from: string, req: BakeRequest): Promise<NonNullable<BakeResult['fromDetail']>> {
  let o = scene.getObject(id)!
  if (!(await nativeHasEmbreeSafe())) bad("Baking from a detailed object needs the native core's Embree, which isn't installed.")
  // The normal map belongs to a model: a built-in shape becomes one first.
  if (!o.mesh) {
    const { patch } = await unwrapObject(scene, id, { force: true })
    if (patch) scene.updateObject(id, patch)
    o = scene.getObject(id)!
  }
  const mesh = o.mesh ? getMesh(o.mesh) : undefined
  if (!mesh) bad(`"${o.name}" has no model to bake into.`)
  const drawn = scene.objectMesh(id) ?? bad(`"${o.name}" isn't built yet.`)
  const S = paintSize(o), grid = gridOf(o)
  const cage = req.cage !== undefined ? Math.max(0.01, Number(req.cage)) : Math.max(o.size.w, o.size.h, o.size.d, 1) * 0.04
  if (!Number.isFinite(cage)) bad('cage must be a number of canvas pixels.')
  const source = bakeSource(scene, id, from)
  const tileMaps = Array.from({ length: grid * grid }, (_, i) => ({ ...mesh.tileMaps?.[i] }))
  const tiles = usedTiles(drawn.geometry, grid)
  let normalMap = '', hits = 0, texels = 0, reach = 0, ms = 0
  for (const tile of tiles) {
    const d = bakeMaps(drawn.key, drawn.geometry, o.size, S, bakeTile(tile, grid))
    const res = await bakeNormalsFromNative(d, source, cage)
    if (!res) bad("Baking from a detailed object needs the native core's Embree, which isn't installed.")
    let on = 0
    for (const c of d.covered) on += c
    hits += res.hitShare * on
    texels += on
    reach = Math.max(reach, res.reach)
    ms += res.ms
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = S
    canvas.getContext('2d')!.putImageData(new ImageData(res.normal, S, S), 0, 0)
    tileMaps[tile].normalMap = normalMap = await pngUrl(canvas)
    await breathe()
  }
  const hitShare = hits / Math.max(1, texels)
  if (hitShare < 0.02) bad(`Almost no rays found "${scene.getObject(from)!.name}" within ${cage.toFixed(1)} px of "${o.name}": place the two over each other, or give a larger cage.`)
  scene.updateObject(id, { mesh: addMesh({ ...mesh, ...(grid > 1 ? { tileMaps } : { normalMap }), normalScale: undefined }) })
  if (req.hideFrom !== false) scene.updateObject(from, { visible: false })
  // The paint is composited over these normals next.
  for (let tile = 0; tile < grid * grid; tile++) meshTexture(scene.getObject(id)!.mesh, 'normalMap', tile)
  await meshTexturesReady()
  return { object: from, hitShare: +hitShare.toFixed(3), reach: +reach.toFixed(2), ms: Math.round(ms) }
}

async function nativeHasEmbreeSafe(): Promise<boolean> {
  try {
    return await nativeHasEmbree()
  } catch {
    return false
  }
}
