import { PaintBucket, Pipette } from 'lucide-react'
import { toCss } from '../color'
import { editor, type Tool, type ToolPointer } from '../editor'
import { floodRegion, paintMask } from '../fill'
import { snap45, type Point } from '../geom'
import { ui } from '../../state/store'
import { drawHandle, iconCursor } from './common'

export const fillTool: Tool = {
  id: 'fill',
  cursor: () => iconCursor('fill', PaintBucket, { x: 21, y: 15 }),
  down(e: ToolPointer) {
    const layer = editor.activeLayer
    if (!editor.canPaint(layer)) return
    const s = ui()
    const color = e.button === 2 ? s.secondary : s.primary
    const o = s.options.fill
    const source = o.sampleAll ? editor.flattened() : layer.canvas
    const region = floodRegion(source, e.x, e.y, o.tolerance, o.contiguous)
    if (!region) return
    editor.editPixels('Fill', (ctx) => {
      paintMask(ctx, region, color)
      return region.bounds
    })
    s.pushRecentColor(color)
  }
}

class GradientTool implements Tool {
  readonly id = 'gradient' as const
  private a: Point | null = null
  private b: Point | null = null
  private button = 0

  cursor(): string {
    return 'crosshair'
  }

  down(e: ToolPointer): void {
    if (!editor.canPaint(editor.activeLayer)) return
    this.a = { x: e.x, y: e.y }
    this.b = { x: e.x, y: e.y }
    this.button = e.button
  }

  move(e: ToolPointer): void {
    if (!this.a) return
    this.b = e.shift ? snap45(this.a, e) : { x: e.x, y: e.y }
    editor.invalidate()
  }

  up(): void {
    const a = this.a, b = this.b
    this.a = this.b = null
    if (!a || !b || Math.hypot(b.x - a.x, b.y - a.y) < 2) {
      editor.invalidate()
      return
    }
    editor.editPixels('Gradient', (ctx) => {
      this.paint(ctx, a, b)
      return null
    })
  }

  private paint(ctx: CanvasRenderingContext2D, a: Point, b: Point): void {
    const s = ui()
    const o = s.options.gradient
    const c0 = this.button === 2 ? s.secondary : s.primary
    const c1 = o.toTransparent ? { ...c0, a: 0 } : this.button === 2 ? s.primary : s.secondary
    const g =
      o.kind === 'radial'
        ? ctx.createRadialGradient(a.x, a.y, 0, a.x, a.y, Math.hypot(b.x - a.x, b.y - a.y))
        : ctx.createLinearGradient(a.x, a.y, b.x, b.y)
    g.addColorStop(0, toCss(c0))
    g.addColorStop(1, toCss(c1))
    ctx.fillStyle = g
    ctx.fillRect(0, 0, editor.width, editor.height)
  }

  hasPreview(): boolean {
    return !!this.a && !!this.b && (this.a.x !== this.b.x || this.a.y !== this.b.y)
  }

  preview(ctx: CanvasRenderingContext2D): void {
    if (this.a && this.b) editor.paintClipped(ctx, (c) => this.paint(c, this.a!, this.b!))
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    if (!this.a || !this.b) return
    const p = editor.docToScreen(this.a.x, this.a.y), q = editor.docToScreen(this.b.x, this.b.y)
    ctx.save()
    ctx.lineWidth = 3
    ctx.strokeStyle = 'rgba(0,0,0,0.45)'
    ctx.beginPath()
    ctx.moveTo(p.x, p.y)
    ctx.lineTo(q.x, q.y)
    ctx.stroke()
    ctx.lineWidth = 1.25
    ctx.strokeStyle = '#fff'
    ctx.stroke()
    ctx.restore()
    drawHandle(ctx, p, 'round')
    drawHandle(ctx, q, 'round')
  }

  cancel(): boolean {
    if (!this.a) return false
    this.a = this.b = null
    editor.invalidate()
    return true
  }
}

export const gradientTool = new GradientTool()

class PickerTool implements Tool {
  readonly id = 'picker' as const
  private hoverColor: string | null = null
  private at: Point | null = null

  cursor(): string {
    return iconCursor('picker', Pipette, { x: 2, y: 22 })
  }

  private pick(e: ToolPointer): void {
    const c = editor.sampleColor(e.x, e.y, ui().options.picker.sampleAll)
    if (!c) return
    if (e.button === 2) ui().setSecondary(c)
    else ui().setPrimary(c)
  }

  down(e: ToolPointer): void {
    this.pick(e)
  }

  move(e: ToolPointer): void {
    this.pick(e)
    this.hover(e)
  }

  up(): void {
    // Like Paint, go back to the tool you were using.
    const prev = editor.previousToolId
    if (prev && prev !== 'picker' && prev !== 'zoom' && prev !== 'hand') editor.setTool(prev)
  }

  hover(e: ToolPointer): void {
    const c = editor.peekColor(e.x, e.y)
    this.hoverColor = c ? toCss({ ...c, a: Math.max(c.a, 0.001) }) : null
    this.at = { x: e.sx, y: e.sy }
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    if (!this.hoverColor || !this.at || !editor.hover) return
    // A loupe ring previewing the color under the cursor.
    const { x, y } = this.at
    ctx.save()
    ctx.lineWidth = 9
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'
    ctx.beginPath()
    ctx.arc(x + 26, y - 26, 15, 0, Math.PI * 2)
    ctx.stroke()
    ctx.lineWidth = 7
    ctx.strokeStyle = this.hoverColor
    ctx.stroke()
    ctx.lineWidth = 1
    ctx.strokeStyle = '#fff'
    ctx.beginPath()
    ctx.arc(x + 26, y - 26, 19, 0, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  deactivate(): void {
    this.hoverColor = null
  }
}

export const pickerTool = new PickerTool()
