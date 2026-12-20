import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import {
  AlignCenter, AlignLeft, AlignRight, Bold, Check, ChevronDown, Crop, Italic, Lasso, Maximize, Minimize2, RotateCcw,
  SquareDashed, Strikethrough, Trash2, Underline, WandSparkles, FlipHorizontal2, ScanLine, Plus
} from 'lucide-react'
import { BRUSH_TYPES, brushPreview } from '../engine/brushes'
import { editor } from '../engine/editor'
import { useFonts } from '../engine/fonts'
import { SHAPES, shapeGeometry, curveGeometry } from '../engine/shapes'
import { cropTool } from '../engine/tools'
import { useEditor } from '../hooks/useEditor'
import { ui, useUi, type BrushType, type OutlineStyle, type ShapeKind } from '../state/store'
import { ThreeOptions } from '../three/ThreeOptions'
import { IconButton, Popover, Segmented, Select, Slider, Toggle, usePopover, tooltip } from './kit'

const TOOL_NAMES: Record<string, string> = {
  select: 'Select', crop: 'Crop', pencil: 'Pencil', brush: 'Brushes', eraser: 'Eraser', fill: 'Fill',
  gradient: 'Gradient', picker: 'Color picker', text: 'Text', shape: 'Shapes', '3d': '3D', zoom: 'Magnifier', hand: 'Hand'
}

export const FONTS = [
  'Instrument Sans Variable', 'Bricolage Grotesque Variable', 'Segoe UI', 'Arial', 'Verdana', 'Tahoma',
  'Trebuchet MS', 'Georgia', 'Times New Roman', 'Garamond', 'Courier New', 'Consolas', 'Comic Sans MS',
  'Impact', 'Segoe Print', 'Segoe Script', 'Ink Free', 'Gabriola'
]

function Divider(): ReactNode {
  return <div className="options__divider" role="separator" />
}

// ── Brush picker ──────────────────────────────────────────────────────────

function BrushSample({ type, size }: { type: BrushType; size: number }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const primary = useUi((s) => s.primary)
  useEffect(() => {
    const c = ref.current
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr)
    c.width = w
    c.height = h
    const color = primary.a < 0.2 ? { r: 120, g: 120, b: 120, a: 1 } : { ...primary, a: 1 }
    const sample = brushPreview(type, color, w, h, Math.min(size * dpr, h * 0.42))
    const ctx = c.getContext('2d')!
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(sample, 0, 0)
  }, [type, size, primary])
  return <canvas ref={ref} aria-hidden />
}

function BrushPicker(): ReactNode {
  const type = useUi((s) => s.options.brush.type)
  const pop = usePopover()
  const label = BRUSH_TYPES.find((b) => b.id === type)?.label ?? 'Brush'
  return (
    <>
      <button ref={pop.anchor} type="button" className="brush-chip" onClick={pop.toggle} aria-haspopup="dialog" aria-expanded={pop.open}>
        <BrushSample type={type} size={6} />
        <span>{label}</span>
        <ChevronDown size={14} />
      </button>
      {pop.open && (
        <Popover anchor={pop.anchor} onClose={pop.close} width={372}>
          <div className="picker-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
            {BRUSH_TYPES.map((b) => (
              <button
                key={b.id}
                type="button"
                className="picker-grid__item"
                aria-pressed={b.id === type}
                onClick={() => {
                  ui().setOption('brush', { type: b.id })
                  pop.close()
                }}
              >
                <BrushThumb type={b.id} />
                {b.label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

/** Fixed-size brush sample for the picker grid. */
function BrushThumb({ type }: { type: BrushType }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const primary = useUi((s) => s.primary)
  useEffect(() => {
    const c = ref.current
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    c.width = 100 * dpr
    c.height = 34 * dpr
    const color = primary.a < 0.2 ? { r: 120, g: 120, b: 120, a: 1 } : { ...primary, a: 1 }
    const sample = brushPreview(type, color, c.width, c.height, 9 * dpr)
    const ctx = c.getContext('2d')!
    ctx.clearRect(0, 0, c.width, c.height)
    ctx.drawImage(sample, 0, 0)
  }, [type, primary])
  return <canvas ref={ref} style={{ width: 100, height: 34 }} aria-hidden />
}

// ── Shape picker ──────────────────────────────────────────────────────────

export function ShapeIcon({ kind, size = 20 }: { kind: ShapeKind; size?: number }): ReactNode {
  const d = useMemo(() => {
    const pad = 3, s = 24 - pad * 2
    const g =
      kind === 'line' ? { paths: [[{ x: pad, y: 24 - pad }, { x: 24 - pad, y: pad }]], closed: false }
      : kind === 'curve' ? curveGeometry({ x: pad, y: 20 }, { x: 8, y: -2 }, { x: 15, y: 26 }, { x: 21, y: 4 })
      : kind === 'polygon' ? { paths: [[{ x: 4, y: 18 }, { x: 8, y: 5 }, { x: 15, y: 9 }, { x: 20, y: 4 }, { x: 19, y: 19 }]], closed: true }
      : shapeGeometry(kind, kind === 'arrow-up' || kind === 'arrow-down' ? { x: pad + 3, y: pad, w: s - 6, h: s } : { x: pad, y: pad + (kind.startsWith('arrow') ? 3 : 0), w: s, h: kind.startsWith('arrow') ? s - 6 : s })
    return g.paths
      .map((pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('') + (g.closed ? 'Z' : ''))
      .join('')
  }, [kind])
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" aria-hidden>
      <path d={d} />
    </svg>
  )
}

function ShapePicker(): ReactNode {
  const kind = useUi((s) => s.options.shape.kind)
  const pop = usePopover()
  const label = SHAPES.find((s) => s.id === kind)?.label ?? 'Shape'
  return (
    <>
      <button ref={pop.anchor} type="button" className="brush-chip" onClick={pop.toggle} aria-haspopup="dialog" aria-expanded={pop.open}>
        <span style={{ display: 'grid', placeItems: 'center', width: 26 }}>
          <ShapeIcon kind={kind} />
        </span>
        <span>{label}</span>
        <ChevronDown size={14} />
      </button>
      {pop.open && (
        <Popover anchor={pop.anchor} onClose={pop.close} width={300}>
          <div className="picker-grid" style={{ gridTemplateColumns: 'repeat(6, 1fr)' }}>
            {SHAPES.map((s) => (
              <button
                key={s.id}
                type="button"
                className="picker-grid__item"
                aria-pressed={s.id === kind}
                onClick={() => {
                  ui().setOption('shape', { kind: s.id })
                  pop.close()
                }}
                {...tooltip(s.label)}
              >
                <ShapeIcon kind={s.id} size={22} />
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

const OUTLINES: { value: OutlineStyle; label: string }[] = [
  { value: 'solid', label: 'Solid outline' },
  { value: 'dashed', label: 'Dashed outline' },
  { value: 'dotted', label: 'Dotted outline' },
  { value: 'crayon', label: 'Crayon' },
  { value: 'marker', label: 'Marker' },
  { value: 'oil', label: 'Oil brush' },
  { value: 'pencil', label: 'Natural pencil' },
  { value: 'watercolor', label: 'Watercolor' },
  { value: 'none', label: 'No outline' }
]

// ── Per-tool option groups ────────────────────────────────────────────────

function SelectOptions(): ReactNode {
  useEditor('selection', 'floating')
  const o = useUi((s) => s.options.select)
  const set = (p: Partial<typeof o>): void => ui().setOption('select', p)
  return (
    <>
      <Segmented
        ariaLabel="Selection type"
        value={o.mode}
        onChange={(mode) => set({ mode })}
        options={[
          { value: 'rect', label: 'Rectangle', icon: <SquareDashed size={15} /> },
          { value: 'lasso', label: 'Free-form', icon: <Lasso size={15} /> },
          { value: 'wand', label: 'Magic wand', icon: <WandSparkles size={15} /> }
        ]}
      />
      {o.mode === 'wand' && (
        <div className="options__group">
          <Slider label="Tolerance" value={o.tolerance} min={0} max={100} unit="%" onChange={(tolerance) => set({ tolerance })} />
          <Toggle label="Contiguous" checked={o.contiguous} onChange={(contiguous) => set({ contiguous })} />
          <Toggle label="All layers" checked={o.sampleAll} onChange={(sampleAll) => set({ sampleAll })} />
        </div>
      )}
      <Divider />
      <Toggle label="Transparent selection" checked={o.transparent} onChange={(transparent) => set({ transparent })} />
      <Divider />
      <div className="options__group">
        <IconButton label="Crop to selection" shortcut="Ctrl+Shift+X" disabled={!editor.selection} onClick={() => editor.cropToSelection()}>
          <Crop size={16} />
        </IconButton>
        <IconButton label="Invert selection" shortcut="Ctrl+Shift+I" onClick={() => editor.invertSelection()}>
          <FlipHorizontal2 size={16} />
        </IconButton>
        <IconButton label="Select all" shortcut="Ctrl+A" onClick={() => editor.selectAll()}>
          <ScanLine size={16} />
        </IconButton>
        <IconButton label="Delete selection" shortcut="Delete" disabled={!editor.selection && !editor.floating} onClick={() => editor.deleteSelection()}>
          <Trash2 size={16} />
        </IconButton>
      </div>
      {editor.floating && (
        <>
          <Divider />
          <div className="options__group">
            <button type="button" className="btn" onClick={() => editor.commitFloating()}>
              <Check size={14} /> Place
            </button>
            <button type="button" className="btn btn--ghost" onClick={() => editor.cancelFloating()}>
              Cancel
            </button>
          </div>
        </>
      )}
    </>
  )
}

function CropOptions(): ReactNode {
  useEditor('tool', 'doc')
  const r = cropTool.rect
  return (
    <>
      <span className="num">{r ? `${r.w} × ${r.h} px` : '—'}</span>
      <Divider />
      <button type="button" className="btn btn--primary" onClick={() => cropTool.apply()} disabled={!r || (r.w === editor.width && r.h === editor.height)}>
        <Crop size={14} /> Crop
      </button>
      <button type="button" className="btn btn--ghost" onClick={() => cropTool.reset()}>
        <RotateCcw size={14} /> Reset
      </button>
    </>
  )
}

function BrushOptions(): ReactNode {
  const o = useUi((s) => s.options.brush)
  const set = (p: Partial<typeof o>): void => ui().setOption('brush', p)
  return (
    <>
      <BrushPicker />
      <Divider />
      <Slider label="Size" value={o.size} min={1} max={500} curve unit="px" onChange={(size) => set({ size })} />
      <Slider label="Opacity" value={o.opacity} min={0.01} max={1} step={0.01} scale={100} unit="%" onChange={(opacity) => set({ opacity })} />
      {o.type === 'round' && <Slider label="Hardness" value={o.hardness} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(hardness) => set({ hardness })} />}
      <Slider label="Smoothing" value={o.smoothing} min={0} max={0.95} step={0.01} scale={100} unit="%" onChange={(smoothing) => set({ smoothing })} />
      <Divider />
      <span className="field__label">Pen pressure</span>
      <Toggle label="Size" checked={o.pressureSize} onChange={(pressureSize) => set({ pressureSize })} />
      <Toggle label="Opacity" checked={o.pressureOpacity} onChange={(pressureOpacity) => set({ pressureOpacity })} />
    </>
  )
}

function EraserOptions(): ReactNode {
  const o = useUi((s) => s.options.eraser)
  const set = (p: Partial<typeof o>): void => ui().setOption('eraser', p)
  return (
    <>
      <Slider label="Size" value={o.size} min={1} max={500} curve unit="px" onChange={(size) => set({ size })} />
      <Slider label="Opacity" value={o.opacity} min={0.01} max={1} step={0.01} scale={100} unit="%" onChange={(opacity) => set({ opacity })} />
      <Slider label="Hardness" value={o.hardness} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(hardness) => set({ hardness })} />
      <Divider />
      <Toggle label="Erase to secondary color" checked={o.toSecondary} onChange={(toSecondary) => set({ toSecondary })} />
    </>
  )
}

function TextOptions(): ReactNode {
  const o = useUi((s) => s.options.text)
  const set = (p: Partial<typeof o>): void => {
    ui().setOption('text', p)
    editor.emit('tool')
  }
  const loaded = useFonts((s) => s.families)
  const fonts = [...new Set([...loaded, ...FONTS, o.font])]
  return (
    <>
      <Select
        label="Font"
        value={o.font}
        style={{ width: 190, fontFamily: `"${o.font}"` }}
        options={fonts.map((f) => ({ value: f, label: f.replace(' Variable', '') }))}
        onChange={(font) => set({ font })}
      />
      <IconButton label="Add a font from Google Fonts or a file" onClick={() => ui().openDialog('load-font')}>
        <Plus size={15} />
      </IconButton>
      <Slider label="Size" value={o.size} min={6} max={400} curve unit="px" onChange={(size) => set({ size })} />
      <Divider />
      <div className="options__group">
        <IconButton label="Bold" pressed={o.bold} onClick={() => set({ bold: !o.bold })}>
          <Bold size={16} />
        </IconButton>
        <IconButton label="Italic" pressed={o.italic} onClick={() => set({ italic: !o.italic })}>
          <Italic size={16} />
        </IconButton>
        <IconButton label="Underline" pressed={o.underline} onClick={() => set({ underline: !o.underline })}>
          <Underline size={16} />
        </IconButton>
        <IconButton label="Strikethrough" pressed={o.strike} onClick={() => set({ strike: !o.strike })}>
          <Strikethrough size={16} />
        </IconButton>
      </div>
      <Segmented
        ariaLabel="Alignment"
        iconsOnly
        value={o.align}
        onChange={(align) => set({ align })}
        options={[
          { value: 'left', label: 'Align left', icon: <AlignLeft size={15} /> },
          { value: 'center', label: 'Center', icon: <AlignCenter size={15} /> },
          { value: 'right', label: 'Align right', icon: <AlignRight size={15} /> }
        ]}
      />
      <Divider />
      <Toggle label="Fill background" checked={o.background} onChange={(background) => set({ background })} />
    </>
  )
}

function ShapeOptions(): ReactNode {
  const o = useUi((s) => s.options.shape)
  const set = (p: Partial<typeof o>): void => ui().setOption('shape', p)
  return (
    <>
      <ShapePicker />
      <Divider />
      <Select label="Outline" small value={o.outline} options={OUTLINES} onChange={(outline) => set({ outline })} />
      <Select
        label="Fill"
        small
        value={o.fill}
        options={[
          { value: 'none', label: 'No fill' },
          { value: 'solid', label: 'Fill with secondary color' }
        ]}
        onChange={(fill) => set({ fill })}
      />
      <Slider label="Width" value={o.strokeWidth} min={1} max={100} curve unit="px" onChange={(strokeWidth) => set({ strokeWidth })} />
      <Slider label="Opacity" value={o.opacity} min={0.01} max={1} step={0.01} scale={100} unit="%" onChange={(opacity) => set({ opacity })} />
    </>
  )
}

function ZoomOptions(): ReactNode {
  useEditor('view')
  return (
    <>
      <span className="num">{Math.round(editor.view.zoom * 100)}%</span>
      <Divider />
      <button type="button" className="btn btn--ghost" onClick={() => editor.fitToWindow()}>
        <Minimize2 size={14} /> Fit to window
      </button>
      <button type="button" className="btn btn--ghost" onClick={() => editor.actualSize()}>
        <Maximize size={14} /> Actual size
      </button>
    </>
  )
}

const HINTS: Record<string, string> = {
  select: 'Drag inside a selection to move it. Shift adds, Alt subtracts.',
  crop: 'Drag the handles, then press Enter to crop.',
  pencil: 'Shift-click draws a straight line from the last point.',
  brush: 'Right-click paints with the secondary color. Alt-click picks a color.',
  eraser: '[ and ] change the size.',
  fill: 'Right-click fills with the secondary color.',
  gradient: 'Drag to set the direction. Shift snaps to 45°.',
  picker: 'Left-click sets the primary color, right-click the secondary.',
  text: 'Click or drag a box, then type. Esc places the text.',
  shape: 'Shift keeps proportions, Alt draws from the center. Enter places the shape.',
  zoom: 'Click to zoom in, Alt-click to zoom out, or drag a rectangle.',
  hand: 'Hold Space with any tool to pan.'
}

export function OptionsBar(): ReactNode {
  const tool = useUi((s) => s.tool)
  const fill = useUi((s) => s.options.fill)
  const pencil = useUi((s) => s.options.pencil)
  const gradient = useUi((s) => s.options.gradient)
  const picker = useUi((s) => s.options.picker)

  let body: ReactNode = null
  switch (tool) {
    case 'select':
      body = <SelectOptions />
      break
    case 'crop':
      body = <CropOptions />
      break
    case 'pencil':
      body = <Slider label="Size" value={pencil.size} min={1} max={64} unit="px" onChange={(size) => ui().setOption('pencil', { size })} />
      break
    case 'brush':
      body = <BrushOptions />
      break
    case 'eraser':
      body = <EraserOptions />
      break
    case 'fill':
      body = (
        <>
          <Slider label="Tolerance" value={fill.tolerance} min={0} max={100} unit="%" onChange={(tolerance) => ui().setOption('fill', { tolerance })} />
          <Toggle label="Contiguous" checked={fill.contiguous} onChange={(contiguous) => ui().setOption('fill', { contiguous })} />
          <Toggle label="All layers" checked={fill.sampleAll} onChange={(sampleAll) => ui().setOption('fill', { sampleAll })} />
        </>
      )
      break
    case 'gradient':
      body = (
        <>
          <Segmented
            ariaLabel="Gradient type"
            value={gradient.kind}
            onChange={(kind) => ui().setOption('gradient', { kind })}
            options={[
              { value: 'linear', label: 'Linear' },
              { value: 'radial', label: 'Radial' }
            ]}
          />
          <Toggle label="Fade to transparent" checked={gradient.toTransparent} onChange={(toTransparent) => ui().setOption('gradient', { toTransparent })} />
        </>
      )
      break
    case 'picker':
      body = <Toggle label="Sample all layers" checked={picker.sampleAll} onChange={(sampleAll) => ui().setOption('picker', { sampleAll })} />
      break
    case 'text':
      body = <TextOptions />
      break
    case 'shape':
      body = <ShapeOptions />
      break
    case '3d':
      body = <ThreeOptions />
      break
    case 'zoom':
      body = <ZoomOptions />
      break
  }

  return (
    <div className="options" role="toolbar" aria-label={`${TOOL_NAMES[tool]} options`}>
      <div className="options__tool">{TOOL_NAMES[tool]}</div>
      {body}
      {HINTS[tool] && <div className="options__hint">{HINTS[tool]}</div>}
    </div>
  )
}
