import type { ReactNode } from 'react'
import {
  ArrowLeftRight, Blend, Box, Crop, Eraser, Hand, Lasso, PaintBucket, Paintbrush, Pencil, Pipette,
  Shapes, SquareDashed, Type, WandSparkles, ZoomIn, type LucideIcon
} from 'lucide-react'
import { toCss } from '../engine/color'
import { editor } from '../engine/editor'
import { useUi, type ToolId } from '../state/store'
import { tooltip } from './kit'

interface RailTool {
  id: ToolId
  label: string
  shortcut: string
  icon: LucideIcon
}

const GROUPS: RailTool[][] = [
  [
    { id: 'select', label: 'Select', shortcut: 'M', icon: SquareDashed },
    { id: 'crop', label: 'Crop', shortcut: 'C', icon: Crop }
  ],
  [
    { id: 'pencil', label: 'Pencil', shortcut: 'P', icon: Pencil },
    { id: 'brush', label: 'Brushes', shortcut: 'B', icon: Paintbrush },
    { id: 'eraser', label: 'Eraser', shortcut: 'E', icon: Eraser },
    { id: 'fill', label: 'Fill with color', shortcut: 'G', icon: PaintBucket },
    { id: 'gradient', label: 'Gradient', shortcut: 'Shift+G', icon: Blend },
    { id: 'picker', label: 'Color picker', shortcut: 'I', icon: Pipette }
  ],
  [
    { id: 'text', label: 'Text', shortcut: 'T', icon: Type },
    { id: 'shape', label: 'Shapes', shortcut: 'U', icon: Shapes },
    { id: '3d', label: '3D objects', shortcut: '3', icon: Box }
  ],
  [
    { id: 'zoom', label: 'Magnifier', shortcut: 'Z', icon: ZoomIn },
    { id: 'hand', label: 'Hand', shortcut: 'H', icon: Hand }
  ]
]

export function ToolRail(): ReactNode {
  const tool = useUi((s) => s.tool)
  const selectMode = useUi((s) => s.options.select.mode)
  const primary = useUi((s) => s.primary)
  const secondary = useUi((s) => s.secondary)
  const swap = useUi((s) => s.swapColors)

  return (
    <nav className="rail" aria-label="Tools">
      {GROUPS.map((group, gi) => (
        <div key={gi} style={{ display: 'contents' }}>
          {gi > 0 && <div className="rail__sep" role="separator" />}
          {group.map((t) => {
            let Icon = t.icon
            let label = t.label
            if (t.id === 'select') {
              Icon = selectMode === 'lasso' ? Lasso : selectMode === 'wand' ? WandSparkles : SquareDashed
              label = selectMode === 'lasso' ? 'Free-form select' : selectMode === 'wand' ? 'Magic wand' : 'Rectangle select'
            }
            return (
              <button
                key={t.id}
                type="button"
                className="rail__tool"
                data-active={tool === t.id}
                aria-pressed={tool === t.id}
                onClick={() => editor.setTool(t.id)}
                {...tooltip(label, t.id === 'select' ? (selectMode === 'lasso' ? 'L' : selectMode === 'wand' ? 'W' : 'M') : t.shortcut, 'right')}
              >
                <Icon size={18} strokeWidth={1.75} />
              </button>
            )
          })}
        </div>
      ))}
      <div className="rail__swatches">
        <button
          type="button"
          className="rail__swatch rail__swatch--secondary"
          style={{ background: toCss(secondary) }}
          {...tooltip('Secondary color (right-click to paint)', undefined, 'right')}
          onClick={swap}
        />
        <button
          type="button"
          className="rail__swatch rail__swatch--primary"
          style={{ background: toCss(primary) }}
          {...tooltip('Primary color', undefined, 'right')}
        />
      </div>
      <button type="button" className="rail__swap" onClick={swap} {...tooltip('Swap colors', 'X', 'right')}>
        <ArrowLeftRight size={13} />
      </button>
    </nav>
  )
}
