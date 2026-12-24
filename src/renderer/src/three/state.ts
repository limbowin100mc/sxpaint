import type { SculptAxis, SculptBrush } from './sculpt'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { editor } from '../engine/editor'
import { isSceneLayer, SceneLayer } from './scene-layer'
import type { DoodleEdge, Finish, PrimitiveShape } from './types'

export type EditPick = 'faces' | 'edges' | 'verts'
export type ThreeMode = 'select' | 'insert' | 'doodle' | 'paint' | 'edit' | 'sculpt' | 'pose' | 'weights'

export interface SculptToolSettings {
  brush: SculptBrush
  radius: number
  strength: number
  invert: boolean
  symmetry: SculptAxis | 'none'
  /** Dynamic topology edge length in pixels; 0 is off. */
  detail: number
}

export interface ThreeToolState {
  mode: ThreeMode
  shape: PrimitiveShape
  edge: DoodleEdge
  finish: Finish
  /** Selected object, group or light on the active 3D layer. */
  selectedId: string | null
  /** More nodes selected alongside it (Shift-click), for grouping. */
  picked: string[]
  /** Paint mode: the paint layer strokes go on (null: the top stroke layer, or a new one). */
  paintLayer: string | null
  /** Paint mode: strokes take paint away. */
  paintErase: boolean
  /** Edit mode: what a click picks. An edge is picked by both its ends. */
  editPick: EditPick
  /** Edit mode: proportional editing radius in pixels; 0 is off. */
  editFalloff: number
  /** Edit mode: how far Extrude, Inset and Push go, in pixels (the panel's Amount, and the E and I keys). */
  editAmount: number
  /** Sculpt mode: strokes go into this shape key (by name) instead of the model. */
  sculptKey: string | null
  /** Pose mode: the bone picked (its id). */
  poseBone: string | null
  sculpt: SculptToolSettings
  /** The surface check drawn over the view (three/body-tools.ts). */
  inspect: 'zebra' | 'curvature' | 'bumps' | null
  /** Bumped when scene contents change, so panels re-render. */
  version: number
  set(patch: Partial<Omit<ThreeToolState, 'set' | 'bump'>>): void
  bump(): void
}

export const useThreeTool = create<ThreeToolState>()(
  persist(
    (set) => ({
      mode: 'insert',
      shape: 'cube',
      edge: 'soft',
      finish: 'gloss',
      selectedId: null,
      picked: [],
      paintLayer: null,
      paintErase: false,
      editPick: 'faces',
      editFalloff: 0,
      editAmount: 20,
      sculptKey: null,
      poseBone: null,
      inspect: null,
      sculpt: { brush: 'draw', radius: 40, strength: 0.5, invert: false, symmetry: 'x', detail: 0 },
      version: 0,
      set: (patch) => set(patch),
      bump: () => set((s) => ({ version: s.version + 1 }))
    }),
    {
      name: 'sxpaint-3d',
      version: 1,
      partialize: (s) => ({ mode: s.mode, shape: s.shape, edge: s.edge, finish: s.finish, editPick: s.editPick, editAmount: s.editAmount, sculpt: s.sculpt })
    }
  )
)

export const threeState = (): ThreeToolState => useThreeTool.getState()

/** The active layer's scene, if the active layer is a 3D layer. */
export function activeScene(): SceneLayer | null {
  const layer = editor.layers.length ? editor.activeLayer : null
  return layer && layer.kind === '3d' && isSceneLayer(layer.scene) ? layer.scene : null
}

/** Every 3D layer's scene, top-most first. */
export function allScenes(): SceneLayer[] {
  const out: SceneLayer[] = []
  for (let i = editor.layers.length - 1; i >= 0; i--) {
    const s = editor.layers[i].scene
    if (editor.layers[i].kind === '3d' && isSceneLayer(s)) out.push(s)
  }
  return out
}

/** The selected object id, if an object (not a group or light) is selected and still exists on the active scene. */
export function selectedObjectId(): string | null {
  const id = threeState().selectedId
  const scene = activeScene()
  return id && scene?.hasObject(id) ? id : null
}

/** The selected object, group or light, if it still exists on the active scene. */
export function selectedNodeId(): string | null {
  const id = threeState().selectedId
  const scene = activeScene()
  return id && scene?.hasNode(id) ? id : null
}

/** Everything selected: the main selection first, then Shift-clicked extras. */
export function selectedNodeIds(): string[] {
  const scene = activeScene()
  const st = threeState()
  if (!scene || !st.selectedId) return []
  return [...new Set([st.selectedId, ...st.picked])].filter((id) => scene.hasNode(id))
}

/** Selects one node, dropping any extras. */
export function selectNode(id: string | null): void {
  threeState().set({ selectedId: id, picked: [] })
}

/** Called after every recorded scene change (Motion auto-keys 3D edits through it). */
let sceneEditHook: ((scene: SceneLayer, before: string, after: string) => void) | null = null

export function onSceneEdit(fn: (scene: SceneLayer, before: string, after: string) => void): void {
  sceneEditHook = fn
}

/** Records one undoable scene change. */
export function sceneEdit(scene: SceneLayer, label: string, mutate: () => void): void {
  const before = scene.snapshot()
  mutate()
  commitSceneEdit(scene, label, before)
}

/** Pushes an undo entry if the scene changed since `before` was taken. */
export function commitSceneEdit(scene: SceneLayer, label: string, before: string): boolean {
  const after = scene.snapshot()
  threeState().bump()
  if (after === before) return false
  const apply = (snap: string): void => {
    scene.load(snap)
    const sel = threeState().selectedId
    if (sel && !scene.hasNode(sel)) threeState().set({ selectedId: null, picked: [] })
    threeState().bump()
    editor.invalidateOverlay()
  }
  editor.pushHistory({
    label,
    bytes: (before.length + after.length) * 2,
    undo: () => apply(before),
    redo: () => apply(after)
  })
  sceneEditHook?.(scene, before, after)
  return true
}
