// Programmatic 3D API used by the AI bridge (and anything else that wants to
// build scenes without the pointer). Every call is undoable; edits made while
// the editor is in AI mode are tagged as AI in history automatically.

import { sameTopology } from './shapekeys'
import { CONSTRAINT_KINDS, needsTarget } from './constraints'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { latheSize } from './build'
import { ensureScene, makeDoodle, makeLathe, makePrimitive, makeSweep, naturalSize, objectName, sweepAnchor, sweepPosition, sweepShape, visibleCenter } from './objects'
import { newId } from '../engine/geom'
import { PRESET_NAMES, presetByName } from './lighting'
import { loadHdri } from './renderer'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit, selectNode, threeState } from './state'
import {
  DEFAULT_LENS, DEFAULT_RENDER, DEFAULT_TILT, FINISHES, PATH_SAMPLES, RENDER_QUALITIES, LIGHT_KINDS, PATTERNS, SURFACES, VIEW_TRANSFORMS,
  type DeformData, type Finish, type GradientData, type GroupData, type HdriData, type LightData, type LightKind, type ObjectData,
  type PatternData, type PrimitiveShape, type RenderSettings, type ShapeId, type SurfaceData, type SweepSection, type Vec3, type ViewState,
  type CurveData, type MaterialData, type AimAxis, type ConstraintData, type ConstraintKind, type CameraData, PRIMITIVES
} from './types'
import { CARBON_LIBRARY, findMetalFinish, METAL_FINISHES, METAL_LIBRARY, metalFromWords, metalLook, namedLook } from './metals'
import { changeGraph, newGraphObject, tellGraph, type GraphSpec } from './geo/api'
import { editGraph, readGraph } from './geo/edit'
import { savedLooks } from './geo/copies'
import { FINISH_PRESETS, MATERIAL_LIBRARY, cleanMaterial, rebaseGlass, type LibraryMaterial } from './materials'
import { describeMaterial } from './describe'
import { photoGraph, photoTile } from './photo-material'
import { loadManifold } from './manifold'
import { mapCurve } from './modifiers'
import { addMesh, getMesh, meshStats } from './mesh-store'
import { paintPending, paintSize } from './paint'
import { addPictureCanvas, pictureCanvas, picturesReady } from './pictures'
import { tilesOf } from './tiles'
import { graphPictures, type NodeGraph } from './nodes'
import { decodeImage } from '../engine/io'
import type { Layer } from '../engine/layer'
import { editObject, sculptObject, type EditResult, type MeshOp, type SculptRequest, type SculptResult } from './mesh-edit'
import { bakeObject, layerOut, paintObject, primeOcclusion, unwrapForPaint, type BakeRequest, type BakeResult, type PaintRequest, type PaintResult } from './paint-ops'
import type { UnwrapResult } from './uv-tools'
import {
  addModifier, curveBase, curveFrom, curveObject, imageToScene, modifierOut, removeModifier, svgToScene, textToScene, updateModifier,
  type ArtResult, type ArtSpec, type ModifierSpec
} from './modeling'
import type { TraceOptions } from './outlines'
import { bodyApi, type SurfaceSpec } from './body-tools'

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
  /**
   * The point it turns and scales about, canvas pixels in the same frame as x, y, z.
   * Moving it never moves the object. null puts it back in the middle.
   */
  pivot?: { x?: number; y?: number; z?: number } | null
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
  /** Physical settings on top of the finish (reported; set them with set_material). */
  material?: Record<string, unknown>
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
  /** Moves the pivot to this point (same frame as x, y, z) without moving the group; null: the middle of what it holds. */
  pivot?: { x?: number; y?: number; z?: number } | null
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
  /** Depth of the point the camera looks at, doc pixels toward the viewer. */
  pan_z?: number
  /** Puts the camera here (canvas pixels, z toward the viewer)... */
  position?: { x?: number; y?: number; z?: number }
  /** ...looking at this point (default: what it looks at now). */
  target?: { x?: number; y?: number; z?: number }
  /** Back to the flat canvas view before applying the rest. */
  reset?: boolean
  /** set_3d_view only: the camera object to render through, or "none" (or null) for the layer's own view. */
  camera?: string | null
}

/** A camera object: a view plus a name, and whether the layer renders through it. */
export interface CameraSpec extends Omit<ViewSpec, 'camera'> {
  name?: string
  active?: boolean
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

/** The part of a canvas its pixels fill, copied out; null when it is empty. */
export function trimToPixels(src: HTMLCanvasElement): { canvas: HTMLCanvasElement; x: number; y: number; w: number; h: number } | null {
  const W = src.width, H = src.height
  const { data } = src.getContext('2d')!.getImageData(0, 0, W, H)
  let x0 = W, y0 = H, x1 = -1, y1 = -1
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * 4 + 3] < 4) continue
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  if (x1 < 0) return null
  // A pixel of clear border, so the cut-out edge filters cleanly.
  x0 = Math.max(0, x0 - 1)
  y0 = Math.max(0, y0 - 1)
  x1 = Math.min(W - 1, x1 + 1)
  y1 = Math.min(H - 1, y1 + 1)
  const w = x1 - x0 + 1, h = y1 - y0 + 1
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  canvas.getContext('2d')!.drawImage(src, x0, y0, w, h, 0, 0, w, h)
  return { canvas, x: x0, y: y0, w, h }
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
    ...(o.pivot ? { pivot: { x: r2(o.position.x + o.pivot.x), y: r2(o.position.y + o.pivot.y), z: r2(o.position.z + o.pivot.z) } } : {}),
    color: o.color,
    finish: o.finish,
    ...(o.gradient ? { gradient: o.gradient } : {}),
    ...(o.round ? { round: o.round } : {}),
    ...(o.glow ? { glow: o.glow } : {}),
    ...(o.opacity !== undefined ? { opacity: o.opacity } : {}),
    ...(o.pattern ? { pattern: o.pattern } : {}),
    ...(o.surface ? { surface: o.surface } : {}),
    ...(o.deform ? { deform: o.deform } : {}),
    ...(o.material ? { material: structuredClone(o.material) as Record<string, unknown> } : {}),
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
    ...(o.shape === 'mesh' ? { mesh: meshStats(o.mesh ?? '') ?? { missing: true } } : {}),
    ...(o.loft
      ? {
          loft: {
            curves: o.loft.curves.length, points: o.loft.curves[0]?.points.length ?? 0, ...(o.loft.guides?.length ? { guides: o.loft.guides.length } : {}),
            ...(o.loft.thickness ? { thickness: o.loft.thickness } : {}), ...(o.loft.mirror ? { mirror: o.loft.mirror } : {}), ...(o.loft.cuts?.length ? { openings: o.loft.cuts.length } : {})
          }
        }
      : {}),
    ...(o.multires ? { multires: { ...o.multires } } : {}),
    ...(o.constraints?.length ? { constraints: o.constraints.map(constraintOut) } : {}),
    ...(o.skin ? { skin: { rig: o.skin.rig, bones: o.skin.bones.length } } : {}),
    ...(o.shapeKeys?.length ? { shape_keys: o.shapeKeys.map((k) => ({ id: k.id, name: k.name, value: r2(k.value) })) } : {}),
    ...(o.paint ? { paint: { size: paintSize(o), ...(tilesOf(o) > 1 ? { tiles: tilesOf(o) } : {}), layers: o.paint.layers.map(layerOut) } } : {}),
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

/** A constraint as the AI sees it (axes as a list, no stored rest transform). */
function constraintOut(c: ConstraintData): Record<string, unknown> {
  const axes = c.axes ? (['x', 'y', 'z'] as const).filter((a) => c.axes![a]) : undefined
  return {
    id: c.id,
    kind: c.kind,
    ...(c.target ? { target: c.target } : {}),
    ...(c.influence !== undefined && c.influence !== 1 ? { influence: c.influence } : {}),
    ...(c.on === false ? { on: false } : {}),
    ...(axes && axes.length < 3 ? { axes } : {}),
    ...(c.offset ? { offset: true } : {}),
    ...(c.aim ? { aim: c.aim } : {}),
    ...(c.min ? { min: c.min } : {}),
    ...(c.max ? { max: c.max } : {})
  }
}

export interface ConstraintSpec {
  id?: string
  kind?: string
  target?: string | null
  influence?: number
  on?: boolean
  axes?: string[]
  offset?: boolean
  aim?: string
  min?: Partial<Vec3>
  max?: Partial<Vec3>
  /** Take the target's current transform as the new starting point. */
  reset?: boolean
}

export interface ConstraintsRequest {
  add?: ConstraintSpec[]
  update?: ConstraintSpec[]
  remove?: string[]
  clear?: boolean
}

const AIMS = ['+x', '-x', '+y', '-y', '+z', '-z']

function constraintPatch(scene: SceneLayer, owner: string, spec: ConstraintSpec, base: ConstraintData | null, where: string): ConstraintData {
  const kind = (spec.kind ?? base?.kind) as ConstraintKind
  if (!CONSTRAINT_KINDS.includes(kind)) throw new Error(`${where}.kind must be one of ${CONSTRAINT_KINDS.join(', ')}.`)
  const c: ConstraintData = base ? { ...base, kind } : { id: newId('con'), kind }
  if (spec.target !== undefined) c.target = spec.target || undefined
  if (needsTarget(kind)) {
    if (!c.target) throw new Error(`${where}: ${kind} needs a target (an object or group id on the same 3D layer).`)
    const k = scene.nodeKind(c.target)
    if (k !== 'object' && k !== 'group') throw new Error(`${where}.target "${c.target}" is not an object or group on the same 3D layer.`)
    if (c.target === owner) throw new Error(`${where}: an object can't be constrained to itself.`)
  } else delete c.target
  if (spec.influence !== undefined) {
    if (!Number.isFinite(spec.influence)) throw new Error(`${where}.influence must be a number from 0 to 1.`)
    c.influence = Math.min(1, Math.max(0, spec.influence))
  }
  if (spec.on !== undefined) c.on = spec.on === false ? false : undefined
  if (spec.axes !== undefined) {
    const set = new Set(spec.axes.map((a) => String(a).toLowerCase()))
    for (const a of set) if (!['x', 'y', 'z'].includes(a)) throw new Error(`${where}.axes lists "${a}"; use x, y and z.`)
    if (!set.size) throw new Error(`${where}.axes needs at least one of x, y, z.`)
    c.axes = set.size === 3 ? undefined : { x: set.has('x'), y: set.has('y'), z: set.has('z') }
  }
  if (spec.offset !== undefined) c.offset = spec.offset === true ? true : undefined
  if (spec.aim !== undefined) {
    const a = String(spec.aim).toLowerCase().replace(/^([xyz])$/, '+$1')
    if (!AIMS.includes(a)) throw new Error(`${where}.aim must be one of ${AIMS.join(', ')}.`)
    c.aim = a === '+z' ? undefined : (a as AimAxis)
  }
  const range = (v: Partial<Vec3> | undefined, name: string): Partial<Vec3> | undefined => {
    if (!v) return undefined
    const out: Partial<Vec3> = {}
    for (const a of ['x', 'y', 'z'] as const) {
      if (v[a] === undefined || v[a] === null) continue
      if (!Number.isFinite(v[a])) throw new Error(`${where}.${name}.${a} must be a number.`)
      out[a] = v[a]
    }
    return Object.keys(out).length ? out : undefined
  }
  if (spec.min !== undefined) c.min = range(spec.min, 'min')
  if (spec.max !== undefined) c.max = range(spec.max, 'max')
  if ((kind === 'limit_location' || kind === 'limit_rotation') && !c.min && !c.max) throw new Error(`${where}: ${kind} needs min or max.`)
  // The target's starting point: new targets and resets take it now.
  if (c.target && (!c.rest || spec.reset || spec.target !== undefined || spec.offset !== undefined || !base)) c.rest = scene.constraintRest(c.target)
  if (!c.target) delete c.rest
  return c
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
    ...(g.hinge ? { hinge: { property: `rotation_${g.hinge.axis}`, open: r2((g.hinge.axis === 'z' ? -g.hinge.open : g.hinge.open) / DEG) } } : {}),
    ...(g.build ? { build: { seed: g.build.seed, sizes: g.build.sizes } } : {}),
    ...(g.constraints?.length ? { constraints: g.constraints.map(constraintOut) } : {}),
    ...(g.bones?.length ? { rig: { bones: g.bones.length, names: g.bones.slice(0, 40).map((b) => b.name) } } : {}),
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
    shadows: l.shadows,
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

// ── Materials ───────────────────────────────────────────────────────────

/** A look to put on objects: a library material, a finish, a colour and physical settings. */
export interface LookSpec {
  /** A library material's id (built in or saved): its finish, colour and settings. */
  preset?: string
  /** With a metal as preset: how it is finished (three/metals.ts). */
  metal_finish?: string
  finish?: string
  color?: string
  /** Physical settings on top of the finish. null removes them. */
  material?: Record<string, unknown> | null
  /** Keep the object's own settings and change only the ones given (default), or start from the finish's. */
  merge?: boolean
  /** Words for a material ("dark brushed steel"): like a preset, it replaces what the object had (three/describe.ts). */
  describe?: string
  /** A photo of a surface, made into a seamless tile with relief (three/photo-material.ts). */
  photo?: PhotoSpec
}

export interface PhotoSpec {
  /** A picture file, or the pixels themselves. */
  file?: string
  canvas?: HTMLCanvasElement
  /** How many times it repeats across the object's UV layout. Default 2. */
  repeat?: number
  /** How much of the photo's own lighting is taken out, 0 to 1. Default 1. */
  flatten?: number
  /** Relief height, 0 to 1. Default 0.35. */
  bump?: number
}

/** A photo's tile as pictures and the node graph that puts it on, around `roughness`. */
async function photoLook(spec: PhotoSpec, roughness: number): Promise<{ graph: NodeGraph; color: string }> {
  let canvas = spec.canvas
  if (!canvas) {
    if (!spec.file) throw new Error('photo needs a file (a path to a PNG or JPEG) or a layer.')
    const file = await window.sxpaint?.readFile(spec.file)
    if (!file) throw new Error(`Couldn't read ${spec.file}. Check that the file exists.`)
    canvas = await decodeImage(file.data, /\.svg$/i.test(spec.file) ? 'image/svg+xml' : undefined)
  }
  if (canvas.width < 8 || canvas.height < 8) throw new Error('The photo is too small to make a material from.')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('The photo could not be read.')
  const px = ctx.getImageData(0, 0, canvas.width, canvas.height)
  // As fine as the photo is, up to 1024 px (the node bake's size).
  const side = Math.min(canvas.width, canvas.height)
  const tile = photoTile({ data: px.data, width: px.width, height: px.height }, { size: Math.min(1024, Math.max(64, 2 ** Math.round(Math.log2(side)))), flatten: spec.flatten })
  const picture = (data: Uint8ClampedArray): string => {
    const c = document.createElement('canvas')
    c.width = c.height = tile.size
    c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), tile.size, tile.size), 0, 0)
    return addPictureCanvas(c)
  }
  const graph = photoGraph({ albedo: picture(tile.albedo), height: picture(tile.height), repeat: spec.repeat, roughness, bump: spec.bump })
  return { graph, color: tile.color }
}

let saved: LibraryMaterial[] | null = null

/** The user's saved materials, read once from the app's settings. */
async function savedMaterials(): Promise<LibraryMaterial[]> {
  if (saved) return saved
  const api = window.sxpaint
  const raw = api ? await api.getMaterials().catch(() => ({})) : {}
  const out: LibraryMaterial[] = []
  for (const [id, value] of Object.entries(raw ?? {})) {
    try {
      const v = value as { label?: unknown; finish?: unknown; color?: unknown; material?: unknown }
      const finish = finishOf(typeof v.finish === 'string' ? v.finish : 'soft-plastic')!
      out.push({
        id,
        label: typeof v.label === 'string' ? v.label : id,
        finish,
        ...(typeof v.color === 'string' ? { color: colorHex(v.color) } : {}),
        ...(v.material ? { material: cleanMaterial(v.material, materialColour) } : {})
      })
    } catch {
      // A saved material that no longer reads is skipped, not fatal.
    }
  }
  saved = out
  savedLooks.list = out
  return out
}
// A graph's materials may name a saved one before anything read them.
savedLooks.load = () => void savedMaterials()

const materialColour = (c: string, field: string): string => {
  const hex = colorHex(c)
  if (!hex) throw new Error(`${field} must be a colour.`)
  return hex
}

/** Every material by id: the built-in library, then the user's saved ones (which may replace a built-in). */
export async function materialLibrary(): Promise<LibraryMaterial[]> {
  const mine = await savedMaterials()
  const ids = new Set(mine.map((m) => m.id))
  return [...[...MATERIAL_LIBRARY, ...CARBON_LIBRARY, ...METAL_LIBRARY].filter((m) => !ids.has(m.id)).map((m) => ({ ...m, builtIn: true })), ...mine]
}

/** Image nodes may name a file: it is read and stored as a picture, and the node keeps the picture's id. */
async function loadGraphFiles(material: Record<string, unknown>): Promise<Record<string, unknown>> {
  const g = material.nodes as { nodes?: unknown; groups?: unknown } | null | undefined
  if (!g || typeof g !== 'object' || !Array.isArray(g.nodes)) return material
  const load = (list: unknown[], at: string): Promise<unknown[]> =>
    Promise.all(
      (list as Array<Record<string, unknown>>).map(async (n, i) => {
        const params = n?.params as Record<string, unknown> | undefined
        if (!params || params.file === undefined) return n
        if (n.type !== 'image') throw new Error(`${at}[${i}]: only image nodes take file.`)
        const path = String(params.file)
        const file = await window.sxpaint?.readFile(path)
        if (!file) throw new Error(`Couldn't read ${path} for ${at}[${i}]. Check that the file exists.`)
        const canvas = await decodeImage(file.data, /\.svg$/i.test(path) ? 'image/svg+xml' : undefined)
        const { file: _file, ...rest } = params
        void _file
        return { ...n, params: { ...rest, picture: addPictureCanvas(canvas) } }
      })
    )
  const nodes = await load(g.nodes, 'material.nodes.nodes')
  // Image nodes inside groups may name files too.
  const groups = Array.isArray(g.groups)
    ? await Promise.all((g.groups as Array<Record<string, unknown>>).map(async (d, i) => (d && Array.isArray(d.nodes) ? { ...d, nodes: await load(d.nodes, `material.nodes.groups[${i}].nodes`) } : d)))
    : g.groups
  return { ...material, nodes: { ...g, nodes, ...(groups !== undefined ? { groups } : {}) } }
}

/**
 * What `look` changes on `obj`, checked. `size` is the object's glass size
 * now (SceneLayer.glassSizeOf): thickness and attenuation given are pixels at
 * that size, so what the object had is restated at it first, and the result
 * scales with the object from there (materials.ts resolveMaterial).
 */
export async function lookPatch(obj: ObjectData, look: LookSpec, size?: number): Promise<Partial<ObjectData>> {
  const out: Partial<ObjectData> = {}
  let base: MaterialData | undefined = look.merge === false ? undefined : obj.material
  if (base && size) base = rebaseGlass(base, size)
  if (look.preset !== undefined) {
    const id = String(look.preset).trim().toLowerCase()
    const lib = await materialLibrary()
    const named = metalFromWords(id)
    const finish = look.metal_finish !== undefined ? findMetalFinish(String(look.metal_finish)) : undefined
    if (look.metal_finish !== undefined && !finish) throw new Error(`There is no metal finish "${look.metal_finish}". There are: ${METAL_FINISHES.map((f) => f.id).join(', ')}.`)
    if (finish && !named) throw new Error(`metal_finish goes with a metal as preset, not "${look.preset}".`)
    // A library name wins ("gold", "brushed-steel"), unless a finish is asked for.
    const m = (finish ? undefined : lib.find((x) => x.id.toLowerCase() === id || x.label.toLowerCase() === id)) ?? (named ? (finish ? metalLook(named.metal, finish) : namedLook(named)) : undefined)
    if (!m) throw new Error(`There is no material "${look.preset}". Library: ${lib.map((x) => x.id).join(', ')}. Any metal also takes a finish: ${METAL_FINISHES.map((f) => f.id).join(', ')} ("brushed titanium").`)
    out.finish = m.finish
    if (m.color) out.color = m.color
    // A library material replaces what the object had.
    base = m.material ? structuredClone(m.material) : undefined
  }
  if (look.describe !== undefined) {
    const lib = await materialLibrary()
    const named = metalFromWords(String(look.describe))
    const d = named?.finish ? { ...namedLook(named), color: namedLook(named).color! } : describeMaterial(String(look.describe), lib)
    out.finish = d.finish
    out.color = d.color
    // Described words replace what the object had, as a preset does.
    base = d.material ? structuredClone(d.material) : undefined
  }
  if (look.finish !== undefined) out.finish = finishOf(look.finish)
  if (look.color !== undefined) out.color = materialColour(look.color, 'color')
  if (look.material === null) base = undefined
  else if (look.material !== undefined) {
    const given: Record<string, unknown> = { ...(await loadGraphFiles(look.material)) }
    // Only what is given of the raised detail changes: { mid: 0 } keeps the amount it had.
    if (base?.displacement && given.displacement && typeof given.displacement === 'object') given.displacement = { ...base.displacement, ...given.displacement }
    if (base?.craft && given.craft && typeof given.craft === 'object') {
      // Another kind of work starts from its own size and depth.
      const { size, depth, ...kept } = base.craft
      const same = (given.craft as { kind?: string }).kind === undefined || (given.craft as { kind?: string }).kind === base.craft.kind
      given.craft = { ...(same ? base.craft : kept), ...given.craft }
    }
    const next = cleanMaterial(given, materialColour) ?? {}
    base = { ...(base ?? {}), ...next }
    // A graph and a texture stack don't add up: the one just given replaces the other.
    if (next.nodes) delete base.textures
    else if (next.textures) delete base.nodes
    if (given.nodes === null) delete base.nodes
    if (given.displacement === null) delete base.displacement
    if (given.craft === null) delete base.craft
  }
  if (look.photo) {
    // The photo is the colour and relief; the roughness it varies around is the material's own.
    const finish = out.finish ?? obj.finish
    const roughness = base?.roughness ?? FINISH_PRESETS[finish]?.roughness ?? 0.6
    const { graph, color } = await photoLook(look.photo, roughness)
    base = { ...(base ?? {}), nodes: graph }
    delete base.textures
    if (look.color === undefined) out.color = color
  }
  if (base && size) base = rebaseGlass(base, size)
  out.material = base && Object.keys(base).length ? base : undefined
  return out
}

/** The objects an id names: the object itself, or every object in a group. '*' is every object on the layer. */
function objectsNamed(id: string): { scene: SceneLayer; ids: string[] } {
  if (id === '*') {
    const scene = sceneForLighting()
    return { scene, ids: scene.objects.map((o) => o.id) }
  }
  for (const scene of allScenes()) {
    const kind = scene.nodeKind(id)
    if (kind === 'object') return { scene, ids: [id] }
    if (kind === 'group') return { scene, ids: scene.descendants(id).filter((d) => scene.nodeKind(d) === 'object') }
  }
  throw new Error(`There is no 3D object or group with id "${id}". Call list_3d_objects to see the ids.`)
}

function viewOut(v: ViewState): Record<string, number> {
  return {
    yaw: r2(v.yaw), pitch: r2(v.pitch), zoom: r2(v.zoom ?? 1), pan_x: r2(v.panX ?? 0), pan_y: r2(v.panY ?? 0), lens: r2(v.lens ?? DEFAULT_LENS), roll: r2(v.roll ?? 0),
    ...(v.panZ ? { pan_z: r2(v.panZ) } : {})
  }
}

const r2v = (p: Vec3): Vec3 => ({ x: r2(p.x), y: r2(p.y), z: r2(p.z) })

function cameraOut(scene: SceneLayer, c: CameraData): Record<string, unknown> {
  const place = scene.cameraPlace(c.id)
  return {
    id: c.id,
    layerId: scene.layer.id,
    kind: 'camera',
    name: c.name,
    shot: c.number,
    active: scene.activeCamera === c.id,
    ...viewOut(c),
    position: r2v(place.position),
    target: r2v(place.target)
  }
}

/** The view fields of a set_3d_view, add_3d_camera or update_3d_camera call, checked. */
function viewPatchOf(spec: ViewSpec): Partial<ViewState> {
  const n = (v: unknown, name: string, lo: number, hi: number): number | undefined => {
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} must be a number.`)
    return Math.max(lo, Math.min(hi, v))
  }
  return {
    ...(spec.yaw !== undefined ? { yaw: n(spec.yaw, 'yaw', -3600, 3600)! } : {}),
    ...(spec.pitch !== undefined ? { pitch: n(spec.pitch, 'pitch', -85, 85)! } : {}),
    ...(spec.zoom !== undefined ? { zoom: n(spec.zoom, 'zoom', 0.05, 20) } : {}),
    ...(spec.pan_x !== undefined ? { panX: n(spec.pan_x, 'pan_x', -1e5, 1e5) } : {}),
    ...(spec.pan_y !== undefined ? { panY: n(spec.pan_y, 'pan_y', -1e5, 1e5) } : {}),
    ...(spec.pan_z !== undefined ? { panZ: n(spec.pan_z, 'pan_z', -1e5, 1e5) } : {}),
    ...(spec.lens !== undefined ? { lens: n(spec.lens, 'lens', 8, 2000) } : {}),
    ...(spec.roll !== undefined ? { roll: n(spec.roll, 'roll', -360, 360) } : {})
  }
}

/** Applies a view spec (orbit fields, then position/target aiming) to a camera object, or to the view shown for undefined. */
function applyViewSpec(scene: SceneLayer, id: string | undefined, spec: ViewSpec): void {
  const patch = viewPatchOf(spec)
  if (id) scene.setCamera(id, patch)
  else scene.setView(patch)
  if (spec.position || spec.target) {
    const now = scene.cameraPlace(id)
    const pt = (p: ViewSpec['position'], base: Vec3, name: string): Vec3 => {
      const out = { x: p?.x ?? base.x, y: p?.y ?? base.y, z: p?.z ?? base.z }
      if (![out.x, out.y, out.z].every(Number.isFinite)) throw new Error(`${name} must have numbers for x, y and z.`)
      return out
    }
    scene.aimCamera(id, pt(spec.position, now.position, 'position'), pt(spec.target, now.target, 'target'))
  }
}

/** A pivot field: undefined leaves it, null resets it, a point (missing axes from the pivot now) moves it. */
function pivotOf(scene: SceneLayer, id: string, p: Object3DSpec['pivot']): Vec3 | null | undefined {
  if (p === undefined) return undefined
  if (p === null) return null
  if (typeof p !== 'object') throw new Error('pivot must be { x, y, z } in canvas pixels, or null for the middle.')
  const now = scene.pivotPoint(id)!
  const out = { x: p.x ?? now.x, y: p.y ?? now.y, z: p.z ?? now.z }
  if (![out.x, out.y, out.z].every(Number.isFinite)) throw new Error('pivot x, y and z must be numbers.')
  return out
}

function findCamera(id: string): SceneLayer {
  const scene = allScenes().find((s) => s.getCamera(id))
  if (!scene) throw new Error(`There is no camera with id "${id}". get_canvas_info lists cameras_3d.`)
  return scene
}

function sceneForLighting(): SceneLayer {
  const scene = activeScene() ?? allScenes()[0]
  if (!scene) throw new Error('There is no 3D layer yet. Add a 3D object first.')
  return scene
}

export async function exportGlbFrom(scene: SceneLayer): Promise<Uint8Array> {
  if (scene.objects.length === 0) throw new Error('This 3D layer has no objects to export.')
  await scene.shapesReady()
  const group = scene.exportGroup()
  const result = await new GLTFExporter().parseAsync(group, { binary: true })
  group.traverse((child) => ((child as { material?: { dispose(): void } }).material)?.dispose())
  if (!(result instanceof ArrayBuffer)) throw new Error('The 3D exporter returned an unexpected result.')
  return new Uint8Array(result)
}

/** Colours in graphs may be written any way the app takes them. */
const geoColor = (c: string, at: string): string => {
  try {
    return colorHex(c)!
  } catch {
    throw new Error(`${at} must be a colour like #c04a2a.`)
  }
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

  /**
   * A 2D layer standing in 3D: a flat card showing the layer's pixels, cut out
   * by their alpha, at the spot they fill (or x, y). The layer itself is hidden
   * so the picture isn't there twice. One undo step.
   */
  async addCard(spec: { layer: Layer; x?: number; y?: number; z?: number; rotation?: Partial<Vec3>; finish?: string; name?: string; hideLayer?: boolean }): Promise<{ id: string; box: { x: number; y: number; w: number; h: number } }> {
    const { layer } = spec
    if (layer.kind === '3d') throw new Error(`${layer.name} is a 3D layer; a card shows a 2D layer.`)
    const cut = trimToPixels(layer.canvas)
    if (!cut) throw new Error(`${layer.name} is empty, so there is nothing to put on a card.`)
    const finish = spec.finish === undefined ? 'matte' : finishOf(spec.finish)
    const center = { x: spec.x ?? cut.x + cut.w / 2, y: spec.y ?? cut.y + cut.h / 2 }
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) throw new Error('x and y must be numbers (document pixels).')
    const existing = activeScene()
    const obj = makePrimitive(existing, 'plane', center, { w: cut.w, h: cut.h, d: 2 }, {
      color: '#ffffff', finish, z: spec.z, rotation: toRotation(spec.rotation ?? { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 })
    })
    obj.card = addPictureCanvas(cut.canvas)
    obj.name = spec.name?.trim() || `${layer.name} card`
    return editor.bundle('Add card', () => {
      const scene = ensureScene()
      sceneEdit(scene, 'Add card', () => scene.addObject(obj))
      if (spec.hideLayer !== false && layer.visible) editor.setLayerProps(layer.id, { visible: false }, 'Hide layer')
      threeState().set({ selectedId: obj.id })
      scene.render()
      return { id: obj.id, box: { x: cut.x, y: cut.y, w: cut.w, h: cut.h } }
    })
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
      next.size = sizeOf(patch, obj.shape === 'doodle' || obj.shape === 'lathe' || obj.shape === 'sweep' || obj.shape === 'mesh' ? 'cube' : obj.shape, obj.size)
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
    const pivotAt = pivotOf(scene, id, patch.pivot)
    sceneEdit(scene, 'Edit 3D object', () => {
      scene.updateObject(id, next)
      if (patch.parent !== undefined && (patch.parent || undefined) !== scene.parentOf(id)) scene.setParent(id, patch.parent || undefined)
      // After the move and turn, so the pivot lands where asked in the object's final frame.
      if (pivotAt !== undefined) scene.setPivot(id, pivotAt)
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

  /** A smooth surface through curves: a new object, or new curves for one it made. */
  surface(id: string | undefined, spec: SurfaceSpec, given: Partial<Object3DSpec>): { id: string; notes: string[] } {
    const look: Partial<ObjectData> = lookOf(given)
    if (given.color !== undefined) look.color = colorHex(given.color)
    if (given.finish !== undefined) look.finish = finishOf(given.finish)
    if (given.gradient !== undefined) look.gradient = gradientOf(given.gradient)
    if (given.parent && !id) look.parent = given.parent
    return id ? bodyApi.reshape(id, spec, look) : bodyApi.addSurface(spec, look)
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

  /** Geometry nodes: a new object made by a graph, or a graph put on, changed or taken off one. */
  async geometryNodes(spec: GraphSpec, at: { x?: number; y?: number; z?: number }, look: Partial<Object3DSpec>): Promise<Record<string, unknown>> {
    if (spec.id) {
      const { scene, obj } = findObject(spec.id)
      return changeGraph(scene, obj, spec, geoColor)
    }
    // Checked before a layer is made for it.
    if (spec.ops) editGraph(readGraph(spec, geoColor), spec.ops, geoColor)
    else readGraph(spec, geoColor)
    const scene = ensureScene(), mid = visibleCenter()
    const o = await newGraphObject(scene, spec, { x: at.x ?? mid.x, y: at.y ?? mid.y, z: at.z }, {
      ...lookOf(look), ...(look.color !== undefined ? { color: colorHex(look.color) } : {}), ...(look.finish !== undefined ? { finish: finishOf(look.finish) } : {})
    }, geoColor, look.rotation ? toRotation(look.rotation, DEFAULT_TILT.cube) : undefined)
    threeState().set({ selectedId: o.id })
    return tellGraph(scene, o.id)
  },

  async explainGraph(id: string, step?: string, node?: string): Promise<Record<string, unknown>> {
    return tellGraph(findObject(id).scene, id, step, { graph: true, node })
  },

  removeModifier(id: string, modifier: string): Record<string, unknown> {
    const { scene, obj } = findObject(id)
    const modifiers = removeModifier(scene, obj, modifier)
    return { id, modifiers: modifiers.map(modifierOut), ...issuesOf(scene, id) }
  },

  /** Resolves once modelling (booleans, arrays) can run, so a render shows every modifier. */
  async unwrapUv(id: string, opts: { force?: boolean; size?: number; tiles?: number }): Promise<UnwrapResult> {
    const { scene } = findObject(id)
    return unwrapForPaint(scene, id, opts)
  },

  async paint3d(id: string, req: PaintRequest, label?: string): Promise<PaintResult> {
    const { scene } = findObject(id)
    return paintObject(scene, id, req, label)
  },

  async bake3d(id: string, req: BakeRequest): Promise<BakeResult> {
    const { scene } = findObject(id)
    return bakeObject(scene, id, req)
  },

  async editMesh(id: string, ops: MeshOp[], label?: string): Promise<EditResult> {
    const { scene } = findObject(id)
    return editObject(scene, id, ops, label)
  },

  sculpt3d(id: string, req: SculptRequest): SculptResult {
    const { scene } = findObject(id)
    return sculptObject(scene, id, req)
  },

  async ready(): Promise<void> {
    if (allScenes().some((s) => s.objects.some((o) => o.modifiers?.length))) await loadManifold().catch(() => {})
    // Pictures in node graphs decode on first use: start them, and wait, so a capture doesn't catch them grey.
    const pics = allScenes().flatMap((s) => s.objects.flatMap((o) => (o.material?.nodes ? graphPictures(o.material.nodes) : [])))
    if (pics.length) {
      for (const id of pics) pictureCanvas(id)
      await picturesReady()
    }
    // Large paint is composited in the background: a capture shows it finished.
    if (paintPending()) await picturesReady()
  },

  /** Deletes an object, a group with everything in it, or a light. */
  removeObject(id: string): void {
    const cams = allScenes().find((s) => s.getCamera(id))
    if (cams) {
      sceneEdit(cams, `Delete ${cams.getCamera(id)!.name.toLowerCase()}`, () => cams.removeCamera(id))
      cams.render()
      editor.invalidateOverlay()
      return
    }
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
    const pivotAt = pivotOf(scene, id, spec.pivot)
    sceneEdit(scene, 'Edit 3D group', () => {
      scene.updateGroup(id, next)
      if (spec.parent !== undefined && (spec.parent || undefined) !== scene.parentOf(id)) scene.setParent(id, spec.parent || undefined)
      if (pivotAt !== undefined) scene.setPivot(id, pivotAt)
    })
    scene.render()
    return groupOut(scene, scene.getGroup(id)!)
  },

  /** Renames, sets, copies in, and removes a model's shape keys (one undo step). */
  setShapeKeys(id: string, req: { set?: { key?: string; name?: string; value?: number }[]; remove?: string[]; from_object?: { object?: string; name?: string } }): Record<string, unknown> {
    const { scene } = findObject(id)
    const o = scene.getObject(id)!
    let keys = (o.shapeKeys ?? []).map((k) => ({ ...k }))
    const find = (ref: string | undefined, where: string): (typeof keys)[number] => {
      const k = keys.find((x) => x.id === ref) ?? keys.find((x) => x.name.toLowerCase() === String(ref ?? '').toLowerCase())
      if (!k) throw new Error(`${where}: "${ref ?? ''}" is not a shape key of "${o.name}" (${keys.map((x) => x.name).join(', ') || 'none yet: sculpt_3d with shape_key makes one'}).`)
      return k
    }
    for (const r of req.remove ?? []) {
      const k = find(r, 'remove')
      keys = keys.filter((x) => x !== k)
    }
    ;(req.set ?? []).forEach((s, i) => {
      const k = find(s.key, `set[${i}].key`)
      if (s.value !== undefined) {
        if (!Number.isFinite(s.value)) throw new Error(`set[${i}].value must be a number (0 none, 1 all).`)
        k.value = Math.max(-1, Math.min(2, s.value))
      }
      if (typeof s.name === 'string' && s.name.trim()) k.name = s.name.trim().slice(0, 60)
    })
    if (req.from_object) {
      // Another model with the same points (a copy reshaped by edit or sculpt) becomes a key.
      const other = scene.getObject(String(req.from_object.object ?? ''))
      if (!other || other.shape !== 'mesh' || !other.mesh) throw new Error('from_object.object must be another model on the same 3D layer.')
      if (o.shape !== 'mesh' || !o.mesh) throw new Error(`"${o.name}" is not a model yet: sculpt or edit it once first.`)
      if (!sameTopology(o.mesh, other.mesh)) throw new Error(`"${other.name}" has different points from "${o.name}", so it can't be one of its shape keys.`)
      const src = getMesh(other.mesh)!
      const positions = new Float32Array(src.positions.length), normals = new Float32Array(src.normals.length)
      const k = [other.size.w / o.size.w, other.size.h / o.size.h, other.size.d / o.size.d]
      for (let i = 0; i < positions.length; i++) positions[i] = src.positions[i] * k[i % 3]
      for (let i = 0; i < normals.length; i += 3) {
        const x = src.normals[i] / k[0], y = src.normals[i + 1] / k[1], z = src.normals[i + 2] / k[2]
        const l = Math.hypot(x, y, z) || 1
        normals.set([x / l, y / l, z / l], i)
      }
      const name = req.from_object.name?.trim().slice(0, 60) || other.name
      keys.push({ id: newId('sk'), name, mesh: addMesh({ positions, normals, indices: src.indices }), value: 0 })
    }
    sceneEdit(scene, `Shape keys of ${o.name.toLowerCase()}`, () => scene.updateObject(id, { shapeKeys: keys.length ? keys : undefined }))
    scene.render()
    return { id, shape_keys: keys.map((k) => ({ id: k.id, name: k.name, value: r2(k.value) })) }
  },

  /** Adds, changes and removes the constraints of an object or group (one undo step). */
  setConstraints(id: string, req: ConstraintsRequest): Record<string, unknown> {
    const scene = allScenes().find((s) => s.hasNode(id))
    const kind = scene?.nodeKind(id)
    if (!scene || (kind !== 'object' && kind !== 'group')) throw new Error(`There is no 3D object or group with id "${id}". get_canvas_info lists objects_3d and groups_3d.`)
    const current = (kind === 'object' ? scene.getObject(id)!.constraints : scene.getGroup(id)!.constraints) ?? []
    let list = req.clear ? [] : current.map((c) => ({ ...c }))
    for (const r of req.remove ?? []) {
      if (!list.some((c) => c.id === r)) throw new Error(`remove: "${r}" is not one of its constraints (${list.map((c) => c.id).join(', ') || 'none'}).`)
      list = list.filter((c) => c.id !== r)
    }
    ;(req.update ?? []).forEach((u, i) => {
      const at = list.findIndex((c) => c.id === u.id)
      if (at < 0) throw new Error(`update[${i}].id "${u.id ?? ''}" is not one of its constraints (${list.map((c) => c.id).join(', ') || 'none'}).`)
      list[at] = constraintPatch(scene, id, u, list[at], `update[${i}]`)
    })
    ;(req.add ?? []).forEach((a, i) => list.push(constraintPatch(scene, id, a, null, `add[${i}]`)))
    if (list.length > 32) throw new Error('At most 32 constraints per object.')
    const name = (kind === 'object' ? scene.getObject(id)!.name : scene.getGroup(id)!.name).toLowerCase()
    sceneEdit(scene, `Constraints on ${name}`, () => {
      const patch = { constraints: list.length ? list : undefined }
      if (kind === 'object') scene.updateObject(id, patch)
      else scene.updateGroup(id, patch)
    })
    scene.render()
    return { id, constraints: list.map(constraintOut) }
  },

  /** Where an object is drawn now (constraints and bones included), canvas pixels. */
  drawnBox(id: string): { left: number; top: number; right: number; bottom: number } | null {
    const b = allScenes().find((s) => s.getObject(id))?.projectedBox(id)
    return b ? { left: r2(b.x), top: r2(b.y), right: r2(b.x + b.w), bottom: r2(b.y + b.h) } : null
  },

  /** The id of the layer a bone's rig is on. */
  boneLayer(id: string): string | null {
    return allScenes().find((s) => s.getBone(id))?.layer.id ?? null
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
  setView(spec: ViewSpec): Record<string, unknown> {
    let scene = sceneForLighting()
    // Switching cameras: the camera's own layer is the one that changes.
    if (spec.camera !== undefined) {
      const id = spec.camera === null || spec.camera === 'none' || spec.camera === '' ? undefined : String(spec.camera)
      if (id) scene = findCamera(id)
      if (scene.activeCamera !== id) sceneEdit(scene, id ? `Look through ${scene.getCamera(id)!.name.toLowerCase()}` : 'Look through the layer view', () => scene.useCamera(id))
    }
    // A camera object's view is part of the scene (undoable); the layer's own view is not.
    const apply = (): void => {
      if (spec.reset) scene.resetView()
      applyViewSpec(scene, undefined, spec)
    }
    const changes = spec.reset || Object.keys(viewPatchOf(spec)).length || spec.position || spec.target
    if (changes && scene.activeCamera) sceneEdit(scene, `Move ${scene.getCamera(scene.activeCamera)!.name.toLowerCase()}`, apply)
    else if (changes) apply()
    scene.render()
    editor.invalidateOverlay()
    return { ...viewOut(scene.view), ...(scene.activeCamera ? { camera: scene.activeCamera } : {}) }
  },

  /** Adds a camera object to the active 3D layer; it starts as the view shown now. */
  addCamera(spec: CameraSpec): Record<string, unknown> {
    const scene = sceneForLighting()
    let c: CameraData | null = null
    sceneEdit(scene, 'Add camera', () => {
      c = scene.addCamera({ name: typeof spec.name === 'string' ? spec.name : undefined })
      if (spec.reset) scene.setCamera(c.id, { yaw: 0, pitch: 0, zoom: 1, panX: 0, panY: 0, panZ: 0, roll: 0, lens: undefined })
      applyViewSpec(scene, c.id, spec)
      if (spec.active) scene.useCamera(c.id)
    })
    scene.render()
    editor.invalidateOverlay()
    return cameraOut(scene, scene.getCamera(c!.id)!)
  },

  /** Moves, aims, renames or switches to a camera object. */
  updateCamera(id: string, spec: CameraSpec): Record<string, unknown> {
    const scene = findCamera(id)
    const c = scene.getCamera(id)!
    sceneEdit(scene, `Edit ${c.name.toLowerCase()}`, () => {
      if (spec.reset) scene.setCamera(id, { yaw: 0, pitch: 0, zoom: 1, panX: 0, panY: 0, panZ: 0, roll: 0, lens: undefined })
      applyViewSpec(scene, id, spec)
      if (typeof spec.name === 'string') scene.setCamera(id, { name: spec.name })
      if (spec.active === true) scene.useCamera(id)
      else if (spec.active === false && scene.activeCamera === id) scene.useCamera(undefined)
    })
    scene.render()
    editor.invalidateOverlay()
    return cameraOut(scene, scene.getCamera(id)!)
  },

  listCameras(): Record<string, unknown>[] {
    return allScenes().flatMap((scene) => scene.cameras.map((c) => cameraOut(scene, c)))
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

  /** Puts a look on objects (groups count for every object in them). One undo step per layer. Returns the objects. */
  async setMaterial(ids: string[], look: LookSpec): Promise<Array<{ id: string; layerId: string } & Object3DSpec>> {
    if (!ids.length) throw new Error('ids must name at least one object or group.')
    const byScene = new Map<SceneLayer, Map<string, Partial<ObjectData>>>()
    for (const id of ids) {
      const { scene, ids: objs } = objectsNamed(id)
      let patches = byScene.get(scene)
      if (!patches) byScene.set(scene, (patches = new Map()))
      for (const o of objs) {
        const obj = scene.getObject(o)
        if (obj && !patches.has(o)) patches.set(o, await lookPatch(obj, look, scene.glassSizeOf(o)))
        // An occlusion node reads the bake at once: ray trace it first when the core can.
        const g = patches.get(o)?.material?.nodes
        if (g && [...g.nodes, ...(g.groups ?? []).flatMap((d) => d.nodes)].some((n) => n.type === 'occlusion')) await primeOcclusion(scene, o)
      }
    }
    const out: Array<{ id: string; layerId: string } & Object3DSpec> = []
    for (const [scene, patches] of byScene) {
      sceneEdit(scene, 'Change 3D material', () => {
        for (const [id, patch] of patches) scene.updateObject(id, patch)
      })
      for (const id of patches.keys()) out.push(toSpec(scene.getObject(id)!, scene.layer.id, scene.modifierIssues(id)))
    }
    return out
  },

  /** The material library: built in and saved. */
  async listMaterials(): Promise<LibraryMaterial[]> {
    return materialLibrary()
  },

  /**
   * Saves a material to the user's library under `name`, from an object's look
   * or from the fields given. Replaces one saved before under that name.
   */
  async saveMaterial(name: string, from: { id?: string } & LookSpec): Promise<LibraryMaterial> {
    const label = String(name ?? '').trim().slice(0, 60)
    if (!label) throw new Error('name is required.')
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'material'
    let look: Partial<ObjectData>
    if (from.id !== undefined) {
      const { scene, obj } = findObject(from.id)
      look = await lookPatch(obj, from, scene.glassSizeOf(obj.id))
      // Saved glass is in pixels as it shows now; whatever it goes on later takes it at that object's size.
      if (look.material?.sizeRef) {
        look.material = { ...look.material }
        delete look.material.sizeRef
      }
      look = { finish: look.finish ?? obj.finish, color: look.color ?? obj.color, material: look.material }
    } else {
      const blank = { finish: 'soft-plastic', color: '#ffffff' } as ObjectData
      look = await lookPatch(blank, { ...from, merge: false })
    }
    const entry: LibraryMaterial = { id, label, finish: look.finish ?? 'soft-plastic', ...(look.color ? { color: look.color } : {}), ...(look.material ? { material: look.material } : {}) }
    const api = window.sxpaint
    if (!api) throw new Error('Saving materials needs the sxpaint desktop app.')
    const raw = await api.getMaterials().catch(() => ({}) as Record<string, unknown>)
    raw[id] = { label: entry.label, finish: entry.finish, color: entry.color, material: entry.material }
    await api.setMaterials(raw)
    saved = null
    return entry
  },

  /** Changes how the active 3D layer is rendered. Returns the settings now in force. */
  setRender(spec: RenderSpec): RenderSettings {
    const scene = sceneForLighting()
    if (spec.quality !== undefined && !RENDER_QUALITIES.some((q) => q.id === spec.quality)) throw new Error('quality must be "standard", "high" or "path".')
    if (spec.view !== undefined && !VIEW_TRANSFORMS.some((v) => v.id === spec.view)) throw new Error(`view must be one of: ${VIEW_TRANSFORMS.map((v) => v.id).join(', ')}.`)
    const { bloom_radius, ...rest } = spec
    const patch: Partial<RenderSettings> = { ...rest, ...(bloom_radius !== undefined ? { bloomRadius: bloom_radius } : {}) }
    // Switching to path tracing with no sample count asks for a path tracer's, not the high-quality passes' count.
    if (spec.quality === 'path' && scene.renderSettings.quality !== 'path' && spec.samples === undefined) patch.samples = PATH_SAMPLES
    // And leaving it goes back to the passes' own count: the two kinds of samples don't compare.
    if (spec.quality !== undefined && spec.quality !== 'path' && scene.renderSettings.quality === 'path' && spec.samples === undefined) {
      patch.samples = DEFAULT_RENDER.samples
    }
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
  async settle(): Promise<void> {
    for (const scene of allScenes()) {
      await scene.shapesReady()
      // A path-traced layer needs its studio surroundings before it can finish.
      if (scene.renderSettings.quality === 'path') await scene.readyPanorama()
      await scene.settled()
    }
  },

  presets: PRESET_NAMES,
  finishes: FINISH_IDS,

  exportGlb(): Promise<Uint8Array> {
    const scene = activeScene() ?? allScenes()[0]
    if (!scene) return Promise.reject(new Error('There is no 3D layer to export.'))
    return exportGlbFrom(scene)
  }
}

