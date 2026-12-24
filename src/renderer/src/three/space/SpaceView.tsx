// The 3D space's window: the picture, the view ball, and the buttons round it.

import { useEffect, useRef, type ReactNode } from 'react'
import {
  ArrowUpFromLine, Box as BoxIcon, Camera, ChevronDown, Circle, Footprints, Grid3x3, Hand, Lightbulb, Maximize, MousePointer2, Move, PanelRight, Rotate3d, Scaling, Sun, ZoomIn, Flashlight, RectangleHorizontal, Contrast, Hexagon, SquareSplitVertical, SquareSquare, Squircle
} from 'lucide-react'
import { useEditor } from '../../hooks/useEditor'
import { Popover, tooltip, usePopover } from '../../ui/kit'
import { ShapeIcon } from '../ShapeIcon'
import { importModelWithDialog } from '../ModelSection'
import { activeScene, threeState, useThreeTool } from '../state'
import { SCULPT_BRUSHES } from '../sculpt'
import { EditOptions, PaintBrushOptions, SculptOptions, WeightOptions } from '../ThreeOptions'
import { LIGHT_KINDS, PRIMITIVES, type LightKind } from '../types'
import type { SpaceLook } from './draw'
import { liveSpace, setLiveSpace, Space } from './engine'
import { modeNow } from './modes'
import { addShape, addSpaceLight, startScene } from './open'
import type { ShapeKind } from './shape-job'
import { ModeMenu } from './SpaceTabs'
import { followSelection, setSpaceMode } from './tabs'
import { useSpace, type SpaceTool } from './state'
import './space.css'

const LOOKS: { id: SpaceLook; label: string; icon: typeof Sun }[] = [
  { id: 'lines', label: 'Lines: the edges of every triangle', icon: Hexagon },
  { id: 'grey', label: 'Plain grey: only the shape', icon: Circle },
  { id: 'colour', label: 'Full colour', icon: Contrast },
  { id: 'light', label: 'Real light: ray traced', icon: Sun }
]

const TOOLS: { id: SpaceTool; label: string; key?: string; icon: typeof Sun }[] = [
  { id: 'select', label: 'Select', icon: MousePointer2 },
  { id: 'move', label: 'Move', key: 'G', icon: Move },
  { id: 'turn', label: 'Turn', key: 'R', icon: Rotate3d },
  { id: 'size', label: 'Size', key: 'S', icon: Scaling }
]

/** What changes a shape at once, following the pointer until the next click. */
const SHAPERS: { id: ShapeKind; label: string; key: string; icon: typeof Sun }[] = [
  { id: 'extrude', label: 'Extrude: pull the picked faces out', key: 'E', icon: ArrowUpFromLine },
  { id: 'inset', label: 'Inset: a smaller face inside the picked ones', key: 'I', icon: SquareSquare },
  { id: 'bevel', label: 'Bevel: round the picked edges', key: 'Ctrl+B', icon: Squircle },
  { id: 'loop', label: 'Loop cut: a new ring of edges', key: 'Ctrl+R', icon: SquareSplitVertical }
]

const LIGHTS: Record<LightKind, typeof Sun> = { point: Lightbulb, spot: Flashlight, area: RectangleHorizontal, sun: Sun }

function AddMenu(): ReactNode {
  const pop = usePopover()
  return (
    <>
      <button ref={pop.anchor} type="button" className="space__add" data-act="add" aria-haspopup="dialog" aria-expanded={pop.open} onClick={pop.toggle} {...tooltip('Add something', 'Shift+A')}>
        Add
        <ChevronDown size={13} />
      </button>
      {pop.open && (
        <Popover anchor={pop.anchor} onClose={pop.close}>
          <div className="picker-grid shape-grid" role="group" aria-label="Shapes">
            {PRIMITIVES.map((p) => (
              <button key={p.id} type="button" className="picker-grid__item" onClick={() => { addShape(p.id); pop.close() }}>
                <ShapeIcon shape={p.id} size={24} />
                {p.label}
              </button>
            ))}
            {LIGHT_KINDS.map((l) => {
              const Icon = LIGHTS[l.id]
              return (
                <button key={l.id} type="button" className="picker-grid__item" onClick={() => { addSpaceLight(l.id, l.label); pop.close() }}>
                  <Icon size={22} strokeWidth={1.6} />
                  {l.label} light
                </button>
              )
            })}
            <button type="button" className="picker-grid__item" onClick={() => { pop.close(); void importModelWithDialog() }}>
              <BoxIcon size={22} strokeWidth={1.6} />
              From a file
            </button>
          </div>
        </Popover>
      )}
    </>
  )
}

/** A button that works the view while it is dragged. */
function DragButton({ label, icon: Icon, onDrag }: { label: string; icon: typeof Sun; onDrag: (dx: number, dy: number) => void }): ReactNode {
  return (
    <button
      type="button"
      className="space__round"
      {...tooltip(label)}
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e) => { if (e.buttons & 1) onDrag(e.movementX, e.movementY) }}
    >
      <Icon size={16} />
    </button>
  )
}

export function SpaceView(): ReactNode {
  useEditor('layers', 'doc')
  const st = useSpace()
  const scene = activeScene()
  const root = useRef<HTMLDivElement>(null), base = useRef<HTMLCanvasElement>(null), marks = useRef<HTMLCanvasElement>(null), ball = useRef<HTMLCanvasElement>(null)
  const selected = useThreeTool((s) => s.selectedId), picked = useThreeTool((s) => s.picked), version = useThreeTool((s) => s.version)
  const threeMode = useThreeTool((s) => s.mode), editPick = useThreeTool((s) => s.editPick), brush = useThreeTool((s) => s.sculpt.brush), mode = modeNow()
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null)

  useEffect(() => {
    const space = new Space(base.current!, marks.current!, ball.current!)
    setLiveSpace(space)
    space.setScene(activeScene())
    const fit = (): void => {
      const b = root.current!.getBoundingClientRect()
      space.resize(b.width, b.height, window.devicePixelRatio || 1)
    }
    const ro = new ResizeObserver(fit)
    ro.observe(root.current!)
    fit()
    return () => {
      ro.disconnect()
      setLiveSpace(null)
      space.dispose()
    }
  }, [])
  useEffect(() => liveSpace()?.setScene(scene), [scene])
  useEffect(() => liveSpace()?.ask('marks'), [selected, picked, version, st.tool, threeMode, editPick, st.waiting])
  useEffect(() => {
    followSelection()
    // A mode goes with the object: another one picked in the list takes over, and without one it waits.
    const m = modeNow()
    if (m !== 'select' && m !== 'pose' && !(selected && scene?.getObject(selected))) setSpaceMode(m)
  }, [selected, version, scene])
  useEffect(() => liveSpace()?.ask('view'), [st.grid])

  const at = (e: React.PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const b = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - b.left, y: e.clientY - b.top }
  }
  return (
    <main className="space" ref={root} aria-label="3D space">
      <canvas ref={base} className="space__canvas" />
      <canvas ref={marks} className="space__canvas space__marks" />
      <div className="space__top">
        <ModeMenu />
        {mode === 'select' && !st.waiting && <AddMenu />}
        {mode !== 'select' && <div className="space__opts">{mode === 'edit' ? <EditOptions /> : mode === 'sculpt' ? <SculptOptions brushes={false} /> : mode === 'weights' ? <WeightOptions /> : mode === 'paint' ? <PaintBrushOptions /> : <span className="space__say">Drag a bone to turn it, Shift to move it</span>}</div>}
        {st.status && <span className="space__status num">{st.status}</span>}
        <span className="space__gap" />
        {st.light && <span className="space__status num">{st.light}</span>}
        <button type="button" className="space__flat" aria-pressed={st.grid} onClick={() => st.set({ grid: !st.grid })} {...tooltip('Floor grid')}>
          <Grid3x3 size={16} />
        </button>
        <div className="space__looks" role="group" aria-label="Look">
          {LOOKS.map((l) => (
            <button key={l.id} type="button" className="space__flat" data-look={l.id} aria-pressed={st.look === l.id} onClick={() => liveSpace()?.setLook(l.id)} {...tooltip(l.label, 'Z')}>
              <l.icon size={16} fill={l.id === 'grey' ? 'currentColor' : 'none'} />
            </button>
          ))}
        </div>
        <button type="button" className="space__flat" aria-pressed={st.side} onClick={() => st.set({ side: !st.side })} {...tooltip('Object list and settings', 'N')}>
          <PanelRight size={16} />
        </button>
      </div>
      {(mode === 'select' || mode === 'edit') && (
        <div className="space__tools" role="group" aria-label="Tools">
          {TOOLS.map((t) => (
            <button key={t.id} type="button" className="space__tool" data-tool={t.id} aria-pressed={st.tool === t.id} onClick={() => st.set({ tool: t.id })} {...tooltip(t.label, t.key, 'right')}>
              <t.icon size={18} strokeWidth={1.75} />
            </button>
          ))}
          {mode === 'edit' && SHAPERS.map((t) => (
            <button key={t.id} type="button" className="space__tool space__tool--now" data-shape={t.id} onClick={() => liveSpace()?.startJob(t.id, null, false, true)} {...tooltip(t.label, t.key, 'right')}>
              <t.icon size={18} strokeWidth={1.75} />
            </button>
          ))}
        </div>
      )}
      {mode === 'sculpt' && (
        <div className="space__tools space__brushes" role="group" aria-label="Brushes">
          {SCULPT_BRUSHES.map((b) => (
            <button key={b.id} type="button" className="space__tool" data-brush={b.id} aria-pressed={brush === b.id} onClick={() => threeState().set({ sculpt: { ...threeState().sculpt, brush: b.id } })}>
              {b.label}
            </button>
          ))}
        </div>
      )}
      <div className="space__corner">
        <canvas
          ref={ball}
          className="space__ball"
          aria-label="View direction. Drag to turn, click an end to look along it."
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            drag.current = { ...at(e), moved: false }
          }}
          onPointerMove={(e) => {
            const s = liveSpace(), d = drag.current, p = at(e)
            if (!s) return
            if (!d) return s.setBallHover(s.ballAt(p.x, p.y))
            if (!d.moved && Math.hypot(p.x - d.x, p.y - d.y) < 4) return
            s.turnBy(p.x - d.x, p.y - d.y)
            drag.current = { ...p, moved: true }
          }}
          onPointerUp={(e) => {
            const s = liveSpace(), d = drag.current, p = at(e)
            drag.current = null
            const v = d && !d.moved ? s?.ballAt(p.x, p.y) : null
            if (v) s!.look(v)
          }}
          onPointerLeave={() => liveSpace()?.setBallHover(null)}
        />
        <DragButton label="Zoom: drag up or down" icon={ZoomIn} onDrag={(_, dy) => liveSpace()?.zoomBy(Math.exp(-dy * 0.01))} />
        <DragButton label="Slide: drag" icon={Hand} onDrag={(dx, dy) => liveSpace()?.slideBy(dx, dy)} />
        <button type="button" className="space__round" data-act="show" onClick={() => liveSpace()?.show(false)} {...tooltip('Go to what is selected', 'F', 'bottom')}>
          <Maximize size={15} />
        </button>
        <button type="button" className="space__round" data-act="camera" aria-pressed={st.camera} onClick={() => liveSpace()?.toggleCamera()} {...tooltip('Look through the camera', 'Num 0')}>
          <Camera size={16} />
        </button>
        <button type="button" className="space__round" data-act="flat" aria-pressed={st.ortho} onClick={() => liveSpace()?.toggleOrtho()} {...tooltip('Without perspective', 'Num 5')}>
          <Grid3x3 size={15} />
        </button>
        <button type="button" className="space__round" data-act="walk" aria-pressed={st.walking} onClick={() => liveSpace()?.startWalking()} {...tooltip('Walk through', 'Shift+F')}>
          <Footprints size={15} />
        </button>
      </div>
      {!st.camera && scene && (
        <button type="button" className="btn space__here" onClick={() => liveSpace()?.cameraHere()} {...tooltip('The canvas then shows the scene from here', 'Ctrl+Alt+Num 0', 'top')}>
          <Camera size={14} />
          Put the camera here
        </button>
      )}
      {!scene && (
        <div className="space__empty">
          <p>This layer is 2D.</p>
          <button type="button" className="btn btn--primary" onClick={startScene}>Start a 3D scene</button>
        </div>
      )}
    </main>
  )
}
