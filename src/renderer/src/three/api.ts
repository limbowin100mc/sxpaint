// Programmatic 3D API used by the AI bridge (and anything else that wants to
// build scenes without the pointer). Every call is undoable; edits made while
// the editor is in AI mode are tagged as AI in history automatically.

import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { ensureScene, makeDoodle, makePrimitive, naturalSize, objectName } from './objects'
import { PRESET_NAMES, presetByName } from './lighting'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit, threeState } from './state'
import { DEFAULT_TILT, type Finish, type ObjectData, type PrimitiveShape, type Vec3 } from './types'

export interface Object3DSpec {
  shape: 'cube' | 'sphere' | 'cylinder' | 'cone' | 'torus' | 'capsule' | 'pyramid' | 'hemisphere' | 'tube' | 'gem' | 'doodle'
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
  finish?: 'matte' | 'gloss' | 'dull-metal' | 'polished-metal'
  /** Doodle outline in document coordinates; the doodle is centered on (x, y). */
  points?: { x: number; y: number }[]
  edge?: 'sharp' | 'soft'
}

const SHAPES = ['cube', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'pyramid', 'hemisphere', 'tube', 'gem', 'doodle']
const FINISHES: Finish[] = ['matte', 'gloss', 'dull-metal', 'polished-metal']
const DEG = Math.PI / 180

function colorHex(input: string | undefined): string | undefined {
  if (input === undefined) return undefined
  const c = parseColor(input)
  if (!c) throw new Error(`"${input}" is not a color. Use a hex value like #3366ff or a CSS color name.`)
  return toHex(c)
}

function finishOf(input: string | undefined): Finish | undefined {
  if (input === undefined) return undefined
  if (!FINISHES.includes(input as Finish)) throw new Error(`Finish must be one of: ${FINISHES.join(', ')}.`)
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

function toSpec(o: ObjectData, layerId: string): { id: string; layerId: string } & Object3DSpec {
  return {
    id: o.id,
    layerId,
    shape: o.shape,
    x: Math.round(o.position.x * 100) / 100,
    y: Math.round(o.position.y * 100) / 100,
    z: Math.round(o.position.z * 100) / 100,
    width: Math.round(o.size.w * 100) / 100,
    height: Math.round(o.size.h * 100) / 100,
    depth: Math.round(o.size.d * 100) / 100,
    rotation: fromRotation(o.rotation),
    color: o.color,
    finish: o.finish,
    ...(o.shape === 'doodle'
      ? { edge: o.edge, points: (o.points ?? []).map((p) => ({ x: Math.round((p.x + o.position.x) * 10) / 10, y: Math.round((p.y + o.position.y) * 10) / 10 })) }
      : {})
  }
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
  for (const child of group.children) ((child as { material?: { dispose(): void } }).material)?.dispose()
  if (!(result instanceof ArrayBuffer)) throw new Error('The 3D exporter returned an unexpected result.')
  return new Uint8Array(result)
}

export const threeApi = {
  addObject(spec: Object3DSpec): { id: string } {
    if (!SHAPES.includes(spec.shape)) throw new Error(`Shape must be one of: ${SHAPES.join(', ')}.`)
    if (!Number.isFinite(spec.x) || !Number.isFinite(spec.y)) throw new Error('x and y must be numbers (document pixels).')
    const color = colorHex(spec.color)
    const finish = finishOf(spec.finish) ?? 'gloss'
    let obj: ObjectData | null
    // Build and validate first, so a bad request never leaves an empty 3D layer behind.
    const existing = activeScene()
    if (spec.shape === 'doodle') {
      if (!spec.points || spec.points.length < 3) throw new Error('A doodle needs `points`: at least 3 outline points in document coordinates.')
      obj = makeDoodle(existing, spec.points, spec.edge === 'sharp' ? 'sharp' : 'soft', {
        color,
        finish,
        center: { x: spec.x, y: spec.y },
        z: spec.z,
        rotation: spec.rotation ? toRotation(spec.rotation, DEFAULT_TILT.doodle) : undefined
      })
      if (!obj) throw new Error('That doodle outline is too small or degenerate to extrude. Give a larger closed outline.')
      if (spec.width !== undefined || spec.height !== undefined || spec.depth !== undefined || spec.size !== undefined) {
        obj.size = sizeOf(spec, 'cube', obj.size)
      }
    } else {
      const shape = spec.shape as PrimitiveShape
      obj = makePrimitive(existing, shape, { x: spec.x, y: spec.y }, sizeOf(spec, shape), {
        color,
        finish,
        z: spec.z,
        rotation: toRotation(spec.rotation, DEFAULT_TILT[shape])
      })
    }
    const added = obj
    const scene = ensureScene()
    if (scene !== existing) added.name = objectName(scene, added.shape)
    sceneEdit(scene, `Add ${added.name.replace(/ \d+$/, '').toLowerCase()}`, () => scene.addObject(added))
    threeState().set({ selectedId: added.id })
    scene.render()
    return { id: added.id }
  },

  updateObject(id: string, patch: Partial<Object3DSpec>): void {
    const { scene, obj } = findObject(id)
    if (patch.shape && patch.shape !== obj.shape) throw new Error('An object\'s shape can\'t change. Remove it and add a new one.')
    const next: Partial<ObjectData> = {}
    if (patch.x !== undefined || patch.y !== undefined || patch.z !== undefined) {
      next.position = { x: patch.x ?? obj.position.x, y: patch.y ?? obj.position.y, z: patch.z ?? obj.position.z }
    }
    if (patch.size !== undefined || patch.width !== undefined || patch.height !== undefined || patch.depth !== undefined) {
      next.size = sizeOf(patch, obj.shape === 'doodle' ? 'cube' : obj.shape, obj.size)
    }
    if (patch.rotation) {
      const cur = fromRotation(obj.rotation)
      next.rotation = toRotation({ ...cur, ...patch.rotation }, obj.rotation)
    }
    if (patch.color !== undefined) next.color = colorHex(patch.color)
    if (patch.finish !== undefined) next.finish = finishOf(patch.finish)
    if (obj.shape === 'doodle' && (patch.points || patch.edge)) {
      const outline = patch.points ?? (obj.points ?? []).map((p) => ({ x: p.x + obj.position.x, y: p.y + obj.position.y }))
      const rebuilt = makeDoodle(scene, outline, patch.edge ?? obj.edge ?? 'soft', { center: next.position ?? obj.position })
      if (!rebuilt) throw new Error('That doodle outline is too small or degenerate to extrude.')
      next.points = rebuilt.points
      next.edge = rebuilt.edge
      if (!next.size) next.size = rebuilt.size
    }
    sceneEdit(scene, 'Edit 3D object', () => scene.updateObject(id, next))
    scene.render()
  },

  removeObject(id: string): void {
    const { scene, obj } = findObject(id)
    sceneEdit(scene, `Delete ${obj.name.toLowerCase()}`, () => scene.removeObject(id))
    if (threeState().selectedId === id) threeState().set({ selectedId: null })
    scene.render()
  },

  listObjects(): Array<{ id: string; layerId: string } & Object3DSpec> {
    return allScenes().flatMap((scene) => scene.objects.map((o) => toSpec(o, scene.layer.id)))
  },

  setLighting(preset: string, opts: { direction?: number; intensity?: number } = {}): void {
    const scene = sceneForLighting()
    const match = PRESET_NAMES.find((n) => n.toLowerCase() === preset.trim().toLowerCase())
    if (!match) throw new Error(`Lighting must be one of: ${PRESET_NAMES.join(', ')}.`)
    const patch = {
      preset: presetByName(match).name,
      ...(opts.direction !== undefined ? { direction: ((opts.direction % 360) + 360) % 360 } : {}),
      ...(opts.intensity !== undefined ? { intensity: Math.max(0, Math.min(2, opts.intensity)) } : {})
    }
    sceneEdit(scene, 'Change 3D lighting', () => scene.setLighting(patch))
    scene.render()
  },

  presets: PRESET_NAMES,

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
