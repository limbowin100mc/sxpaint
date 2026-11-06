import { registerCommands, type Command } from '../engine/commands'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { exportGlbWithDialog } from './api'
import { ensureScene, makePrimitive, naturalSize, objectName, visibleCenter } from './objects'
import { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit, selectedObjectId, threeState } from './state'
import { deleteSelectedObject, duplicateSelectedObject } from './tool'
import { resetView, setView3d } from './ThreeOptions'
import { PRIMITIVES, SHAPE_LABELS, type PrimitiveShape } from './types'

export function newSceneLayer(): void {
  editor.addLayer({ kind: '3d', scene: (l) => new SceneLayer(l) })
  editor.setTool('3d')
}

/** Inserts a standard-size shape in the middle of the visible canvas. */
export function insertAtCenter(shape: PrimitiveShape): void {
  const st = threeState()
  editor.setTool('3d')
  const existing = activeScene()
  const obj = makePrimitive(existing, shape, visibleCenter(), naturalSize(shape), { finish: st.finish })
  const scene = ensureScene()
  if (scene !== existing) obj.name = objectName(scene, shape)
  sceneEdit(scene, `Add ${SHAPE_LABELS[shape].toLowerCase()}`, () => scene.addObject(obj))
  st.set({ selectedId: obj.id, shape, mode: 'select' })
  editor.invalidateOverlay()
}

const hasSelection = (): boolean => !!selectedObjectId()

export function registerThreeCommands(): void {
  const cmds: Command[] = [
    { id: '3d.new-layer', label: 'New 3D layer', group: '3D', run: newSceneLayer },
    ...PRIMITIVES.map<Command>((p) => ({
      id: `3d.insert.${p.id}`,
      label: `Insert ${p.label.toLowerCase()}`,
      group: '3D',
      run: () => insertAtCenter(p.id)
    })),
    {
      id: '3d.doodle',
      label: 'Draw a 3D doodle',
      group: '3D',
      run: () => {
        threeState().set({ mode: 'doodle' })
        if (ui().view3d) setView3d(false)
        editor.setTool('3d')
      }
    },
    {
      id: '3d.view',
      label: '3D view',
      group: '3D',
      checked: () => ui().view3d,
      run: () => {
        setView3d(!ui().view3d)
        if (ui().view3d) editor.setTool('3d')
      }
    },
    { id: '3d.reset-view', label: 'Reset 3D view', group: '3D', enabled: () => !!activeScene(), run: resetView },
    { id: '3d.delete-object', label: 'Delete 3D object', group: '3D', enabled: hasSelection, run: deleteSelectedObject },
    { id: '3d.duplicate-object', label: 'Duplicate 3D object', group: '3D', enabled: hasSelection, run: duplicateSelectedObject },
    {
      id: '3d.make-2d',
      label: 'Make 2D',
      group: '3D',
      enabled: () => !!activeScene(),
      run: () => editor.rasterizeLayer()
    },
    {
      id: '3d.export-glb',
      label: 'Export 3D model…',
      group: '3D',
      enabled: () => allScenes().some((s) => s.objects.length > 0),
      run: exportGlbWithDialog
    }
  ]
  registerCommands(cmds)
}

/** Command ids for the 3D menu, in order; '-' is a separator. */
export const THREE_MENU: string[] = [
  '3d.new-layer',
  '-',
  ...PRIMITIVES.map((p) => `3d.insert.${p.id}`),
  '-',
  '3d.doodle',
  '-',
  '3d.view',
  '3d.reset-view',
  '-',
  '3d.duplicate-object',
  '3d.delete-object',
  '-',
  '3d.make-2d',
  '3d.export-glb'
]
