// Public entry point of the 3D module.

import { editor } from '../engine/editor'
import { sceneCodec } from '../engine/io'
import { registerThreeCommands } from './commands'
import { restoreScene } from './scene-layer'
import { threeTool } from './tool'

let registered = false

/** Registers the 3D tool, its commands and the .sxp scene codec. Call once at startup. */
export function registerThree(): void {
  if (registered) return
  registered = true
  editor.registerTool(threeTool)
  registerThreeCommands()
  sceneCodec.restore = restoreScene
}

export { THREE_MENU, newSceneLayer, insertAtCenter } from './commands'
export { threeApi, type Object3DSpec } from './api'
export { ThreeOptions } from './ThreeOptions'
export { ThreePanel } from './ThreePanel'
export { ShapeIcon } from './ShapeIcon'
export { SceneLayer, restoreScene, isSceneLayer } from './scene-layer'
export { useThreeTool } from './state'
