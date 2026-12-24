import type { ReactNode } from 'react'
import { Brush, ChevronDown, Eraser, Grid3x3, Hand, MousePointer2, Orbit, PenTool, RotateCcw, Shapes, Bone, Droplet } from 'lucide-react'
import { IconButton, Popover, Segmented, Select, Slider, usePopover } from '../ui/kit'
import { BRUSH_TYPES } from '../engine/brushes'
import type { BrushType } from '../state/store'
import { useUi } from '../state/store'
import { editor } from '../engine/editor'
import { ShapeIcon } from './ShapeIcon'
import { activeScene, useThreeTool, type SculptToolSettings, type EditPick, type ThreeMode } from './state'
import { SCULPT_BRUSHES, type SculptBrush } from './sculpt'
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
  doodle: 'Draw an outline. It turns into a 3D shape when you let go.',
  paint: 'Paint on a 3D object with the brush. Strokes land on the surface when you let go; right-click erases.',
  edit: 'Click faces or points; Shift adds, Alt picks a loop. Drag to move them, or G move, R rotate, S scale (then X Y Z, a number, Enter). A all, E extrude, I inset, Ctrl+B bevel, Ctrl+R loop cut where you point, M merge, F fill, X delete, 1 points, 2 edges, 3 faces.',
  sculpt: 'Drag across an object to sculpt. Right-click or Alt inverts, Shift smooths. [ ] size, Shift+[ ] strength; X draw, C clay, I inflate, G grab, S smooth, P pinch, K snake hook, M mask.',
  pose: 'Click a bone to pick it; drag to turn it about its joint (Ctrl snaps to 15°). Shift-drag moves it; IK controls (rings) move when dragged. With the timeline open, poses key like any other edit.',
  weights: 'Paint how much the picked bone moves the model: red all of it, blue none. Right-click or Alt takes away, Shift smooths, Ctrl-click picks a bone. [ ] size, Shift+[ ] strength.'
}

/** Sculpt brush settings. */
export function SculptOptions({ brushes = true }: { brushes?: boolean } = {}): ReactNode {
  const t = useThreeTool((s) => s.sculpt)
  const set = useThreeTool((s) => s.set)
  const put = (patch: Partial<SculptToolSettings>): void => set({ sculpt: { ...t, ...patch } })
  return (
    <div className="options__group">
      {brushes && <Select<SculptBrush> label="Brush" small value={t.brush} onChange={(brush) => put({ brush })} options={SCULPT_BRUSHES.map((b) => ({ value: b.id, label: b.label }))} />}
      <Slider label="Radius" value={t.radius} min={2} max={400} curve unit=" px" onChange={(radius) => put({ radius })} />
      <Slider label="Strength" value={t.strength} min={0.02} max={1} step={0.01} scale={100} unit="%" onChange={(strength) => put({ strength })} />
      <button type="button" className="three-toggle" aria-pressed={t.invert} onClick={() => put({ invert: !t.invert })}>
        Invert
      </button>
      <button type="button" className="three-toggle" aria-pressed={t.symmetry !== 'none'} title="Mirror strokes across the object's x axis" onClick={() => put({ symmetry: t.symmetry === 'none' ? 'x' : 'none' })}>
        Mirror X
      </button>
      <button type="button" className="three-toggle" aria-pressed={t.detail > 0} title="Dynamic topology: add detail under the brush" onClick={() => put({ detail: t.detail > 0 ? 0 : 6 })}>
        Dyntopo
      </button>
      {t.detail > 0 && <Slider label="Detail" value={t.detail} min={1} max={40} step={0.5} unit=" px" onChange={(detail) => put({ detail })} />}
    </div>
  )
}

/** Weight brush settings: the sculpt brush's size and strength, and the bone painted. */
export function WeightOptions(): ReactNode {
  const t = useThreeTool((s) => s.sculpt)
  const set = useThreeTool((s) => s.set)
  const bone = useThreeTool((s) => s.poseBone)
  const selected = useThreeTool((s) => s.selectedId)
  useThreeTool((s) => s.version)
  const scene = activeScene()
  const skin = selected ? scene?.getObject(selected)?.skin : undefined
  const bones = (skin && scene?.getGroup(skin.rig)?.bones?.filter((b) => b.deform !== false)) || []
  const put = (patch: Partial<SculptToolSettings>): void => set({ sculpt: { ...t, ...patch } })
  return (
    <div className="options__group">
      <Select
        label="Bone to paint"
        small
        value={bones.some((b) => b.id === bone) ? bone! : ''}
        options={[{ value: '', label: bones.length ? 'Bone…' : 'Pick a bound object' }, ...bones.map((b) => ({ value: b.id, label: b.name }))]}
        onChange={(v) => {
          set({ poseBone: v || null })
          editor.invalidateOverlay()
        }}
      />
      <Slider label="Radius" value={t.radius} min={2} max={400} curve unit=" px" onChange={(radius) => put({ radius })} />
      <Slider label="Strength" value={t.strength} min={0.02} max={1} step={0.01} scale={100} unit="%" onChange={(strength) => put({ strength })} />
      <button type="button" className="three-toggle" aria-pressed={t.invert} onClick={() => put({ invert: !t.invert })}>
        Take away
      </button>
    </div>
  )
}

/** Edit mode picking. */
export function EditOptions(): ReactNode {
  const pick = useThreeTool((s) => s.editPick)
  const falloff = useThreeTool((s) => s.editFalloff)
  const set = useThreeTool((s) => s.set)
  return (
    <div className="options__group">
      <Segmented<EditPick>
        ariaLabel="Pick"
        value={pick}
        onChange={(v) => set({ editPick: v })}
        options={[
          { value: 'verts', label: 'Points' },
          { value: 'edges', label: 'Edges' },
          { value: 'faces', label: 'Faces' }
        ]}
      />
      <Slider label="Falloff" value={falloff} min={0} max={400} curve unit=" px" onChange={(editFalloff) => set({ editFalloff })} />
    </div>
  )
}

/** The brush 3D painting uses: the same one the Brush tool paints with. */
export function PaintBrushOptions(): ReactNode {
  const brush = useUi((s) => s.options.brush)
  const setOption = useUi((s) => s.setOption)
  const erase = useThreeTool((s) => s.paintErase)
  const set = useThreeTool((s) => s.set)
  return (
    <div className="options__group">
      <Select<BrushType>
        label="Brush"
        small
        value={brush.type}
        onChange={(type) => setOption('brush', { type })}
        options={BRUSH_TYPES.map((b) => ({ value: b.id, label: b.label }))}
      />
      <Slider label="Size" value={brush.size} min={1} max={400} curve unit=" px" onChange={(size) => setOption('brush', { size })} />
      <Slider label="Opacity" value={brush.opacity} min={0.05} max={1} step={0.01} scale={100} unit="%" onChange={(opacity) => setOption('brush', { opacity })} />
      <button type="button" className="three-toggle" aria-pressed={erase} onClick={() => set({ paintErase: !erase })}>
        <Eraser size={15} />
        Erase
      </button>
    </div>
  )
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
            { value: 'doodle', label: 'Doodle', icon: <PenTool size={15} /> },
            { value: 'paint', label: 'Paint', icon: <Brush size={15} /> },
            { value: 'edit', label: 'Edit', icon: <Grid3x3 size={15} /> },
            { value: 'sculpt', label: 'Sculpt', icon: <Hand size={15} /> },
            { value: 'pose', label: 'Pose', icon: <Bone size={15} /> },
            { value: 'weights', label: 'Weights', icon: <Droplet size={15} /> }
          ]}
        />
      </div>
      {mode === 'paint' && <PaintBrushOptions />}
      {mode === 'edit' && <EditOptions />}
      {mode === 'sculpt' && <SculptOptions />}
      {mode === 'weights' && <WeightOptions />}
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
      {(mode === 'insert' || mode === 'doodle') && (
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
