// Programmatic 3D API used by the AI bridge (and anything else that wants to
// build scenes without the pointer). Every call is undoable; edits made while
// the editor is in AI mode are tagged as AI in history automatically.

import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { latheSize } from './build'
import { ensureScene, makeDoodle, makeLathe, makePrimitive, makeSweep, naturalSize, objectName, sweepAnchor, sweepPosition, sweepShape } from './objects'
import { newId } from '../engine/geom'
import { PRESET_NAMES, presetByName } from './lighting'
import { loadHdri } from './renderer'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit, selectNode, threeState } from './state'
import {
  DEFAULT_LENS, DEFAULT_TILT, FINISHES, LIGHT_KINDS, PATTERNS, SURFACES, VIEW_TRANSFORMS,
  type DeformData, type Finish, type GradientData, type GroupData, type HdriData, type LightData, type LightKind, type ObjectData,
  type PatternData, type PrimitiveShape, type RenderSettings, type ShapeId, type SurfaceData, type SweepSection, type Vec3, type ViewState,
  type CurveData, PRIMITIVES
} from './types'
import { loadManifold } from './manifold'
import { mapCurve } from './modifiers'
import {
  addModifier, curveBase, curveFrom, curveObject, imageToScene, modifierOut, removeModifier, svgToScene, textToScene, updateModifier,
  type ArtResult, type ArtSpec, type ModifierSpec
} from './modeling'
import type { TraceOptions } from './outlines'

export interface Object3DSpec {
  shape: ShapeId
  /** Center in document pixels. */
  x: number
  y: number
  /** Depth; positive comes toward the viewer. */
  z?: number
  /** Largest of width/height in px, keeping the shape's natural proportions. Default 200. */
  size?: number
  width?: number
  height?: number
  depth?: number
  /** Degrees. z spins in the canvas plane (positive = clockwise), y turns, x tilts. Defaults to a slight 3/4 tilt. */
  rotation?: { x?: number; y?: number; z?: number }
  /** Any CSS color. Defaults to the current primary color. */
  color?: string
  finish?: Finish
  /** Doodle outline in document coordinates; the doodle is centered on (x, y). */
  points?: { x: number; y: number }[]
  /** Doodle only: outlines cut out of the shape, in document coordinates. */
  holes?: { x: number; y: number }[][]
  /** Doodle only: keep the outline exactly as given instead of smoothing it. */
  exact?: boolean
  edge?: 'sharp' | 'soft'
  /** Colors blended across the object in place of `color`. null removes it. */
  gradient?: GradientSpec | null
  /** Corner radius in pixels: rounds the edges of cubes, cylinders, cones, tubes, domes and lathes, and the corners of a doodle's outline. */
  round?: number
  /** Doodle only: edge size in pixels, cut inside the outline so the silhouette is exactly the outline. null goes back to the automatic edge. */
  bevel?: number | null
  /** Lathe only: outline turned around the vertical axis. x is the radius and y the height above the base, in pixels. */
  profile?: { x: number; y: number }[]
  /** Sweep only: the centre line, in pixels measured from (x, y, z), with z toward the viewer. Rotation turns it around that point. */
  path?: { x: number; y: number; z?: number }[]
  /** Lathe and sweep: run a smooth curve through the points. Default true for a sweep, false for a lathe. */
  smooth?: boolean
  /** Sweep only: cross-section. Default round. */
  section?: SweepSection
  /** Sweep only: width of the cross-section in pixels (the diameter of a round one). Default 24. */
  stroke?: number
  /** Sweep only: thickness of a ribbon or square cross-section in pixels. */
  thickness?: number
  /** Sweep only: join the end to the start. */
  closed?: boolean
  /** Sweep only: size of the far end relative to the start (0 a point, 1 unchanged). */
  taper?: number
  /** Sweep only: degrees the cross-section is turned around the path. */
  roll?: number
  /** Sweep only: degrees the cross-section turns from start to end. */
  twist?: number
  /** Bends, twists or tapers the shape along its height. null removes it. */
  deform?: DeformData | null
  /** Light the surface gives off, 0 upward. Above 1 it blooms in a high-quality render. */
  glow?: number
  /** 0 to 1. */
  opacity?: number
  /** A two-color print: the object's color with `color` on top. null removes it. */
  pattern?: PatternData | null
  /** Fine relief that catches the light. null removes it. */
  surface?: SurfaceData | null
  /** false hides the object (not drawn, no shadow, not exported) without deleting it. */
  visible?: boolean
  /** The group it belongs to. Coordinates are then the group's own, which match the canvas while the group is at rest. null takes it out. */
  parent?: string | null
  /** true: can't be picked or dragged on the canvas. */
  locked?: boolean
  name?: string
  /** Reported: the object's modifier stack, first step first. */
  modifiers?: Record<string, unknown>[]
  /** Reported: modifier steps that were left out, and why. */
  modifier_issues?: string[]
  /** A curve object's Bézier points; giving new ones rebuilds it. */
  curve?: CurveData
}

/** 3D from lettering, SVG artwork or a picture: extruded outlines, one object per filled part, grouped when there are several. */
export interface ArtApiSpec extends ArtSpec, TraceOptions {
  text?: string
  font?: string
  weight?: number
  italic?: boolean
  spacing?: number
  line_height?: number
  svg?: string
  image?: string
}

/** A curve as add_curve takes it. */
export interface CurveApiSpec extends Omit<Partial<Object3DSpec>, 'points' | 'curve'> {
  /** shape: a closed outline extruded like a doodle (default). path: a cross-section carried along it like a sweep. */
  as?: 'shape' | 'path'
  /** Bézier points in document pixels: {x, y, z?, in?, out?}, the handles measured from the point. */
  points: unknown[]
}

/** A group as the bridge reports and takes it. */
export interface GroupSpec {
  x?: number
  y?: number
  z?: number
  /** Degrees, like an object's. */
  rotation?: { x?: number; y?: number; z?: number }
  scale?: number
  visible?: boolean
  locked?: boolean
  name?: string
  parent?: string | null
}

/** A light object as the bridge takes it. */
export interface LightSpec {
  kind?: LightKind
  name?: string
  x?: number
  y?: number
  z?: number
  target?: { x?: number; y?: number; z?: number }
  color?: string
  power?: number
  radius?: number
  width?: number
  height?: number
  angle?: number
  blend?: number
  shadows?: boolean
  visible?: boolean
}

/** The 3D camera as the bridge takes it. */
export interface ViewSpec {
  yaw?: number
  pitch?: number
  zoom?: number
  pan_x?: number
  pan_y?: number
  lens?: number
  roll?: number
  /** Back to the flat canvas view before applying the rest. */
  reset?: boolean
}

export interface HdriSpec {
  path: string
  rotation?: number
  intensity?: number
  background?: boolean
}

export interface GradientSpec {
  kind?: 'linear' | 'radial'
  /** A plain color is placed evenly between its neighbours; `at` (0 to 1) places it yourself. */
  stops: (string | { at?: number; color: string })[]
  angle?: number
  cx?: number
  cy?: number
  r?: number
}

/** Render settings as the bridge takes them; bloom_radius is spelled the way the tools spell it. */
export interface RenderSpec extends Partial<Omit<RenderSettings, 'bloomRadius'>> {
  bloom_radius?: number
}

const SHAPES: string[] = [...PRIMITIVES.map((p) => p.id), 'doodle', 'lathe', 'sweep']
const FINISH_IDS = FINISHES.map((f) => f.id)
const DEG = Math.PI / 180

function colorHex(input: string | undefined): string | undefined {
  if (input === undefined) return undefined
  const c = parseColor(input)
  if (!c) throw new Error(`"${input}" is not a color. Use a hex value like #3366ff or a CSS color name.`)
  return toHex(c)
}

function gradientOf(input: GradientSpec | null | undefined): GradientData | undefined {
  if (!input) return undefined
  if (!Array.isArray(input.stops) || input.stops.length < 2) throw new Error('A gradient needs `stops`: at least two colors.')
  const last = input.stops.length - 1
  const stops = input.stops.map((s, i) => {
    const stop = typeof s === 'string' ? { color: s } : s
    const at = Number.isFinite(stop.at) ? Math.max(0, Math.min(1, stop.at as number)) : i / last
    return { at, color: colorHex(stop.color)! }
  })
  const n = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  return input.kind === 'radial'
    ? { kind: 'radial', stops, cx: n(input.cx), cy: n(input.cy), r: n(input.r) }
    : { kind: 'linear', stops, angle: n(input.angle) }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function patternOf(input: PatternData | null | undefined): PatternData | undefined {
  if (!input) return undefined
  if (!PATTERNS.some((p) => p.id === input.kind)) throw new Error(`A pattern's kind must be one of: ${PATTERNS.map((p) => p.id).join(', ')}.`)
  const color = colorHex(input.color)
  if (!color) throw new Error('A pattern needs `color`: its second color.')
  return { kind: input.kind, color, scale: num(input.scale), angle: num(input.angle), ratio: num(input.ratio) }
}

function surfaceOf(input: SurfaceData | null | undefined): SurfaceData | undefined {
  if (!input) return undefined
  if (!SURFACES.some((s) => s.id === input.kind)) throw new Error(`A surface's kind must be one of: ${SURFACES.map((s) => s.id).join(', ')}.`)
  return { kind: input.kind, strength: num(input.strength), scale: num(input.scale) }
}

function deformOf(input: DeformData | null | undefined): DeformData | undefined {
  if (!input) return undefined
  const d: DeformData = {}
  if (num(input.bend)) d.bend = Math.max(-360, Math.min(360, input.bend!))
  if (num(input.twist)) d.twist = Math.max(-1440, Math.min(1440, input.twist!))
  if (num(input.taper) !== undefined && input.taper !== 1) d.taper = Math.max(0, Math.min(8, input.taper!))
  if (input.axis === 'z' && d.bend) d.axis = 'z'
  return Object.keys(d).length ? d : undefined
}

function finishOf(input: string | undefined): Finish | undefined {
  if (input === undefined) return undefined
  if (!FINISH_IDS.includes(input as Finish)) throw new Error(`Finish must be one of: ${FINISH_IDS.join(', ')}.`)
  return input as Finish
}

function toRotation(r: Object3DSpec['rotation'], base: Vec3): Vec3 {
  if (!r) return { ...base }
  // Clockwise-positive z matches 2D canvas angles; three.js is counter-clockwise.
  return { x: (r.x ?? 0) * DEG, y: (r.y ?? 0) * DEG, z: -(r.z ?? 0) * DEG }
}

function fromRotation(r: Vec3): { x: number; y: number; z: number } {
  const round = (n: number): number => Math.round(n * 100) / 100
  return { x: round(r.x / DEG), y: round(r.y / DEG), z: round(-r.z / DEG) }
}

function findObject(id: string): { scene: SceneLayer; obj: ObjectData } {
  for (const scene of allScenes()) {
    const obj = scene.getObject(id)
    if (obj) return { scene, obj }
  }
  throw new Error(`There is no 3D object with id "${id}". Call list_3d_objects to see the ids.`)
}

function sizeOf(spec: Partial<Object3DSpec>, shape: PrimitiveShape, current?: ObjectData['size']): ObjectData['size'] {
  const base = current ?? naturalSize(shape, spec.size ?? 200)
  let size = { ...base }
  if (spec.size !== undefined && current) {
    // Rescale uniformly so the larger of width/height becomes `size`.
    const k = spec.size / Math.max(current.w, current.h)
    size = { w: current.w * k, h: current.h * k, d: current.d * k }
  } else if (spec.size !== undefined) {
    size = naturalSize(shape, spec.size)
  }
  if (spec.width !== undefined) size.w = spec.width
  if (spec.height !== undefined) size.h = spec.height
  if (spec.depth !== undefined) size.d = spec.depth
  for (const k of ['w', 'h', 'd'] as const) {
    if (!(size[k] > 0) || !Number.isFinite(size[k])) throw new Error('Width, height, depth and size must be positive numbers.')
  }
  return size
}

const hasSize = (s: Partial<Object3DSpec>): boolean => s.width !== undefined || s.height !== undefined || s.depth !== undefined || s.size !== undefined

/** The look shared by every shape: what the spec sets on top of a freshly made object. */
function lookOf(spec: Partial<Object3DSpec>): Partial<ObjectData> {
  const out: Partial<ObjectData> = {}
  if (spec.round !== undefined) out.round = Math.max(0, spec.round)
  if (spec.glow !== undefined) out.glow = Math.max(0, Math.min(40, spec.glow))
  if (spec.opacity !== undefined) out.opacity = Math.max(0, Math.min(1, spec.opacity))
  if (spec.pattern !== undefined) out.pattern = patternOf(spec.pattern)
  if (spec.surface !== undefined) out.surface = surfaceOf(spec.surface)
  if (spec.deform !== undefined) out.deform = deformOf(spec.deform)
  // Shown is the default, so only a hidden object stores the flag.
  if (spec.visible !== undefined) out.visible = spec.visible === false ? false : undefined
  if (spec.locked !== undefined) out.locked = spec.locked === true ? true : undefined
  if (typeof spec.name === 'string' && spec.name.trim()) out.name = spec.name.trim().slice(0, 80)
  return out
}

function toSpec(o: ObjectData, layerId: string, issues: string[] = []): { id: string; layerId: string } & Object3DSpec {
  const placed = (p: { x: number; y: number }): { x: number; y: number } => ({
    x: Math.round((p.x + o.position.x) * 10) / 10,
    y: Math.round((p.y + o.position.y) * 10) / 10
  })
  // A sweep is placed by its anchor, the point its path is measured from.
  const at = o.shape === 'sweep' ? sweepAnchor(o) : o.position
  const origin = o.origin ?? { x: 0, y: 0, z: 0 }
  return {
    id: o.id,
    layerId,
    name: o.name,
    ...(o.parent ? { parent: o.parent } : {}),
    ...(o.locked ? { locked: true } : {}),
    shape: o.shape,
    x: Math.round(at.x * 100) / 100,
    y: Math.round(at.y * 100) / 100,
    z: Math.round(at.z * 100) / 100,
    width: Math.round(o.size.w * 100) / 100,
    height: Math.round(o.size.h * 100) / 100,
    depth: Math.round(o.size.d * 100) / 100,
    rotation: fromRotation(o.rotation),
    color: o.color,
    finish: o.finish,
    ...(o.gradient ? { gradient: o.gradient } : {}),
    ...(o.round ? { round: o.round } : {}),
    ...(o.glow ? { glow: o.glow } : {}),
    ...(o.opacity !== undefined ? { opacity: o.opacity } : {}),
    ...(o.pattern ? { pattern: o.pattern } : {}),
    ...(o.surface ? { surface: o.surface } : {}),
    ...(o.deform ? { deform: o.deform } : {}),
    ...(o.visible === false ? { visible: false } : {}),
    ...(o.modifiers?.length ? { modifiers: o.modifiers.map(modifierOut) } : {}),
    ...(issues.length ? { modifier_issues: issues } : {}),
    ...(o.curve ? { curve: roundCurve(mapCurve(o.curve, 1, curveBase(o))) } : {}),
    ...(o.shape === 'doodle'
      ? {
          edge: o.edge,
          ...(o.bevel !== undefined ? { bevel: o.bevel } : {}),
          points: (o.points ?? []).map(placed),
          ...(o.holes?.length ? { holes: o.holes.map((hole) => hole.map(placed)) } : {})
        }
      : {}),
    ...(o.shape === 'lathe' ? { profile: o.profile ?? [], ...(o.smooth ? { smooth: true } : {}) } : {}),
    ...(o.shape === 'sweep'
      ? {
          path: (o.path ?? []).map((p) => ({
            x: Math.round((p.x + origin.x) * 10) / 10,
            y: Math.round((p.y + origin.y) * 10) / 10,
            z: Math.round((p.z + origin.z) * 10) / 10
          })),
          section: o.section ?? 'round',
          stroke: o.sectionWidth,
          ...(o.sectionHeight !== undefined ? { thickness: o.sectionHeight } : {}),
          ...(o.smooth === false ? { smooth: false } : {}),
          ...(o.closed ? { closed: true } : {}),
          ...(o.taper !== undefined ? { taper: o.taper } : {}),
          ...(o.roll ? { roll: o.roll } : {}),
          ...(o.twist ? { twist: o.twist } : {})
        }
      : {})
  }
}

const r2 = (n: number): number => Math.round(n * 100) / 100

function roundCurve(c: CurveData): CurveData {
  const v = (p: Vec3 | undefined): Vec3 | undefined => p && { x: r2(p.x), y: r2(p.y), z: r2(p.z) }
  return { ...c, points: c.points.map((p) => ({ x: r2(p.x), y: r2(p.y), ...(p.z ? { z: r2(p.z) } : {}), ...(p.in ? { in: v(p.in) } : {}), ...(p.out ? { out: v(p.out) } : {}) })) }
}

function issuesOf(scene: SceneLayer, id: string): { modifier_issues?: string[] } {
  // The answer should show what the stack makes now, so the mesh is built first.
  scene.render()
  const list = scene.modifierIssues(id)
  return list.length ? { modifier_issues: list } : {}
}

function groupOut(scene: SceneLayer, g: GroupData): Record<string, unknown> {
  const { groups, objects } = scene.childrenOf(g.id)
  const b = scene.projectedBox(g.id)
  return {
    id: g.id,
    layerId: scene.layer.id,
    kind: 'group',
    name: g.name,
    ...(scene.parentOf(g.id) ? { parent: scene.parentOf(g.id) } : {}),
    x: r2(g.position.x),
    y: r2(g.position.y),
    z: r2(g.position.z),
    pivot: { x: r2(g.pivot.x), y: r2(g.pivot.y), z: r2(g.pivot.z) },
    rotation: fromRotation(g.rotation),
    scale: r2(g.scale),
    ...(g.visible === false ? { visible: false } : {}),
    ...(g.locked ? { locked: true } : {}),
    children: [...groups.map((x) => x.id), ...objects.map((o) => o.id)],
    // Where the group shows on the canvas now.
    ...(b ? { box: { left: r2(b.x), top: r2(b.y), right: r2(b.x + b.w), bottom: r2(b.y + b.h) } } : {})
  }
}

function lightOut(scene: SceneLayer, l: LightData): Record<string, unknown> {
  return {
    id: l.id,
    layerId: scene.layer.id,
    kind: l.kind,
    name: l.name,
    x: r2(l.position.x),
    y: r2(l.position.y),
    z: r2(l.position.z),
    target: { x: r2(l.target.x), y: r2(l.target.y), z: r2(l.target.z) },
    color: l.color,
    power: r2(l.power),
    ...(l.kind === 'area' ? { width: r2(l.width), height: r2(l.height) } : { radius: r2(l.radius) }),
    ...(l.kind === 'spot' ? { angle: r2(l.angle), blend: r2(l.blend) } : {}),
    shadows: l.kind === 'area' ? false : l.shadows,
    ...(l.visible === false ? { visible: false } : {})
  }
}

function findNode(id: string, kind: 'group' | 'light'): SceneLayer {
  for (const scene of allScenes()) if (scene.nodeKind(id) === kind) return scene
  throw new Error(`There is no 3D ${kind} with id "${id}". get_canvas_info lists ${kind === 'group' ? 'groups_3d' : 'lights_3d'}.`)
}

/** Turns light fields from the bridge into a patch, checking each. */
function lightPatch(spec: LightSpec, base?: LightData): Partial<LightData> {
  const out: Partial<LightData> = {}
  const n = (v: unknown, name: string): number | undefined => {
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} must be a number.`)
    return v
  }
  if (spec.kind !== undefined) {
    if (!LIGHT_KINDS.some((k) => k.id === spec.kind)) throw new Error(`kind must be one of: ${LIGHT_KINDS.map((k) => k.id).join(', ')}.`)
    out.kind = spec.kind
  }
  if (spec.name !== undefined) out.name = String(spec.name).slice(0, 80)
  if (spec.x !== undefined || spec.y !== undefined || spec.z !== undefined) {
    const at = base?.position ?? { x: 0, y: 0, z: 0 }
    out.position = { x: n(spec.x, 'x') ?? at.x, y: n(spec.y, 'y') ?? at.y, z: n(spec.z, 'z') ?? at.z }
  }
  if (spec.target) {
    const at = base?.target ?? { x: 0, y: 0, z: 0 }
    out.target = { x: n(spec.target.x, 'target.x') ?? at.x, y: n(spec.target.y, 'target.y') ?? at.y, z: n(spec.target.z, 'target.z') ?? at.z }
  }
  if (spec.color !== undefined) out.color = colorHex(spec.color)
  for (const k of ['power', 'radius', 'width', 'height', 'angle', 'blend'] as const) {
    const v = n(spec[k], k)
    if (v !== undefined) out[k] = v
  }
  if (spec.shadows !== undefined) out.shadows = spec.shadows === true
  if (spec.visible !== undefined) out.visible = spec.visible === false ? false : undefined
  return out
}

function viewOut(v: ViewState): Record<string, number> {
  return { yaw: r2(v.yaw), pitch: r2(v.pitch), zoom: r2(v.zoom ?? 1), pan_x: r2(v.panX ?? 0), pan_y: r2(v.panY ?? 0), lens: r2(v.lens ?? DEFAULT_LENS), roll: r2(v.roll ?? 0) }
}

function sceneForLighting(): SceneLayer {
  const scene = activeScene() ?? allScenes()[0]
  if (!scene) throw new Error('There is no 3D layer yet. Add a 3D object first.')
  return scene
}

export async function exportGlbFrom(scene: SceneLayer): Promise<Uint8Array> {
  if (scene.objects.length === 0) throw new Error('This 3D layer has no objects to export.')
  const group = scene.exportGroup()
  const result = await new GLTFExporter().parseAsync(group, { binary: true })
  group.traverse((child) => ((child as { material?: { dispose(): void } }).material)?.dispose())
  if (!(result instanceof ArrayBuffer)) throw new Error('The 3D exporter returned an unexpected result.')
  return new Uint8Array(result)
}

export const threeApi = {
  addObject(spec: Object3DSpec): { id: string } {
    if (!SHAPES.includes(spec.shape)) throw new Error(`Shape must be one of: ${SHAPES.join(', ')}.`)
    if (!Number.isFinite(spec.x) || !Number.isFinite(spec.y)) throw new Error('x and y must be numbers (document pixels).')
    const color = colorHex(spec.color)
    const finish = finishOf(spec.finish) ?? 'gloss'
    const gradient = gradientOf(spec.gradient)
    const look = lookOf(spec)
    const center = { x: spec.x, y: spec.y }
    let obj: ObjectData | null
    // Build and validate first, so a bad request never leaves an empty 3D layer behind.
    const existing = activeScene()
    if (spec.shape === 'doodle') {
      if (!spec.points || spec.points.length < 3) throw new Error('A doodle needs `points`: at least 3 outline points in document coordinates.')
      const explicit = typeof spec.bevel === 'number'
      obj = makeDoodle(existing, spec.points, spec.edge === 'sharp' ? 'sharp' : 'soft', {
        color,
        finish,
        center,
        z: spec.z,
        rotation: spec.rotation ? toRotation(spec.rotation, DEFAULT_TILT.doodle) : undefined,
        holes: spec.holes,
        exact: spec.exact === true,
        gradient,
        ...(explicit ? { bevel: spec.bevel as number, depth: spec.depth } : {})
      })
      if (!obj) throw new Error('That doodle outline is too small or degenerate to extrude. Give a larger closed outline.')
      if (hasSize(spec)) obj.size = sizeOf(spec, 'cube', obj.size)
    } else if (spec.shape === 'lathe') {
      if (!spec.profile || spec.profile.length < 2) throw new Error('A lathe needs `profile`: at least 2 points, x the radius and y the height above the base.')
      obj = makeLathe(existing, spec.profile, center, { color, finish, z: spec.z, rotation: toRotation(spec.rotation, DEFAULT_TILT.lathe), smooth: spec.smooth === true })
      if (!obj) throw new Error('That lathe profile has no size. Give radii and heights in pixels.')
      if (hasSize(spec)) obj.size = sizeOf(spec, 'cube', obj.size)
    } else if (spec.shape === 'sweep') {
      if (!spec.path || spec.path.length < 2) throw new Error('A sweep needs `path`: at least 2 points in document coordinates.')
      // The path is measured from (x, y, z).
      obj = makeSweep(existing, spec.path.map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0 })), center, {
        color, finish, z: spec.z, rotation: toRotation(spec.rotation, DEFAULT_TILT.sweep),
        section: spec.section, stroke: spec.stroke, thickness: spec.thickness, smooth: spec.smooth, closed: spec.closed, taper: spec.taper, roll: spec.roll, twist: spec.twist
      })
      if (!obj) throw new Error('That sweep path is too short. Give at least 2 different points.')
    } else {
      const shape = spec.shape as PrimitiveShape
      obj = makePrimitive(existing, shape, center, sizeOf(spec, shape), {
        color,
        finish,
        z: spec.z,
        rotation: toRotation(spec.rotation, DEFAULT_TILT[shape])
      })
    }
    if (gradient) obj.gradient = gradient
    Object.assign(obj, look)
    const added = obj
    if (spec.parent && !existing?.getGroup(spec.parent)) throw new Error(`There is no group "${spec.parent}" on the active 3D layer.`)
    if (spec.parent) added.parent = spec.parent
    const scene = ensureScene()
    if (scene !== existing && !look.name) added.name = objectName(scene, added.shape)
    sceneEdit(scene, `Add ${added.name.replace(/ \d+$/, '').toLowerCase()}`, () => scene.addObject(added))
    threeState().set({ selectedId: added.id })
    scene.render()
    return { id: added.id }
  },

  updateObject(id: string, patch: Partial<Object3DSpec>): void {
    const { scene, obj } = findObject(id)
    if (patch.shape && patch.shape !== obj.shape) throw new Error('An object\'s shape can\'t change. Remove it and add a new one.')
    const next: Partial<ObjectData> = {}
    const moved = patch.x !== undefined || patch.y !== undefined || patch.z !== undefined
    if (moved && obj.shape !== 'sweep') {
      next.position = { x: patch.x ?? obj.position.x, y: patch.y ?? obj.position.y, z: patch.z ?? obj.position.z }
    }
    if (hasSize(patch)) {
      next.size = sizeOf(patch, obj.shape === 'doodle' || obj.shape === 'lathe' || obj.shape === 'sweep' ? 'cube' : obj.shape, obj.size)
    }
    if (patch.rotation) {
      const cur = fromRotation(obj.rotation)
      next.rotation = toRotation({ ...cur, ...patch.rotation }, obj.rotation)
    }
    if (patch.color !== undefined) next.color = colorHex(patch.color)
    if (patch.finish !== undefined) next.finish = finishOf(patch.finish)
    if (patch.gradient !== undefined) next.gradient = gradientOf(patch.gradient)
    Object.assign(next, lookOf(patch))
    if (obj.shape === 'doodle' && (patch.points || patch.edge || patch.holes || patch.bevel !== undefined)) {
      const placed = (p: { x: number; y: number }): { x: number; y: number } => ({ x: p.x + obj.position.x, y: p.y + obj.position.y })
      const outline = patch.points ?? (obj.points ?? []).map(placed)
      const bevel = patch.bevel === null ? undefined : (patch.bevel ?? obj.bevel)
      const rebuilt = makeDoodle(scene, outline, patch.edge ?? obj.edge ?? 'soft', {
        center: next.position ?? obj.position,
        holes: patch.holes ?? (patch.points ? [] : (obj.holes ?? []).map((hole) => hole.map(placed))),
        // An outline that is already on the object was tidied when it was made.
        exact: patch.exact ?? !patch.points,
        ...(bevel !== undefined ? { bevel, depth: patch.depth ?? obj.size.d } : {})
      })
      if (!rebuilt) throw new Error('That doodle outline is too small or degenerate to extrude.')
      next.points = rebuilt.points
      next.holes = rebuilt.holes
      next.edge = rebuilt.edge
      next.bevel = rebuilt.bevel
      // A new outline or a different kind of edge changes what the size means, so take the rebuilt one.
      if (!next.size || patch.points || (bevel === undefined) !== (obj.bevel === undefined)) {
        next.size = hasSize(patch) ? sizeOf(patch, 'cube', rebuilt.size) : rebuilt.size
      }
    }
    if (obj.shape === 'lathe' && (patch.profile || patch.smooth !== undefined)) {
      if (patch.profile) {
        if (patch.profile.length < 2) throw new Error('A lathe needs at least 2 profile points.')
        const y0 = Math.min(...patch.profile.map((p) => p.y))
        next.profile = patch.profile.map((p) => ({ x: Math.max(0, p.x), y: p.y - y0 }))
        if (!next.size) next.size = latheSize(next.profile)
      }
      if (patch.smooth !== undefined) next.smooth = patch.smooth
    }
    const sweepKeys = ['path', 'section', 'stroke', 'thickness', 'smooth', 'closed', 'taper', 'roll', 'twist'] as const
    if (obj.shape === 'sweep') {
      // A sweep is placed by its anchor: moving, turning or reshaping it keeps the path around that point.
      const was = sweepAnchor(obj)
      const anchor = { x: patch.x ?? was.x, y: patch.y ?? was.y, z: patch.z ?? was.z }
      const rotation = next.rotation ?? obj.rotation
      let origin = obj.origin ?? { x: 0, y: 0, z: 0 }
      if (sweepKeys.some((k) => patch[k] !== undefined)) {
        const path = patch.path
          ? patch.path.map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0 }))
          : (obj.path ?? []).map((p) => ({ x: p.x + origin.x, y: p.y + origin.y, z: p.z + origin.z }))
        const shape = sweepShape(path, {
        section: patch.section ?? obj.section,
        stroke: patch.stroke ?? obj.sectionWidth,
        thickness: patch.thickness ?? obj.sectionHeight,
        smooth: patch.smooth ?? obj.smooth,
        closed: patch.closed ?? obj.closed,
        taper: patch.taper ?? obj.taper,
        roll: patch.roll ?? obj.roll,
        twist: patch.twist ?? obj.twist
      })
        if (!shape) throw new Error('That sweep path is too short. Give at least 2 different points.')
        // Every sweep field is rewritten, so one that is no longer set doesn't linger.
        Object.assign(next, { sectionHeight: undefined, smooth: undefined, closed: undefined, taper: undefined, roll: undefined, twist: undefined }, shape)
        origin = shape.origin!
      }
      if (moved || next.rotation || next.origin) next.position = sweepPosition(anchor, origin, rotation)
    }
    if (obj.curve && patch.curve !== undefined) {
      const curve = curveFrom((patch.curve as CurveData)?.points, (patch.curve as CurveData)?.closed)
      const rebuilt = curveObject(scene, {
        as: obj.shape === 'sweep' ? 'path' : 'shape',
        curve,
        z: patch.z ?? obj.position.z,
        depth: patch.depth ?? obj.size.d,
        bevel: patch.bevel ?? obj.bevel ?? 0,
        edge: patch.edge ?? obj.edge,
        section: patch.section ?? obj.section,
        stroke: patch.stroke ?? obj.sectionWidth,
        thickness: patch.thickness ?? obj.sectionHeight
      })
      // A rebuilt curve object sits where its new points are; its look and turn stay.
      for (const k of ['position', 'size', 'points', 'holes', 'path', 'origin', 'curve', 'closed'] as const) {
        ;(next as Record<string, unknown>)[k] = rebuilt[k]
      }
    }
    sceneEdit(scene, 'Edit 3D object', () => {
      scene.updateObject(id, next)
      if (patch.parent !== undefined && (patch.parent || undefined) !== scene.parentOf(id)) scene.setParent(id, patch.parent || undefined)
    })
    scene.render()
  },

  /** 3D from text in any font, SVG artwork or a picture. */
  async addArt(spec: ArtApiSpec): Promise<ArtResult & { font?: string }> {
    if (!Number.isFinite(spec.x) || !Number.isFinite(spec.y)) throw new Error('x and y must be numbers (document pixels).')
    const given = [spec.text !== undefined, spec.svg !== undefined, spec.image !== undefined].filter(Boolean).length
    if (given !== 1) throw new Error('Give one of text, svg or image.')
    const art: ArtApiSpec = { ...spec, color: colorHex(spec.color), finish: finishOf(spec.finish) }
    const existing = activeScene()
    if (spec.text !== undefined) return textToScene(existing, String(spec.text), art)
    if (spec.svg !== undefined) return svgToScene(existing, String(spec.svg), art)
    return imageToScene(existing, String(spec.image), art)
  },

  /** An object made from a Bézier curve: an outline extruded (shape) or a cross-section swept along it (path). */
  addCurve(spec: CurveApiSpec): { id: string } {
    const curve = curveFrom(spec.points, spec.closed === true || (spec.as ?? 'shape') === 'shape')
    const existing = activeScene()
    const obj = curveObject(existing, {
      as: spec.as === 'path' ? 'path' : 'shape',
      curve,
      color: colorHex(spec.color),
      finish: finishOf(spec.finish),
      z: spec.z,
      depth: spec.depth,
      bevel: typeof spec.bevel === 'number' ? spec.bevel : undefined,
      edge: spec.edge,
      section: spec.section,
      stroke: spec.stroke,
      thickness: spec.thickness,
      name: spec.name
    })
    if (spec.rotation) obj.rotation = toRotation(spec.rotation, obj.rotation)
    const gradient = gradientOf(spec.gradient)
    if (gradient) obj.gradient = gradient
    Object.assign(obj, lookOf({ ...spec, points: undefined, curve: undefined } as Partial<Object3DSpec>))
    if (spec.parent && !existing?.getGroup(spec.parent)) throw new Error(`There is no group "${spec.parent}" on the active 3D layer.`)
    if (spec.parent) obj.parent = spec.parent
    const scene = ensureScene()
    sceneEdit(scene, 'Add 3D curve', () => scene.addObject(obj))
    threeState().set({ selectedId: obj.id })
    scene.render()
    return { id: obj.id }
  },

  /** Adds a modifier step, or a recipe (coin-edge, engrave, emboss), to an object. */
  async addModifier(id: string, spec: ModifierSpec): Promise<Record<string, unknown>> {
    const { scene, obj } = findObject(id)
    const { created, modifiers } = await addModifier(scene, obj, spec)
    return { id, modifiers: modifiers.map(modifierOut), ...(created.length ? { created } : {}), ...issuesOf(scene, id) }
  },

  updateModifier(id: string, modifier: string, spec: ModifierSpec): Record<string, unknown> {
    const { scene, obj } = findObject(id)
    const modifiers = updateModifier(scene, obj, modifier, spec)
    return { id, modifiers: modifiers.map(modifierOut), ...issuesOf(scene, id) }
  },

  removeModifier(id: string, modifier: string): Record<string, unknown> {
    const { scene, obj } = findObject(id)
    const modifiers = removeModifier(scene, obj, modifier)
    return { id, modifiers: modifiers.map(modifierOut), ...issuesOf(scene, id) }
  },

  /** Resolves once modelling (booleans, arrays) can run, so a render shows every modifier. */
  async ready(): Promise<void> {
    if (allScenes().some((s) => s.objects.some((o) => o.modifiers?.length))) await loadManifold().catch(() => {})
  },

  /** Deletes an object, a group with everything in it, or a light. */
  removeObject(id: string): void {
    const scene = allScenes().find((s) => s.hasNode(id))
    if (!scene) throw new Error(`There is no 3D object, group or light with id "${id}". get_canvas_info lists them.`)
    const name = scene.getObject(id)?.name ?? scene.getGroup(id)?.name ?? scene.getLight(id)?.name ?? '3D object'
    sceneEdit(scene, `Delete ${name.toLowerCase()}`, () => scene.removeNode(id))
    if (threeState().selectedId === id || !scene.hasNode(threeState().selectedId ?? '')) selectNode(null)
    scene.render()
  },

  /** Puts objects and groups (all on one 3D layer) in a new group that turns and scales about their middle. */
  groupObjects(ids: string[], name?: string): Record<string, unknown> {
    if (!Array.isArray(ids) || !ids.length) throw new Error('ids must list the objects and groups to put in the group.')
    const scene = allScenes().find((s) => s.hasNode(ids[0]))
    if (!scene) throw new Error(`There is no 3D object or group with id "${ids[0]}".`)
    for (const id of ids) {
      const k = scene.nodeKind(id)
      if (k !== 'object' && k !== 'group') throw new Error(`"${id}" is not an object or group on the same 3D layer as "${ids[0]}".`)
    }
    let g: GroupData | null = null
    sceneEdit(scene, 'Group 3D objects', () => {
      g = scene.makeGroup(ids, name?.trim() || `Group ${scene.groups.length + 1}`)
    })
    selectNode(g!.id)
    scene.render()
    return groupOut(scene, g!)
  },

  /** Dissolves a group; its children stay where they are. */
  ungroup(id: string): { ungrouped: string; children: string[] } {
    const scene = findNode(id, 'group')
    let kids: string[] = []
    sceneEdit(scene, 'Ungroup 3D objects', () => {
      kids = scene.ungroup(id)
    })
    if (threeState().selectedId === id) selectNode(null)
    scene.render()
    return { ungrouped: id, children: kids }
  },

  updateGroup(id: string, spec: GroupSpec): Record<string, unknown> {
    const scene = findNode(id, 'group')
    const g = scene.getGroup(id)!
    const next: Partial<GroupData> = {}
    if (spec.x !== undefined || spec.y !== undefined || spec.z !== undefined) {
      next.position = { x: spec.x ?? g.position.x, y: spec.y ?? g.position.y, z: spec.z ?? g.position.z }
    }
    if (spec.rotation) next.rotation = toRotation({ ...fromRotation(g.rotation), ...spec.rotation }, g.rotation)
    if (spec.scale !== undefined) {
      if (!(spec.scale > 0) || !Number.isFinite(spec.scale)) throw new Error('scale must be a positive number.')
      next.scale = spec.scale
    }
    if (spec.visible !== undefined) next.visible = spec.visible === false ? false : undefined
    if (spec.locked !== undefined) next.locked = spec.locked === true ? true : undefined
    if (typeof spec.name === 'string' && spec.name.trim()) next.name = spec.name.trim().slice(0, 80)
    sceneEdit(scene, 'Edit 3D group', () => {
      scene.updateGroup(id, next)
      if (spec.parent !== undefined && (spec.parent || undefined) !== scene.parentOf(id)) scene.setParent(id, spec.parent || undefined)
    })
    scene.render()
    return groupOut(scene, scene.getGroup(id)!)
  },

  listGroups(): Record<string, unknown>[] {
    return allScenes().flatMap((scene) => scene.groups.map((g) => groupOut(scene, g)))
  },

  addLight(spec: LightSpec): Record<string, unknown> {
    const patch = lightPatch(spec)
    const kind = patch.kind ?? 'point'
    const existing = activeScene()
    const scene = existing ?? ensureScene()
    const label = LIGHT_KINDS.find((k) => k.id === kind)!.label
    const light: LightData = {
      id: newId('light'),
      name: patch.name ?? `${label} light ${scene.lights.filter((l) => l.kind === kind).length + 1}`,
      kind,
      position: patch.position ?? { x: editor.width * 0.22, y: editor.height * 0.18, z: scene.distance * 0.6 },
      target: patch.target ?? { x: editor.width / 2, y: editor.height / 2, z: 0 },
      color: patch.color ?? '#ffffff',
      power: patch.power ?? 1,
      radius: patch.radius ?? (kind === 'sun' ? 2 : 20),
      width: patch.width ?? 300,
      height: patch.height ?? 300,
      angle: patch.angle ?? 45,
      blend: patch.blend ?? 0.3,
      shadows: patch.shadows ?? true,
      ...(patch.visible === false ? { visible: false } : {})
    }
    sceneEdit(scene, `Add ${label.toLowerCase()} light`, () => scene.addLight(light))
    selectNode(light.id)
    scene.render()
    return lightOut(scene, scene.getLight(light.id)!)
  },

  updateLight(id: string, spec: LightSpec): Record<string, unknown> {
    const scene = findNode(id, 'light')
    const patch = lightPatch(spec, scene.getLight(id))
    sceneEdit(scene, 'Edit 3D light', () => scene.updateLight(id, patch))
    scene.render()
    return lightOut(scene, scene.getLight(id)!)
  },

  listLights(): Record<string, unknown>[] {
    return allScenes().flatMap((scene) => scene.lights.map((l) => lightOut(scene, l)))
  },

  /** Moves the 3D camera of the active 3D layer. Returns the view now in force. */
  setView(spec: ViewSpec): Record<string, number> {
    const scene = sceneForLighting()
    const n = (v: unknown, name: string, lo: number, hi: number): number | undefined => {
      if (v === undefined) return undefined
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} must be a number.`)
      return Math.max(lo, Math.min(hi, v))
    }
    if (spec.reset) scene.resetView()
    const patch: Partial<ViewState> = {
      ...(spec.yaw !== undefined ? { yaw: n(spec.yaw, 'yaw', -3600, 3600)! } : {}),
      ...(spec.pitch !== undefined ? { pitch: n(spec.pitch, 'pitch', -85, 85)! } : {}),
      ...(spec.zoom !== undefined ? { zoom: n(spec.zoom, 'zoom', 0.05, 20) } : {}),
      ...(spec.pan_x !== undefined ? { panX: n(spec.pan_x, 'pan_x', -1e5, 1e5) } : {}),
      ...(spec.pan_y !== undefined ? { panY: n(spec.pan_y, 'pan_y', -1e5, 1e5) } : {}),
      ...(spec.lens !== undefined ? { lens: n(spec.lens, 'lens', 8, 2000) } : {}),
      ...(spec.roll !== undefined ? { roll: n(spec.roll, 'roll', -360, 360) } : {})
    }
    scene.setView(patch)
    scene.render()
    editor.invalidateOverlay()
    return viewOut(scene.view)
  },

  /** The active 3D layer's lighting: preset, direction, brightness, canvas shadow and HDRI. */
  lightingInfo(): Record<string, unknown> | null {
    const scene = activeScene() ?? allScenes()[0]
    if (!scene) return null
    const l = scene.lighting
    return { preset: l.preset, direction: l.direction, intensity: l.intensity, shadows: l.shadows, ...(l.hdri ? { hdri: { ...l.hdri } } : {}) }
  },

  viewInfo(): Record<string, number> | null {
    const scene = activeScene() ?? allScenes()[0]
    return scene ? viewOut(scene.view) : null
  },

  /** Lights the active 3D layer with an HDR picture (or goes back to the preset's surroundings, for null). */
  async setHdri(spec: HdriSpec | null): Promise<HdriData | null> {
    const scene = sceneForLighting()
    if (!spec) {
      sceneEdit(scene, 'Remove HDRI', () => scene.setLighting({ hdri: undefined }))
      scene.render()
      return null
    }
    if (typeof spec.path !== 'string' || !spec.path.trim()) throw new Error('hdri.path must be the path of an .hdr or .exr file.')
    const path = spec.path.trim()
    await loadHdri(path)
    const cur = scene.lighting.hdri
    const hdri: HdriData = {
      path,
      rotation: typeof spec.rotation === 'number' && Number.isFinite(spec.rotation) ? spec.rotation : (cur?.path === path ? cur.rotation : 0),
      intensity: typeof spec.intensity === 'number' && Number.isFinite(spec.intensity) ? Math.max(0, Math.min(10, spec.intensity)) : (cur?.path === path ? cur.intensity : 1),
      background: typeof spec.background === 'boolean' ? spec.background : (cur?.background ?? false)
    }
    sceneEdit(scene, 'Set HDRI', () => scene.setLighting({ hdri }))
    scene.render()
    return { ...hdri }
  },

  listObjects(): Array<{ id: string; layerId: string } & Object3DSpec> {
    return allScenes().flatMap((scene) => scene.objects.map((o) => toSpec(o, scene.layer.id, scene.modifierIssues(o.id))))
  },

  setLighting(preset: string | undefined, opts: { direction?: number; intensity?: number; shadows?: boolean } = {}): void {
    const scene = sceneForLighting()
    const match = preset === undefined ? scene.lighting.preset : PRESET_NAMES.find((n) => n.toLowerCase() === preset.trim().toLowerCase())
    if (!match) throw new Error(`Lighting must be one of: ${PRESET_NAMES.join(', ')}.`)
    const patch = {
      preset: presetByName(match).name,
      ...(opts.direction !== undefined ? { direction: ((opts.direction % 360) + 360) % 360 } : {}),
      ...(opts.intensity !== undefined ? { intensity: Math.max(0, Math.min(2, opts.intensity)) } : {}),
      ...(opts.shadows !== undefined ? { shadows: opts.shadows } : {})
    }
    sceneEdit(scene, 'Change 3D lighting', () => scene.setLighting(patch))
    scene.render()
  },

  /** Changes how the active 3D layer is rendered. Returns the settings now in force. */
  setRender(spec: RenderSpec): RenderSettings {
    const scene = sceneForLighting()
    if (spec.quality !== undefined && spec.quality !== 'standard' && spec.quality !== 'high') throw new Error('quality must be "standard" or "high".')
    if (spec.view !== undefined && !VIEW_TRANSFORMS.some((v) => v.id === spec.view)) throw new Error(`view must be one of: ${VIEW_TRANSFORMS.map((v) => v.id).join(', ')}.`)
    const { bloom_radius, ...rest } = spec
    const patch: Partial<RenderSettings> = { ...rest, ...(bloom_radius !== undefined ? { bloomRadius: bloom_radius } : {}) }
    sceneEdit(scene, 'Change 3D render', () => scene.setRender(patch))
    scene.render()
    return { ...scene.renderSettings }
  },

  /** The render settings of the active 3D layer, or null when there is none. */
  renderSettings(): RenderSettings | null {
    const scene = activeScene() ?? allScenes()[0]
    return scene ? { ...scene.renderSettings } : null
  },

  /** Finishes every pending high-quality render, so layer canvases hold final pictures. */
  settle(): void {
    for (const scene of allScenes()) scene.settle()
  },

  presets: PRESET_NAMES,
  finishes: FINISH_IDS,

  exportGlb(): Promise<Uint8Array> {
    const scene = activeScene() ?? allScenes()[0]
    if (!scene) return Promise.reject(new Error('There is no 3D layer to export.'))
    return exportGlbFrom(scene)
  }
}

/** Saves the active 3D layer as a .glb file through the native save dialog. */
export async function exportGlbWithDialog(): Promise<void> {
  try {
    const scene = activeScene() ?? allScenes()[0]
    if (!scene) {
      ui().toast('There is no 3D layer to export. Add a 3D object first.')
      return
    }
    const bytes = await exportGlbFrom(scene)
    const stem = editor.name.replace(/\.[^.]+$/, '') || 'Untitled'
    const path = await window.sxpaint?.saveDialog(`${stem}.glb`, [{ name: '3D model (GLB)', extensions: ['glb'] }])
    if (!path) return
    await window.sxpaint?.writeFile(path, bytes)
    ui().toast(`Exported ${path.split(/[\\/]/).pop()}`)
  } catch (err) {
    ui().toast(`Couldn't export the 3D model. ${(err as Error).message}`, 'error')
  }
}
