import { ZoomIn, ZoomOut } from 'lucide-react'
import { editor, type Tool, type ToolPointer } from '../editor'
import { rectFromPoints, type Point } from '../geom'
import { drawMarquee, iconCursor } from './common'

class ZoomTool implements Tool {
  readonly id = 'zoom' as const
  private start: Point | null = null
  private cur: Point | null = null
  private screenStart: Point | null = null
  private out = false

  cursor(e: ToolPointer | null): string {
    return e?.alt ? iconCursor('zoom-out', ZoomOut, { x: 10, y: 10 }) : iconCursor('zoom-in', ZoomIn, { x: 10, y: 10 })
  }

  down(e: ToolPointer): void {
    this.start = { x: e.x, y: e.y }
    this.cur = this.start
    this.screenStart = { x: e.sx, y: e.sy }
    this.out = e.button === 2 || e.alt
  }

  move(e: ToolPointer): void {
    if (!this.start) return
    this.cur = { x: e.x, y: e.y }
    editor.invalidateOverlay()
  }

  up(e: ToolPointer): void {
    const s = this.screenStart
    const start = this.start
    this.start = this.cur = this.screenStart = null
    if (!s || !start) return
    const dragged = Math.hypot(e.sx - s.x, e.sy - s.y) > 6
    if (dragged && !this.out) {
      // Zoom so the dragged rectangle fills the view.
      const r = rectFromPoints(start, e)
      const z = Math.min(editor.stageW / Math.max(1, r.w), editor.stageH / Math.max(1, r.h)) * 0.92
      editor.setZoom(z)
      const c = editor.docToScreen(r.x + r.w / 2, r.y + r.h / 2)
      editor.panBy(editor.stageW / 2 - c.x, editor.stageH / 2 - c.y)
    } else {
      editor.zoomStep(this.out ? -1 : 1, { x: e.sx, y: e.sy })
    }
    editor.invalidateOverlay()
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    if (this.start && this.cur && !this.out) drawMarquee(ctx, this.start, this.cur)
  }
}

export const zoomTool = new ZoomTool()

/** Panning itself is handled by the editor; this tool only exists for the rail. */
export const handTool: Tool = {
  id: 'hand',
  cursor: () => 'grab'
}
