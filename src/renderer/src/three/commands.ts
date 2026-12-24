import { registerCommands, type Command } from '../engine/commands'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { exportModelWithDialog, importModelWithDialog, renderInBlender } from './ModelSection'
import { ensureScene, makePrimitive, naturalSize, objectName, visibleCenter } from './objects'
import { SceneLayer } from './scene-layer'
import { newId } from '../engine/geom'
import { activeScene, allScenes, sceneEdit, selectNode, selectedNodeId, selectedNodeIds, threeState } from './state'
import { deleteSelectedObject, duplicateSelectedObject, groupSelected, ungroupSelected } from './tool'
import { resetView, setView3d } from './ThreeOptions'
import { threeApi } from './api'
import { checkPrint } from './print'
import { openNodeEditor } from './NodeEditor'
import { newGraphObject } from './geo/api'
import { graphSteps, graphStepOf } from './geo/edit'
import { toggleSpace } from './space/open'
import { spaceState } from './space/state'
import { emptyGraph, LIBRARY } from './geo/library'
import { openGeoEditor } from './geo/open'

/** Ready-made graphs that make something of their own, rather than work on an object. */
const MAKERS = LIBRARY.filter((r) => !r.on)

/** The selected 3D object (not a group or light), if any. */
function selectedObject(): ObjectData | null {
  const id = selectedNodeId()
  return (id && activeScene()?.objects.find((o) => o.id === id)) || null
}
import { LIGHT_KINDS, PRIMITIVES, SHAPE_LABELS, type LightKind, type ObjectData, type PrimitiveShape } from './types'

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

/** Puts one of the ready-made graphs that make something of their own in the middle of the visible canvas. */
export async function insertReady(id: string): Promise<void> {
  editor.setTool('3d')
  const scene = ensureScene()
  const o = await newGraphObject(scene, { ready: id, size: Math.round(Math.min(editor.width, editor.height) * 0.6) }, visibleCenter(), {})
  threeState().set({ selectedId: o.id, picked: [], mode: 'select' })
  editor.invalidateOverlay()
}

/** Opens the selected object's geometry nodes, putting an empty graph on it first if it has none. */
export function editGeometry(): void {
  const scene = activeScene(), o = selectedObject()
  if (!scene || !o) return
  let step = graphSteps(o).at(-1)
  if (!step) {
    step = graphStepOf(o, emptyGraph())
    sceneEdit(scene, 'Add geometry nodes', () => scene.updateObject(o.id, { modifiers: [...(o.modifiers ?? []), step!] }))
  }
  openGeoEditor(o.id, step.id)
}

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
    { id: '3d.space', label: '3D space', group: '3D', shortcut: 'F3', checked: () => spaceState().open, run: toggleSpace },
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
    { id: '3d.import', label: 'Import 3D model…', group: '3D', run: () => void importModelWithDialog() },
    {
      id: '3d.export-glb',
      label: 'Export 3D model…',
      group: '3D',
      enabled: () => allScenes().some((s) => s.objects.length > 0),
      run: () => void exportModelWithDialog()
    },
    {
      id: '3d.blender-render',
      label: 'Render in Blender',
      group: '3D',
      enabled: () => !!activeScene()?.objects.length,
      run: () => void renderInBlender()
    },
    {
      id: '3d.node-editor',
      label: 'Edit material nodes',
      group: '3D',
      enabled: () => !!selectedObject(),
      run: () => {
        const scene = activeScene()
        const o = selectedObject()
        if (scene && o) openNodeEditor(scene, o)
      }
    },
    {
      id: '3d.geometry-nodes',
      label: 'Edit geometry nodes',
      group: '3D',
      enabled: () => !!selectedObject(),
      run: editGeometry
    },
    ...MAKERS.map((r) => ({
      id: `3d.make.${r.id}`,
      label: `Make: ${r.label.toLowerCase()}`,
      group: '3D',
      run: () => void insertReady(r.id).catch((err) => ui().toast((err as Error).message, 'error'))
    })),
    {
      id: '3d.card-from-layer',
      label: 'Stand this layer in 3D (card)',
      group: '3D',
      enabled: () => editor.activeLayer?.kind !== '3d' && editor.layers.indexOf(editor.activeLayer) > 0,
      run: () => {
        const layer = editor.activeLayer
        threeApi
          .addCard({ layer })
          .then(() => ui().toast(`${layer.name} stands in 3D now. Turn it with the 3D tool.`, 'info'))
          .catch((err) => ui().toast((err as Error).message, 'error'))
      }
    },
    {
      id: '3d.check-print',
      label: 'Check for 3D printing',
      group: '3D',
      enabled: () => allScenes().some((s) => s.objects.length > 0),
      run: () => {
        const scene = activeScene() ?? allScenes()[0]
        checkPrint(scene, {})
          .then((r) => {
            const objects = r.objects as { name: string; issues: string[] }[]
            const bad = objects.filter((o) => o.issues.length)
            ui().toast(
              bad.length ? `${bad[0].name}: ${bad[0].issues[0]}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}` : `Ready to print at 100 mm: ${(r.total as { grams_pla: number }).grams_pla} g of PLA.`,
              bad.length ? 'error' : 'info'
            )
          })
          .catch((err) => ui().toast((err as Error).message, 'error'))
      }
    }
  ]
  registerCommands(cmds)
}

/** Command ids for the 3D menu, in order; '-' is a separator. */
export const THREE_MENU: string[] = [
  '3d.space',
  '-',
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
  '3d.geometry-nodes',
  ...MAKERS.map((r) => `3d.make.${r.id}`),
  '-',
  '3d.node-editor',
  '-',
  '3d.make-2d',
  '3d.card-from-layer',
  '-',
  '3d.import',
  '3d.export-glb',
  '3d.check-print',
  '3d.blender-render'
]
