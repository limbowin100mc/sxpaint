import { toCss } from '../color'
import { editor, type Tool, type ToolPointer } from '../editor'
import { rectFromPoints, rectContains, type Point } from '../geom'
import { ui } from '../../state/store'
import { drawMarquee } from './common'

export interface TextEdit {
  x: number
  y: number
  w: number
  text: string
  swap: boolean
}

export const LINE_HEIGHT = 1.25

export function fontString(scale = 1): string {
  const t = ui().options.text
  return `${t.italic ? 'italic ' : ''}${t.bold ? 700 : 400} ${t.size * scale}px "${t.font}", sans-serif`
}

/** Word-wraps text to `maxWidth` the way a textarea does. */
export function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    if (para === '') {
      out.push('')
      continue
    }
    const words = para.split(/(\s+)/)
    let line = ''
    for (const word of words) {
      const test = line + word
      if (ctx.measureText(test).width <= maxWidth || line === '') {
        line = test
        // Break words longer than the box.
        while (ctx.measureText(line).width > maxWidth && line.length > 1) {
          let cut = line.length - 1
          while (cut > 1 && ctx.measureText(line.slice(0, cut)).width > maxWidth) cut--
          out.push(line.slice(0, cut))
          line = line.slice(cut)
        }
      } else {
        out.push(line.trimEnd())
        line = word.trimStart()
      }
    }
    out.push(line.trimEnd())
  }
  return out
}

class TextTool implements Tool {
  readonly id = 'text' as const
  edit: TextEdit | null = null
  private drag: { start: Point; cur: Point } | null = null

  cursor(e: ToolPointer | null): string {
    if (e && this.edit && rectContains(this.boxRect(), e)) return 'text'
    return 'crosshair'
  }

  boxRect(): { x: number; y: number; w: number; h: number } {
    const e = this.edit!
    const t = ui().options.text
    const lines = Math.max(1, e.text.split('\n').length)
    return { x: e.x, y: e.y, w: e.w, h: Math.max(lines, 1) * t.size * LINE_HEIGHT }
  }

  down(e: ToolPointer): void {
    if (this.edit) {
      if (rectContains(this.boxRect(), e)) return
      this.commit()
      return
    }
    if (!editor.canPaint(editor.activeLayer)) return
    this.drag = { start: { x: e.x, y: e.y }, cur: { x: e.x, y: e.y } }
  }

  move(e: ToolPointer): void {
    if (!this.drag) return
    this.drag.cur = { x: e.x, y: e.y }
    editor.invalidateOverlay()
  }

  up(e: ToolPointer): void {
    const d = this.drag
    this.drag = null
    if (!d) return
    const r = rectFromPoints(d.start, d.cur)
    const size = ui().options.text.size
    const dragged = r.w * editor.view.zoom > 8
    this.edit = {
      x: dragged ? r.x : d.start.x,
      y: dragged ? r.y : d.start.y - size * LINE_HEIGHT * 0.5,
      w: dragged ? Math.max(r.w, size) : Math.max(size * 8, Math.min(editor.width - d.start.x, size * 14)),
      text: '',
      swap: e.button === 2
    }
    editor.invalidateOverlay()
    editor.emit('tool')
  }

  setText(text: string): void {
    if (!this.edit) return
    this.edit.text = text
    editor.invalidateOverlay()
  }

  commit(): void {
    const ed = this.edit
    if (!ed) return
    this.edit = null
    editor.emit('tool')
    if (!ed.text.trim()) {
      editor.invalidateOverlay()
      return
    }
    const s = ui()
    const t = s.options.text
    const color = ed.swap ? s.secondary : s.primary
    const bg = ed.swap ? s.primary : s.secondary
    editor.editPixels('Text', (ctx) => {
      ctx.font = fontString()
      ctx.textBaseline = 'alphabetic'
      const lh = t.size * LINE_HEIGHT
      const lines = wrapText(ctx, ed.text, ed.w)
      const h = lines.length * lh
      if (t.background) {
        ctx.fillStyle = toCss(bg)
        ctx.fillRect(ed.x, ed.y, ed.w, h)
      }
      const m = ctx.measureText('Hg')
      const asc = m.fontBoundingBoxAscent, desc = m.fontBoundingBoxDescent
      const baseline = (lh - (asc + desc)) / 2 + asc
      ctx.fillStyle = toCss(color)
      lines.forEach((line, i) => {
        const w = ctx.measureText(line).width
        const x = t.align === 'center' ? ed.x + (ed.w - w) / 2 : t.align === 'right' ? ed.x + ed.w - w : ed.x
        const y = ed.y + i * lh + baseline
        ctx.fillText(line, x, y)
        const thick = Math.max(1, t.size / 16)
        if (t.underline) ctx.fillRect(x, y + thick * 1.5, w, thick)
        if (t.strike) ctx.fillRect(x, y - asc * 0.32, w, thick)
      })
      return { x: ed.x - 4, y: ed.y - 4, w: ed.w + 8, h: h + 8 }
    })
    s.pushRecentColor(color)
  }

  cancel(): boolean {
    if (!this.edit && !this.drag) return false
    this.edit = null
    this.drag = null
    editor.invalidateOverlay()
    editor.emit('tool')
    return true
  }

  deactivate(): void {
    this.commit()
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    if (this.drag) drawMarquee(ctx, this.drag.start, this.drag.cur)
  }
}

export const textTool = new TextTool()
