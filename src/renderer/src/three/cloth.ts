// Cloth and soft bodies: an object's surface simulated in the native core
// (Jolt Physics) and kept as a point cache: every vertex's position on every
// frame. The cache plays on the timeline like keyframes, so it scrubs,
// renders, path-traces and exports.
//
// Units: the scene is in canvas pixels, 100 to the metre (physics-sim.ts);
// the core works in metres. Wind and pins are in canvas terms (y down).

import { BufferAttribute, BufferGeometry, Matrix4, Vector3 } from 'three'
import { editor } from '../engine/editor'
import { nativeHasJolt, nativeSoftBody } from '../engine/native'
import * as M from '../motion/motion'
import { MAX_DURATION } from '../motion/model'
import { addData, getData } from './data-store'
import { objectPoly, polyPatch } from './mesh-edit'
import { getMesh } from './mesh-store'
import { hasModifiers } from './modifiers'
import { PX } from './physics-sim'
import { catmullClark, planeCage, type PolyMesh } from './poly'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit } from './state'
import type { ObjectData, PointCacheData } from './types'

export class ClothInputError extends Error {}
const bad = (msg: string): never => {
  throw new ClothInputError(msg)
}

export const CLOTH_PRESETS = ['flag', 'drape', 'curtain', 'balloon', 'jelly'] as const
export type ClothPreset = (typeof CLOTH_PRESETS)[number]
export const PIN_SIDES = ['none', 'left', 'right', 'top', 'bottom', 'top-corners', 'corners'] as const
export type PinSide = (typeof PIN_SIDES)[number]

type XYZ = { x?: number; y?: number; z?: number } | number[]

export interface ClothRequest {
  object: string
  preset?: ClothPreset
  /** cloth: an open or closed sheet; soft: a closed shape that keeps its volume (with pressure). */
  kind?: 'cloth' | 'soft'
  pin?: PinSide | number[]
  /** Objects it bumps into: true (default for drape) every other shown object, false none, or ids. */
  colliders?: boolean | string[]
  /** Canvas pixels per second; a number blows to the right. */
  wind?: number | XYZ
  /** 0..1: how much the wind comes and goes. */
  gust?: number
  /** 0..1: how hard it is to stretch (1 doesn't stretch). */
  stiffness?: number
  /** 0..1: how hard it is to fold (0 folds freely, like silk; 1 like card). */
  bend?: number
  /** 0..10: inflation for closed shapes (balloon about 3). */
  pressure?: number
  damping?: number
  friction?: number
  /** Kilograms per square metre (cotton about 0.2, canvas 0.4). */
  weight?: number
  /** Segments across a plane, or the most points a model is subdivided to. */
  resolution?: number
  gravity?: number | XYZ
  start?: number
  duration?: number
  substeps?: number
  iterations?: number
  seed?: number
  /** Removes the cache (the model stays as it is now). */
  clear?: boolean
  layer?: string
}

interface Settings {
  kind: 'cloth' | 'soft'
  pin: PinSide | number[]
  colliders: boolean | string[]
  wind: [number, number, number]
  gust: number
  stiffness: number
  bend: number
  pressure: number
  damping: number
  friction: number
  weight: number
}

const PRESETS: Record<ClothPreset, Partial<Settings>> = {
  flag: { kind: 'cloth', pin: 'left', colliders: false, wind: [700, 0, 120], gust: 0.5, stiffness: 0.97, bend: 0.25, damping: 0.05, weight: 0.2 },
  drape: { kind: 'cloth', pin: 'none', colliders: true, wind: [0, 0, 0], gust: 0, stiffness: 0.95, bend: 0.2, damping: 0.1, friction: 0.9, weight: 0.3 },
  curtain: { kind: 'cloth', pin: 'top', colliders: true, wind: [150, 0, 250], gust: 0.7, stiffness: 0.97, bend: 0.3, damping: 0.12, weight: 0.35 },
  balloon: { kind: 'soft', pin: 'none', colliders: true, wind: [0, 0, 0], gust: 0, stiffness: 0.9, bend: 0.4, pressure: 3, damping: 0.1, friction: 0.4, weight: 0.1 },
  jelly: { kind: 'soft', pin: 'none', colliders: true, wind: [0, 0, 0], gust: 0, stiffness: 0.6, bend: 0, pressure: 1.2, damping: 0.25, friction: 0.7, weight: 1.5 }
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
function num(v: unknown, name: string, lo: number, hi: number): number | undefined {
  if (v === undefined || v === null) return undefined
  if (!isNum(v)) bad(`${name} must be a number.`)
  return Math.max(lo, Math.min(hi, v as number))
}
function vec(v: unknown, name: string, along: [number, number, number]): [number, number, number] | undefined {
  if (v === undefined || v === null) return undefined
  if (isNum(v)) return [along[0] * v, along[1] * v, along[2] * v]
  if (Array.isArray(v)) {
    if (v.length < 2 || v.length > 3 || !v.every(isNum)) bad(`${name} must be a number, [x, y] or [x, y, z].`)
    return [v[0], v[1], v[2] ?? 0]
  }
  if (typeof v === 'object') {
    const o = v as { x?: unknown; y?: unknown; z?: unknown }
    for (const k of ['x', 'y', 'z'] as const) if (o[k] !== undefined && !isNum(o[k])) bad(`${name}.${k} must be a number.`)
    return [(o.x as number) ?? 0, (o.y as number) ?? 0, (o.z as number) ?? 0]
  }
  return bad(`${name} must be a number, [x, y] or [x, y, z].`)
}

function sceneFor(layerId: string | undefined, id: string): SceneLayer {
  if (layerId) return allScenes().find((x) => x.layer.id === layerId) ?? bad(`There is no 3D layer "${layerId}".`)
  return allScenes().find((x) => x.hasNode(id)) ?? activeScene() ?? bad('There is no 3D layer.')
}

// ── Mapping settings to the core's numbers ────────────────────────────────

/** Stiffness 0..1 to edge compliance (m/N): 1 is rigid, 0 very stretchy. */
const stretchCompliance = (s: number): number => (s >= 0.999 ? 0 : Math.pow(10, -7 + 4 * (1 - s)))
/** Bend 0..1 to bend compliance; 0 turns bending off. */
const bendCompliance = (b: number): number => (b <= 0.001 ? -1 : Math.pow(10, -1 - 5 * b))

// ── The surface ───────────────────────────────────────────────────────────

const MAX_POINTS = 40_000
const MAX_COLLIDER_TRIANGLES = 300_000

/**
 * The object as a model fine enough to fold: a plane becomes a grid of
 * `resolution` squares across, a coarse model is split until it has enough
 * points. Smooth shading throughout, so drawn vertices are shared.
 */
function clothPoly(scene: SceneLayer, o: ObjectData, resolution: number | undefined): PolyMesh | null {
  const { w, h } = o.size
  if (o.shape === 'plane' && !hasModifiers(o) && !o.deform) {
    const segs = Math.round(resolution ?? 40)
    const sx = Math.max(0.5, w), sy = Math.max(0.5, h)
    const m = planeCage(sx, sy, Math.max(2, Math.min(160, segs)))
    m.smooth = 180
    return m
  }
  if (o.shape === 'mesh' && o.mesh && !hasModifiers(o) && !o.deform && !resolution) {
    // Already a model: keep it unless it's too coarse to bend.
    const asset = getMesh(o.mesh)
    if (asset && asset.positions.length / 3 >= 300) return null
  }
  let m = objectPoly(scene, o).mesh
  const want = Math.min(MAX_POINTS, resolution ?? 600)
  for (let i = 0; i < 4 && m.pos.length / 3 < want; i++) {
    const next = catmullClark(m, 1, false)
    if (next.pos.length / 3 > MAX_POINTS) break
    m = next
  }
  m.smooth = 180
  return m
}

/** Drawn vertices that sit on the same spot (texture seams) become one simulated point. */
function weld(positions: ArrayLike<number>, count: number): { of: Uint32Array; points: number } {
  const of = new Uint32Array(count)
  const seen = new Map<string, number>()
  let points = 0
  const q = (v: number): number => Math.round(v * 1e5)
  for (let i = 0; i < count; i++) {
    const k = `${q(positions[i * 3])},${q(positions[i * 3 + 1])},${q(positions[i * 3 + 2])}`
    let p = seen.get(k)
    if (p === undefined) {
      p = points++
      seen.set(k, p)
    }
    of[i] = p
  }
  return { of, points }
}

function worldTriangles(geometry: BufferGeometry, matrix: Matrix4): { positions: Float32Array; indices: Uint32Array } {
  const pos = geometry.getAttribute('position')
  const positions = new Float32Array(pos.count * 3)
  const v = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(matrix).multiplyScalar(1 / PX)
    positions[i * 3] = v.x
    positions[i * 3 + 1] = v.y
    positions[i * 3 + 2] = v.z
  }
  const indices = geometry.index ? Uint32Array.from(geometry.index.array as ArrayLike<number>) : Uint32Array.from({ length: pos.count }, (_, i) => i)
  return { positions, indices }
}

/** Which points are held: a side of the shape as seen on the canvas, or listed points. */
function pinsFor(pin: PinSide | number[], world: Float32Array, points: number, drawnOf: Uint32Array): Float32Array {
  const out = new Float32Array(points)
  if (Array.isArray(pin)) {
    for (const i of pin) {
      if (!Number.isInteger(i) || i < 0 || i >= drawnOf.length) bad(`pin: ${i} isn't one of the model's ${drawnOf.length} points.`)
      out[drawnOf[i]] = 1
    }
    return out
  }
  if (pin === 'none') return out
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  for (let i = 0; i < points; i++) {
    x0 = Math.min(x0, world[i * 3]); x1 = Math.max(x1, world[i * 3])
    y0 = Math.min(y0, world[i * 3 + 1]); y1 = Math.max(y1, world[i * 3 + 1])
  }
  const tx = Math.max(1e-6, (x1 - x0) * 0.01), ty = Math.max(1e-6, (y1 - y0) * 0.01)
  // Corners: the points closest to each corner of the outline.
  const corner = (cx: number, cy: number): void => {
    let best = -1, bd = Infinity
    for (let i = 0; i < points; i++) {
      const d = Math.hypot(world[i * 3] - cx, world[i * 3 + 1] - cy)
      if (d < bd) { bd = d; best = i }
    }
    if (best >= 0) out[best] = 1
  }
  for (let i = 0; i < points; i++) {
    const x = world[i * 3], y = world[i * 3 + 1]
    // World y runs up: the canvas top is the largest y.
    if ((pin === 'left' && x <= x0 + tx) || (pin === 'right' && x >= x1 - tx) || (pin === 'top' && y >= y1 - ty) || (pin === 'bottom' && y <= y0 + ty)) out[i] = 1
  }
  if (pin === 'top-corners' || pin === 'corners') {
    corner(x0, y1)
    corner(x1, y1)
    if (pin === 'corners') {
      corner(x0, y0)
      corner(x1, y0)
    }
  }
  if (!out.some((v) => v > 0)) bad(`pin "${pin}" found no points to hold.`)
  return out
}

/** Volume of a closed welded surface, cubic metres (for pressure). */
function volume(world: Float32Array, tris: Uint32Array): number {
  let v = 0
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 3, b = tris[t + 1] * 3, c = tris[t + 2] * 3
    v += (world[a] * (world[b + 1] * world[c + 2] - world[b + 2] * world[c + 1]) - world[a + 1] * (world[b] * world[c + 2] - world[b + 2] * world[c]) + world[a + 2] * (world[b] * world[c + 1] - world[b + 1] * world[c])) / 6
  }
  return Math.abs(v)
}

// ── The call ──────────────────────────────────────────────────────────────

export async function clothCall(req: ClothRequest, ctx?: { signal?: AbortSignal; progress?: (done: number, note?: string) => void }): Promise<Record<string, unknown>> {
  const id = String(req.object ?? '')
  if (!id) bad('object is required: the 3D object to turn into cloth.')
  const scene = sceneFor(req.layer, id)
  const first = scene.getObject(id) ?? bad(scene.getGroup(id) ? 'Cloth works on one object, not a group.' : `There is no 3D object "${id}" on this layer.`)
  if (req.preset !== undefined && !CLOTH_PRESETS.includes(req.preset)) bad(`preset must be one of ${CLOTH_PRESETS.join(', ')}.`)

  if (req.clear) {
    if (!first.pointCache) return { cleared: false, object: id }
    editor.bundle('Clear cloth', () => sceneEdit(scene, 'Clear cloth', () => scene.updateObject(id, { pointCache: undefined })))
    scene.render()
    return { cleared: true, object: id }
  }
  if (!(await nativeHasJolt())) bad("Cloth needs the native core's Jolt Physics, which this build doesn't have.")

  const base: Settings = { kind: 'cloth', pin: 'none', colliders: true, wind: [0, 0, 0], gust: 0.4, stiffness: 0.95, bend: 0.2, pressure: 0, damping: 0.1, friction: 0.4, weight: 0.3, ...(req.preset ? PRESETS[req.preset] : {}) }
  const s: Settings = { ...base }
  if (req.kind !== undefined) {
    if (req.kind !== 'cloth' && req.kind !== 'soft') bad('kind must be cloth or soft.')
    s.kind = req.kind
  }
  if (req.pin !== undefined) {
    if (!Array.isArray(req.pin) && !PIN_SIDES.includes(req.pin)) bad(`pin must be one of ${PIN_SIDES.join(', ')}, or a list of point numbers.`)
    s.pin = req.pin
  }
  if (req.colliders !== undefined) {
    if (typeof req.colliders !== 'boolean' && !(Array.isArray(req.colliders) && req.colliders.every((c) => typeof c === 'string'))) bad('colliders must be true, false or a list of object ids.')
    s.colliders = req.colliders
  }
  s.wind = vec(req.wind, 'wind', [1, 0, 0]) ?? s.wind
  s.gust = num(req.gust, 'gust', 0, 1) ?? s.gust
  s.stiffness = num(req.stiffness, 'stiffness', 0, 1) ?? s.stiffness
  s.bend = num(req.bend, 'bend', 0, 1) ?? s.bend
  s.pressure = num(req.pressure, 'pressure', 0, 10) ?? s.pressure
  s.damping = num(req.damping, 'damping', 0, 5) ?? s.damping
  s.friction = num(req.friction, 'friction', 0, 2) ?? s.friction
  s.weight = num(req.weight, 'weight', 0.01, 50) ?? s.weight
  const gravity = vec(req.gravity, 'gravity', [0, 1, 0]) ?? [0, 981, 0]
  // Drapes fold over edges: a finer grid keeps the edges from poking through.
  const resolution = num(req.resolution, 'resolution', 2, MAX_POINTS) ?? (req.preset === 'drape' ? 64 : undefined)
  const fps = M.doc().fps
  const start = num(req.start, 'start', 0, MAX_DURATION) ?? 0
  const duration = num(req.duration, 'duration', 0.1, MAX_DURATION - start) ?? Math.max(1, M.doc().duration - start)
  const frames = Math.max(2, Math.round(duration * fps) + 1)
  const colliderIds = s.colliders === true ? scene.objects.filter((o) => o.id !== id && o.visible !== false).map((o) => o.id) : s.colliders === false ? [] : s.colliders
  for (const c of colliderIds) if (!scene.getObject(c)) bad(`colliders: there is no 3D object "${c}" on this layer.`)

  return editor.bundle(req.preset ? `Cloth: ${req.preset}` : 'Cloth', async () => {
    // 1. A model fine enough to fold.
    const poly = clothPoly(scene, first, resolution)
    let remodelled = false
    if (poly) {
      sceneEdit(scene, 'Cloth model', () => {
        const { patch } = polyPatch(scene.getObject(id)!, poly, null, { topology: true })
        scene.updateObject(id, { ...patch, pointCache: undefined })
      })
      remodelled = true
    }
    const o = scene.getObject(id)!
    const drawn = scene.objectMesh(id) ?? bad(`"${o.name}" isn't built yet.`)
    if (!o.mesh) bad(`"${o.name}" has no model to simulate.`)
    drawn.mesh.updateWorldMatrix(true, false)
    const toWorld = drawn.mesh.matrixWorld.clone()
    const geometry = drawn.geometry
    const pos = geometry.getAttribute('position')
    const R = pos.count
    const { of, points } = weld(pos.array as ArrayLike<number>, R)

    // 2. Points in metres, welded triangles.
    const world = new Float32Array(points * 3)
    const v = new Vector3()
    for (let i = 0; i < R; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(toWorld).multiplyScalar(1 / PX)
      world.set([v.x, v.y, v.z], of[i] * 3)
    }
    const idx = geometry.index ? (geometry.index.array as ArrayLike<number>) : Uint32Array.from({ length: R }, (_, i) => i)
    const tris: number[] = []
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const a = of[idx[t]], b = of[idx[t + 1]], c = of[idx[t + 2]]
      if (a !== b && b !== c && a !== c) tris.push(a, b, c)
    }
    const triangles = new Uint32Array(tris)
    if (!triangles.length) bad(`"${o.name}" has no faces to simulate.`)
    const pins = pinsFor(s.pin, world, points, of)
    // Points collide as small balls: a share of their spacing keeps the sheet over edges between them.
    let edgeSum = 0
    for (let t = 0; t < triangles.length; t += 3) {
      const a = triangles[t] * 3, b = triangles[t + 1] * 3
      edgeSum += Math.hypot(world[a] - world[b], world[a + 1] - world[b + 1], world[a + 2] - world[b + 2])
    }
    const radius = Math.max(0.002, Math.min(0.05, (edgeSum / (triangles.length / 3)) * 0.15))

    // 3. What it bumps into.
    const colliders: { positions: Float32Array; indices: Uint32Array }[] = []
    let colliderTris = 0
    for (const c of colliderIds) {
      const e = scene.objectMesh(c)
      if (!e || !e.mesh.visible) continue
      e.mesh.updateWorldMatrix(true, false)
      const w = worldTriangles(e.geometry, e.mesh.matrixWorld)
      colliderTris += w.indices.length / 3
      if (colliderTris > MAX_COLLIDER_TRIANGLES) bad(`The colliders have more than ${MAX_COLLIDER_TRIANGLES / 1000}k triangles: list fewer, or decimate them.`)
      colliders.push(w)
    }

    // 4. Simulate.
    ctx?.progress?.(0.05, 'simulating')
    const vol = s.kind === 'soft' ? volume(world, triangles) : 0
    const toM = (p: [number, number, number]): [number, number, number] => [p[0] / PX, -p[1] / PX, p[2] / PX]
    const g = toM(gravity as [number, number, number]), wind = toM(s.wind)
    const sim = await nativeSoftBody({
      positions: world, indices: triangles, pins, colliders,
      frames, fps,
      substeps: Math.round(num(req.substeps, 'substeps', 1, 32) ?? 4),
      iterations: Math.round(num(req.iterations, 'iterations', 1, 64) ?? (s.kind === 'soft' ? 10 : 8)),
      stretch: stretchCompliance(s.stiffness), shear: stretchCompliance(s.stiffness * 0.98), bend: bendCompliance(s.bend),
      // Jolt's pressure is n·R·T = P·V. P is a multiple of the skin's own weight per square
      // metre (inflation × 20 × weight × g): enough to hold the shape, never enough to launch it.
      pressure: s.kind === 'soft' ? s.pressure * 20 * s.weight * 9.81 * vol : 0,
      damping: s.damping, friction: s.friction, density: s.weight, radius,
      gravity: g, wind, gust: s.gust, seed: Math.round(num(req.seed, 'seed', 0, 2 ** 31) ?? 1)
    })
    ctx?.signal?.throwIfAborted()
    ctx?.progress?.(0.9, 'storing')

    // 5. Back to the object's own unit frame, one entry per drawn vertex.
    const toUnit = toWorld.clone().invert()
    const cache = new Float32Array(frames * R * 3)
    const F = sim.positions
    for (let f = 0; f < frames; f++) {
      for (let i = 0; i < R; i++) {
        const k = (f * points + of[i]) * 3
        v.set(F[k] * PX, F[k + 1] * PX, F[k + 2] * PX).applyMatrix4(toUnit)
        const j = (f * R + i) * 3
        cache[j] = v.x
        cache[j + 1] = v.y
        cache[j + 2] = v.z
      }
    }
    if (!cache.every(Number.isFinite)) bad('The simulation came apart (it blew up): try more substeps, a lower stiffness, or less wind.')
    const pointCache: PointCacheData = { data: addData(cache), mesh: o.mesh!, frames, fps, start, vertices: R, kind: s.kind }
    M.batch('Cloth timeline', () => {
      const end = start + (frames - 1) / fps
      if (end > M.doc().duration + 1e-6) M.setDoc({ duration: Math.min(MAX_DURATION, Math.ceil(end * 100) / 100) })
    })
    sceneEdit(scene, 'Cloth cache', () => scene.updateObject(id, { pointCache }))
    scene.render()

    // How far things moved, for the answer.
    let reach = 0
    const last = (frames - 1) * points * 3
    for (let i = 0; i < points; i++) reach = Math.max(reach, Math.hypot(F[last + i * 3] - world[i * 3], F[last + i * 3 + 1] - world[i * 3 + 1], F[last + i * 3 + 2] - world[i * 3 + 2]))
    return {
      object: id,
      kind: s.kind,
      ...(req.preset ? { preset: req.preset } : {}),
      remodelled,
      points,
      triangles: triangles.length / 3,
      pinned: pins.reduce((a, b) => a + (b > 0 ? 1 : 0), 0),
      colliders: colliders.length,
      constraints: sim.constraints,
      ...(s.kind === 'soft' ? { volume_m3: +vol.toFixed(4) } : {}),
      start,
      end: Math.round((start + (frames - 1) / fps) * 1000) / 1000,
      fps,
      frames,
      furthest_px: Math.round(reach * PX),
      sim_ms: Math.round(sim.ms),
      layer: scene.layer.id
    }
  })
}

// ── Playback ──────────────────────────────────────────────────────────────

const playing = new Map<string, { geo: BufferGeometry; base: BufferGeometry; frame: number }>()

/** The frame of the object's point cache at `time` seconds, or null when it has none that fits. */
export function cacheFrame(o: ObjectData, time: number): number | null {
  const c = o.pointCache
  if (!c || c.mesh !== o.mesh || hasModifiers(o)) return null
  return Math.max(0, Math.min(c.frames - 1, Math.round((time - c.start) * c.fps)))
}

/**
 * The object's model as its point cache has it at `time`: a geometry that
 * shares the base's faces and texture coordinates, with its own points and
 * normals. Null when the object has no cache that fits `base`.
 */
export function cachedGeometry(o: ObjectData, base: BufferGeometry, time: number): BufferGeometry | null {
  const f = cacheFrame(o, time)
  const c = o.pointCache
  if (f === null || !c) return null
  const data = getData(c.data)
  const count = base.getAttribute('position')?.count ?? 0
  if (!data || count !== c.vertices || data.length < c.frames * count * 3) return null
  let p = playing.get(o.id)
  if (!p || p.base !== base) {
    p?.geo.dispose()
    const geo = new BufferGeometry()
    if (base.index) geo.setIndex(base.index)
    for (const [name, attr] of Object.entries(base.attributes)) if (name !== 'position' && name !== 'normal') geo.setAttribute(name, attr)
    geo.setAttribute('position', new BufferAttribute(new Float32Array(count * 3), 3))
    geo.setAttribute('normal', new BufferAttribute(new Float32Array(count * 3), 3))
    for (const g of base.groups) geo.addGroup(g.start, g.count, g.materialIndex)
    geo.userData.shared = true
    p = { geo, base, frame: -1 }
    playing.set(o.id, p)
  }
  if (p.frame !== f) {
    const posAttr = p.geo.getAttribute('position') as BufferAttribute
    ;(posAttr.array as Float32Array).set(data.subarray(f * count * 3, (f + 1) * count * 3))
    posAttr.needsUpdate = true
    p.geo.computeVertexNormals()
    p.geo.computeBoundingBox()
    p.geo.computeBoundingSphere()
    p.frame = f
  }
  return p.geo
}

/** Forgets playback geometry of objects that are gone. */
export function dropCachedGeometry(keep: (id: string) => boolean): void {
  for (const [id, p] of playing) {
    if (keep(id)) continue
    p.geo.dispose()
    playing.delete(id)
  }
}
