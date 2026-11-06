// Paint-style shapes: drawn by dragging, then editable (move, resize, rotate,
// bend, restyle) until committed by clicking elsewhere, Enter or a tool change.

import { StrokeEngine, type StrokeStyle } from '../brushes'
import { toCss } from '../color'
import { editor, type Tool, type ToolPointer } from '../editor'
import { boundsOf, createCanvas, ctx2d, dist, snap45, squareFrom, type Point, type Rect } from '../geom'
import { curveGeometry, pathFromGeometry, resample, shapeGeometry, SHAPES, type ShapeGeometry } from '../shapes'
import { dragBox, handleCursor, hitBox, toWorld, type Box, type Handle } from '../transform'
import { ui, useUi, type ShapeKind } from '../../state/store'
import { drawBoxHandles, drawGuidePath, drawHandle, handleTolerance, rotateOffset } from './common'

const POINT_KINDS: ShapeKind[] = ['line', 'curve', 'polygon']

interface LiveShape {
  kind: ShapeKind
  /** Box-based shapes. */
  box: Box | null
  /** line: [a, b]; curve: [a, c1, c2, b]; polygon: vertices. */
  pts: Point[]
  /** Right-button shapes swap outline and fill colors. */
  swap: boolean
}

type Drag =
  | { type: 'create'; start: Point }
  | { type: 'box'; handle: Handle; start: Point; box: Box }
  | { type: 'point'; index: number }
  | { type: 'move'; start: Point; orig: Point[] }

function geometryOf(s: LiveShape): ShapeGeometry {
  if (s.kind === 'line') return { paths: [s.pts.slice(0, 2)], closed: false }
  if (s.kind === 'curve') return curveGeometry(s.pts[0], s.pts[1], s.pts[2], s.pts[3])
  if (s.kind === 'polygon') return { paths: [s.pts], closed: true }
  const b = s.box!
  const local = shapeGeometry(s.kind, { x: -b.w / 2, y: -b.h / 2, w: b.w, h: b.h })
  return { closed: local.closed, paths: local.paths.map((path) => path.map((p) => toWorld(b, p))) }
}

class ShapeTool implements Tool {
  readonly id = 'shape' as const
  live: LiveShape | null = null
  private drag: Drag | null = null
  private polyDraft: Point[] | null = null
  private polyHover: Point | null = null
  private buf: HTMLCanvasElement | null = null
  private outlineEngine = new StrokeEngine(1, 1)
  private unsub: (() => void) | null = null

  activate(): void {
    this.unsub = useUi.subscribe((s, prev) => {
      if (s.options.shape === prev.options.shape && s.primary === prev.primary && s.secondary === prev.secondary) return
      // Picking another shape while one is live converts it, like in Paint.
      const kind = s.options.shape.kind
      if (this.live && kind !== this.live.kind && !POINT_KINDS.includes(kind) && this.live.box) this.live.kind = kind
      editor.invalidate()
    })
  }

  deactivate(): void {
    this.unsub?.()
    this.unsub = null
    this.commit()
    this.polyDraft = null
  }

  cursor(e: ToolPointer | null): string {
    if (e && this.live) {
      const h = this.hit(e)
      if (h?.type === 'box') return handleCursor(h.handle, this.live.box!.angle)
      if (h?.type === 'point') return 'pointer'
      if (h?.type === 'move') return 'move'
    }
    return 'crosshair'
  }

  private hit(e: Point): { type: 'box'; handle: Handle } | { type: 'point'; index: number } | { type: 'move' } | null {
    const s = this.live
    if (!s) return null
    const tol = handleTolerance()
    if (s.box) {
      const h = hitBox(s.box, e, tol, rotateOffset())
      return h ? { type: 'box', handle: h } : null
    }
    for (let i = 0; i < s.pts.length; i++) if (dist(s.pts[i], e) <= tol * 1.2) return { type: 'point', index: i }
    const g = geometryOf(s)
    const width = ui().options.shape.strokeWidth
    for (const path of g.paths) {
      for (let i = 1; i < path.length; i++) {
        if (segmentDistance(e, path[i - 1], path[i]) <= Math.max(tol, width / 2 + 2 / editor.view.zoom)) return { type: 'move' }
      }
    }
    if (s.kind === 'polygon') {
      const b = boundsOf(s.pts)
      if (b && e.x >= b.x && e.x <= b.x + b.w && e.y >= b.y && e.y <= b.y + b.h) return { type: 'move' }
    }
    return null
  }

  down(e: ToolPointer): void {
    const kind = ui().options.shape.kind
    if (this.polyDraft) {
      const first = this.polyDraft[0]
      if (this.polyDraft.length > 2 && dist(first, e) <= handleTolerance() * 1.5) {
        this.finishPolygon()
      } else {
        this.polyDraft.splice(this.polyDraft.length - 1, 0, { x: e.x, y: e.y })
      }
      editor.invalidate()
      return
    }
    if (this.live) {
      const h = this.hit(e)
      if (h?.type === 'box') {
        this.drag = { type: 'box', handle: h.handle, start: { x: e.x, y: e.y }, box: { ...this.live.box! } }
        return
      }
      if (h?.type === 'point') {
        this.drag = { type: 'point', index: h.index }
        return
      }
      if (h?.type === 'move') {
        this.drag = { type: 'move', start: { x: e.x, y: e.y }, orig: this.live.pts.map((p) => ({ ...p })) }
        return
      }
      this.commit()
    }
    if (!editor.canPaint(editor.activeLayer)) return
    const p = { x: e.x, y: e.y }
    const swap = e.button === 2
    if (kind === 'polygon') {
      this.polyDraft = [p, { ...p }]
      this.live = null
      editor.invalidate()
      return
    }
    this.live = POINT_KINDS.includes(kind)
      ? { kind, box: null, pts: kind === 'curve' ? [p, { ...p }, { ...p }, { ...p }] : [p, { ...p }], swap }
      : { kind, box: { cx: p.x, cy: p.y, w: 0, h: 0, angle: 0 }, pts: [], swap }
    this.drag = { type: 'create', start: p }
    editor.emit('tool')
  }

  move(e: ToolPointer): void {
    const s = this.live, d = this.drag
    if (!s || !d) return
    if (d.type === 'create') {
      if (s.box) {
        const end: Point = e.shift ? squareFrom(d.start, e) : { x: e.x, y: e.y }
        // Alt draws from the center outwards.
        const start = e.alt ? { x: 2 * d.start.x - end.x, y: 2 * d.start.y - end.y } : d.start
        s.box = { cx: (start.x + end.x) / 2, cy: (start.y + end.y) / 2, w: end.x - start.x, h: end.y - start.y, angle: 0 }
      } else {
        const end = e.shift ? snap45(d.start, e) : { x: e.x, y: e.y }
        if (s.kind === 'curve') {
          s.pts = [d.start, lerp(d.start, end, 1 / 3), lerp(d.start, end, 2 / 3), end]
        } else s.pts = [d.start, end]
      }
    } else if (d.type === 'box') {
      s.box = dragBox(d.box, d.handle, d.start, e, { keepAspect: e.shift, fromCenter: e.alt, snapAngle: e.shift })
    } else if (d.type === 'point') {
      const anchor = s.kind === 'line' ? s.pts[1 - d.index] : null
      s.pts[d.index] = e.shift && anchor ? snap45(anchor, e) : { x: e.x, y: e.y }
    } else if (d.type === 'move') {
      const dx = e.x - d.start.x, dy = e.y - d.start.y
      s.pts = d.orig.map((p) => ({ x: p.x + dx, y: p.y + dy }))
    }
    editor.invalidate()
  }

  up(): void {
    const d = this.drag
    this.drag = null
    if (d?.type === 'create' && this.live) {
      const s = this.live
      const size = s.box ? Math.max(Math.abs(s.box.w), Math.abs(s.box.h)) : dist(s.pts[0], s.pts[s.pts.length - 1])
      if (size * editor.view.zoom < 3) {
        this.live = null
        editor.emit('tool')
      }
    }
    editor.invalidate()
  }

  hover(e: ToolPointer): void {
    if (this.polyDraft) {
      const last = this.polyDraft.length - 1
      const prev = this.polyDraft[last - 1]
      this.polyDraft[last] = e.shift && prev ? snap45(prev, e) : { x: e.x, y: e.y }
      this.polyHover = { x: e.x, y: e.y }
      editor.invalidate()
    }
  }

  doubleClick(): void {
    if (this.polyDraft) this.finishPolygon()
  }

  private finishPolygon(): void {
    const pts = this.polyDraft!.slice(0, -1)
    this.polyDraft = null
    this.polyHover = null
    // Drop the duplicate vertex a double-click adds.
    const clean = pts.filter((p, i) => i === 0 || dist(p, pts[i - 1]) > 0.5)
    if (clean.length >= 3) {
      this.live = { kind: 'polygon', box: null, pts: clean, swap: false }
      editor.emit('tool')
    }
    editor.invalidate()
  }

  key(e: KeyboardEvent): boolean {
    if (e.key === 'Enter') {
      if (this.polyDraft) this.finishPolygon()
      else this.commit()
      return true
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && (this.live || this.polyDraft)) {
      this.cancel()
      return true
    }
    return false
  }

  commit(): void {
    const s = this.live
    if (!s) return
    this.live = null
    this.drag = null
    const label = SHAPES.find((x) => x.id === s.kind)?.label ?? 'Shape'
    editor.editPixels(label, (ctx) => this.renderShape(ctx, s))
    editor.emit('tool')
  }

  cancel(): boolean {
    if (!this.live && !this.polyDraft) return false
    this.live = null
    this.polyDraft = null
    this.drag = null
    editor.invalidate()
    editor.emit('tool')
    return true
  }

  hasPreview(): boolean {
    return !!this.live || (!!this.polyDraft && this.polyDraft.length > 1)
  }

  preview(ctx: CanvasRenderingContext2D): void {
    const s = this.live ?? (this.polyDraft ? { kind: 'polygon' as const, box: null, pts: this.polyDraft, swap: false } : null)
    if (!s) return
    editor.paintClipped(ctx, (c) => this.renderShape(c, s, !!this.polyDraft))
  }

  /** Renders the shape; returns the touched rectangle. */
  private renderShape(ctx: CanvasRenderingContext2D, s: LiveShape, open = false): Rect | null {
    const st = ui()
    const o = st.options.shape
    const stroke = s.swap ? st.secondary : st.primary
    const fillC = s.swap ? st.primary : st.secondary
    const g = geometryOf(s)
    if (open) g.closed = false
    let outline = o.outline
    // A shape with neither outline nor fill would be invisible.
    if (outline === 'none' && (o.fill === 'none' || !g.closed)) outline = 'solid'
    const w = o.strokeWidth

    if (!this.buf || this.buf.width !== editor.width || this.buf.height !== editor.height) {
      this.buf = createCanvas(editor.width, editor.height)
      this.outlineEngine.resize(editor.width, editor.height)
    }
    const b = ctx2d(this.buf)
    b.clearRect(0, 0, editor.width, editor.height)
    const path = pathFromGeometry(g)
    if (o.fill === 'solid' && g.closed) {
      b.fillStyle = toCss(fillC)
      b.fill(path)
    }
    if (outline === 'solid' || outline === 'dashed' || outline === 'dotted') {
      b.lineWidth = w
      b.lineJoin = 'round'
      b.lineCap = outline === 'dotted' ? 'round' : s.kind === 'line' || s.kind === 'curve' ? 'round' : 'butt'
      if (outline === 'dashed') b.setLineDash([w * 3, w * 2])
      if (outline === 'dotted') b.setLineDash([0.001, w * 2])
      b.strokeStyle = toCss(stroke)
      b.stroke(path)
      b.setLineDash([])
    } else if (outline !== 'none') {
      const style: StrokeStyle = { kind: outline, color: stroke, size: w, hardness: 0.85, opacity: 1, pressureSize: false, pressureOpacity: false }
      for (const pts of g.paths) {
        const line = resample(pts, Math.max(1, w * 0.25), g.closed)
        if (line.length < 2) continue
        this.outlineEngine.begin(style, { ...line[0], p: 1 })
        for (let i = 1; i < line.length; i++) this.outlineEngine.add({ ...line[i], p: 1 })
        this.outlineEngine.end()
        this.outlineEngine.composite(b, style, null)
      }
    }
    ctx.save()
    ctx.globalAlpha = o.opacity
    ctx.drawImage(this.buf, 0, 0)
    ctx.restore()
    const all = g.paths.flat()
    const r = boundsOf(all)
    if (!r) return null
    const pad = w + 4
    return { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 }
  }

  overlay(ctx: CanvasRenderingContext2D): void {
    if (this.polyDraft) {
      for (const p of this.polyDraft.slice(0, -1)) drawHandle(ctx, editor.docToScreen(p.x, p.y), 'square')
      const first = this.polyDraft[0]
      if (this.polyHover && this.polyDraft.length > 3 && dist(first, this.polyHover) <= handleTolerance() * 1.5) {
        drawHandle(ctx, editor.docToScreen(first.x, first.y), 'round', true)
      }
      return
    }
    const s = this.live
    if (!s || this.drag?.type === 'create') return
    if (s.box) {
      drawBoxHandles(ctx, s.box)
      return
    }
    if (s.kind === 'curve') {
      drawGuidePath(ctx, [s.pts[0], s.pts[1]])
      drawGuidePath(ctx, [s.pts[3], s.pts[2]])
    }
    s.pts.forEach((p, i) => {
      const control = s.kind === 'curve' && (i === 1 || i === 2)
      drawHandle(ctx, editor.docToScreen(p.x, p.y), control ? 'diamond' : s.kind === 'polygon' ? 'square' : 'round')
    })
  }
}

function lerp(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const len = dx * dx + dy * dy
  const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t))
}

export const shapeTool = new ShapeTool()
