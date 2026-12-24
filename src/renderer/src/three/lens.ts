// Tools that work on a model press on it through a camera. On the canvas that
// is the scene's own; in the 3D space it is the free view. A lens stands in
// for the scene's camera while such a tool runs (SceneLayer.through), so the
// same edit, sculpt, weight, pose and paint code works in both places.

import type { PerspectiveCamera, Ray, Vector3 } from 'three'
import { editor } from '../engine/editor'
import type { SceneLayer } from './scene-layer'

/** A view of the scene other than its own camera's. Points on it are window pixels from its top left. */
export interface Lens {
  width: number
  height: number
  /** Drawn pixels to a window pixel. */
  dpr: number
  /** Changes with the view. */
  key: string
  ray(x: number, y: number): Ray
  /** Where a world point is, and how far in front of the viewer (negative: behind). */
  project(p: Vector3): { x: number; y: number; depth: number }
  /** What shows at a point: the object, and where on it. */
  hit(x: number, y: number): { id: string | null; at: Vector3 | null }
  /** World pixels a window pixel covers, as far away as a point is. */
  scale(at: Vector3): number
  /** The view's own directions in the world; `toward` is toward the viewer. */
  right: Vector3
  up: Vector3
  toward: Vector3
  camera(): PerspectiveCamera
}

/** A point a tool works with, on the picture its marks are drawn over. */
export const toScreen = (scene: SceneLayer, x: number, y: number): { x: number; y: number } => (scene.lens ? { x, y } : editor.docToScreen(x, y))

/** Screen pixels to one of those a tool works with. */
export const screenZoom = (scene: SceneLayer): number => (scene.lens ? 1 : editor.view.zoom)

/** The object's own pixels to one of the brush's, where the pointer is on it. */
export function brushScale(scene: SceneLayer, id: string, x: number, y: number): number {
  const l = scene.lens
  if (!l) return 1 / Math.max(0.05, scene.view.zoom ?? 1)
  const at = scene.surfaceHit(id, x, y) ?? scene.shownBox(id).getCenter(l.toward.clone())
  return l.scale(at) / Math.max(1e-6, scene.trueToWorld(id)?.getMaxScaleOnAxis() ?? 1)
}
