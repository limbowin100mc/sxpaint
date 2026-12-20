// Public entry point of the 3D module.

import { editor } from '../engine/editor'
import { sceneCodec } from '../engine/io'
import { autoKeySceneEdit, installThreeChannels } from './channels'
import { registerThreeCommands } from './commands'
import { loadManifold } from './manifold'
import { restoreScene } from './scene-layer'
import { onSceneEdit } from './state'
import { threeTool } from './tool'
import type { GroupData, ObjectData } from './types'

let registered = false

/** Registers the 3D tool, its commands and the .sxp scene codec. Call once at startup. */
export function registerThree(): void {
  if (registered) return
  registered = true
  editor.registerTool(threeTool)
  registerThreeCommands()
  // The geometry library behind booleans and arrays: start loading it now, so it's ready by the time a modifier needs it.
  void loadManifold().catch((err: unknown) => console.warn('[3d] geometry library failed to load', err))
  sceneCodec.restore = restoreScene
  installThreeChannels()
  onSceneEdit((scene, before, after) => {
    const a = JSON.parse(before) as { objects: ObjectData[]; groups?: GroupData[] }
    const b = JSON.parse(after) as { objects: ObjectData[]; groups?: GroupData[] }
    autoKeySceneEdit(scene, a.objects, b.objects, a.groups ?? [], b.groups ?? [])
  })
}

export { THREE_MENU, newSceneLayer, insertAtCenter } from './commands'
export { threeApi, type Object3DSpec } from './api'
export type { ModifierSpec } from './modeling'
export { ThreeOptions } from './ThreeOptions'
export { ThreePanel } from './ThreePanel'
export { ShapeIcon } from './ShapeIcon'
export { SceneLayer, restoreScene, isSceneLayer } from './scene-layer'
export { useThreeTool } from './state'
