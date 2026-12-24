// The asset library: pieces of 3D scenes saved with a name, tags and a
// thumbnail, placed again by name. An asset may have slots (a "logo" part):
// placing it with a logo, an SVG or a line of text puts that artwork, extruded,
// where the slot's placeholder was. The starter kit (coins, podium cards, gift
// boxes, link cards, banner holders, social tiles) is built in; the user's own
// assets live in the app's data folder.

import type { AssetKind, AssetRecord, AssetSummary } from '../../../shared/ipc'
import { newId } from '../engine/geom'
import { Layer } from '../engine/layer'
import { lookPatch } from './api'
import { MATERIAL_LIBRARY } from './materials'
import { loadData, saveData } from './data-store'
import { graphObjects, graphsFor, withObjects } from './geo/refs'
import { loadGraphs, saveGraphs } from './geo/store'
import { loadMeshes, saveMeshes } from './mesh-store'
import { SCENE_VERSION } from './migrate'
import { makeDoodle, visibleCenter, ensureScene } from './objects'
import { fitParts, loadPicture, outlineFont, svgParts, textParts, traceParts, type OutlinePart } from './outlines'
import { SceneLayer } from './scene-layer'
import { sceneEdit, selectNode } from './state'
import { DEFAULT_LIGHTING, type GroupData, type LightData, type ObjectData, type Vec2, type Vec3 } from './types'

export interface AssetData {
  version: number
  objects: ObjectData[]
  groups: GroupData[]
  lights?: LightData[]
  meshes?: Record<string, unknown>
  /** Skin weights and other number arrays (see data-store.ts). */
  data?: Record<string, string>
  /** Geometry graphs its objects run. */
  graphs?: Record<string, unknown>
  /** The middle of what was saved, in the coordinates its parts are given in. */
  anchor: Vec3
  size: { w: number; h: number; d: number }
  /** Slot name to the id of the placeholder object it replaces. */
  slots: Record<string, string>
  /** The parts a placement's `material` and `color` restyle. */
  body: string[]
  /** How it is turned when placed, unless the placement says otherwise. */
  tilt?: Vec3
}

export type AssetEntry = AssetSummary & { builtin: boolean }

// ── Starter kit ────────────────────────────────────────────────────────────

function circle(r: number, cx = 0, cy = 0, n = 96): Vec2[] {
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2
    return { x: +(cx + Math.cos(a) * r).toFixed(2), y: +(cy + Math.sin(a) * r).toFixed(2) }
  })
}

function roundRect(w: number, h: number, r: number, cx = 0, cy = 0, n = 10): Vec2[] {
  const rr = Math.min(r, w / 2, h / 2)
  const out: Vec2[] = []
  const corners: [number, number, number][] = [
    [cx + w / 2 - rr, cy - h / 2 + rr, -Math.PI / 2],
    [cx + w / 2 - rr, cy + h / 2 - rr, 0],
    [cx - w / 2 + rr, cy + h / 2 - rr, Math.PI / 2],
    [cx - w / 2 + rr, cy - h / 2 + rr, Math.PI]
  ]
  for (const [x, y, a0] of corners) {
    for (let i = 0; i <= n; i++) {
      const a = a0 + (i / n) * (Math.PI / 2)
      out.push({ x: +(x + Math.cos(a) * rr).toFixed(2), y: +(y + Math.sin(a) * rr).toFixed(2) })
    }
  }
  return out
}

function preset(id: string): Pick<ObjectData, 'color' | 'finish' | 'material'> {
  const m = MATERIAL_LIBRARY.find((p) => p.id === id)!
  return { color: m.color ?? '#cccccc', finish: m.finish, ...(m.material ? { material: { ...m.material } } : {}) }
}

const ZERO = { x: 0, y: 0, z: 0 }

/** A front-facing extruded outline: z is its middle, depth its thickness. */
function slab(name: string, points: Vec2[], depth: number, z: number, look: Pick<ObjectData, 'color' | 'finish' | 'material'>, opts: { bevel?: number; holes?: Vec2[][]; edge?: 'soft' | 'sharp' } = {}): ObjectData {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  for (const p of points) {
    x0 = Math.min(x0, p.x)
    x1 = Math.max(x1, p.x)
    y0 = Math.min(y0, p.y)
    y1 = Math.max(y1, p.y)
  }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2
  const rel = (p: Vec2): Vec2 => ({ x: +(p.x - cx).toFixed(2), y: +(p.y - cy).toFixed(2) })
  return {
    id: `kit-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name,
    shape: 'doodle',
    position: { x: cx, y: cy, z },
    rotation: { ...ZERO },
    size: { w: x1 - x0, h: y1 - y0, d: depth },
    bevel: opts.bevel ?? Math.min(12, depth * 0.3),
    edge: opts.edge ?? 'soft',
    points: points.map(rel),
    ...(opts.holes?.length ? { holes: opts.holes.map((h) => h.map(rel)) } : {}),
    ...look
  }
}

function box(name: string, at: Vec3, size: { w: number; h: number; d: number }, round: number, look: Pick<ObjectData, 'color' | 'finish' | 'material'>): ObjectData {
  return { id: `kit-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, name, shape: 'cube', position: { ...at }, rotation: { ...ZERO }, size: { ...size }, round, ...look }
}

const SLOT_LOOK = (color: string): Pick<ObjectData, 'color' | 'finish' | 'material'> => ({ color, finish: 'soft-plastic', material: { roughness: 0.55 } })

interface KitDef {
  id: string
  name: string
  tags: string[]
  objects: ObjectData[]
  slots: Record<string, string>
  body: string[]
  tilt?: Vec3
}

function kitDefs(): KitDef[] {
  const gold = preset('gold')
  const coinBody = slab('Coin body', circle(150), 40, 0, gold, { bevel: 14 })
  const coinRim = slab('Coin rim', circle(150), 10, 22, gold, { bevel: 4, holes: [circle(126).reverse()] })
  const coinSlot = slab('Logo slot', circle(84), 6, 22, SLOT_LOOK('#b8892f'), { bevel: 2 })

  const cardLook = { color: '#232838', finish: 'soft-plastic' as const, material: { roughness: 0.5, clearcoat: 0.3, clearcoatRoughness: 0.3 } }
  const podiumBody = slab('Card', roundRect(260, 340, 40, 0, -20), 30, 0, cardLook, { bevel: 10 })
  const podiumPanel = slab('Panel', roundRect(216, 150, 24, 0, 40), 6, 16, { color: '#2d3346', finish: 'soft-plastic', material: { roughness: 0.6 } }, { bevel: 2 })
  const podiumBase = slab('Base', roundRect(300, 70, 26, 0, 175), 70, 0, preset('silver'), { bevel: 12 })
  const podiumSlot = slab('Logo slot', circle(52, 0, -92), 6, 16, SLOT_LOOK('#394058'), { bevel: 2 })

  const red = { color: '#d8343f', finish: 'soft-plastic' as const, material: { roughness: 0.45 } }
  const ribbon = { color: '#f2c25a', finish: 'satin-metal' as const, material: { roughness: 0.32 } }
  const giftBox = box('Box', { x: 0, y: 30, z: 0 }, { w: 220, h: 170, d: 220 }, 16, red)
  const giftLid = box('Lid', { x: 0, y: -66, z: 0 }, { w: 238, h: 48, d: 238 }, 14, red)
  const ribbonA = box('Ribbon front', { x: 0, y: 6, z: 0 }, { w: 40, h: 220, d: 242 }, 4, ribbon)
  const ribbonB = box('Ribbon side', { x: 0, y: 6, z: 0 }, { w: 242, h: 220, d: 40 }, 4, ribbon)
  const bowL: ObjectData = { id: 'kit-bow-left', name: 'Bow left', shape: 'torus', position: { x: -36, y: -112, z: 0 }, rotation: { x: 0, y: 0, z: 0.5 }, size: { w: 80, h: 56, d: 26 }, ...ribbon }
  const bowR: ObjectData = { id: 'kit-bow-right', name: 'Bow right', shape: 'torus', position: { x: 36, y: -112, z: 0 }, rotation: { x: 0, y: 0, z: -0.5 }, size: { w: 80, h: 56, d: 26 }, ...ribbon }

  const linkBody = slab('Card', roundRect(440, 124, 32), 18, 0, cardLook, { bevel: 6 })
  const linkSlot = slab('Logo slot', roundRect(84, 84, 22, -154, 0), 6, 10, SLOT_LOOK('#394058'), { bevel: 2 })

  const frameLook = preset('brushed-steel')
  const bannerFrame = slab('Frame', roundRect(660, 230, 44), 34, 0, frameLook, { bevel: 10, holes: [roundRect(600, 170, 28).reverse()] })
  const bannerPanel = slab('Banner', roundRect(612, 182, 30), 8, -10, { color: '#161a24', finish: 'matte', material: { roughness: 0.85 } }, { bevel: 2 })
  const bannerSlot = slab('Logo slot', circle(54, -226, 0), 6, -3, SLOT_LOOK('#2b3142'), { bevel: 2 })

  const tileLook = { color: '#2a2f3d', finish: 'soft-plastic' as const, material: { roughness: 0.42, clearcoat: 0.4, clearcoatRoughness: 0.25 } }
  const tileBody = slab('Tile', roundRect(220, 220, 58), 44, 0, tileLook, { bevel: 16 })
  const tileSlot = slab('Logo slot', roundRect(124, 124, 34), 6, 23, SLOT_LOOK('#3a4152'), { bevel: 2 })

  return [
    { id: 'kit-coin', name: 'Coin', tags: ['coin', 'token', 'reward', 'milestone', 'gold'], objects: [coinBody, coinRim, coinSlot], slots: { logo: coinSlot.id }, body: [coinBody.id, coinRim.id] },
    { id: 'kit-podium-card', name: 'Podium card', tags: ['podium', 'card', 'leaderboard', 'rank'], objects: [podiumBody, podiumPanel, podiumBase, podiumSlot], slots: { logo: podiumSlot.id }, body: [podiumBase.id] },
    { id: 'kit-gift-box', name: 'Gift box', tags: ['gift', 'box', 'present', 'reward'], objects: [giftBox, giftLid, ribbonA, ribbonB, bowL, bowR], slots: {}, body: [giftBox.id, giftLid.id], tilt: { x: 0.42, y: -0.62, z: 0 } },
    { id: 'kit-link-card', name: 'Link card', tags: ['card', 'link', 'button', 'social'], objects: [linkBody, linkSlot], slots: { logo: linkSlot.id }, body: [linkBody.id] },
    { id: 'kit-banner-holder', name: 'Banner holder', tags: ['banner', 'frame', 'holder', 'sign'], objects: [bannerPanel, bannerFrame, bannerSlot], slots: { logo: bannerSlot.id }, body: [bannerFrame.id] },
    { id: 'kit-social-tile', name: 'Social tile', tags: ['social', 'tile', 'icon', 'app'], objects: [tileBody, tileSlot], slots: { logo: tileSlot.id }, body: [tileBody.id] }
  ]
}

let builtins: AssetRecord[] | null = null

function builtinAssets(): AssetRecord[] {
  if (builtins) return builtins
  builtins = kitDefs().map((k) => {
    const data: AssetData = {
      version: SCENE_VERSION,
      objects: k.objects,
      groups: [],
      anchor: { ...ZERO },
      size: kitSize(k.objects),
      slots: k.slots,
      body: k.body,
      ...(k.tilt ? { tilt: k.tilt } : {})
    }
    return { id: k.id, name: k.name, kind: 'group' as AssetKind, tags: k.tags, created: 0, slots: Object.keys(k.slots), data: data as unknown as Record<string, unknown> }
  })
  return builtins
}

function kitSize(objects: ObjectData[]): { w: number; h: number; d: number } {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity
  for (const o of objects) {
    x0 = Math.min(x0, o.position.x - o.size.w / 2)
    x1 = Math.max(x1, o.position.x + o.size.w / 2)
    y0 = Math.min(y0, o.position.y - o.size.h / 2)
    y1 = Math.max(y1, o.position.y + o.size.h / 2)
    z0 = Math.min(z0, o.position.z - o.size.d / 2)
    z1 = Math.max(z1, o.position.z + o.size.d / 2)
  }
  return { w: x1 - x0, h: y1 - y0, d: z1 - z0 }
}

// ── Listing and finding ───────────────────────────────────────────────────

const thumbs = new Map<string, string>()

export async function listAssets(query?: string, tag?: string): Promise<AssetEntry[]> {
  const mine = (await window.sxpaint?.listAssets()) ?? []
  const all: AssetEntry[] = [
    ...mine.map((a) => ({ ...a, builtin: false })),
    ...builtinAssets().map(({ data: _data, ...a }) => ({ ...a, thumb: thumbs.get(a.id), builtin: true }))
  ]
  const q = query?.trim().toLowerCase()
  const t = tag?.trim().toLowerCase()
  return all.filter((a) => (!q || a.name.toLowerCase().includes(q) || a.tags.some((x) => x.toLowerCase().includes(q))) && (!t || a.tags.some((x) => x.toLowerCase() === t)))
}

/** An asset by id, or by name (case ignored): the user's own first. */
export async function findAsset(ref: string): Promise<AssetRecord> {
  const key = String(ref ?? '').trim()
  if (!key) throw new Error('Give the asset\'s name or id.')
  const kit = builtinAssets().find((a) => a.id === key)
  if (kit) return kit
  if (/^[a-z0-9_-]{1,64}$/i.test(key)) {
    const own = await window.sxpaint?.getAsset(key)
    if (own) return own
  }
  const lower = key.toLowerCase()
  const mine = (await window.sxpaint?.listAssets()) ?? []
  const named = mine.find((a) => a.name.toLowerCase() === lower)
  if (named) {
    const own = await window.sxpaint!.getAsset(named.id)
    if (own) return own
  }
  const kitNamed = builtinAssets().find((a) => a.name.toLowerCase() === lower) ?? builtinAssets().find((a) => a.name.toLowerCase().includes(lower) || a.tags.includes(lower))
  if (kitNamed) return kitNamed
  const near = [...mine.map((a) => a.name), ...builtinAssets().map((a) => a.name)].slice(0, 30)
  throw new Error(`There is no asset "${key}". Assets: ${near.join(', ')}.`)
}

// ── Thumbnails ─────────────────────────────────────────────────────────────

const THUMB = 160

/** Draws an asset small, in a scene of its own. */
export async function renderThumb(data: AssetData): Promise<string> {
  const layer = new Layer(THUMB * 2, THUMB * 2, 'thumb', '3d')
  const longest = Math.max(data.size.w, data.size.h, data.size.d * 0.6, 1)
  const wrap: GroupData = { id: 'thumb-wrap', name: 'wrap', position: { x: THUMB, y: THUMB, z: 0 }, pivot: { ...data.anchor }, rotation: { ...(data.tilt ?? ZERO) }, scale: (THUMB * 1.45) / longest }
  const scene = new SceneLayer(layer, {
    version: SCENE_VERSION,
    objects: data.objects.map((o) => ({ ...o, ...(o.parent ? {} : { parent: wrap.id }) })),
    groups: [wrap, ...data.groups.map((g) => ({ ...g, ...(g.parent ? {} : { parent: wrap.id }) }))],
    ...(data.meshes ? { meshes: data.meshes } : {}),
    ...(data.data ? { data: data.data } : {}),
    lighting: { ...DEFAULT_LIGHTING, shadows: false },
    view: { yaw: 0, pitch: 0 },
    render: { quality: 'high', samples: 4, contact: 0.5, softness: 3, shadow: 0, bloom: 0, bloomRadius: 0.2, bounces: 4, denoise: true }
  } as never)
  try {
    await scene.drawSoon(4)
    const out = document.createElement('canvas')
    out.width = THUMB
    out.height = THUMB
    const ctx = out.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(layer.canvas, 0, 0, THUMB, THUMB)
    return out.toDataURL('image/png')
  } finally {
    scene.dispose()
  }
}

/** Thumbnails for the built-in kit, made the first time they are asked for. */
/** An asset's thumbnail as a PNG data URL: saved with it, or drawn for the kit. */
export async function assetThumb(ref: string): Promise<{ id: string; name: string; thumb: string }> {
  const rec = await findAsset(ref)
  const thumb = rec.thumb ?? (await builtinThumb(rec.id)) ?? (await renderThumb(rec.data as unknown as AssetData))
  return { id: rec.id, name: rec.name, thumb }
}

export async function builtinThumb(id: string): Promise<string | undefined> {
  const known = thumbs.get(id)
  if (known) return known
  const rec = builtinAssets().find((a) => a.id === id)
  if (!rec) return undefined
  const t = await renderThumb(rec.data as unknown as AssetData)
  thumbs.set(id, t)
  return t
}

// ── Saving ─────────────────────────────────────────────────────────────────

export interface SaveAssetSpec {
  name: string
  /** Objects and groups to save; default the whole layer. */
  ids?: string[]
  tags?: string[]
  /** Parts that can be swapped when placing it: slot name to object id ({ logo: "obj-…" }). */
  slots?: Record<string, string>
  /** Save the layer's lights and lighting instead of objects. */
  kind?: 'lights'
}

export async function saveAsset(scene: SceneLayer, spec: SaveAssetSpec): Promise<AssetEntry> {
  const api = window.sxpaint
  if (!api) throw new Error('Saving assets needs the sxpaint desktop app.')
  const name = String(spec.name ?? '').trim().slice(0, 60)
  if (!name) throw new Error('name is required.')
  const tags = (spec.tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 12)
  const data = spec.kind === 'lights' ? lightsData(scene) : nodesData(scene, spec.ids, spec.slots ?? {})
  const id = `a-${newId().replace(/[^a-z0-9]/gi, '').slice(-12)}`
  const kind: AssetKind = spec.kind === 'lights' ? 'lights' : spec.ids?.length ? (data.objects.length === 1 && !data.groups.length ? 'object' : 'group') : 'scene'
  const thumb = spec.kind === 'lights' ? undefined : await renderThumb(data)
  const rec: AssetRecord = { id, name, kind, tags, created: Date.now(), thumb, slots: Object.keys(data.slots), data: data as unknown as Record<string, unknown> }
  // Saving under a name used before replaces that asset.
  const mine = await api.listAssets()
  for (const old of mine.filter((a) => a.name.toLowerCase() === name.toLowerCase())) await api.deleteAsset(old.id)
  await api.saveAsset(rec)
  const { data: _d, ...summary } = rec
  return { ...summary, builtin: false }
}

function nodesData(scene: SceneLayer, ids: string[] | undefined, slots: Record<string, string>): AssetData {
  const roots = ids?.length ? [...new Set(ids)] : [...scene.objects.filter((o) => !o.parent).map((o) => o.id), ...scene.groups.filter((g) => !g.parent).map((g) => g.id)]
  if (!roots.length) throw new Error('There is nothing on this 3D layer to save.')
  const groupIds = new Set<string>()
  const objectIds = new Set<string>()
  const take = (id: string): void => {
    const kind = scene.nodeKind(id)
    if (kind === 'object') objectIds.add(id)
    else if (kind === 'group') {
      groupIds.add(id)
      for (const g of scene.groups) if (g.parent === id) take(g.id)
      for (const o of scene.objects) if (o.parent === id) take(o.id)
    } else throw new Error(`"${id}" is not an object or group on this 3D layer.`)
  }
  roots.forEach(take)
  for (const id of roots) {
    const parent = scene.getObject(id)?.parent ?? scene.getGroup(id)?.parent
    if (parent && !groupIds.has(parent)) throw new Error(`"${id}" is inside the group "${scene.getGroup(parent)?.name ?? parent}". Save the whole group (its id is ${parent}).`)
  }
  for (const [slot, oid] of Object.entries(slots)) if (!objectIds.has(oid)) throw new Error(`The ${slot} slot must be one of the objects saved; "${oid}" isn't.`)
  const objects = scene.objects.filter((o) => objectIds.has(o.id)).map((o) => JSON.parse(JSON.stringify(o)) as ObjectData)
  const groups = scene.groups.filter((g) => groupIds.has(g.id)).map((g) => ({ ...JSON.parse(JSON.stringify(g)), collapsed: undefined }) as GroupData)
  // What a graph or a boolean uses has to come along, or it would be missing where the asset is placed.
  for (const o of objects) for (const m of o.modifiers ?? []) for (const id of [m.object, ...graphObjects(m)]) {
    if (id && !objectIds.has(id) && !groupIds.has(id)) throw new Error(`"${o.name}" uses "${scene.getObject(id)?.name ?? scene.getGroup(id)?.name ?? id}", which isn't among what is saved. Save them together (a group of both), or apply that step first.`)
  }
  const graphs = graphsFor(objects)
  const { center, size } = scene.nodesBox(roots)
  const meshIds = objects.flatMap((o) => [o.mesh, o.multires?.cage, ...(o.shapeKeys ?? []).map((k) => k.mesh)].filter((m): m is string => !!m))
  const slotIds = new Set(Object.values(slots))
  return {
    version: SCENE_VERSION,
    objects,
    groups,
    ...(meshIds.length ? { meshes: saveMeshes(meshIds) as Record<string, unknown> } : {}),
    ...(objects.some((o) => o.skin) ? { data: saveData(objects.flatMap((o) => (o.skin ? [o.skin.weights] : []))) } : {}),
    ...(graphs.length ? { graphs: saveGraphs(graphs) as Record<string, unknown> } : {}),
    anchor: center,
    size,
    slots: { ...slots },
    body: objects.filter((o) => !slotIds.has(o.id)).map((o) => o.id)
  }
}

function lightsData(scene: SceneLayer): AssetData {
  const d = scene.serialize()
  if (!d.lights?.length) throw new Error('This 3D layer has no lights to save. Add lights first (add_3d_light).')
  return {
    version: SCENE_VERSION,
    objects: [],
    groups: [],
    lights: d.lights,
    anchor: { x: scene.width / 2, y: scene.height / 2, z: 0 },
    size: { w: scene.width, h: scene.height, d: 0 },
    slots: {},
    body: [],
    lighting: d.lighting
  } as AssetData & { lighting: unknown }
}

// ── Placing ────────────────────────────────────────────────────────────────

export interface PlaceAssetSpec {
  /** The asset's name or id. */
  asset: string
  x?: number
  y?: number
  z?: number
  /** Longest side, pixels. Default its saved size. */
  size?: number
  /** Degrees, like add_3d_object's. Default the asset's own tilt. */
  rotation?: { x?: number; y?: number; z?: number }
  /** A library material for its body ("gold", "silver", "bronze"...). */
  material?: string
  color?: string
  /** Fills the logo slot: an .svg, .png or .jpg path, or SVG markup. */
  logo?: string
  /** Fills the logo slot with 3D text instead. */
  text?: string
  font?: string
  /** Colour of what fills the slot. Default the slot's own. */
  logo_color?: string
  name?: string
}

export interface PlaceResult {
  id: string
  kind: 'group' | 'object'
  asset: string
  parts: number
  filled: string[]
  skipped: string[]
}

async function slotParts(spec: PlaceAssetSpec): Promise<{ parts: OutlinePart[]; skipped: string[] }> {
  if (spec.text !== undefined) {
    const { font } = await outlineFont(spec.font, 700, false)
    return textParts(font, { text: spec.text })
  }
  const logo = String(spec.logo).trim()
  if (logo.startsWith('<')) return svgParts(logo)
  if (/\.svg$/i.test(logo)) {
    const f = await window.sxpaint?.readFile(logo)
    if (!f) throw new Error(`Couldn't read ${logo}.`)
    return svgParts(new TextDecoder().decode(f.data))
  }
  return traceParts(await loadPicture(logo), {})
}

export async function placeAsset(spec: PlaceAssetSpec, target?: SceneLayer | null): Promise<PlaceResult> {
  const rec = await findAsset(spec.asset)
  const data = rec.data as unknown as AssetData & { lighting?: Record<string, unknown> }
  const scene = target ?? ensureScene()
  if (rec.kind === 'lights') return placeLights(scene, rec, data)
  if (data.meshes) loadMeshes(data.meshes)
  if (data.data) loadData(data.data)
  if (data.graphs) loadGraphs(data.graphs)

  // Fresh ids, with parents, slots, bones, skins and constraint targets following.
  const ids = new Map<string, string>()
  for (const g of data.groups) {
    ids.set(g.id, newId('grp'))
    for (const b of g.bones ?? []) ids.set(b.id, newId('bone'))
  }
  for (const o of data.objects) ids.set(o.id, newId('obj'))
  const same = (id: string): string => ids.get(id) ?? id
  const relink = <T extends { constraints?: ObjectData['constraints'] }>(n: T): T =>
    n.constraints ? { ...n, constraints: n.constraints.map((c) => ({ ...c, id: newId('con'), ...(c.target ? { target: same(c.target) } : {}) })) } : n
  const at = { x: spec.x ?? visibleCenter().x, y: spec.y ?? visibleCenter().y, z: spec.z ?? 0 }
  const longest = Math.max(data.size.w, data.size.h, 1)
  const scale = typeof spec.size === 'number' && spec.size > 0 ? spec.size / longest : 1
  const deg = (v: number | undefined, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? (v * Math.PI) / 180 : fallback)
  const tilt = data.tilt ?? ZERO
  const rotation = spec.rotation ? { x: deg(spec.rotation.x, 0), y: deg(spec.rotation.y, 0), z: deg(spec.rotation.z, 0) } : { ...tilt }
  const wrap: GroupData = { id: newId('grp'), name: (spec.name?.trim() || rec.name).slice(0, 80), position: at, pivot: { ...data.anchor }, rotation, scale }

  const body = new Set(data.body)
  const slotOf = new Map(Object.entries(data.slots).map(([k, v]) => [v, k]))
  const filling = spec.logo !== undefined || spec.text !== undefined
  const skipped: string[] = []
  const filled: string[] = []
  const objects: ObjectData[] = []
  for (const o of data.objects) {
    const copy: ObjectData = relink({ ...JSON.parse(JSON.stringify(o)), id: ids.get(o.id)!, parent: o.parent ? ids.get(o.parent) : wrap.id })
    // Its steps use the asset's own copies of what they name.
    if (copy.modifiers) copy.modifiers = copy.modifiers.map((m) => ({ ...withObjects(m, same), id: newId('mod'), ...(m.object ? { object: same(m.object) } : {}) }))
    if (copy.skin) copy.skin = { ...copy.skin, rig: same(copy.skin.rig), bones: copy.skin.bones.map(same) }
    if (body.has(o.id)) {
      if (spec.material) Object.assign(copy, await lookPatch(copy, { preset: spec.material, merge: false }))
      if (spec.color) copy.color = spec.color
    }
    if (filling && slotOf.get(o.id) === 'logo') {
      // The placeholder gives the place, size, depth and look; the artwork takes its spot.
      const { parts, skipped: s } = await slotParts(spec)
      skipped.push(...s)
      const fit = 0.86 * Math.min(o.size.w, o.size.h)
      const placed = fitParts(parts, { x: o.position.x, y: o.position.y }, fit)
      let made = 0
      for (const part of placed) {
        const d = makeDoodle(scene, part.points, 'soft', { color: spec.logo_color ?? (spec.text !== undefined ? copy.color : part.color ?? copy.color), finish: copy.finish, z: o.position.z + o.size.d * 0.25, holes: part.holes, exact: true, bevel: Math.min(2, o.size.d * 0.3), depth: o.size.d * 1.5 })
        if (!d) continue
        objects.push({ ...d, name: spec.text !== undefined ? 'Text' : `Logo ${++made}`, parent: copy.parent, rotation: { ...o.rotation }, ...(copy.material ? { material: { ...copy.material } } : {}) })
      }
      if (made) {
        filled.push('logo')
        // A flat backing keeps the slot's shape behind the artwork.
        copy.name = 'Logo backing'
        copy.size = { ...copy.size, d: Math.max(1, copy.size.d * 0.5) }
        copy.position = { ...copy.position, z: copy.position.z - copy.size.d * 0.5 }
      } else skipped.push('the logo had nothing large enough to extrude at the slot\'s size')
    }
    objects.push(copy)
  }
  const groups = data.groups.map((g) =>
    relink({
      ...g,
      id: ids.get(g.id)!,
      parent: g.parent ? ids.get(g.parent) : wrap.id,
      ...(g.bones
        ? {
            bones: g.bones.map((b) => ({
              ...JSON.parse(JSON.stringify(b)),
              id: same(b.id),
              parent: b.parent ? same(b.parent) : undefined,
              ...(b.ik ? { ik: { ...b.ik, target: same(b.ik.target), ...(b.ik.pole ? { pole: same(b.ik.pole) } : {}) } } : {})
            }))
          }
        : {})
    })
  )

  sceneEdit(scene, `Place ${rec.name}`, () => {
    scene.addGroup(wrap)
    for (const g of groups) scene.addGroup(g)
    for (const o of objects) scene.addObject(o)
  })
  selectNode(wrap.id)
  scene.render()
  return { id: wrap.id, kind: 'group', asset: rec.name, parts: objects.length, filled, skipped }
}

function placeLights(scene: SceneLayer, rec: AssetRecord, data: AssetData & { lighting?: Record<string, unknown> }): PlaceResult {
  // A light rig is kept relative to the canvas it was saved on.
  const kx = scene.width / Math.max(1, data.size.w), ky = scene.height / Math.max(1, data.size.h)
  const k = Math.min(kx, ky)
  const move = (p: Vec3): Vec3 => ({ x: scene.width / 2 + (p.x - data.anchor.x) * k, y: scene.height / 2 + (p.y - data.anchor.y) * k, z: p.z * k })
  const lights = (data.lights ?? []).map((l) => ({ ...l, id: newId('light'), position: move(l.position), target: move(l.target) }))
  sceneEdit(scene, `Place ${rec.name}`, () => {
    for (const l of lights) scene.addLight(l)
    if (data.lighting) scene.setLighting(data.lighting as never)
  })
  scene.render()
  return { id: lights[0]?.id ?? '', kind: 'object', asset: rec.name, parts: lights.length, filled: [], skipped: [] }
}

export async function deleteAsset(ref: string): Promise<{ deleted: string }> {
  const rec = await findAsset(ref)
  if (builtinAssets().some((a) => a.id === rec.id)) throw new Error(`${rec.name} is part of the built-in kit and can't be deleted.`)
  await window.sxpaint!.deleteAsset(rec.id)
  return { deleted: rec.name }
}
