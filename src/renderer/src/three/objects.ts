// Building object records for new 3D objects (tool, menu commands and AI).

import { toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { newId, type Point } from '../engine/geom'
import { ui } from '../state/store'
import { latheSize, sweepBounds } from './build'
import { cleanOutline, doodleSize, exactOutline, outlineArea } from './geometry'
import { Euler, Vector3 } from 'three'
import { SceneLayer } from './scene-layer'
import { activeScene } from './state'
import {
  DEFAULT_TILT, NATURAL, SHAPE_LABELS, type DoodleEdge, type Finish, type GradientData, type ObjectData,
  type PrimitiveShape, type ShapeId, type SweepSection, type Vec2, type Vec3
} from './types'

export const DEFAULT_OBJECT_SIZE = 200

/** Natural proportions scaled so the larger of width/height is `base`. */
export function naturalSize(shape: PrimitiveShape, base = DEFAULT_OBJECT_SIZE): { w: number; h: number; d: number } {
  const n = NATURAL[shape]
  const k = base / Math.max(n.w, n.h)
  return { w: n.w * k, h: n.h * k, d: n.d * k }
}

/** Size for a shape dragged out as a w × h box. `uniform` keeps its proportions. */
export function sizeFromDrag(shape: PrimitiveShape, w: number, h: number, uniform: boolean): { w: number; h: number; d: number } {
  const n = NATURAL[shape]
  if (uniform) {
    const k = Math.max(w / n.w, h / n.h)
    return { w: n.w * k, h: n.h * k, d: n.d * k }
  }
  return { w, h, d: n.d * Math.min(w / n.w, h / n.h) }
}

export function objectName(scene: SceneLayer | null, shape: ShapeId): string {
  const label = SHAPE_LABELS[shape]
  const n = (scene?.objects.filter((o) => o.shape === shape).length ?? 0) + 1
  return `${label} ${n}`
}

export function primaryHex(): string {
  return toHex(ui().primary)
}

export function makePrimitive(
  scene: SceneLayer | null,
  shape: PrimitiveShape,
  center: Point,
  size: { w: number; h: number; d: number },
  opts: { color?: string; finish?: Finish; z?: number; rotation?: Vec3 } = {}
): ObjectData {
  return {
    id: newId('obj'),
    name: objectName(scene, shape),
    shape,
    position: { x: center.x, y: center.y, z: opts.z ?? 0 },
    rotation: opts.rotation ?? { ...DEFAULT_TILT[shape] },
    size: { w: Math.max(2, size.w), h: Math.max(2, size.h), d: Math.max(2, size.d) },
    color: opts.color ?? primaryHex(),
    finish: opts.finish ?? 'gloss'
  }
}

/**
 * Builds a doodle from an outline in document coordinates. The doodle is
 * centred on the outline's bounding box unless `center` is given.
 * `holes` are cut out of it. A hand-drawn outline is smoothed; `exact` keeps
 * the outline as given, for logos and lettering.
 * Returns null if the outline is too small or degenerate to extrude.
 */
export function makeDoodle(
  scene: SceneLayer | null,
  outline: Point[],
  edge: DoodleEdge,
  opts: {
    color?: string; finish?: Finish; center?: Point; z?: number; rotation?: Vec3
    holes?: Point[][]; exact?: boolean; gradient?: GradientData
    /** Edge size in pixels, cut inside the outline. Without it the doodle gets its automatic edge. */
    bevel?: number
    /** With `bevel`: how thick the doodle is. */
    depth?: number
  } = {}
): ObjectData | null {
  const tidy = opts.exact ? exactOutline : cleanOutline
  const pts = tidy(outline)
  if (pts.length < 3 || outlineArea(pts) < 64) return null
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const p of pts) {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
  const local = (p: Point): Point => ({ x: +(p.x - cx).toFixed(2), y: +(p.y - cy).toFixed(2) })
  const rel = pts.map(local)
  const holes = (opts.holes ?? []).map((hole) => tidy(hole).map(local)).filter((hole) => hole.length >= 3)
  const center = opts.center ?? { x: cx, y: cy }
  const explicit = opts.bevel !== undefined
  const m = Math.min(maxX - minX, maxY - minY)
  return {
    id: newId('obj'),
    name: objectName(scene, 'doodle'),
    shape: 'doodle',
    position: { x: center.x, y: center.y, z: opts.z ?? 0 },
    rotation: opts.rotation ?? { x: 0, y: 0, z: 0 },
    // With a chosen edge the outline is the silhouette, so the size is the outline's own.
    size: explicit ? { w: maxX - minX, h: maxY - minY, d: Math.max(1, opts.depth ?? Math.min(m * 0.3, 80)) } : doodleSize(rel, edge),
    ...(explicit ? { bevel: Math.max(0, opts.bevel!) } : {}),
    color: opts.color ?? primaryHex(),
    finish: opts.finish ?? 'gloss',
    points: rel,
    ...(holes.length ? { holes } : {}),
    edge,
    ...(opts.gradient ? { gradient: opts.gradient } : {})
  }
}

/**
 * A lathe: `profile` (x = radius, y = height above the base, pixels) turned
 * around the vertical axis. Returns null when the profile has no size.
 */
export function makeLathe(
  scene: SceneLayer | null,
  profile: Vec2[],
  center: Point,
  opts: { color?: string; finish?: Finish; z?: number; rotation?: Vec3; smooth?: boolean } = {}
): ObjectData | null {
  const pts = profile.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
  if (pts.length < 2) return null
  const y0 = Math.min(...pts.map((p) => p.y))
  const rel = pts.map((p) => ({ x: +Math.max(0, p.x).toFixed(2), y: +(p.y - y0).toFixed(2) }))
  const size = latheSize(rel)
  if (size.w < 2 || size.h < 1) return null
  return {
    id: newId('obj'),
    name: objectName(scene, 'lathe'),
    shape: 'lathe',
    position: { x: center.x, y: center.y, z: opts.z ?? 0 },
    rotation: opts.rotation ?? { ...DEFAULT_TILT.lathe },
    size,
    color: opts.color ?? primaryHex(),
    finish: opts.finish ?? 'gloss',
    profile: rel,
    ...(opts.smooth ? { smooth: true } : {})
  }
}

export interface SweepOptions {
  section?: SweepSection
  /** Width of the cross-section (diameter of a round one), pixels. */
  stroke?: number
  thickness?: number
  smooth?: boolean
  closed?: boolean
  taper?: number
  roll?: number
  twist?: number
}

/** `v` (doc pixels, y down) turned by an object's rotation. */
export function turned(v: Vec3, rotation: Vec3): Vec3 {
  const w = new Vector3(v.x, -v.y, v.z).applyEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ'))
  return { x: w.x, y: -w.y, z: w.z }
}

/** Where a sweep's center goes so that its path sits around `anchor`, turned about that point. */
export function sweepPosition(anchor: Vec3, origin: Vec3, rotation: Vec3): Vec3 {
  const t = turned(origin, rotation)
  return { x: anchor.x + t.x, y: anchor.y + t.y, z: anchor.z + t.z }
}

/** The point a sweep's path coordinates are measured from. */
export function sweepAnchor(o: ObjectData): Vec3 {
  const t = turned(o.origin ?? { x: 0, y: 0, z: 0 }, o.rotation)
  return { x: o.position.x - t.x, y: o.position.y - t.y, z: o.position.z - t.z }
}

/** The path data and size of a sweep whose centre line runs through `path` (doc pixels, y down). */
export function sweepShape(path: Vec3[], o: SweepOptions): Pick<ObjectData, 'path' | 'origin' | 'size' | 'section' | 'sectionWidth' | 'sectionHeight' | 'smooth' | 'closed' | 'taper' | 'roll' | 'twist'> | null {
  const pts = path.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)).map((p) => ({ x: p.x, y: p.y, z: Number.isFinite(p.z) ? p.z : 0 }))
  if (pts.length < 2) return null
  const data = {
    section: o.section ?? 'round',
    sectionWidth: Math.max(1, o.stroke ?? 24),
    ...(o.thickness !== undefined ? { sectionHeight: Math.max(0.5, o.thickness) } : {}),
    ...(o.smooth === false ? { smooth: false } : {}),
    ...(o.closed ? { closed: true } : {}),
    ...(o.taper !== undefined && o.taper !== 1 ? { taper: Math.max(0, o.taper) } : {}),
    ...(o.roll ? { roll: o.roll } : {}),
    ...(o.twist ? { twist: o.twist } : {})
  }
  // Built once to find the box it really fills: the curve overshoots its points, and the section adds to it.
  const box = sweepBounds({ ...data, path: pts } as ObjectData)
  const cx = (box.min.x + box.max.x) / 2, cy = -(box.min.y + box.max.y) / 2, cz = (box.min.z + box.max.z) / 2
  return {
    ...data,
    path: pts.map((p) => ({ x: +(p.x - cx).toFixed(2), y: +(p.y - cy).toFixed(2), z: +(p.z - cz).toFixed(2) })),
    origin: { x: +cx.toFixed(2), y: +cy.toFixed(2), z: +cz.toFixed(2) },
    size: { w: Math.max(1, box.max.x - box.min.x), h: Math.max(1, box.max.y - box.min.y), d: Math.max(1, box.max.z - box.min.z) }
  }
}

/**
 * A sweep: a cross-section carried along `path`. The path is measured from
 * `anchor`, and the rotation turns it around that point.
 */
export function makeSweep(
  scene: SceneLayer | null,
  path: Vec3[],
  anchor: Point,
  opts: SweepOptions & { color?: string; finish?: Finish; z?: number; rotation?: Vec3 } = {}
): ObjectData | null {
  const shape = sweepShape(path, opts)
  if (!shape) return null
  const rotation = opts.rotation ?? { x: 0, y: 0, z: 0 }
  return {
    id: newId('obj'),
    name: objectName(scene, 'sweep'),
    shape: 'sweep',
    position: sweepPosition({ x: anchor.x, y: anchor.y, z: opts.z ?? 0 }, shape.origin!, rotation),
    rotation,
    color: opts.color ?? primaryHex(),
    finish: opts.finish ?? 'gloss',
    ...shape
  }
}

/** The active 3D layer's scene, creating a new 3D layer if needed. */
export function ensureScene(): SceneLayer {
  const existing = activeScene()
  if (existing) return existing
  const layer = editor.addLayer({ kind: '3d', scene: (l) => new SceneLayer(l) })
  return layer.scene as SceneLayer
}

/** Centre of the visible part of the canvas, in document pixels. */
export function visibleCenter(): Point {
  const c = editor.screenToDoc(editor.stageW / 2, editor.stageH / 2)
  return {
    x: Math.max(0, Math.min(editor.width, c.x || editor.width / 2)),
    y: Math.max(0, Math.min(editor.height, c.y || editor.height / 2))
  }
}
