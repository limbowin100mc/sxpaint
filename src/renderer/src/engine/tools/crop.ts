import { editor, type Tool, type ToolPointer } from '../editor'
import { clamp, rectFromPoints, type Point, type Rect } from '../geom'
import { boxFromRect, dragBox, handleCursor, hitBox, type Box, type Handle } from '../transform'
import { drawBoxHandles, handleTolerance, rotateOffset } from './common'

type Drag = { handle: Handle | 'new'; start: Point; box: Box }

function boxToRect(b: Box): Rect {
  const w = Math.abs(b.w), h = Math.abs(b.h)
  return { x: b.cx - w / 2, y: b.cy - h / 2, w, h }
}

/** Snaps and clamps a crop rectangle to whole pixels inside the canvas. */
function clampRect(r: Rect): Rect {
  const x0 = clamp(Math.round(r.x), 0, editor.width - 1)
  const y0 = clamp(Math.round(r.y), 0, editor.height - 1)
  const x1 = clamp(Math.round(r.x + r.w), x0 + 1, editor.width)
  const y1 = clamp(Math.round(r.y + r.h), y0 + 1, editor.height)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

class CropTool implements Tool {
  readonly id = 'crop' as const
  rect: Rect | null = null
  private drag: Drag | null = null

  activate(): void {
    this.rect = editor.selection ? { ...editor.selection.bounds } : { x: 0, y: 0, w: editor.width, h: editor.height }
    editor.emit('tool')
  }

  deactivate(): void {
    this.rect = null
    this.drag = null
    editor.emit('tool')
  }

  cursor(e: ToolPointer | null): string {
    if (e && this.rect) {
      const h = hitBox(boxFromRect(this.rect.x, this.rect.y, this.rect.w, this.rect.h), e, handleTolerance(), rotateOffset(), true)
      if (h && h !== 'rotate') return handleCursor(h, 0)
    }
    return 'crosshair'
  }

  down(e: ToolPointer): void {
    const r = this.rect
    const box = r ? boxFromRect(r.x, r.y, r.w, r.h) : boxFromRect(e.x, e.y, 0, 0)
    const h = r ? hitBox(box, e, handleTolerance(), rotateOffset(), true) : null
    this.drag = { handle: h && h !== 'rotate' ? h : 'new', start: { x: e.x, y: e.y }, box }
  }

  move(e: ToolPointer): void {
    const d = this.drag
    if (!d) return
    if (d.handle === 'new') {
      this.rect = clampRect(rectFromPoints(d.start, e))
    } else {
      const b = dragBox(d.box, d.handle, d.start, e, { keepAspect: e.shift, fromCenter: e.alt, snapAngle: false })
      this.rect = clampRect(boxToRect(b))
    }
    editor.invalidateOverlay()
    editor.emit('tool')
  }

  up(): void {
    this.drag = null
  }

  doubleClick(): void {
    this.apply()
  }

  apply(): void {
    const r = this.rect
    if (!r) return
    if (r.x === 0 && r.y === 0 && r.w === editor.width && r.h === editor.height) return
    editor.cropTo(r)
    this.rect = { x: 0, y: 0, w: editor.width, h: editor.height }
    editor.emit('tool')
  }

  reset(): void {
    this.rect = { x: 0, y: 0, w: editor.width, h: editor.height }
    editor.invalidateOverlay()
    editor.emit('tool')
  }

  key(e: KeyboardEvent): boolean {
    if (e.key === 'Enter') {
      this.apply()
      return true
    }
    return false
  }

  cancel(): boolean {
    if (!this.rect || (this.rect.w === editor.width && this.rect.h === editor.height)) return false
    this.reset()
    return true
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    const r = this.rect
    if (!r) return
    const a = editor.docToScreen(r.x, r.y), b = editor.docToScreen(r.x + r.w, r.y + r.h)
    const d0 = editor.docToScreen(0, 0), d1 = editor.docToScreen(editor.width, editor.height)
    ctx.save()
    // Dim what will be cut away.
    ctx.fillStyle = 'rgba(0,0,0,0.5)'
    ctx.beginPath()
    ctx.rect(d0.x, d0.y, d1.x - d0.x, d1.y - d0.y)
    ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y)
    ctx.fill('evenodd')
    // Rule-of-thirds guides.
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (const t of [1 / 3, 2 / 3]) {
      const x = Math.round(a.x + (b.x - a.x) * t) + 0.5, y = Math.round(a.y + (b.y - a.y) * t) + 0.5
      ctx.moveTo(x, a.y)
      ctx.lineTo(x, b.y)
      ctx.moveTo(a.x, y)
      ctx.lineTo(b.x, y)
    }
    ctx.stroke()
    ctx.restore()
    drawBoxHandles(ctx, boxFromRect(r.x, r.y, r.w, r.h), { rotate: false, dashed: false })
  }
}

export const cropTool = new CropTool()
