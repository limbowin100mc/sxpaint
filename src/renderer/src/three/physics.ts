// Physics in the app: turns 3D objects and groups into bodies for the
// simulation (three/physics-sim.ts), runs it, and bakes what happened into
// ordinary keyframes, so the result scrubs, renders, path-traces and exports
// like any other animation. Emitters throw in copies of a node; presets build
// a whole scene ("coins pour onto a table") in one call.

import { Euler, Matrix4, Quaternion, Vector3, type BufferGeometry } from 'three'
import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import type { Layer } from '../engine/layer'
import * as M from '../motion/motion'
import { MAX_DURATION, objKey, type Keyframe } from '../motion/model'
import { reduceKeys } from '../motion/bvh'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit, threeState } from './state'
import { duplicateNode } from './tool'
import { threeApi } from './api'
import {
  GRAVITY, planEmit, simulate, type BodySpec, type ColliderSpec, type FieldSpec, type Q4, type ShapeSpec, type SimResult, type V3
} from './physics-sim'
import type { EmitData, FieldData, FieldKind, GroupData, ObjectData, PhysicsData, PhysicsKind, PhysicsSettings, PhysicsShape, Vec3 } from './types'

const DEG = Math.PI / 180
const KINDS: PhysicsKind[] = ['active', 'passive', 'animated']
const SHAPES: PhysicsShape[] = ['auto', 'box', 'sphere', 'cylinder', 'hull', 'mesh']
const FIELD_KINDS: FieldKind[] = ['wind', 'drag', 'turbulence', 'vortex', 'attract']
/** 3D twins of the 2D particle generator's styles: the same colours and directions, as real objects. */
export const PARTICLE_STYLES_3D = ['snow', 'rain', 'sparks', 'embers', 'confetti', 'bubbles', 'petals'] as const
export type ParticleStyle3d = (typeof PARTICLE_STYLES_3D)[number]
export const PHYSICS_PRESETS = ['coins-pour', 'drop-and-bounce', 'confetti-burst', ...PARTICLE_STYLES_3D] as const
export type PhysicsPreset = (typeof PHYSICS_PRESETS)[number]
/** The most bodies one simulation takes. */
const MAX_BODIES = 600

export class PhysicsInputError extends Error {}
const bad = (msg: string): never => {
  throw new PhysicsInputError(msg)
}

// ── Requests ──────────────────────────────────────────────────────────────

type XYZ = { x?: number; y?: number; z?: number } | number[]

export interface BodyInput {
  id: string
  kind?: PhysicsKind
  shape?: PhysicsShape
  mass?: number
  density?: number
  friction?: number
  bounce?: number
  damping?: number
  angular_damping?: number
  velocity?: XYZ
  spin?: XYZ
  collide?: boolean
  /** Takes the node out of physics. */
  remove?: boolean
}

export interface EmitInput extends Omit<BodyInput, 'id' | 'kind' | 'remove'> {
  /** The object or group copied: it becomes the emitter's hidden template. */
  object: string
  count?: number
  start?: number
  end?: number
  at?: XYZ
  area?: XYZ
  speed?: number
  direction?: XYZ
  spread?: number
  jitter?: number
  spin_speed?: number
  tumble?: boolean
  size?: number[]
  seed?: number
  colors?: string[]
}

export interface FieldInput {
  kind: FieldKind
  strength?: number
  direction?: XYZ
  position?: XYZ
  radius?: number
  coupling?: number
  scale?: number
  seed?: number
}

export interface SimulateRequest {
  preset?: PhysicsPreset
  /** Preset options. */
  object?: string
  objects?: string[]
  count?: number
  table?: string | boolean
  floor?: string | boolean
  colors?: string[]
  at?: XYZ
  seed?: number
  /** Physics settings on nodes. */
  bodies?: BodyInput[]
  emit?: EmitInput | EmitInput[]
  fields?: FieldInput[] | null
  gravity?: number | XYZ
  substeps?: number
  start?: number
  duration?: number
  /** Seconds the simulation runs before the bake starts, so particles are already in flow. */
  prewarm?: number
  /** false: only store the settings, don't simulate. */
  bake?: boolean
  /** Removes the baked motion and the emitters' copies (settings stay). */
  clear?: boolean
  layer?: string
}

// ── Small helpers ─────────────────────────────────────────────────────────

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
function num(v: unknown, name: string, lo: number, hi: number): number | undefined {
  if (v === undefined || v === null) return undefined
  if (!isNum(v)) bad(`${name} must be a number.`)
  return Math.max(lo, Math.min(hi, v as number))
}
function vec(v: unknown, name: string): Vec3 | undefined {
  if (v === undefined || v === null) return undefined
  if (Array.isArray(v)) {
    if (v.length < 2 || v.length > 3 || !v.every(isNum)) bad(`${name} must be [x, y] or [x, y, z] numbers.`)
    return { x: v[0], y: v[1], z: v[2] ?? 0 }
  }
  if (typeof v !== 'object') bad(`${name} must be { x, y, z }.`)
  const o = v as Record<string, unknown>
  for (const k of ['x', 'y', 'z']) if (o[k] !== undefined && !isNum(o[k])) bad(`${name}.${k} must be a number.`)
  return { x: (o.x as number) ?? 0, y: (o.y as number) ?? 0, z: (o.z as number) ?? 0 }
}

/** A doc-axes vector (y down) in world axes (y up). */
const toWorldDir = (v: Vec3): V3 => [v.x, -v.y, v.z]

function sceneFor(layerId: string | undefined, ids: string[]): SceneLayer {
  if (layerId) {
    const s = allScenes().find((x) => x.layer.id === layerId)
    if (!s) bad(`There is no 3D layer "${layerId}".`)
    return s!
  }
  for (const id of ids) {
    const s = allScenes().find((x) => x.hasNode(id))
    if (s) return s
  }
  const s = activeScene() ?? allScenes()[0]
  if (!s) bad('There is no 3D layer: add a 3D object first, or use a preset, which makes its own.')
  return s!
}

const nodeData = (scene: SceneLayer, id: string): ObjectData | GroupData | undefined => scene.getObject(id) ?? scene.getGroup(id)

function setPhysics(scene: SceneLayer, id: string, physics: PhysicsData | undefined): void {
  if (scene.getObject(id)) scene.updateObject(id, { physics })
  else scene.updateGroup(id, { physics })
}

function physicsPatch(input: Omit<BodyInput, 'id'>, old: PhysicsData | undefined, where: string): PhysicsData {
  const kind = input.kind ?? old?.kind ?? 'active'
  if (!KINDS.includes(kind)) bad(`${where}.kind must be one of: ${KINDS.join(', ')}.`)
  if (input.shape !== undefined && !SHAPES.includes(input.shape)) bad(`${where}.shape must be one of: ${SHAPES.join(', ')}.`)
  const out: PhysicsData = { ...(old ?? {}), kind }
  const set = <K extends keyof PhysicsData>(k: K, v: PhysicsData[K] | undefined): void => {
    if (v !== undefined) out[k] = v
  }
  set('shape', input.shape)
  set('mass', num(input.mass, `${where}.mass`, 1e-4, 1e6))
  set('density', num(input.density, `${where}.density`, 1e-3, 100))
  set('friction', num(input.friction, `${where}.friction`, 0, 4))
  set('bounce', num(input.bounce, `${where}.bounce`, 0, 1))
  set('damping', num(input.damping, `${where}.damping`, 0, 100))
  set('angularDamping', num(input.angular_damping, `${where}.angular_damping`, 0, 100))
  set('velocity', vec(input.velocity, `${where}.velocity`))
  set('spin', vec(input.spin, `${where}.spin`))
  if (input.collide !== undefined) out.collide = input.collide !== false
  return out
}

function fieldPatch(f: FieldInput, where: string): FieldData {
  if (!FIELD_KINDS.includes(f.kind)) bad(`${where}.kind must be one of: ${FIELD_KINDS.join(', ')}.`)
  const out: FieldData = { id: newId('fld'), kind: f.kind, strength: num(f.strength, `${where}.strength`, -1e5, 1e5) ?? (f.kind === 'drag' ? 1 : 200) }
  const d = vec(f.direction, `${where}.direction`), p = vec(f.position, `${where}.position`)
  if (d) out.direction = d
  if (p) out.position = p
  const r = num(f.radius, `${where}.radius`, 1, 1e5), c = num(f.coupling, `${where}.coupling`, 0, 100), s = num(f.scale, `${where}.scale`, 1, 1e5)
  if (r !== undefined) out.radius = r
  if (c !== undefined) out.coupling = c
  if (s !== undefined) out.scale = s
  if (f.seed !== undefined) out.seed = Math.round(num(f.seed, `${where}.seed`, 0, 1e9)!)
  return out
}

function emitPatch(e: EmitInput, scene: SceneLayer, where: string): EmitData {
  const n = num(e.count, `${where}.count`, 1, MAX_BODIES) ?? 20
  const start = num(e.start, `${where}.start`, 0, MAX_DURATION) ?? 0
  const end = num(e.end, `${where}.end`, start, MAX_DURATION) ?? start + 1
  const at = vec(e.at, `${where}.at`) ?? nodeData(scene, e.object)!.position
  const out: EmitData = { count: Math.round(n), start, end, at }
  const area = vec(e.area, `${where}.area`), dir = vec(e.direction, `${where}.direction`)
  if (area) out.area = area
  if (dir) out.direction = dir
  const set = <K extends keyof EmitData>(k: K, v: EmitData[K] | undefined): void => {
    if (v !== undefined) out[k] = v
  }
  set('speed', num(e.speed, `${where}.speed`, 0, 1e5))
  set('spread', num(e.spread, `${where}.spread`, 0, 180))
  set('jitter', num(e.jitter, `${where}.jitter`, 0, 1))
  set('spin', num(e.spin_speed, `${where}.spin_speed`, 0, 1e5))
  if (e.tumble !== undefined) out.tumble = e.tumble !== false
  if (e.size !== undefined) {
    if (!Array.isArray(e.size) || e.size.length !== 2 || !e.size.every(isNum)) bad(`${where}.size must be [smallest, largest] multipliers.`)
    out.size = [Math.max(0.05, Math.min(e.size[0], e.size[1])), Math.min(20, Math.max(e.size[0], e.size[1]))]
  }
  if (e.seed !== undefined) out.seed = Math.round(num(e.seed, `${where}.seed`, 0, 1e9)!)
  if (e.colors !== undefined) {
    if (!Array.isArray(e.colors) || !e.colors.every((c) => typeof c === 'string')) bad(`${where}.colors must be a list of colours.`)
    out.colors = e.colors.slice(0, 32)
  }
  return out
}

// ── Collision shapes from what the scene shows ────────────────────────────

/** World points (and triangles) of an object's drawn surface. */
function worldSurface(scene: SceneLayer, id: string): { points: Float32Array; index: Uint32Array } | null {
  const m = scene.objectMesh(id)
  if (!m) return null
  scene.nodeMatrix(id)
  const pieces = scene.graphPieces(id, SURFACE_TRIANGLES)
  const own = surfaceOf(m.geometry, m.mesh.matrixWorld)
  if (!pieces.length) return own
  // Whatever geometry nodes made besides, all as one surface.
  const all = [...(own ? [own] : []), ...pieces.map((p) => surfaceOf(p.geometry, p.world)!)]
  const points = new Float32Array(all.reduce((n, s) => n + s.points.length, 0)), index = new Uint32Array(all.reduce((n, s) => n + s.index.length, 0))
  let at = 0, i = 0
  for (const s of all) {
    points.set(s.points, at * 3)
    for (const v of s.index) index[i++] = v + at
    at += s.points.length / 3
  }
  return { points, index }
}

/** Most triangles of an object's copies that things bump into. */
const SURFACE_TRIANGLES = 400_000

function surfaceOf(g: BufferGeometry, mw: Matrix4): { points: Float32Array; index: Uint32Array } | null {
  const pos = g.getAttribute('position')
  if (!pos?.count) return null
  const points = new Float32Array(pos.count * 3)
  const v = new Vector3()
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(mw)
    points[i * 3] = v.x
    points[i * 3 + 1] = v.y
    points[i * 3 + 2] = v.z
  }
  const index = g.index ? Uint32Array.from(g.index.array as ArrayLike<number>) : Uint32Array.from({ length: pos.count }, (_, i) => i)
  return { points, index }
}

/** Points taken into a body's frame, at most `cap` of them (enough for a hull). */
function intoFrame(points: Float32Array, inv: Matrix4, cap = Infinity): Float32Array {
  const n = points.length / 3
  const step = n > cap ? n / cap : 1
  const count = Math.min(n, Math.floor(n / step))
  const out = new Float32Array(count * 3)
  const v = new Vector3()
  for (let k = 0; k < count; k++) {
    const i = Math.floor(k * step)
    v.set(points[i * 3], points[i * 3 + 1], points[i * 3 + 2]).applyMatrix4(inv)
    out[k * 3] = v.x
    out[k * 3 + 1] = v.y
    out[k * 3 + 2] = v.z
  }
  return out
}

function extent(p: Float32Array): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < p.length; i += 3) for (let a = 0; a < 3; a++) {
    min[a] = Math.min(min[a], p[i + a])
    max[a] = Math.max(max[a], p[i + a])
  }
  return { min, max }
}

/** The collider of one object, in the frame `frame` (a body's frame without scale). */
function objectCollider(scene: SceneLayer, id: string, frame: Matrix4, shape: PhysicsShape, kind: PhysicsKind): ColliderSpec | null {
  const o = scene.getObject(id)
  const surf = worldSurface(scene, id)
  if (!o || !surf || surf.points.length < 9) return null
  const inv = frame.clone().invert()
  // The object's own frame within the body, for primitives that sit turned in a group.
  const own = scene.nodeMatrix(id)!
  const op = new Vector3(), oq = new Quaternion(), os = new Vector3()
  inv.clone().multiply(own).decompose(op, oq, os)
  const local = new Matrix4().compose(op, oq, new Vector3(1, 1, 1))
  const ownPts = intoFrame(surf.points, new Matrix4().compose(op, oq, new Vector3(1, 1, 1)).invert().multiply(inv), 4000)
  const { min, max } = extent(ownPts)
  const h: V3 = [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2]
  const c: V3 = [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2]
  const plain = !o.modifiers?.some((m) => m.enabled !== false) && !o.deform && !o.skin
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= 0.04 * Math.max(a, b)
  let pick: PhysicsShape = shape
  if (shape === 'auto') {
    if (plain && o.shape === 'sphere' && near(h[0], h[1]) && near(h[1], h[2])) pick = 'sphere'
    else if (plain && o.shape === 'cube') pick = 'box'
    else if (plain && o.shape === 'cylinder' && near(h[0], h[2])) pick = 'cylinder'
    else pick = kind === 'active' ? 'hull' : 'mesh'
  }
  const at = new Vector3(...c).applyMatrix4(local)
  const placed = (s: ShapeSpec): ColliderSpec => ({ shape: s, offset: [at.x, at.y, at.z], rotation: [oq.x, oq.y, oq.z, oq.w] })
  const round = o.round ?? 0
  switch (pick) {
    case 'sphere':
      return placed({ type: 'ball', r: (h[0] + h[1] + h[2]) / 3 })
    case 'box':
      return placed({ type: 'box', hx: h[0], hy: h[1], hz: h[2], round })
    case 'cylinder':
      return placed({ type: 'cylinder', hh: h[1], r: (h[0] + h[2]) / 2, round })
    case 'mesh':
      return { shape: { type: 'mesh', vertices: intoFrame(surf.points, inv), indices: surf.index } }
    default:
      return { shape: { type: 'hull', points: intoFrame(surf.points, inv, 4000) } }
  }
}

/** A node's body frame (its scene frame without scale) and the colliders of everything it shows. */
function bodyShape(scene: SceneLayer, id: string, p: PhysicsData): { frame: Matrix4; colliders: ColliderSpec[] } {
  const m = scene.nodeMatrix(id)
  if (!m) bad(`There is no 3D object or group "${id}".`)
  const pos = new Vector3(), q = new Quaternion(), sc = new Vector3()
  m!.decompose(pos, q, sc)
  const frame = new Matrix4().compose(pos, q, new Vector3(1, 1, 1))
  const shape = p.shape ?? 'auto'
  const parts = scene.getGroup(id) ? scene.descendants(id).filter((d) => scene.getObject(d) && scene.isShown(d)) : [id]
  const colliders: ColliderSpec[] = []
  for (const part of parts) {
    // In a group, a mesh shape stays as true surfaces; auto goes per part.
    const c = objectCollider(scene, part, frame, shape, p.kind)
    if (c) colliders.push(c)
  }
  if (!colliders.length) bad(`${nodeData(scene, id)?.name ?? id} shows nothing to collide with.`)
  return { frame, colliders }
}

// ── Euler angles that don't jump ──────────────────────────────────────────

const near2pi = (a: number, ref: number): number => a + 2 * Math.PI * Math.round((ref - a) / (2 * Math.PI))

/** The XYZ angles of `q` closest to `prev`, of the two sets that give the same turn. */
export function continuousEuler(q: Quaternion, prev: V3 | null): V3 {
  const e = new Euler().setFromQuaternion(q, 'XYZ')
  const a: V3 = [e.x, e.y, e.z]
  if (!prev) return a
  const one: V3 = [near2pi(a[0], prev[0]), near2pi(a[1], prev[1]), near2pi(a[2], prev[2])]
  const two: V3 = [near2pi(a[0] + Math.PI, prev[0]), near2pi(Math.PI - a[1], prev[1]), near2pi(a[2] + Math.PI, prev[2])]
  const d = (x: V3): number => Math.abs(x[0] - prev[0]) + Math.abs(x[1] - prev[1]) + Math.abs(x[2] - prev[2])
  return d(one) <= d(two) ? one : two
}

// ── Baking into keyframes ─────────────────────────────────────────────────

const BAKED = ['x', 'y', 'z', 'rotation_x', 'rotation_y', 'rotation_z'] as const

function writeTrack(layer: Layer, key: string, keys: Keyframe[], start: number, end: number): void {
  const m = M.ensure(layer)
  const old = (m.tracks[key] ?? []).filter((k) => k.t < start - 1e-6 || k.t > end + 1e-6)
  const all = [...old, ...keys].sort((a, b) => a.t - b.t)
  if (all.length) m.tracks[key] = all
  else delete m.tracks[key]
}

/** Writes a body's frames as keyframes on its node. Returns how many keys it kept. */
function bakeBody(scene: SceneLayer, id: string, track: Float32Array, frame0: Matrix4, M0: Matrix4, start: number, fps: number, frames: number): number {
  // node(t) = body(t) · body(0)⁻¹ · node(0): the node rides with its body.
  const rel = frame0.clone().invert().multiply(M0)
  const series: Record<(typeof BAKED)[number], Keyframe[]> = { x: [], y: [], z: [], rotation_x: [], rotation_y: [], rotation_z: [] }
  const body = new Matrix4(), p = new Vector3(), q = new Quaternion(), one = new Vector3(1, 1, 1)
  let prev: V3 | null = null
  for (let f = 0; f < frames; f++) {
    const o = f * 7
    p.set(track[o], track[o + 1], track[o + 2])
    q.set(track[o + 3], track[o + 4], track[o + 5], track[o + 6])
    body.compose(p, q, one).multiply(rel)
    const pose = scene.poseFor(id, body)
    if (!pose) break
    const e = continuousEuler(pose.quaternion, prev)
    prev = e
    const t = Math.round((start + f / fps) * 1e4) / 1e4
    const put = (k: (typeof BAKED)[number], v: number): number => series[k].push({ id: newId('key'), t, v: Math.round(v * 1000) / 1000, ease: 'linear' })
    put('x', pose.position.x)
    put('y', pose.position.y)
    put('z', pose.position.z)
    put('rotation_x', e[0] / DEG)
    put('rotation_y', e[1] / DEG)
    put('rotation_z', -e[2] / DEG)
  }
  const end = start + (frames - 1) / fps
  let kept = 0
  for (const k of BAKED) {
    const keys = reduceKeys(series[k], k.startsWith('rotation') ? 0.25 : 0.25)
    kept += keys.length
    writeTrack(scene.layer, objKey(id, k), keys, start, end)
  }
  return kept
}

/** Keys that keep an emitted copy out of sight (scale 0) until it is thrown in. */
function hideUntil(scene: SceneLayer, id: string, spawn: number, start: number, fps: number): void {
  const at = Math.max(start, Math.round((start + spawn) * fps) / fps)
  if (at <= start + 1e-6) return
  writeTrack(scene.layer, objKey(id, 'scale'), [
    { id: newId('key'), t: start, v: 0, ease: 'hold' },
    { id: newId('key'), t: at, v: 1, ease: 'linear' }
  ], start, at)
}

// ── Emitters ──────────────────────────────────────────────────────────────

/** Removes the copies an emitter made, with their keys. Returns how many went. */
function dropCopies(scene: SceneLayer, template?: string): number {
  const copies = [...scene.objects, ...scene.groups].filter((n) => n.physics?.copyOf && (!template || n.physics.copyOf === template))
  const groups = new Set<string>()
  for (const c of copies) {
    const parent = scene.parentOf(c.id)
    if (parent) groups.add(parent)
    M.dropChannels(scene.layer, `obj:${c.id}:`)
    for (const d of scene.getGroup(c.id) ? scene.descendants(c.id) : []) M.dropChannels(scene.layer, `obj:${d}:`)
    if (scene.hasNode(c.id)) scene.removeNode(c.id)
  }
  // The group the copies were gathered in goes when it is empty.
  for (const g of groups) if (scene.getGroup(g) && !scene.childrenOf(g).objects.length && !scene.childrenOf(g).groups.length) scene.removeGroup(g)
  return copies.length
}

/** Makes an emitter's copies, placed where planEmit says, and returns them with their spawn times. */
function makeCopies(scene: SceneLayer, templateId: string): { id: string; spawn: number; velocity: V3; spin: V3 }[] {
  const tpl = nodeData(scene, templateId)!
  const e = tpl.physics!.emit!
  const tplM = scene.nodeMatrix(templateId)!
  const tp = new Vector3(), tq = new Quaternion(), ts = new Vector3()
  tplM.decompose(tp, tq, ts)
  // The template's shape around its own body frame.
  const rel = new Matrix4().compose(tp, tq, new Vector3(1, 1, 1)).invert().multiply(tplM)
  const plan = planEmit({
    count: e.count, start: e.start, end: e.end,
    at: (() => {
      const w = scene.docToWorld(e.at.x, e.at.y, e.at.z)
      return [w.x, w.y, w.z] as V3
    })(),
    area: e.area ? [e.area.x, e.area.y, e.area.z] : undefined,
    speed: e.speed, direction: e.direction ? toWorldDir(e.direction) : [0, -1, 0], spread: e.spread, jitter: e.jitter,
    spin: e.spin, tumble: e.tumble, size: e.size, seed: e.seed
  })
  const out: { id: string; spawn: number; velocity: V3; spin: V3 }[] = []
  const made: string[] = []
  plan.forEach((p, i) => {
    const id = duplicateNode(scene, templateId)
    if (!id) return
    const { emit: _emit, ...own } = tpl.physics!
    void _emit
    const copy: Partial<ObjectData & GroupData> = {
      name: `${tpl.name.replace(/ template$/i, '')} ${i + 1}`,
      visible: true,
      physics: { ...own, copyOf: templateId }
    }
    if (e.colors?.length && scene.getObject(id)) (copy as Partial<ObjectData>).color = e.colors[i % e.colors.length]
    if (scene.getObject(id)) scene.updateObject(id, copy as Partial<ObjectData>)
    else scene.updateGroup(id, copy as Partial<GroupData>)
    const world = new Matrix4()
      .compose(new Vector3(...p.position), new Quaternion(...p.rotation), new Vector3(p.scale, p.scale, p.scale))
      .multiply(rel)
    scene.placeNode(id, world)
    made.push(id)
    out.push({ id, spawn: p.spawn, velocity: p.velocity, spin: p.spin })
  })
  if (made.length) {
    const g = scene.makeGroup(made, `${tpl.name.replace(/ template$/i, '')} copies`)
    scene.updateGroup(g.id, { collapsed: true })
  }
  return out
}

// ── Presets ───────────────────────────────────────────────────────────────

function canvasBox(): { w: number; h: number } {
  return { w: editor.width, h: editor.height }
}

async function presetScene(req: SimulateRequest): Promise<{ req: SimulateRequest; created: string[] }> {
  const { w, h } = canvasBox()
  const created: string[] = []
  const add = (spec: Parameters<typeof threeApi.addObject>[0]): string => {
    const id = threeApi.addObject(spec).id
    created.push(id)
    return id
  }
  const passiveIn = (scene: SceneLayer | null): string | undefined =>
    scene ? [...scene.objects, ...scene.groups].find((n) => n.physics?.kind === 'passive')?.id : undefined
  const out: SimulateRequest = { ...req }
  const seed = req.seed ?? 7
  switch (req.preset) {
    case 'coins-pour': {
      const size = Math.round(Math.min(w, h) * 0.12)
      let coin = req.object
      if (!coin) {
        coin = add({ shape: 'cylinder', x: w / 2, y: h * 0.08, width: size, height: Math.max(4, size * 0.13), depth: size, round: Math.max(1, size * 0.03), rotation: { x: 0, y: 0, z: 0 }, color: '#d9a93c', finish: 'polished-metal', name: 'Coin template' })
        await threeApi.setMaterial([coin], { preset: 'gold' }).catch(() => undefined)
      }
      const scene = sceneFor(req.layer, [coin])
      let table = typeof req.table === 'string' ? req.table : passiveIn(scene)
      if (!table && req.table !== false) {
        table = add({ shape: 'cube', x: w / 2, y: h * 0.8, width: w * 1.25, height: Math.max(16, h * 0.05), depth: w * 0.85, round: 3, rotation: { x: 0, y: 0, z: 0 }, color: '#5f4a3b', finish: 'matte', name: 'Table' })
      }
      const n = req.count ?? 40
      const dur = req.duration ?? 4
      out.bodies = [...(req.bodies ?? []), ...(table ? [{ id: table, kind: 'passive' as const, friction: 0.6 }] : [])]
      out.emit = {
        object: coin, count: n, start: 0, end: Math.min(dur * 0.45, 0.06 * n), at: req.at ?? { x: w / 2, y: h * 0.05, z: 0 },
        area: { x: size * 0.6, y: 0, z: size * 0.6 }, speed: 120, direction: { x: 0, y: 1, z: 0 }, spread: 10, jitter: 0.3,
        spin_speed: 240, size: [0.96, 1.04], seed, density: 8.9, friction: 0.35, bounce: 0.35, shape: 'cylinder'
      }
      out.duration = dur
      out.substeps = req.substeps ?? 6
      // A table seen edge on is a line: look down on it a little, unless the view is already set.
      if (scene.view.yaw === 0 && scene.view.pitch === 0) threeApi.setView({ pitch: 24 })
      break
    }
    case 'drop-and-bounce': {
      const ids = req.objects?.length ? req.objects : req.object ? [req.object] : threeState().selectedId ? [threeState().selectedId!] : []
      if (!ids.length) bad('drop-and-bounce needs objects (the ids to drop) or a selection.')
      const scene = sceneFor(req.layer, ids)
      let floor = typeof req.floor === 'string' ? req.floor : passiveIn(scene)
      if (!floor && req.floor !== false) {
        floor = add({ shape: 'cube', x: w / 2, y: h * 0.9, width: w * 1.4, height: Math.max(12, h * 0.04), depth: w, rotation: { x: 0, y: 0, z: 0 }, color: '#d8d2c8', finish: 'matte', name: 'Floor' })
      }
      out.bodies = [...(req.bodies ?? []), ...ids.map((id) => ({ id, kind: 'active' as const, bounce: 0.6, friction: 0.5 })), ...(floor ? [{ id: floor, kind: 'passive' as const, bounce: 0.6 }] : [])]
      out.duration = req.duration ?? 3
      break
    }
    case 'confetti-burst': {
      const piece = Math.round(Math.min(w, h) * 0.022)
      const tpl = req.object ?? add({ shape: 'cube', x: w / 2, y: h / 2, width: piece * 1.6, height: Math.max(1, piece * 0.12), depth: piece, rotation: { x: 0, y: 0, z: 0 }, color: '#e8c547', finish: 'matte', name: 'Confetti template' })
      const at = req.at ?? { x: w / 2, y: h * 0.62, z: 0 }
      // Paper in the air would smudge the canvas behind it with its shadow: on a layer of its own, leave that out.
      const own = sceneFor(req.layer, [tpl])
      if (!req.object && own.objects.length === 1) threeApi.setLighting(undefined, { shadows: false })
      out.emit = {
        object: tpl, count: req.count ?? 90, start: 0, end: 0.08, at, area: { x: piece, y: piece, z: piece }, speed: Math.max(w, h) * 1.5, direction: { x: 0, y: -1, z: 0 }, spread: 55, jitter: 0.45,
        spin_speed: 900, size: [0.8, 1.2], seed, density: 0.2, collide: false, shape: 'box',
        colors: req.colors ?? ['#e8c547', '#e4572e', '#4a90c2', '#76b041', '#f2f0e6', '#c86fc9']
      }
      out.fields = req.fields ?? [
        { kind: 'drag', strength: 2.2 },
        { kind: 'turbulence', strength: Math.max(w, h) * 0.12, scale: Math.max(w, h) * 0.3, seed }
      ]
      out.gravity = req.gravity ?? 520
      out.duration = req.duration ?? 3
      out.substeps = req.substeps ?? 2
      break
    }
    default: {
      if (!PARTICLE_STYLES_3D.includes(req.preset as ParticleStyle3d)) bad(`preset must be one of: ${PHYSICS_PRESETS.join(', ')}.`)
      const r = particlePreset(req.preset as ParticleStyle3d, req, w, h, add)
      Object.assign(out, r)
      const own = sceneFor(req.layer, [r.emit.object])
      if (!req.object && own.objects.length === 1) threeApi.setLighting(undefined, { shadows: false })
    }
  }
  return { req: out, created }
}

interface StyleDef {
  shape: 'sphere' | 'cube' | 'capsule'
  /** Width, height and depth as shares of the canvas's shorter side. */
  dims: [number, number, number]
  finish: string
  glow?: number
  /** Where they come from: across the top, across the bottom, or from one point. */
  from: 'top' | 'bottom' | 'point'
  /** Shares of the canvas's longer side per second (speed) and per second squared (gravity, negative rises). */
  speed: number
  gravity: number
  spread: number
  drag: number
  turbulence: number
  spin: number
  tumble: boolean
  count: number
  size: [number, number]
  /** All at the start (a burst) or through the whole run. */
  burst?: boolean
  /** Seconds of flow before the first frame, so the canvas is already full. */
  prewarm: number
  colors: string[]
}

const STYLES: Record<ParticleStyle3d, StyleDef> = {
  snow: { shape: 'sphere', dims: [0.012, 0.012, 0.012], finish: 'soft-plastic', from: 'top', speed: 0.05, gravity: 0.16, spread: 20, drag: 1.2, turbulence: 0.06, spin: 0, tumble: false, count: 220, size: [0.6, 1.3], prewarm: 5, colors: ['#ffffff'] },
  rain: { shape: 'capsule', dims: [0.004, 0.045, 0.004], finish: 'glass', from: 'top', speed: 1.1, gravity: 1.6, spread: 2, drag: 0, turbulence: 0, spin: 0, tumble: false, count: 200, size: [0.8, 1.2], prewarm: 0.8, colors: ['#a9c7ff'] },
  sparks: { shape: 'sphere', dims: [0.009, 0.009, 0.009], finish: 'glow', glow: 3, from: 'point', speed: 0.8, gravity: 1.1, spread: 50, drag: 0.6, turbulence: 0, spin: 0, tumble: false, count: 160, size: [0.6, 1.4], prewarm: 1.5, colors: ['#ffd166', '#ff8c42', '#ffffff'] },
  embers: { shape: 'sphere', dims: [0.009, 0.009, 0.009], finish: 'glow', glow: 2.5, from: 'bottom', speed: 0.15, gravity: -0.16, spread: 40, drag: 1, turbulence: 0.09, spin: 0, tumble: false, count: 120, size: [0.6, 1.4], prewarm: 4, colors: ['#ff7b00', '#ffb000', '#ff3d00'] },
  confetti: { shape: 'cube', dims: [0.035, 0.0027, 0.022], finish: 'matte', from: 'top', speed: 0.08, gravity: 0.32, spread: 30, drag: 2, turbulence: 0.1, spin: 600, tumble: true, count: 160, size: [0.8, 1.2], prewarm: 4, colors: ['#ff3d7f', '#ffd23f', '#3bceac', '#5a67ff', '#ffffff'] },
  bubbles: { shape: 'sphere', dims: [0.03, 0.03, 0.03], finish: 'glass', from: 'bottom', speed: 0.08, gravity: -0.22, spread: 24, drag: 1.5, turbulence: 0.05, spin: 0, tumble: false, count: 60, size: [0.5, 1.3], prewarm: 4.5, colors: ['#bfefff'] },
  petals: { shape: 'sphere', dims: [0.025, 0.004, 0.018], finish: 'soft-plastic', from: 'top', speed: 0.05, gravity: 0.2, spread: 60, drag: 1.5, turbulence: 0.11, spin: 300, tumble: true, count: 100, size: [0.7, 1.2], prewarm: 5, colors: ['#ffc4d9', '#ffd6e5', '#ff9ec2'] }
}

/** The emitter and air a particle style needs, with its template made if none is given. */
function particlePreset(style: ParticleStyle3d, req: SimulateRequest, w: number, h: number, add: (spec: Parameters<typeof threeApi.addObject>[0]) => string): SimulateRequest & { emit: EmitInput } {
  const d = STYLES[style]
  const short = Math.min(w, h), long = Math.max(w, h)
  const [dw, dh, dd] = d.dims.map((k) => Math.max(1, k * short))
  const tpl = req.object ?? add({
    shape: d.shape, x: w / 2, y: h / 2, width: dw, height: dh, depth: dd, rotation: { x: 0, y: 0, z: 0 },
    color: (req.colors ?? d.colors)[0], finish: d.finish as never, ...(d.glow ? { glow: d.glow } : {}), name: `${style[0].toUpperCase()}${style.slice(1)} template`
  })
  const duration = req.duration ?? Math.max(1, M.doc().duration)
  const margin = Math.max(dw, dh, dd) * 2
  const at = req.at ?? (d.from === 'top' ? { x: w / 2, y: -margin, z: 0 } : d.from === 'bottom' ? { x: w / 2, y: h + margin, z: 0 } : { x: w / 2, y: h * 0.8, z: 0 })
  const area = d.from === 'point' ? { x: margin, y: margin, z: margin } : { x: w * 0.6, y: 0, z: short * 0.25 }
  const down = d.from === 'top' || (d.from === 'point' && d.gravity < 0)
  const seed = req.seed ?? 11
  return {
    emit: {
      object: tpl, count: req.count ?? d.count, start: 0, end: d.burst ? 0.1 : (req.prewarm ?? d.prewarm) + duration * 0.9, at, area,
      speed: d.speed * long, direction: { x: 0, y: down ? 1 : -1, z: 0 }, spread: d.spread, jitter: 0.4,
      spin_speed: d.spin, tumble: d.tumble, size: d.size, seed, density: 0.3, collide: false, shape: 'box',
      colors: req.colors ?? d.colors
    },
    fields: req.fields ?? [
      ...(d.drag ? [{ kind: 'drag' as const, strength: d.drag }] : []),
      ...(d.turbulence ? [{ kind: 'turbulence' as const, strength: d.turbulence * long, scale: long * 0.3, seed }] : [])
    ],
    gravity: req.gravity ?? d.gravity * long,
    prewarm: req.prewarm ?? d.prewarm,
    duration,
    substeps: req.substeps ?? 2
  }
}

// ── The call ──────────────────────────────────────────────────────────────

function settingsOut(s: PhysicsSettings | undefined): Record<string, unknown> {
  return {
    gravity: s?.gravity ?? { x: 0, y: GRAVITY, z: 0 },
    fields: s?.fields ?? [],
    substeps: s?.substeps ?? 4,
    prewarm: s?.prewarm ?? 0,
    start: s?.start ?? 0,
    duration: s?.duration ?? null
  }
}

function bodiesOut(scene: SceneLayer): Record<string, unknown>[] {
  return [...scene.objects, ...scene.groups]
    .filter((n) => n.physics && !n.physics.copyOf)
    .map((n) => ({ id: n.id, name: n.name, ...n.physics, ...(n.physics!.emit ? { emit: n.physics!.emit } : {}) }))
}

/** Changes physics settings and (unless bake: false) simulates and bakes the result. */
export async function physicsCall(input: SimulateRequest, ctx?: { signal?: AbortSignal; progress?: (done: number, note?: string) => void }): Promise<Record<string, unknown>> {
  let req = input
  const created: string[] = []
  return editor.bundle(input.preset ? `Simulate ${input.preset.replace(/-/g, ' ')}` : 'Simulate', async () => {
    if (req.preset) {
      const p = await presetScene(req)
      req = p.req
      created.push(...p.created)
    }
    const emits = req.emit === undefined ? [] : Array.isArray(req.emit) ? req.emit : [req.emit]
    const ids = [...(req.bodies ?? []).map((b) => b.id), ...emits.map((e) => e.object)]
    const scene = sceneFor(req.layer, ids)

    // 1. Settings onto nodes and the scene (one scene edit).
    sceneEdit(scene, 'Physics settings', () => {
      ;(req.bodies ?? []).forEach((b, i) => {
        const n = nodeData(scene, b.id)
        if (!n) bad(`bodies[${i}].id: there is no 3D object or group "${b.id}" on this layer.`)
        if (scene.getLight(b.id)) bad(`bodies[${i}].id: lights don't take part in physics.`)
        setPhysics(scene, b.id, b.remove ? undefined : physicsPatch(b, n!.physics, `bodies[${i}]`))
      })
      emits.forEach((e, i) => {
        const n = nodeData(scene, e.object)
        if (!n) bad(`emit${emits.length > 1 ? `[${i}]` : ''}.object: there is no 3D object or group "${e.object}" on this layer.`)
        const where = `emit${emits.length > 1 ? `[${i}]` : ''}`
        const emit = emitPatch(e, scene, where)
        setPhysics(scene, e.object, { ...physicsPatch({ ...e, kind: 'active' }, n!.physics, where), emit })
        // The template is hidden: its copies are what show.
        if (scene.getObject(e.object)) scene.updateObject(e.object, { visible: false })
        else scene.updateGroup(e.object, { visible: false })
      })
      const s: PhysicsSettings = { ...(scene.physics ?? {}) }
      if (req.gravity !== undefined) {
        s.gravity = isNum(req.gravity) ? { x: 0, y: req.gravity, z: 0 } : vec(req.gravity, 'gravity')
      }
      if (req.fields !== undefined) {
        if (req.fields !== null && !Array.isArray(req.fields)) bad('fields must be a list (or null to remove them).')
        s.fields = req.fields?.map((f, i) => fieldPatch(f, `fields[${i}]`))
        if (!s.fields?.length) delete s.fields
      }
      const pre = num(req.prewarm, 'prewarm', 0, 30)
      if (pre !== undefined) {
        if (pre > 0) s.prewarm = pre
        else delete s.prewarm
      }
      const sub = num(req.substeps, 'substeps', 1, 16)
      if (sub !== undefined) s.substeps = Math.round(sub)
      const st = num(req.start, 'start', 0, MAX_DURATION), du = num(req.duration, 'duration', 0.1, MAX_DURATION)
      if (st !== undefined) s.start = st
      if (du !== undefined) s.duration = du
      scene.physics = Object.keys(s).length ? s : undefined
    })

    if (req.clear) {
      let gone = 0
      M.batch('Clear simulation', () => {
        sceneEdit(scene, 'Clear simulation', () => {
          gone = dropCopies(scene)
        })
        for (const n of [...scene.objects, ...scene.groups]) {
          if (n.physics?.kind !== 'active' || n.physics.emit) continue
          for (const k of BAKED) delete M.ensure(scene.layer).tracks[objKey(n.id, k)]
        }
      })
      scene.render()
      return { cleared: true, copies_removed: gone, bodies: bodiesOut(scene), settings: settingsOut(scene.physics) }
    }
    if (req.bake === false) return { baked: false, bodies: bodiesOut(scene), settings: settingsOut(scene.physics), ...(created.length ? { created } : {}) }

    // 2. Emitters make their copies afresh.
    const templates = [...scene.objects, ...scene.groups].filter((n) => n.physics?.emit)
    const thrown = new Map<string, { spawn: number; velocity: V3; spin: V3 }>()
    sceneEdit(scene, 'Emit copies', () => {
      for (const t of templates) {
        dropCopies(scene, t.id)
        for (const c of makeCopies(scene, t.id)) thrown.set(c.id, c)
      }
    })

    // 3. Bodies.
    const fps = M.doc().fps
    const settings = scene.physics ?? {}
    const start = settings.start ?? 0
    const duration = Math.min(MAX_DURATION - start, settings.duration ?? Math.max(1, M.doc().duration - start))
    const frames = Math.max(2, Math.round(duration * fps) + 1)
    // Prewarm: the simulation starts this many frames before the bake, so particles are already flowing on its first frame.
    const pre = Math.round((settings.prewarm ?? 0) * fps)
    const nodes = [...scene.objects, ...scene.groups].filter((n) => n.physics && !n.physics.emit && scene.isShown(n.id))
    if (!nodes.some((n) => n.physics!.kind === 'active')) bad('Nothing falls: give at least one body kind "active", or an emitter.')
    if (nodes.length > MAX_BODIES) bad(`At most ${MAX_BODIES} bodies in one simulation (there are ${nodes.length}).`)
    const specs: BodySpec[] = []
    const frames0 = new Map<string, { frame: Matrix4; M0: Matrix4 }>()
    for (const n of nodes) {
      const p = n.physics!
      // A body inside another body's group moves with it, not on its own.
      if (scene.ancestors(n.id).some((a) => scene.getGroup(a)?.physics)) continue
      const { frame, colliders } = bodyShape(scene, n.id, p)
      const pos = new Vector3(), q = new Quaternion(), sc = new Vector3()
      frame.decompose(pos, q, sc)
      const thrownAs = thrown.get(n.id)
      const spec: BodySpec = {
        id: n.id, kind: p.kind, colliders,
        position: [pos.x, pos.y, pos.z], rotation: [q.x, q.y, q.z, q.w],
        velocity: thrownAs?.velocity ?? (p.velocity ? toWorldDir(p.velocity) : undefined),
        spin: thrownAs?.spin ?? (p.spin ? [p.spin.x * DEG, p.spin.y * DEG, -p.spin.z * DEG] : undefined),
        mass: p.mass, density: p.density, friction: p.friction, bounce: p.bounce, damping: p.damping, angularDamping: p.angularDamping,
        collide: p.collide, spawn: thrownAs?.spawn
      }
      if (p.kind === 'animated') spec.path = animatedPath(scene, n.id, start - pre / fps, fps, frames + pre)
      specs.push(spec)
      frames0.set(n.id, { frame, M0: scene.nodeMatrix(n.id)! })
    }
    const g = settings.gravity ? toWorldDir(settings.gravity) : ([0, -GRAVITY, 0] as V3)
    const fields: FieldSpec[] = (settings.fields ?? []).map((f) => ({
      kind: f.kind, strength: f.strength,
      direction: f.direction ? toWorldDir(f.direction) : undefined,
      position: f.position ? (() => {
        const v = scene.docToWorld(f.position!.x, f.position!.y, f.position!.z)
        return [v.x, v.y, v.z] as V3
      })() : undefined,
      radius: f.radius, coupling: f.coupling, scale: f.scale, seed: f.seed
    }))
    let result: SimResult
    try {
      result = await simulate({ bodies: specs, gravity: g, fps, frames: frames + pre, substeps: settings.substeps ?? 4, fields, signal: ctx?.signal, progress: ctx?.progress })
    } catch (e) {
      // Copies made for a run that didn't finish go again.
      sceneEdit(scene, 'Emit copies', () => dropCopies(scene))
      throw e
    }

    // 4. Bake.
    let keys = 0
    M.batch('Bake simulation', () => {
      const end = start + (frames - 1) / fps
      if (end > M.doc().duration + 1e-6) M.setDoc({ duration: Math.min(MAX_DURATION, Math.ceil(end * 100) / 100) })
      for (const s of specs) {
        if (s.kind !== 'active') continue
        const f0 = frames0.get(s.id)!
        keys += bakeBody(scene, s.id, result.tracks.get(s.id)!.subarray(pre * 7), f0.frame, f0.M0, start, fps, frames)
        const t = thrown.get(s.id)
        if (t) hideUntil(scene, s.id, t.spawn - pre / fps, start, fps)
      }
    })
    scene.render()
    const active = specs.filter((s) => s.kind === 'active')
    return {
      baked: true,
      start,
      end: Math.round((start + (frames - 1) / fps) * 1000) / 1000,
      fps,
      frames,
      bodies: { active: active.length, passive: specs.filter((s) => s.kind === 'passive').length, animated: specs.filter((s) => s.kind === 'animated').length },
      copies: thrown.size,
      settled: active.filter((s) => result.settled.has(s.id)).length,
      keyframes: keys,
      sim_ms: result.ms,
      ...(created.length ? { created } : {}),
      layer: scene.layer.id,
      settings: settingsOut(scene.physics)
    }
  })
}

/** An animated body's pose each frame, from its own keyframes. */
function animatedPath(scene: SceneLayer, id: string, start: number, fps: number, frames: number): { position: V3; rotation: Q4 }[] {
  const o = scene.getObject(id)
  if (!o) bad(`${nodeData(scene, id)?.name ?? id}: animated bodies work on objects, not groups.`)
  const parent = scene.parentMatrix(id)
  const out: { position: V3; rotation: Q4 }[] = []
  const pos = new Vector3(), q = new Quaternion(), sc = new Vector3()
  for (let f = 0; f < frames; f++) {
    const t = start + f / fps
    const v = (p: string): number => M.valueAt(scene.layer, objKey(id, p as never), t)
    const at = scene.docToWorld(v('x'), v('y'), v('z'))
    const local = new Matrix4().compose(at, new Quaternion().setFromEuler(new Euler(v('rotation_x') * DEG, v('rotation_y') * DEG, -v('rotation_z') * DEG, 'XYZ')), new Vector3(1, 1, 1))
    parent.clone().multiply(local).decompose(pos, q, sc)
    out.push({ position: [pos.x, pos.y, pos.z], rotation: [q.x, q.y, q.z, q.w] })
  }
  return out
}

/** What get_canvas_info shows about physics on a scene. */
export function physicsInfo(scene: SceneLayer): Record<string, unknown> | undefined {
  const bodies = bodiesOut(scene)
  if (!bodies.length && !scene.physics) return undefined
  return { bodies, settings: settingsOut(scene.physics) }
}
