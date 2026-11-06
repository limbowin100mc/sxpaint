import { useEffect, useRef, type ReactNode } from 'react'
import { Copy, Download, Layers2, Plus, Trash2 } from 'lucide-react'
import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { ui, useUi } from '../state/store'
import { IconButton, Select, Slider, Toggle, tooltip } from '../ui/kit'
import { PanelToggle, usePanelCollapsed } from '../ui/kit/PanelToggle'
import { exportGlbWithDialog } from './api'
import { PRESET_NAMES } from './lighting'
import { newSceneLayer } from './commands'
import type { SceneLayer } from './scene-layer'
import { ShapeIcon } from './ShapeIcon'
import { activeScene, commitSceneEdit, sceneEdit, selectedObjectId, useThreeTool } from './state'
import { deleteSelectedObject, duplicateSelectedObject } from './tool'
import { FINISHES, type Finish, type LightingState } from './types'
import './three.css'

/** Tooltip for buttons that already show their name as text. */
function hint(text: string): Omit<ReturnType<typeof tooltip>, 'aria-label'> {
  const { 'aria-label': _label, ...rest } = tooltip(text)
  return rest
}

/** Live lighting edits from sliders, collapsed into one undo step. */
function useLightingEdit(scene: SceneLayer | null): {
  change: (patch: Partial<LightingState>) => void
  commit: () => void
} {
  const before = useRef<{ scene: SceneLayer; snap: string } | null>(null)
  const timer = useRef<number | null>(null)
  const commit = (): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const b = before.current
    before.current = null
    if (b) commitSceneEdit(b.scene, 'Change 3D lighting', b.snap)
  }
  useEffect(() => commit, [scene])
  return {
    change: (patch) => {
      if (!scene) return
      if (before.current && before.current.scene !== scene) commit()
      if (!before.current) before.current = { scene, snap: scene.snapshot() }
      scene.setLighting(patch)
      useThreeTool.getState().bump()
      if (timer.current) clearTimeout(timer.current)
      timer.current = window.setTimeout(commit, 700)
    },
    commit
  }
}

export function ThreePanel(): ReactNode {
  useEditor('layers', 'history', 'tool')
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.selectedId)
  const primary = useUi((s) => s.primary)
  const scene = activeScene()
  const lighting = useLightingEdit(scene)
  const collapsed = usePanelCollapsed('3d')

  if (!scene) {
    return (
      <section className="panel three-panel" aria-label="3D">
        <div className="panel__header">
          <span className="panel__title">3D</span>
        </div>
        <p className="three-empty">The selected layer is 2D. Start a 3D layer to add shapes and doodles you can turn in space.</p>
        <div className="three-footer">
          <button type="button" className="btn" onClick={newSceneLayer}>
            <Plus size={15} />
            New 3D layer
          </button>
        </div>
      </section>
    )
  }

  const selectedId = selectedObjectId()
  const selected = selectedId ? scene.getObject(selectedId) : undefined
  const select = (id: string): void => {
    useThreeTool.getState().set({ selectedId: id })
    if (editor.tool?.id !== '3d') editor.setTool('3d')
    editor.invalidateOverlay()
  }
  const removeObject = (id: string): void => {
    const name = scene.getObject(id)?.name ?? '3D object'
    sceneEdit(scene, `Delete ${name.toLowerCase()}`, () => scene.removeObject(id))
    if (useThreeTool.getState().selectedId === id) useThreeTool.getState().set({ selectedId: null })
    editor.invalidateOverlay()
  }
  const setObjectColor = (hex: string): void => {
    if (!selected) return
    sceneEdit(scene, 'Change 3D color', () => scene.updateObject(selected.id, { color: hex }))
  }
  const setFinish = (finish: Finish): void => {
    if (!selected) return
    sceneEdit(scene, 'Change 3D finish', () => scene.updateObject(selected.id, { finish }))
  }
  const l = scene.lighting

  return (
    <section className="panel three-panel" aria-label="3D scene">
      <div className="panel__header">
        <PanelToggle id="3d" title="3D objects" />
        <IconButton
          label="Insert a shape"
          small
          onClick={() => {
            useThreeTool.getState().set({ mode: 'insert' })
            editor.setTool('3d')
          }}
        >
          <Plus size={15} />
        </IconButton>
      </div>
      {!collapsed && <div className="three-panel__scroll">
        {scene.objects.length === 0 ? (
          <p className="three-empty">This 3D layer is empty. Pick a shape in the options bar and drag on the canvas, or draw a doodle.</p>
        ) : (
          <div className="three-list" role="listbox" aria-label="3D objects">
            {[...scene.objects].reverse().map((o) => (
              <div
                key={o.id}
                className="three-row"
                role="option"
                aria-selected={o.id === selectedId}
                data-active={o.id === selectedId}
                onClick={() => select(o.id)}
              >
                <ShapeIcon shape={o.shape} size={16} />
                <span className="three-row__name">
                  <span className="three-row__dot" style={{ background: o.color }} />
                  <span>{o.name}</span>
                </span>
                <IconButton label={`Delete ${o.name}`} small onClick={() => removeObject(o.id)}>
                  <Trash2 size={14} />
                </IconButton>
              </div>
            ))}
          </div>
        )}

        {selected && (
          <div className="three-section">
            <span className="three-section__title">{selected.name}</span>
            <div className="three-color">
              <button
                type="button"
                className="three-color__swatch"
                style={{ background: selected.color }}
                onClick={() => {
                  const c = parseColor(selected.color)
                  if (c) ui().setPrimary(c)
                }}
                {...tooltip('Use this color as the primary color')}
              />
              <button type="button" className="btn" onClick={() => setObjectColor(toHex(primary))}>
                <span className="three-row__dot" style={{ background: toHex(primary) }} />
                Apply primary color
              </button>
            </div>
            <label className="field">
              <span className="field__label">Finish</span>
              <Select<Finish>
                label="Finish"
                value={selected.finish}
                onChange={setFinish}
                options={FINISHES.map((f) => ({ value: f.id, label: f.label }))}
              />
            </label>
            <div className="three-row-buttons">
              <button type="button" className="btn" onClick={duplicateSelectedObject}>
                <Copy size={14} />
                Duplicate
              </button>
              <button type="button" className="btn btn--danger" onClick={deleteSelectedObject}>
                <Trash2 size={14} />
                Delete
              </button>
            </div>
          </div>
        )}

        <div className="three-section">
          <span className="three-section__title">Lighting</span>
          <Select<string>
            label="Lighting preset"
            value={l.preset}
            onChange={(preset) => sceneEdit(scene, 'Change 3D lighting', () => scene.setLighting({ preset }))}
            options={PRESET_NAMES.map((n) => ({ value: n, label: n }))}
          />
          <Slider
            block
            label="Light direction"
            value={Math.round(l.direction)}
            min={0}
            max={359}
            unit="°"
            onChange={(direction) => lighting.change({ direction })}
            onCommit={lighting.commit}
          />
          <Slider
            block
            label="Brightness"
            value={l.intensity}
            min={0}
            max={2}
            step={0.01}
            scale={100}
            unit="%"
            onChange={(intensity) => lighting.change({ intensity })}
            onCommit={lighting.commit}
          />
          <Toggle
            label="Cast shadows on the canvas"
            checked={l.shadows}
            onChange={(shadows) => sceneEdit(scene, shadows ? 'Turn on 3D shadows' : 'Turn off 3D shadows', () => scene.setLighting({ shadows }))}
          />
        </div>
      </div>}
      {!collapsed && <div className="three-footer">
        <button type="button" className="btn" onClick={() => editor.rasterizeLayer()} {...hint('Turn this 3D layer into a flat 2D layer you can paint on')}>
          <Layers2 size={14} />
          Make 2D
        </button>
        <button type="button" className="btn" onClick={() => void exportGlbWithDialog()} {...hint('Save the objects as a .glb 3D model')}>
          <Download size={14} />
          Export 3D model
        </button>
      </div>}
    </section>
  )
}

