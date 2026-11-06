import { editor, type Tool, type ToolPointer } from '../editor'
import { floodRegion } from '../fill'
import { dist, rectFromPoints, squareFrom, type Point } from '../geom'
import { Selection, type SelectionOp } from '../selection'
import { dragBox, handleCursor, hitBox, type Box, type Handle } from '../transform'
import { ui } from '../../state/store'
import { drawBoxHandles, drawGuidePath, drawMarquee, handleTolerance, rotateOffset } from './common'

type Drag =
  | { kind: 'rect'; start: Point; cur: Point; op: SelectionOp }
  | { kind: 'lasso'; points: Point[]; op: SelectionOp }
  | { kind: 'transform'; handle: Handle; start: Point; box: Box }

function opFor(e: ToolPointer): SelectionOp {
  if (e.shift && e.alt) return 'intersect'
  if (e.shift) return 'add'
  if (e.alt) return 'subtract'
  return 'replace'
}

class SelectTool implements Tool {
  readonly id = 'select' as const
  private drag: Drag | null = null

  cursor(e: ToolPointer | null): string {
    if (!e) return 'crosshair'
    const f = editor.floating
    if (f) {
      const h = hitBox(f.box, e, handleTolerance(), rotateOffset())
      if (h) return handleCursor(h, f.box.angle)
    }
    if (this.drag?.kind === 'transform') return handleCursor(this.drag.handle, this.drag.box.angle)
    const mode = ui().options.select.mode
    if (editor.selection && mode !== 'wand' && !e.shift && !e.alt && editor.selection.contains(e)) return 'move'
    return 'crosshair'
  }

  down(e: ToolPointer): void {
    const f = editor.floating
    if (f) {
      const h = hitBox(f.box, e, handleTolerance(), rotateOffset())
      if (h) {
        this.drag = { kind: 'transform', handle: h, start: { x: e.x, y: e.y }, box: { ...f.box } }
        return
      }
      editor.commitFloating()
    }
    const mode = ui().options.select.mode
    const op = opFor(e)
    // Dragging inside a selection picks its pixels up and moves them.
    if (editor.selection && mode !== 'wand' && op === 'replace' && editor.selection.contains(e)) {
      if (editor.liftSelection()) {
        this.drag = { kind: 'transform', handle: 'move', start: { x: e.x, y: e.y }, box: { ...editor.floating!.box } }
      }
      return
    }
    if (mode === 'wand') {
      this.wand(e, op)
      return
    }
    if (mode === 'lasso') this.drag = { kind: 'lasso', points: [{ x: e.x, y: e.y }], op }
    else this.drag = { kind: 'rect', start: { x: e.x, y: e.y }, cur: { x: e.x, y: e.y }, op }
  }

  move(e: ToolPointer): void {
    const d = this.drag
    if (!d) return
    if (d.kind === 'rect') {
      d.cur = e.shift && d.op === 'replace' ? squareFrom(d.start, e) : { x: e.x, y: e.y }
    } else if (d.kind === 'lasso') {
      const last = d.points[d.points.length - 1]
      if (dist(last, e) * editor.view.zoom > 1.5) d.points.push({ x: e.x, y: e.y })
    } else {
      editor.setFloatingBox(
        dragBox(d.box, d.handle, d.start, e, { keepAspect: e.shift !== (d.handle.length === 2), fromCenter: e.alt, snapAngle: e.shift })
      )
    }
    editor.invalidateOverlay()
  }

  up(): void {
    const d = this.drag
    this.drag = null
    if (!d) return
    if (d.kind === 'rect') {
      const r = rectFromPoints(d.start, d.cur)
      if (r.w * editor.view.zoom < 2 && r.h * editor.view.zoom < 2) {
        if (d.op === 'replace') editor.setSelection(null)
        return
      }
      editor.setSelection(Selection.rect(editor.width, editor.height, r), d.op)
    } else if (d.kind === 'lasso') {
      if (d.points.length < 3) {
        if (d.op === 'replace') editor.setSelection(null)
        return
      }
      editor.setSelection(Selection.polygon(editor.width, editor.height, d.points), d.op)
    }
    editor.invalidateOverlay()
  }

  private wand(e: ToolPointer, op: SelectionOp): void {
    const o = ui().options.select
    const source = o.sampleAll ? editor.flattened() : editor.activeLayer.canvas
    const region = floodRegion(source, e.x, e.y, o.tolerance, o.contiguous)
    if (!region) return
    editor.setSelection(Selection.fromMask(region.mask), op)
  }

  key(e: KeyboardEvent): boolean {
    const step = e.shiftKey ? 10 : 1
    const arrows: Record<string, Point> = {
      ArrowLeft: { x: -step, y: 0 }, ArrowRight: { x: step, y: 0 }, ArrowUp: { x: 0, y: -step }, ArrowDown: { x: 0, y: step }
    }
    const delta = arrows[e.key]
    if (delta && (editor.floating || editor.selection)) {
      if (!editor.floating && !editor.liftSelection()) return false
      const b = editor.floating!.box
      editor.setFloatingBox({ ...b, cx: b.cx + delta.x, cy: b.cy + delta.y })
      return true
    }
    if (e.key === 'Enter' && editor.floating) {
      editor.commitFloating()
      return true
    }
    return false
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    const d = this.drag
    if (d?.kind === 'rect') drawMarquee(ctx, d.start, d.cur)
    if (d?.kind === 'lasso') drawGuidePath(ctx, d.points, false)
    if (editor.floating) drawBoxHandles(ctx, editor.floating.box)
  }

  cancel(): boolean {
    if (this.drag) {
      this.drag = null
      editor.invalidateOverlay()
      return true
    }
    return false
  }

  deactivate(): void {
    this.drag = null
    if (editor.floating) editor.commitFloating()
  }
}

export const selectTool = new SelectTool()
