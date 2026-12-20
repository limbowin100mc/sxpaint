import type { ReactNode } from 'react'
import { ChevronDown, MousePointer2, Orbit, PenTool, RotateCcw, Shapes } from 'lucide-react'
import { IconButton, Popover, Segmented, Select, usePopover } from '../ui/kit'
import { useUi } from '../state/store'
import { editor } from '../engine/editor'
import { ShapeIcon } from './ShapeIcon'
import { activeScene, useThreeTool, type ThreeMode } from './state'
import { FINISHES, PRIMITIVES, SHAPE_LABELS, type DoodleEdge, type Finish } from './types'
import './three.css'

export function setView3d(on: boolean): void {
  useUi.getState().set({ view3d: on })
  editor.updateCursor()
  editor.invalidateOverlay()
}

export function resetView(): void {
  activeScene()?.resetView()
  editor.invalidateOverlay()
}

function ShapePicker(): ReactNode {
  const shape = useThreeTool((s) => s.shape)
  const set = useThreeTool((s) => s.set)
  const pop = usePopover()
  return (
    <>
      <button
        ref={pop.anchor}
        type="button"
        className="brush-chip"
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        onClick={pop.toggle}
      >
        <ShapeIcon shape={shape} size={20} />
        <span>{SHAPE_LABELS[shape]}</span>
        <ChevronDown size={14} />
      </button>
      {pop.open && (
        <Popover anchor={pop.anchor} onClose={pop.close}>
          <div className="picker-grid shape-grid" role="group" aria-label="3D shapes">
            {PRIMITIVES.map((p) => (
              <button
                key={p.id}
                type="button"
                className="picker-grid__item"
                aria-pressed={p.id === shape}
                onClick={() => {
                  set({ shape: p.id, mode: 'insert' })
                  pop.close()
                }}
              >
                <ShapeIcon shape={p.id} size={26} />
                {p.label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

const HINTS: Record<ThreeMode, string> = {
  select: 'Click an object to select it. The side handles spin, turn, tilt and push it back.',
  insert: 'Drag to place the shape. Shift keeps its proportions; a click places it at a standard size.',
  doodle: 'Draw an outline. It turns into a 3D shape when you let go.'
}

export function ThreeOptions(): ReactNode {
  const mode = useThreeTool((s) => s.mode)
  const edge = useThreeTool((s) => s.edge)
  const finish = useThreeTool((s) => s.finish)
  const set = useThreeTool((s) => s.set)
  const view3d = useUi((s) => s.view3d)

  return (
    <>
      <div className="options__group">
        <Segmented<ThreeMode>
          ariaLabel="3D mode"
          value={mode}
          onChange={(m) => set({ mode: m })}
          options={[
            { value: 'select', label: 'Select', icon: <MousePointer2 size={15} /> },
            { value: 'insert', label: 'Insert', icon: <Shapes size={15} /> },
            { value: 'doodle', label: 'Doodle', icon: <PenTool size={15} /> }
          ]}
        />
      </div>
      {mode === 'insert' && (
        <div className="options__group">
          <ShapePicker />
        </div>
      )}
      {mode === 'doodle' && (
        <div className="options__group">
          <Segmented<DoodleEdge>
            ariaLabel="Doodle edge"
            value={edge}
            onChange={(v) => set({ edge: v })}
            options={[
              { value: 'soft', label: 'Soft edge' },
              { value: 'sharp', label: 'Sharp edge' }
            ]}
          />
        </div>
      )}
      {mode !== 'select' && (
        <div className="options__group">
          <span className="field__label">Finish</span>
          <Select<Finish>
            label="Finish for new objects"
            small
            value={finish}
            onChange={(v) => set({ finish: v })}
            options={FINISHES.map((f) => ({ value: f.id, label: f.label }))}
          />
        </div>
      )}
      <div className="options__divider" />
      <div className="options__group">
        <button
          type="button"
          className="three-toggle"
          aria-pressed={view3d}
          onClick={() => setView3d(!view3d)}
        >
          <Orbit size={15} />
          3D view
        </button>
        <IconButton label="Reset 3D view" onClick={resetView}>
          <RotateCcw size={15} />
        </IconButton>
      </div>
      <span className="options__hint">
        {view3d ? 'Drag to look around the scene. Turn off 3D view to edit objects.' : HINTS[mode]}
      </span>
    </>
  )
}
