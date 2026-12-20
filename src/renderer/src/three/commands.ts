import { registerCommands, type Command } from '../engine/commands'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { exportGlbWithDialog } from './api'
import { ensureScene, makePrimitive, naturalSize, objectName, visibleCenter } from './objects'
import { SceneLayer } from './scene-layer'
import { newId } from '../engine/geom'
import { activeScene, allScenes, sceneEdit, selectNode, selectedNodeId, selectedNodeIds, threeState } from './state'
import { deleteSelectedObject, duplicateSelectedObject, groupSelected, ungroupSelected } from './tool'
import { resetView, setView3d } from './ThreeOptions'
import { LIGHT_KINDS, PRIMITIVES, SHAPE_LABELS, type LightKind, type PrimitiveShape } from './types'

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
  st.set({ selectedId: obj.id, picked: [], shape, mode: 'select' })
  editor.invalidateOverlay()
}

const hasSelection = (): boolean => !!selectedNodeId()

/** Adds a light above and in front of the canvas, at its upper left, aimed at its middle. */
export function addLight(kind: LightKind): void {
  editor.setTool('3d')
  const scene = ensureScene()
  const w = editor.width, h = editor.height
  const label = LIGHT_KINDS.find((k) => k.id === kind)!.label
  const id = newId('light')
  sceneEdit(scene, `Add ${label.toLowerCase()} light`, () =>
    scene.addLight({
      id,
      name: `${label} light ${scene.lights.filter((l) => l.kind === kind).length + 1}`,
      kind,
      position: { x: w * 0.22, y: h * 0.18, z: scene.distance * 0.6 },
      target: { x: w / 2, y: h / 2, z: 0 },
      color: '#ffffff',
      power: kind === 'sun' ? 1 : 1.5,
      radius: kind === 'sun' ? 2 : Math.round(Math.min(w, h) * 0.03),
      width: Math.round(Math.min(w, h) * 0.4),
      height: Math.round(Math.min(w, h) * 0.4),
      angle: 50,
      blend: 0.35,
      shadows: true
    })
  )
  selectNode(id)
  threeState().set({ mode: 'select' })
  editor.invalidateOverlay()
}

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
      id: '3d.group',
      label: 'Group 3D objects',
      group: '3D',
      enabled: () => selectedNodeIds().some((id) => activeScene()?.nodeKind(id) !== 'light'),
      run: groupSelected
    },
    { id: '3d.ungroup', label: 'Ungroup', group: '3D', enabled: () => !!activeScene()?.getGroup(selectedNodeId() ?? ''), run: ungroupSelected },
    ...LIGHT_KINDS.map<Command>((k) => ({ id: `3d.light.${k.id}`, label: `Add ${k.label.toLowerCase()} light`, group: '3D', run: () => addLight(k.id) })),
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
  '3d.group',
  '3d.ungroup',
  '-',
  ...LIGHT_KINDS.map((k) => `3d.light.${k.id}`),
  '-',
  '3d.make-2d',
  '3d.export-glb'
]
