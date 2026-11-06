// Building object records for new 3D objects (tool, menu commands and AI).

import { toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { newId, type Point } from '../engine/geom'
import { ui } from '../state/store'
import { cleanOutline, doodleSize, outlineArea } from './geometry'
import { SceneLayer } from './scene-layer'
import { activeScene } from './state'
import {
  DEFAULT_TILT, NATURAL, SHAPE_LABELS, type DoodleEdge, type Finish, type ObjectData,
  type PrimitiveShape, type ShapeId, type Vec3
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
 * Returns null if the outline is too small or degenerate to extrude.
 */
export function makeDoodle(
  scene: SceneLayer | null,
  outline: Point[],
  edge: DoodleEdge,
  opts: { color?: string; finish?: Finish; center?: Point; z?: number; rotation?: Vec3 } = {}
): ObjectData | null {
  const pts = cleanOutline(outline)
  if (pts.length < 3 || outlineArea(pts) < 64) return null
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const p of pts) {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2
  const rel = pts.map((p) => ({ x: +(p.x - cx).toFixed(2), y: +(p.y - cy).toFixed(2) }))
  const center = opts.center ?? { x: cx, y: cy }
  return {
    id: newId('obj'),
    name: objectName(scene, 'doodle'),
    shape: 'doodle',
    position: { x: center.x, y: center.y, z: opts.z ?? 0 },
    rotation: opts.rotation ?? { x: 0, y: 0, z: 0 },
    size: doodleSize(rel, edge),
    color: opts.color ?? primaryHex(),
    finish: opts.finish ?? 'gloss',
    points: rel,
    edge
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
