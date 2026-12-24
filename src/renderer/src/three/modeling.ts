// Modelling for the API and the panel: modifier stacks and their recipes,
// Bézier curves, and 3D made from text, SVG artwork and pictures.

import { Matrix4, Vector3 } from 'three'
import { newId } from '../engine/geom'
import { loadManifold } from './manifold'
import { ensureScene, makeDoodle, makeSweep, primaryHex, sweepAnchor, turned } from './objects'
import { cleanInputs, readGraph } from './geo/edit'
import { addGraph, getGraph } from './geo/store'
import { mapCurve } from './modifiers'
import { sampleCurve } from './curves'
import { fitParts, outlineFont, loadPicture, svgParts, textParts, traceParts, type OutlinePart, type TraceOptions } from './outlines'
import type { SceneLayer } from './scene-layer'
import { sceneEdit, selectNode } from './state'
import type { Axis, BooleanOp, CurveData, CurvePoint, Finish, ModifierData, ModifierKind, ObjectData, Vec3 } from './types'

export const MODIFIER_KINDS: { id: ModifierKind; label: string }[] = [
  { id: 'boolean', label: 'Boolean' },
  { id: 'array', label: 'Array' },
  { id: 'mirror', label: 'Mirror' },
  { id: 'solidify', label: 'Solidify' },
  { id: 'subdivision', label: 'Smooth' },
  { id: 'bevel', label: 'Bevel' },
  { id: 'scatter', label: 'Scatter' },
  { id: 'nodes', label: 'Geometry nodes' }
]
export const RECIPES = ['coin-edge', 'engrave', 'emboss'] as const
export type Recipe = (typeof RECIPES)[number]
const OPS: BooleanOp[] = ['difference', 'union', 'intersect']
const AXES: Axis[] = ['x', 'y', 'z']

/** A modifier as the bridge takes it: a step, or a recipe that sets up several. */
export interface ModifierSpec {
  kind?: ModifierKind
  recipe?: Recipe
  enabled?: boolean
  operation?: BooleanOp
  object?: string
  /** Boolean: hide the object it uses. Default true. */
  hide_object?: boolean
  count?: number
  mode?: 'linear' | 'radial' | 'curve'
  offset?: Partial<Vec3>
  axis?: Axis
  angle?: number
  center?: Partial<Vec3>
  path?: Partial<Vec3>[]
  align?: boolean
  axes?: Axis[]
  thickness?: number
  levels?: number
  sharp?: number | null
  width?: number
  seed?: number
  scale?: [number, number]
  turn?: number
  facing?: 'all' | 'up'
  /** nodes: a graph, the name of one in the picture, or a ready-made one, and what its sliders are set to. */
  graph?: unknown
  ready?: string
  inputs?: Record<string, unknown>
  /** Where in the stack: 0 first. Default last. */
  index?: number
  // Recipes.
  /** coin-edge: groove depth; engrave: cut depth (pixels). */
  depth?: number
  /** emboss: how far the raised part stands out (pixels). */
  height?: number
  /** engrave, emboss: share of the face the artwork fills, 0.1 to 1. Default 0.6. */
  fit?: number
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function vec(v: Partial<Vec3> | undefined, name: string, base: Vec3 = { x: 0, y: 0, z: 0 }): Vec3 {
  if (!v || typeof v !== 'object') throw new Error(`${name} must be {x, y, z} in pixels.`)
  const out = { ...base }
  for (const k of ['x', 'y', 'z'] as const) {
    if (v[k] === undefined) continue
    if (!isNum(v[k])) throw new Error(`${name}.${k} must be a number.`)
    out[k] = v[k] as number
  }
  return out
}

/** Every object the step uses must be on the same layer, and can't be the object itself or hold it. */
function checkOperand(scene: SceneLayer, o: ObjectData, ref: string): void {
  if (ref === o.id) throw new Error('A boolean can\'t use the object it is on.')
  const kind = scene.nodeKind(ref)
  if (kind !== 'object' && kind !== 'group') throw new Error(`There is no object or group "${ref}" on the same 3D layer as ${o.name}.`)
  if (kind === 'group' && scene.descendants(ref).includes(o.id)) throw new Error(`${o.name} is inside that group, so the group can't cut it.`)
}

/** Checks a step's fields and turns them into stored data, on top of `base` when changing one. */
export function modifierFrom(scene: SceneLayer, o: ObjectData, spec: ModifierSpec, base?: ModifierData): ModifierData {
  const kind = spec.kind ?? base?.kind
  if (!kind || !MODIFIER_KINDS.some((k) => k.id === kind)) throw new Error(`kind must be one of: ${MODIFIER_KINDS.map((k) => k.id).join(', ')} (or give a recipe: ${RECIPES.join(', ')}).`)
  if (base && spec.kind && spec.kind !== base.kind) throw new Error('A modifier\'s kind can\'t change. Remove it and add a new one.')
  const m: ModifierData = base ? { ...base } : { id: newId('mod'), kind }
  if (spec.enabled !== undefined) {
    if (spec.enabled) delete m.enabled
    else m.enabled = false
  }
  const pos = (v: unknown, name: string, min = 0): number => {
    if (!isNum(v) || v <= min) throw new Error(`${name} must be a number above ${min}.`)
    return v
  }
  switch (kind) {
    case 'boolean':
      if (spec.operation !== undefined) {
        if (!OPS.includes(spec.operation)) throw new Error(`operation must be one of: ${OPS.join(', ')}.`)
        m.operation = spec.operation
      }
      m.operation ??= 'difference'
      if (spec.object !== undefined) {
        checkOperand(scene, o, String(spec.object))
        m.object = String(spec.object)
      }
      if (!m.object) throw new Error('A boolean needs object: the id of the object or group it uses.')
      break
    case 'array':
      if (spec.count !== undefined) {
        if (!isNum(spec.count) || spec.count < 2 || spec.count > 1000) throw new Error('count must be 2 to 1000.')
        m.count = Math.round(spec.count)
      }
      m.count ??= 3
      if (spec.mode !== undefined) {
        if (!['linear', 'radial', 'curve'].includes(spec.mode)) throw new Error('mode must be linear, radial or curve.')
        m.mode = spec.mode
      }
      if (spec.offset !== undefined) m.offset = vec(spec.offset, 'offset', m.offset)
      if (spec.axis !== undefined) {
        if (!AXES.includes(spec.axis)) throw new Error('axis must be x, y or z.')
        m.axis = spec.axis
      }
      if (spec.angle !== undefined) {
        if (!isNum(spec.angle) || spec.angle === 0) throw new Error('angle must be a number of degrees, not 0.')
        m.angle = Math.max(-360, Math.min(360, spec.angle))
      }
      if (spec.center !== undefined) m.center = vec(spec.center, 'center', m.center)
      if (spec.path !== undefined) {
        if (!Array.isArray(spec.path) || spec.path.length < 2) throw new Error('path must have at least 2 points.')
        m.path = spec.path.map((p, i) => vec(p, `path[${i}]`))
      }
      if (spec.align !== undefined) {
        if (spec.align) delete m.align
        else m.align = false
      }
      if ((m.mode ?? 'linear') === 'curve' && !m.path) throw new Error('A curve array needs path: the line the copies follow, from the object\'s centre.')
      if ((m.mode ?? 'linear') === 'linear' && !m.offset) m.offset = { x: Math.round(o.size.w * 1.2), y: 0, z: 0 }
      break
    case 'mirror':
      if (spec.axes !== undefined) {
        if (!Array.isArray(spec.axes) || !spec.axes.length || spec.axes.some((a) => !AXES.includes(a))) throw new Error('axes must list x, y and/or z.')
        m.axes = [...new Set(spec.axes)]
      }
      m.axes ??= ['x']
      if (spec.center !== undefined) m.center = vec(spec.center, 'center', m.center)
      break
    case 'solidify':
      if (spec.thickness !== undefined) m.thickness = pos(spec.thickness, 'thickness')
      m.thickness ??= Math.max(2, Math.round(Math.min(o.size.w, o.size.h) * 0.06))
      break
    case 'subdivision':
      if (spec.levels !== undefined) {
        if (!isNum(spec.levels) || spec.levels < 1 || spec.levels > 4) throw new Error('levels must be 1 to 4.')
        m.levels = Math.round(spec.levels)
      }
      m.levels ??= 2
      if (spec.sharp === null) delete m.sharp
      else if (spec.sharp !== undefined) {
        if (!isNum(spec.sharp) || spec.sharp < 0 || spec.sharp > 180) throw new Error('sharp must be 0 to 180 degrees.')
        m.sharp = spec.sharp
      }
      break
    case 'scatter':
      if (spec.object !== undefined) {
        const ref = String(spec.object)
        if (ref === o.id) throw new Error('A scatter can\'t sit on the object it copies.')
        const kind = scene.nodeKind(ref)
        if (kind !== 'object' && kind !== 'group') throw new Error(`There is no object or group "${ref}" on the same 3D layer as ${o.name}.`)
        if (kind === 'group' && scene.descendants(ref).includes(o.id)) throw new Error(`${o.name} is inside that group, so it can't be the surface.`)
        m.object = ref
      }
      if (!m.object) throw new Error('A scatter needs object: the id of the object or group whose surface the copies sit on.')
      if (spec.count !== undefined) {
        if (!isNum(spec.count) || spec.count < 1 || spec.count > 5000) throw new Error('count must be 1 to 5000.')
        m.count = Math.round(spec.count)
      }
      m.count ??= 60
      if (spec.seed !== undefined) {
        if (!isNum(spec.seed)) throw new Error('seed must be a whole number.')
        m.seed = Math.round(spec.seed)
      }
      if (spec.scale !== undefined) {
        if (!Array.isArray(spec.scale) || spec.scale.length !== 2 || !spec.scale.every((v) => isNum(v) && v > 0 && v <= 20) || spec.scale[0] > spec.scale[1]) throw new Error('scale must be [min, max], each above 0 and at most 20, min first.')
        m.scale = [spec.scale[0], spec.scale[1]]
      }
      if (spec.turn !== undefined) {
        if (!isNum(spec.turn) || spec.turn < 0 || spec.turn > 360) throw new Error('turn must be 0 to 360 degrees.')
        m.turn = spec.turn
      }
      if (spec.facing !== undefined) {
        if (spec.facing !== 'all' && spec.facing !== 'up') throw new Error('facing must be all or up.')
        if (spec.facing === 'all') delete m.facing
        else m.facing = 'up'
      }
      if (spec.align !== undefined) {
        if (spec.align) delete m.align
        else m.align = false
      }
      break
    case 'nodes': {
      if (!m.graph || spec.graph !== undefined || spec.ready !== undefined) {
        const g = readGraph(spec)
        m.graph = addGraph(g)
        if (m.inputs) m.inputs = Object.fromEntries(Object.entries(m.inputs).filter(([k]) => g.inputs.some((p) => p.name === k)))
      }
      m.base ??= { ...o.size }
      if (spec.inputs) m.inputs = { ...m.inputs, ...cleanInputs(getGraph(m.graph)!, spec.inputs) }
      break
    }
    case 'bevel':
      if (spec.width !== undefined) m.width = pos(spec.width, 'width')
      m.width ??= Math.max(1, Math.round(Math.min(o.size.w, o.size.h, o.size.d) * 0.04))
      break
  }
  return m
}

/** A step as the bridge reports it. */
export function modifierOut(m: ModifierData): Record<string, unknown> {
  const { id, kind, enabled, ...rest } = m
  return { id, kind, ...(enabled === false ? { enabled: false } : {}), ...rest }
}

function insertAt(list: ModifierData[], m: ModifierData, index: number | undefined): ModifierData[] {
  const out = [...list]
  const i = isNum(index) ? Math.max(0, Math.min(out.length, Math.round(index))) : out.length
  out.splice(i, 0, m)
  return out
}

function hideNode(scene: SceneLayer, id: string): void {
  if (scene.getObject(id)) scene.updateObject(id, { visible: false })
  else if (scene.getGroup(id)) scene.updateGroup(id, { visible: false })
}

export interface ModifierChange {
  /** Objects a recipe made (hidden helpers). */
  created: string[]
  modifiers: ModifierData[]
}

/** Adds a step, or a recipe's steps (and helper objects), to an object. One undo step. */
export async function addModifier(scene: SceneLayer, o: ObjectData, spec: ModifierSpec): Promise<ModifierChange> {
  // Booleans and arrays need the geometry library; wait for it so the answer shows the real result.
  await loadManifold().catch(() => {})
  const created: string[] = []
  if (spec.recipe !== undefined) {
    if (!RECIPES.includes(spec.recipe)) throw new Error(`recipe must be one of: ${RECIPES.join(', ')}.`)
    const recipe = spec.recipe
    sceneEdit(scene, `Add ${recipe.replace('-', ' ')}`, () => {
      if (recipe === 'coin-edge') created.push(...coinEdge(scene, o, spec))
      else faceArt(scene, o, spec, recipe === 'emboss')
    })
  } else {
    const m = modifierFrom(scene, o, spec)
    sceneEdit(scene, `Add ${MODIFIER_KINDS.find((k) => k.id === m.kind)!.label.toLowerCase()}`, () => {
      scene.updateObject(o.id, { modifiers: insertAt(o.modifiers ?? [], m, spec.index) })
      if (m.kind === 'boolean' && spec.hide_object !== false) hideNode(scene, m.object!)
    })
  }
  scene.render()
  return { created, modifiers: scene.getObject(o.id)?.modifiers ?? [] }
}

export function updateModifier(scene: SceneLayer, o: ObjectData, modId: string, spec: ModifierSpec): ModifierData[] {
  const list = o.modifiers ?? []
  const at = list.findIndex((m) => m.id === modId)
  if (at < 0) throw new Error(`${o.name} has no modifier "${modId}". Its modifiers are listed with it.`)
  const next = modifierFrom(scene, o, spec, list[at])
  let out = list.map((m, i) => (i === at ? next : m))
  if (isNum(spec.index)) out = insertAt(out.filter((m) => m.id !== modId), next, spec.index)
  sceneEdit(scene, 'Change modifier', () => scene.updateObject(o.id, { modifiers: out }))
  scene.render()
  return scene.getObject(o.id)?.modifiers ?? []
}

/** Removes a step. The object a boolean used is shown again unless another step still uses it. */
export function removeModifier(scene: SceneLayer, o: ObjectData, modId: string): ModifierData[] {
  const list = o.modifiers ?? []
  const gone = list.find((m) => m.id === modId)
  if (!gone) throw new Error(`${o.name} has no modifier "${modId}".`)
  const out = list.filter((m) => m.id !== modId)
  sceneEdit(scene, 'Remove modifier', () => {
    scene.updateObject(o.id, { modifiers: out.length ? out : undefined })
    const ref = gone.kind === 'boolean' ? gone.object : undefined
    const stillUsed = ref && scene.objects.some((x) => x.modifiers?.some((m) => m.kind === 'boolean' && m.object === ref))
    if (ref && !stillUsed) {
      if (scene.getObject(ref)) scene.updateObject(ref, { visible: undefined })
      else if (scene.getGroup(ref)) scene.updateGroup(ref, { visible: undefined })
    }
  })
  scene.render()
  return scene.getObject(o.id)?.modifiers ?? []
}

// ── Recipes ────────────────────────────────────────────────────────────────

/**
 * A milled coin edge: one groove cutter on the rim, repeated around the
 * coin's axis, cut from the coin. Both stay editable: the cutter (hidden) has
 * the array, the coin has the boolean.
 */
function coinEdge(scene: SceneLayer, o: ObjectData, spec: ModifierSpec): string[] {
  if (!['cylinder', 'tube', 'lathe', 'gear'].includes(o.shape)) throw new Error(`coin-edge is for round objects (cylinder, tube, lathe, gear); ${o.name} is a ${o.shape}.`)
  const along = o.shape === 'gear' ? 'z' : 'y'
  const across = along === 'y' ? o.size.d : o.size.h
  if (Math.abs(o.size.w - across) > o.size.w * 0.02) {
    throw new Error(`coin-edge needs a round coin, but ${o.name} is ${Math.round(o.size.w)} wide and ${Math.round(across)} ${along === 'y' ? 'deep' : 'high'}. Make them equal first.`)
  }
  const r = o.size.w / 2
  const count = isNum(spec.count) ? Math.max(8, Math.min(720, Math.round(spec.count))) : Math.max(24, Math.min(240, Math.round((Math.PI * 2 * r) / 7)))
  const depth = isNum(spec.depth) && spec.depth > 0 ? spec.depth : Math.max(1.5, r * 0.035)
  const pitch = (Math.PI * 2 * r) / count
  // The cylinder's axis is its own y (a gear's its z); the rim point is along its own x.
  const rim = turned({ x: r, y: 0, z: 0 }, o.rotation)
  const cutter: ObjectData = {
    id: newId('obj'),
    name: `${o.name} edge`,
    shape: 'cube',
    position: { x: o.position.x + rim.x, y: o.position.y + rim.y, z: o.position.z + rim.z },
    rotation: { ...o.rotation },
    // Radial depth (twice: half of it sits outside the rim), the full height and a little more, and half the pitch across.
    size: along === 'y' ? { w: depth * 2, h: o.size.h * 1.3, d: pitch * 0.5 } : { w: depth * 2, h: pitch * 0.5, d: o.size.d * 1.3 },
    color: o.color,
    finish: o.finish,
    visible: false,
    ...(o.parent ? { parent: o.parent } : {}),
    modifiers: [{ id: newId('mod'), kind: 'array', mode: 'radial', count, axis: along, center: { x: -r, y: 0, z: 0 } }]
  }
  scene.addObject(cutter)
  const cut: ModifierData = { id: newId('mod'), kind: 'boolean', operation: 'difference', object: cutter.id }
  scene.updateObject(o.id, { modifiers: insertAt(o.modifiers ?? [], cut, spec.index) })
  return [cutter.id]
}

/**
 * Engrave or emboss artwork (an object or group) on the face of an object that
 * looks most toward the viewer: the artwork is fitted to the face, turned
 * upright, sized in depth and used by a boolean.
 */
function faceArt(scene: SceneLayer, o: ObjectData, spec: ModifierSpec, raised: boolean): void {
  if (!spec.object) throw new Error(`${raised ? 'emboss' : 'engrave'} needs object: the id of the artwork (an object or a group, such as one from add_3d_object { svg } or { text }).`)
  const art = String(spec.object)
  checkOperand(scene, o, art)
  const depth = isNum(spec.depth) && spec.depth > 0 ? spec.depth : Math.max(1, Math.min(o.size.w, o.size.h, o.size.d) * 0.08)
  const height = isNum(spec.height) && spec.height > 0 ? spec.height : depth
  const fit = isNum(spec.fit) ? Math.max(0.05, Math.min(1, spec.fit)) : 0.6
  const F = scene.trueFrame(o.id)
  const turn = new Matrix4().extractRotation(F)
  const back = turn.clone().invert()
  const view = new Vector3(0, 0, 1).applyMatrix4(back)
  const parts = [view.x, view.y, view.z]
  const dims = [o.size.w, o.size.h, o.size.d]
  // The face that shows most: how squarely it faces the viewer times how big it is (a tilted coin's top beats its rim).
  const shows = parts.map((v, i) => Math.abs(v) * dims[(i + 1) % 3] * dims[(i + 2) % 3])
  const a = shows.indexOf(Math.max(...shows))
  const n = new Vector3().setComponent(a, Math.sign(parts[a]) || 1)
  const half = dims[a] / 2
  const face = Math.min(...dims.filter((_, i) => i !== a))
  let up = new Vector3(0, 1, 0).applyMatrix4(back)
  up.addScaledVector(n, -up.dot(n))
  if (up.lengthSq() < 1e-6) {
    up = new Vector3().setComponent((a + 1) % 3, 1)
    up.addScaledVector(n, -up.dot(n))
  }
  up.normalize()
  const x = new Vector3().crossVectors(up, n).normalize()
  const basis = new Matrix4().makeBasis(x, up, n)
  // Engraving: the cutter straddles the face, so it cuts `depth` in. Embossing: it stands `height` out and overlaps a little to fuse.
  const overlap = Math.min(1, height * 0.25)
  const thick = raised ? height + overlap : depth * 2
  const out = raised ? height / 2 - overlap / 2 : 0
  const at = new Matrix4().makeTranslation(n.x * (half + out), n.y * (half + out), n.z * (half + out))
  const box = scene.contentBox(art)
  if (!box) throw new Error('That artwork has nothing in it to use.')
  const size = box.getSize(new Vector3()), c = box.getCenter(new Vector3())
  const k = (fit * face) / Math.max(1e-6, size.x, size.y)
  const artObj = scene.getObject(art)
  if (artObj) {
    scene.placeNode(art, F.clone().multiply(at).multiply(basis).multiply(new Matrix4().makeScale(size.x * k, size.y * k, thick)))
  } else {
    // A group scales evenly, so its parts get their depth on their own: centred on the box's middle, `thick` deep once scaled.
    for (const d of scene.descendants(art)) {
      const p = scene.getObject(d)
      if (p) scene.updateObject(d, { size: { ...p.size, d: thick / k }, position: { ...p.position, z: c.z } })
    }
    scene.placeNode(art, F.clone().multiply(at).multiply(basis).multiply(new Matrix4().makeScale(k, k, k)).multiply(new Matrix4().makeTranslation(-c.x, -c.y, -c.z)))
  }
  hideNode(scene, art)
  const step: ModifierData = { id: newId('mod'), kind: 'boolean', operation: raised ? 'union' : 'difference', object: art }
  scene.updateObject(o.id, { modifiers: insertAt(scene.getObject(o.id)!.modifiers ?? [], step, spec.index) })
}

// ── Curves ─────────────────────────────────────────────────────────────────

/** The point a curve object's curve is measured from: a doodle's centre, a sweep's anchor. */
export function curveBase(o: ObjectData): Vec3 {
  return o.shape === 'sweep' ? sweepAnchor(o) : o.position
}

const negate = (v: Vec3): Vec3 => ({ x: -v.x, y: -v.y, z: -v.z })

export function curveFrom(points: unknown, closed: unknown): CurveData {
  if (!Array.isArray(points) || points.length < 2) throw new Error('A curve needs points: at least 2, each {x, y} with optional z and in/out handles.')
  const handle = (h: unknown, name: string): Vec3 | undefined => (h === undefined || h === null ? undefined : vec(h as Partial<Vec3>, name))
  const pts: CurvePoint[] = points.map((p, i) => {
    const q = p as Record<string, unknown>
    if (!isNum(q.x) || !isNum(q.y)) throw new Error(`points[${i}] needs numbers x and y.`)
    const out: CurvePoint = { x: q.x, y: q.y }
    if (isNum(q.z)) out.z = q.z
    const hi = handle(q.in, `points[${i}].in`), ho = handle(q.out, `points[${i}].out`)
    if (hi) out.in = hi
    if (ho) out.out = ho
    return out
  })
  return { points: pts, ...(closed === true ? { closed: true } : {}) }
}

export interface CurveObjectSpec {
  /** shape: a closed outline extruded like a doodle. path: a cross-section carried along it like a sweep. */
  as: 'shape' | 'path'
  curve: CurveData
  color?: string
  finish?: Finish
  z?: number
  depth?: number
  bevel?: number
  edge?: 'sharp' | 'soft'
  section?: 'round' | 'ribbon' | 'square'
  stroke?: number
  thickness?: number
  name?: string
}

/** A doodle or sweep made from a Bézier curve, which it keeps for editing. */
export function curveObject(scene: SceneLayer | null, spec: CurveObjectSpec): ObjectData {
  const pts = sampleCurve(spec.curve)
  let obj: ObjectData | null
  if (spec.as === 'shape') {
    if (spec.curve.points.length < 3 && !spec.curve.points.some((p) => p.in || p.out)) throw new Error('A curve shape needs at least 3 points, or handles that make it curve.')
    obj = makeDoodle(scene, pts, spec.edge ?? 'soft', {
      color: spec.color, finish: spec.finish, z: spec.z, exact: true,
      bevel: spec.bevel ?? 0, depth: spec.depth
    })
    if (!obj) throw new Error('That curve outline is too small to extrude.')
  } else {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const p of pts) {
      x0 = Math.min(x0, p.x)
      y0 = Math.min(y0, p.y)
      x1 = Math.max(x1, p.x)
      y1 = Math.max(y1, p.y)
    }
    const anchor = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }
    obj = makeSweep(scene, pts.map((p) => ({ x: p.x - anchor.x, y: p.y - anchor.y, z: p.z })), anchor, {
      color: spec.color, finish: spec.finish, z: spec.z, smooth: false, closed: spec.curve.closed,
      section: spec.section, stroke: spec.stroke, thickness: spec.thickness
    })
    if (!obj) throw new Error('That curve is too short to sweep along.')
  }
  // Kept relative to the object, like a doodle's outline, so it moves with it.
  obj.curve = mapCurve(spec.curve, 1, negate(curveBase(obj)))
  if (spec.name?.trim()) obj.name = spec.name.trim().slice(0, 80)
  return obj
}

// ── Text, SVG and pictures ─────────────────────────────────────────────────

export interface ArtSpec {
  /** Centre, doc pixels. */
  x: number
  y: number
  z?: number
  /** Larger side of the result, pixels. Default 300 for text and SVG, the picture's own size for a picture. */
  size?: number
  /** Thickness, pixels. Default a tenth of the size. */
  depth?: number
  /** Edge cut inside the outline, pixels. Default 0 (straight sides). */
  bevel?: number
  edge?: 'sharp' | 'soft'
  /** One colour for every part; otherwise SVG parts keep their fills and text takes the primary colour. */
  color?: string
  finish?: Finish
  name?: string
}

export interface ArtResult {
  /** The group holding the parts, or the single object when there is one part. */
  id: string
  kind: 'group' | 'object'
  parts: number
  skipped: string[]
}

/** Extruded doodles from outline parts, in one group when there are several. One undo step. */
function partsToScene(existing: SceneLayer | null, parts: OutlinePart[], spec: ArtSpec, label: string, skipped: string[]): ArtResult {
  if (!parts.length) throw new Error(`There was nothing to make 3D from that ${label}${skipped.length ? ` (left out: ${skipped.join('; ')})` : ''}.`)
  const size = isNum(spec.size) && spec.size > 0 ? spec.size : 300
  const placed = fitParts(parts, { x: spec.x, y: spec.y }, size)
  const depth = isNum(spec.depth) && spec.depth > 0 ? spec.depth : Math.max(2, size * 0.1)
  const bevel = isNum(spec.bevel) && spec.bevel >= 0 ? spec.bevel : 0
  const objs: ObjectData[] = []
  let small = 0
  for (const part of placed) {
    const obj = makeDoodle(existing, part.points, spec.edge ?? 'sharp', {
      color: spec.color ?? part.color ?? primaryHex(),
      finish: spec.finish,
      z: spec.z,
      holes: part.holes,
      exact: true,
      bevel,
      depth
    })
    if (obj) objs.push(obj)
    else small++
  }
  if (small) skipped.push(`${small} part${small === 1 ? '' : 's'} too small to extrude at this size`)
  if (!objs.length) throw new Error(`Every part of that ${label} is too small to extrude at ${Math.round(size)} px. Give a larger size.`)
  const name = (spec.name?.trim() || label).slice(0, 80)
  // Only now, with something to add, is a 3D layer made when there is none.
  const scene = existing ?? ensureScene()
  let result: ArtResult
  sceneEdit(scene, `Add 3D ${label}`, () => {
    objs.forEach((o, i) => {
      o.name = objs.length === 1 ? name : `${name} ${i + 1}`
      scene.addObject(o)
    })
    if (objs.length === 1) {
      result = { id: objs[0].id, kind: 'object', parts: 1, skipped }
    } else {
      const g = scene.makeGroup(objs.map((o) => o.id), name)
      result = { id: g.id, kind: 'group', parts: objs.length, skipped }
    }
  })
  selectNode(result!.id)
  scene.render()
  return result!
}

export async function textToScene(scene: SceneLayer | null, text: string, spec: ArtSpec & { font?: string; weight?: number; italic?: boolean; spacing?: number; line_height?: number }): Promise<ArtResult & { font: string }> {
  if (!text.trim()) throw new Error('text is empty.')
  const { font, name } = await outlineFont(spec.font, spec.weight ?? 700, spec.italic === true)
  const { parts, skipped } = textParts(font, { text, spacing: spec.spacing, lineHeight: spec.line_height })
  const label = text.replace(/\s+/g, ' ').trim().slice(0, 40)
  return { ...partsToScene(scene, parts, { ...spec, name: spec.name ?? label }, 'text', skipped), font: name }
}

export async function svgToScene(scene: SceneLayer | null, svg: string, spec: ArtSpec): Promise<ArtResult> {
  let markup = svg.trim()
  if (!markup.startsWith('<')) {
    const file = await window.sxpaint?.readFile(markup)
    if (!file) throw new Error(`Couldn't read ${markup}. Give SVG markup, or the path of an .svg file.`)
    markup = new TextDecoder().decode(file.data)
  }
  const { parts, skipped } = svgParts(markup)
  return partsToScene(scene, parts, { ...spec, name: spec.name ?? 'SVG' }, 'SVG', skipped)
}

export async function imageToScene(scene: SceneLayer | null, path: string, spec: ArtSpec & TraceOptions): Promise<ArtResult> {
  const img = await loadPicture(path)
  const { parts, skipped } = traceParts(img, spec)
  // One colour for a traced picture: it has no fills to keep.
  return partsToScene(scene, parts, { ...spec, size: spec.size ?? Math.max(img.width, img.height), color: spec.color ?? primaryHex(), name: spec.name ?? 'Picture' }, 'picture', skipped)
}
