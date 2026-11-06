import { BRUSH_TYPES, Smoother, type StrokePoint, type StrokeStyle } from '../brushes'
import { editor, type Tool, type ToolPointer } from '../editor'
import { snap45, type Point } from '../geom'
import { ui } from '../../state/store'

type PaintId = 'brush' | 'pencil' | 'eraser'

/** Brush, pencil and eraser share one stroke pipeline. */
class PaintTool implements Tool {
  readonly id: PaintId
  private style: StrokeStyle | null = null
  private smoother = new Smoother(0)
  private timer: number | null = null
  private lastEnd: Point | null = null
  private last: StrokePoint | null = null

  constructor(id: PaintId) {
    this.id = id
  }

  cursor(): string {
    return 'none'
  }

  brushRadius(): number {
    const o = ui().options
    const size = this.id === 'brush' ? o.brush.size : this.id === 'pencil' ? o.pencil.size : o.eraser.size
    return Math.max(0.5, size / 2)
  }

  private makeStyle(button: number): StrokeStyle {
    const s = ui()
    const color = button === 2 ? s.secondary : s.primary
    if (this.id === 'pencil') {
      return { kind: 'hard', color, size: s.options.pencil.size, hardness: 1, opacity: color.a, pressureSize: false, pressureOpacity: false }
    }
    if (this.id === 'eraser') {
      const e = s.options.eraser
      // A paper background (or the classic Paint option) erases to the secondary
      // color; right-click erases to the primary.
      if (e.toSecondary || editor.activeLayer.paper) {
        const paint = button === 2 ? s.primary : s.secondary
        return { kind: 'round', color: paint, size: e.size, hardness: e.hardness, opacity: e.opacity, pressureSize: true, pressureOpacity: false }
      }
      return { kind: 'erase', color: { r: 0, g: 0, b: 0, a: 1 }, size: e.size, hardness: e.hardness, opacity: e.opacity, pressureSize: true, pressureOpacity: false }
    }
    const b = s.options.brush
    return {
      kind: b.type,
      color,
      size: b.size,
      hardness: b.hardness,
      opacity: b.opacity * color.a,
      pressureSize: b.pressureSize,
      pressureOpacity: b.pressureOpacity
    }
  }

  down(e: ToolPointer): void {
    if (!editor.canPaint(editor.activeLayer)) return
    this.style = this.makeStyle(e.button)
    const smoothing = this.id === 'brush' ? ui().options.brush.smoothing : this.id === 'eraser' ? 0.15 : 0
    this.smoother = new Smoother(smoothing)
    const pt: StrokePoint = { x: e.x, y: e.y, p: e.pressure }
    // Shift-click draws a straight line from the end of the previous stroke.
    if (e.shift && this.lastEnd) {
      editor.strokes.begin(this.style, { ...this.lastEnd, p: e.pressure })
      editor.strokes.add(pt)
    } else {
      editor.strokes.begin(this.style, this.smoother.push(pt))
    }
    this.last = pt
    if (this.style.kind === 'airbrush') {
      this.timer = window.setInterval(() => {
        editor.strokes.tick()
        editor.invalidate()
      }, 30)
    }
    editor.invalidate()
  }

  move(e: ToolPointer): void {
    if (!this.style) return
    let pt: StrokePoint = { x: e.x, y: e.y, p: e.pressure }
    if (e.shift && this.lastEnd && editor.strokes.active) {
      const s = snap45(this.lastEnd, pt)
      pt = { ...pt, ...s }
    }
    this.last = pt
    editor.strokes.add(this.smoother.push(pt))
    editor.invalidate()
  }

  up(): void {
    if (!this.style) return
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    // Let the smoothed line catch up with where the pointer stopped.
    if (this.last) editor.strokes.add(this.last)
    editor.strokes.end()
    const style = this.style
    this.style = null
    const label =
      this.id === 'pencil' ? 'Pencil'
      : this.id === 'eraser' ? 'Eraser'
      : `${BRUSH_TYPES.find((b) => b.id === style.kind)?.label ?? 'Brush'} stroke`
    editor.editPixels(label, (ctx) => editor.strokes.composite(ctx, style, editor.selection), { clip: false })
    if (this.last) this.lastEnd = { x: this.last.x, y: this.last.y }
    if (style.kind !== 'erase') ui().pushRecentColor(style.color)
  }

  hasPreview(): boolean {
    return !!this.style
  }

  preview(ctx: CanvasRenderingContext2D): void {
    if (this.style) editor.strokes.composite(ctx, this.style, editor.selection)
  }

  cancel(): boolean {
    if (!this.style) return false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    editor.strokes.end()
    this.style = null
    editor.invalidate()
    return true
  }

  deactivate(): void {
    if (this.style) this.up()
  }
}

export const brushTool = new PaintTool('brush')
export const pencilTool = new PaintTool('pencil')
export const eraserTool = new PaintTool('eraser')
