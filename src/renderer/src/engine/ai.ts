// Executes AI commands arriving over the bridge (from the MCP server). Every
// change goes through the editor's history, tagged as AI, so the user can
// undo anything the AI does.

import { create } from 'zustand'
import type { BridgeRequest, BridgeStatus } from '@shared/ipc'
import type {
  BlendName, BrushKind, BrushStrokeSpec, CanvasImageResult, GradientSpec, PaintSpec, ShadowSpec, ShapeOp
} from '@shared/protocol'
import { BRUSH_KINDS, SHAPE_OP_TYPES } from '@shared/protocol'
import { editor } from './editor'
import { parseColor, toCss, toHex, type RGBA } from './color'
import { StrokeEngine, type StrokeStyle } from './brushes'
import { pathFromGeometry, shapeGeometry } from './shapes'
import { floodRegion, paintMask } from './fill'
import { clamp, createCanvas, ctx2d, unionRect, type Point, type Rect } from './geom'
import { BLEND_MODES, Layer, type BlendMode } from './layer'
import {
  baseName, decodeImage, encodeProject, exportImageBytes, formatFromPath, openPath, saveToPath
} from './io'
import { FILTERS, applyFilter, removeBackground } from './filters'
import { threeApi, type Object3DSpec } from '../three/api'
import { ui, type ShapeKind } from '../state/store'

// ── Connection status (read by the status bar and Connect dialog) ─────────

export interface AiStatus {
  connected: boolean
  clients: string[]
  port: number | null
}

export const useAiStatus = create<AiStatus>(() => ({ connected: false, clients: [], port: null }))

// ── Helpers ───────────────────────────────────────────────────────────────

type Params = Record<string, unknown>

class AiError extends Error {}

function fail(message: string): never {
  throw new AiError(message)
}

function color(value: unknown, field: string): RGBA {
  const c = typeof value === 'string' ? parseColor(value) : null
  if (!c) fail(`${field}: "${String(value)}" is not a color. Use a CSS color such as "#3366ff", "rgb(51 102 255)", "hsl(220 100% 60%)" or "tomato".`)
  return c
}

function num(value: unknown, field: string, fallback?: number): number {
  if (value === undefined || value === null) {
    if (fallback === undefined) fail(`${field} is required.`)
    return fallback
  }
  const n = Number(value)
  if (!Number.isFinite(n)) fail(`${field} must be a number.`)
  return n
}

function primaryCss(): string {
  return toHex(ui().primary, true)
}

const BLEND_TO_OP: Record<BlendName, GlobalCompositeOperation> = {
  normal: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
  'color-dodge': 'color-dodge',
  'color-burn': 'color-burn',
  'hard-light': 'hard-light',
  'soft-light': 'soft-light',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity',
  erase: 'destination-out'
}

function layerBlend(name: unknown): BlendMode {
  if (name === undefined) return 'source-over'
  const op = BLEND_TO_OP[name as BlendName]
  if (!op || op === 'destination-out') fail(`blend "${String(name)}" can't be used for a layer. Use one of: ${BLEND_MODES.map((b) => blendName(b.id)).join(', ')}.`)
  return op as BlendMode
}

function blendName(b: BlendMode): string {
  return b === 'source-over' ? 'normal' : b
}

function layerInfo(l: Layer): Record<string, unknown> {
  return {
    id: l.id,
    name: l.name,
    index: editor.layers.indexOf(l),
    kind: l.kind === '3d' ? '3d' : '2d',
    visible: l.visible,
    opacity: +l.opacity.toFixed(3),
    blend: blendName(l.blend),
    locked: l.locked,
    active: l === editor.activeLayer
  }
}

function resolveLayer(ref: unknown): Layer {
  if (ref === undefined || ref === null || ref === '') return editor.activeLayer
  const layers = editor.layers
  if (typeof ref === 'number') {
    const l = layers[ref]
    if (!l) fail(`There is no layer at index ${ref}. Indexes run from 0 (bottom) to ${layers.length - 1}.`)
    return l
  }
  const s = String(ref)
  const byId = layers.find((l) => l.id === s)
  if (byId) return byId
  const byName = layers.filter((l) => l.name.toLowerCase() === s.toLowerCase())
  if (byName.length) return byName[byName.length - 1]
  if (/^\d+$/.test(s) && layers[Number(s)]) return layers[Number(s)]
  fail(`No layer named "${s}". Layers (bottom to top): ${layers.map((l) => `"${l.name}"`).join(', ')}.`)
}

/** The layer an AI drawing goes to; never fails, creates a layer if needed. */
function paintTarget(ref: unknown): Layer {
  if (editor.floating) editor.commitFloating()
  if (ref !== undefined && ref !== null && ref !== '') {
    const l = resolveLayer(ref)
    if (!editor.canPaint(l, true)) {
      const why = l.locked ? 'locked' : l.kind === '3d' ? 'a 3D layer' : 'hidden'
      fail(`Layer "${l.name}" is ${why}, so it can't be drawn on. Pick another layer or unlock/show it with update_layer.`)
    }
    return l
  }
  const active = editor.activeLayer
  if (editor.canPaint(active, true)) return active
  return editor.addLayer({ name: 'AI drawing' })
}

let clientLabel = 'AI'

function point(r: Rect | Point | null, verb = 'drawing'): void {
  if (!r) return
  const p = 'w' in r ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : r
  editor.pointAi(clamp(p.x, 0, editor.width), clamp(p.y, 0, editor.height), `${clientLabel} is ${verb}`)
}

function round(r: Rect | null): Record<string, number> | null {
  return r ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.w), height: Math.round(r.h) } : null
}

/** Draws on a layer with one undo step; reports where pixels changed. */
function draw(label: string, layerRef: unknown, fn: (ctx: CanvasRenderingContext2D) => Rect | null): Record<string, unknown> {
  const layer = paintTarget(layerRef)
  let bounds: Rect | null = null
  const changed = editor.editPixels(
    `AI: ${label}`,
    (ctx) => {
      bounds = fn(ctx)
      return bounds
    },
    { layer, clip: false }
  )
  point(bounds)
  const result: Record<string, unknown> = { layer: layer.name, layer_id: layer.id, bounds: round(bounds) }
  if (!changed) result.note = `Nothing landed on the ${editor.width}x${editor.height} canvas; check the coordinates.`
  return result
}

function rotatedBounds(r: Rect, deg: number, center: Point): Rect {
  if (!deg) return r
  const a = (deg * Math.PI) / 180
  const cos = Math.cos(a), sin = Math.sin(a)
  const pts = [
    { x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y + r.h }
  ].map((p) => ({
    x: center.x + (p.x - center.x) * cos - (p.y - center.y) * sin,
    y: center.y + (p.x - center.x) * sin + (p.y - center.y) * cos
  }))
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y)
  const x = Math.min(...xs), y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

function pad(r: Rect, n: number): Rect {
  return { x: r.x - n, y: r.y - n, w: r.w + n * 2, h: r.h + n * 2 }
}

function makePaint(ctx: CanvasRenderingContext2D, spec: PaintSpec, b: Rect, field: string): string | CanvasGradient {
  if (typeof spec === 'string') return toCss(color(spec, field))
  const g = spec as GradientSpec
  if (!g || !Array.isArray(g.stops) || g.stops.length < 2) fail(`${field}: a gradient needs at least two stops.`)
  let grad: CanvasGradient
  if (g.type === 'radial') {
    const cx = g.cx ?? b.x + b.w / 2, cy = g.cy ?? b.y + b.h / 2
    const r = Math.max(0.5, g.r ?? Math.max(b.w, b.h) / 2)
    grad = ctx.createRadialGradient(cx, cy, Math.max(0, g.r0 ?? 0), cx, cy, r)
  } else {
    const x1 = g.x1 ?? b.x, y1 = g.y1 ?? b.y
    grad = ctx.createLinearGradient(x1, y1, g.x2 ?? x1, g.y2 ?? b.y + b.h)
  }
  g.stops.forEach((s, i) => grad.addColorStop(clamp(num(s.offset, `${field}.stops[${i}].offset`), 0, 1), toCss(color(s.color, `${field}.stops[${i}].color`))))
  return grad
}

function applyShadow(ctx: CanvasRenderingContext2D, s: ShadowSpec | undefined): number {
  if (!s) return 0
  ctx.shadowColor = toCss(color(s.color ?? 'rgba(0,0,0,0.35)', 'shadow.color'))
  ctx.shadowBlur = Math.max(0, s.blur ?? 8)
  ctx.shadowOffsetX = s.offset_x ?? 0
  ctx.shadowOffsetY = s.offset_y ?? 4
  return ctx.shadowBlur * 1.5 + Math.max(Math.abs(ctx.shadowOffsetX), Math.abs(ctx.shadowOffsetY))
}

// ── Geometry ──────────────────────────────────────────────────────────────

interface SmoothPt {
  x: number
  y: number
  p?: number
}

/** Catmull-Rom curve through the points, sampled every ~3 px. */
function smoothPoints<T extends SmoothPt>(pts: T[], closed: boolean): SmoothPt[] {
  if (pts.length < 3) return pts
  const n = pts.length
  const get = (i: number): T => (closed ? pts[(i + n) % n] : pts[clamp(i, 0, n - 1)])
  const out: SmoothPt[] = []
  const segs = closed ? n : n - 1
  for (let i = 0; i < segs; i++) {
    const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2)
    const steps = Math.max(2, Math.ceil(Math.hypot(p2.x - p1.x, p2.y - p1.y) / 3))
    for (let s = 0; s < steps; s++) {
      const t = s / steps, t2 = t * t, t3 = t2 * t
      const f = (a: number, b: number, c: number, d: number): number =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3)
      out.push({
        x: f(p0.x, p1.x, p2.x, p3.x),
        y: f(p0.y, p1.y, p2.y, p3.y),
        p: p1.p !== undefined && p2.p !== undefined ? p1.p + (p2.p - p1.p) * t : undefined
      })
    }
  }
  if (!closed) out.push(pts[n - 1])
  return out
}

function boundsOfPts(pts: SmoothPt[]): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const p of pts) {
    x0 = Math.min(x0, p.x)
    y0 = Math.min(y0, p.y)
    x1 = Math.max(x1, p.x)
    y1 = Math.max(y1, p.y)
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function polyPath(pts: SmoothPt[], closed: boolean): Path2D {
  const path = new Path2D()
  pts.forEach((p, i) => (i === 0 ? path.moveTo(p.x, p.y) : path.lineTo(p.x, p.y)))
  if (closed) path.closePath()
  return path
}

const SVG_NS = 'http://www.w3.org/2000/svg'
let measurePath: SVGPathElement | null = null

function svgPathBounds(d: string): Rect | null {
  if (!measurePath) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('width', '0')
    svg.setAttribute('height', '0')
    svg.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none'
    measurePath = document.createElementNS(SVG_NS, 'path')
    svg.appendChild(measurePath)
    document.body.appendChild(svg)
  }
  measurePath.setAttribute('d', d)
  try {
    const b = measurePath.getBBox()
    return { x: b.x, y: b.y, w: b.width, h: b.height }
  } catch {
    return null
  }
}

function boxOf(op: ShapeOp, i: number): Rect {
  if (op.x !== undefined && op.y !== undefined && op.width !== undefined && op.height !== undefined) {
    return { x: op.x, y: op.y, w: op.width, h: op.height }
  }
  if (op.cx !== undefined && op.cy !== undefined && (op.r !== undefined || op.rx !== undefined)) {
    const rx = op.rx ?? op.r!, ry = op.ry ?? op.r ?? rx
    return { x: op.cx - rx, y: op.cy - ry, w: rx * 2, h: ry * 2 }
  }
  fail(`shapes[${i}] (${op.type}) needs x, y, width and height (or cx, cy and r).`)
}

function starPoints(cx: number, cy: number, r: number, inner: number, spikes: number): SmoothPt[] {
  const pts: SmoothPt[] = []
  for (let k = 0; k < spikes * 2; k++) {
    const a = -Math.PI / 2 + (k * Math.PI) / spikes
    const rad = k % 2 === 0 ? r : inner
    pts.push({ x: cx + Math.cos(a) * rad, y: cy + Math.sin(a) * rad })
  }
  return pts
}

function cloudPath(b: Rect): Path2D {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, rx = b.w / 2, ry = b.h / 2
  const bumps = 8
  const path = new Path2D()
  for (let i = 0; i <= bumps; i++) {
    const a0 = (i / bumps) * Math.PI * 2, a1 = ((i + 1) / bumps) * Math.PI * 2
    const p0 = { x: cx + Math.cos(a0) * rx * 0.78, y: cy + Math.sin(a0) * ry * 0.7 }
    const p1 = { x: cx + Math.cos(a1) * rx * 0.78, y: cy + Math.sin(a1) * ry * 0.7 }
    const mid = (a0 + a1) / 2
    const c = { x: cx + Math.cos(mid) * rx * 1.08, y: cy + Math.sin(mid) * ry * 1.05 }
    if (i === 0) path.moveTo(p0.x, p0.y)
    if (i < bumps) path.quadraticCurveTo(c.x, c.y, p1.x, p1.y)
  }
  path.closePath()
  return path
}

const BOX_SHAPES: Partial<Record<ShapeOp['type'], ShapeKind>> = {
  triangle: 'triangle',
  right_triangle: 'right-triangle',
  diamond: 'diamond',
  pentagon: 'pentagon',
  hexagon: 'hexagon',
  heart: 'heart',
  lightning: 'lightning'
}

function buildShape(op: ShapeOp, i: number): { path: Path2D; bounds: Rect; closed: boolean } {
  const where = `shapes[${i}]`
  switch (op.type) {
    case 'rect': {
      const b = boxOf(op, i)
      const x = Math.min(b.x, b.x + b.w), y = Math.min(b.y, b.y + b.h), w = Math.abs(b.w), h = Math.abs(b.h)
      const path = new Path2D()
      if (op.corner_radius) path.roundRect(x, y, w, h, Math.min(op.corner_radius, w / 2, h / 2))
      else path.rect(x, y, w, h)
      return { path, bounds: { x, y, w, h }, closed: true }
    }
    case 'ellipse':
    case 'circle': {
      let cx: number, cy: number, rx: number, ry: number
      if (op.cx !== undefined && op.cy !== undefined) {
        cx = op.cx
        cy = op.cy
        rx = num(op.rx ?? op.r, `${where}.rx/r`)
        ry = op.type === 'circle' ? rx : num(op.ry ?? op.r ?? rx, `${where}.ry`)
      } else {
        const b = boxOf(op, i)
        cx = b.x + b.w / 2
        cy = b.y + b.h / 2
        rx = Math.abs(b.w / 2)
        ry = Math.abs(b.h / 2)
      }
      const path = new Path2D()
      path.ellipse(cx, cy, Math.abs(rx), Math.abs(ry), 0, 0, Math.PI * 2)
      return { path, bounds: { x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 }, closed: true }
    }
    case 'line': {
      const x1 = num(op.x1, `${where}.x1`), y1 = num(op.y1, `${where}.y1`)
      const x2 = num(op.x2, `${where}.x2`), y2 = num(op.y2, `${where}.y2`)
      const path = new Path2D()
      path.moveTo(x1, y1)
      path.lineTo(x2, y2)
      return { path, bounds: boundsOfPts([{ x: x1, y: y1 }, { x: x2, y: y2 }]), closed: false }
    }
    case 'polyline':
    case 'polygon': {
      const closed = op.type === 'polygon'
      const raw = (op.points ?? []).map(([x, y]) => ({ x, y }))
      if (raw.length < (closed ? 3 : 2)) fail(`${where}: a ${op.type} needs at least ${closed ? 3 : 2} points.`)
      const pts = op.smooth ? smoothPoints(raw, closed) : raw
      return { path: polyPath(pts, closed), bounds: boundsOfPts(pts), closed }
    }
    case 'path': {
      if (!op.d?.trim()) fail(`${where}: a path needs "d" (SVG path data).`)
      const bounds = svgPathBounds(op.d)
      if (!bounds || (bounds.w === 0 && bounds.h === 0)) fail(`${where}: the path data draws nothing. Check its syntax, e.g. "M 10 10 L 90 40 Z".`)
      return { path: new Path2D(op.d), bounds, closed: true }
    }
    case 'star':
    case 'regular_polygon': {
      const b = boxOf(op, i)
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2, r = Math.min(Math.abs(b.w), Math.abs(b.h)) / 2
      const pts =
        op.type === 'star'
          ? starPoints(cx, cy, r, op.inner_r ?? r * 0.45, op.spikes ?? 5)
          : Array.from({ length: op.sides ?? 6 }, (_, k) => {
              const a = -Math.PI / 2 + (k * Math.PI * 2) / (op.sides ?? 6)
              return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r }
            })
      return { path: polyPath(pts, true), bounds: boundsOfPts(pts), closed: true }
    }
    case 'cloud': {
      const b = boxOf(op, i)
      return { path: cloudPath(b), bounds: b, closed: true }
    }
    case 'arrow': {
      const b = boxOf(op, i)
      const kind = `arrow-${op.direction ?? 'right'}` as ShapeKind
      return { path: pathFromGeometry(shapeGeometry(kind, b)), bounds: b, closed: true }
    }
    default: {
      const kind = BOX_SHAPES[op.type]
      if (!kind) fail(`${where}: unknown shape type "${String(op.type)}". Use one of: ${SHAPE_OP_TYPES.join(', ')}.`)
      const b = boxOf(op, i)
      return { path: pathFromGeometry(shapeGeometry(kind, b)), bounds: b, closed: true }
    }
  }
}

function drawShape(ctx: CanvasRenderingContext2D, op: ShapeOp, i: number): Rect {
  const { path, bounds, closed } = buildShape(op, i)
  const isLine = op.type === 'line'
  let fill = op.fill
  let stroke = op.stroke
  if (fill === undefined && stroke === undefined) {
    if (isLine || op.type === 'polyline') stroke = primaryCss()
    else fill = primaryCss()
  }
  const strokeWidth = op.stroke_width ?? (stroke !== undefined && stroke !== 'none' ? 2 : 0)
  const center = { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 }

  ctx.save()
  ctx.globalAlpha = clamp(op.opacity ?? 1, 0, 1)
  ctx.globalCompositeOperation = op.blend ? BLEND_TO_OP[op.blend] ?? 'source-over' : 'source-over'
  if (op.rotation) {
    ctx.translate(center.x, center.y)
    ctx.rotate((op.rotation * Math.PI) / 180)
    ctx.translate(-center.x, -center.y)
  }
  const shadowPad = applyShadow(ctx, op.shadow)
  if (fill !== undefined && fill !== 'none' && !isLine) {
    ctx.fillStyle = makePaint(ctx, fill, bounds, `shapes[${i}].fill`)
    ctx.fill(path)
  }
  if (stroke !== undefined && stroke !== 'none' && strokeWidth > 0) {
    ctx.lineWidth = strokeWidth
    ctx.lineCap = op.line_cap ?? (closed ? 'butt' : 'round')
    ctx.lineJoin = op.line_join ?? 'round'
    if (op.dash?.length) ctx.setLineDash(op.dash)
    ctx.strokeStyle = makePaint(ctx, stroke, bounds, `shapes[${i}].stroke`)
    ctx.stroke(path)
  }
  ctx.restore()
  return rotatedBounds(pad(bounds, strokeWidth + shadowPad + 2), op.rotation ?? 0, center)
}

// ── Brush strokes ─────────────────────────────────────────────────────────

let strokeEngine: StrokeEngine | null = null
let engineSize = ''

function engine(): StrokeEngine {
  const key = `${editor.width}x${editor.height}`
  if (!strokeEngine) strokeEngine = new StrokeEngine(editor.width, editor.height)
  else if (key !== engineSize) strokeEngine.resize(editor.width, editor.height)
  engineSize = key
  return strokeEngine
}

function strokePoints(spec: BrushStrokeSpec, i: number, smooth: boolean, taper: boolean): { x: number; y: number; p: number }[] {
  if (!Array.isArray(spec.points) || spec.points.length === 0) fail(`strokes[${i}] needs at least one point.`)
  const raw: SmoothPt[] = spec.points.map((pt, k) => {
    if (!Array.isArray(pt) || pt.length < 2) fail(`strokes[${i}].points[${k}] must be [x, y] or [x, y, pressure].`)
    return { x: num(pt[0], `strokes[${i}].points[${k}][0]`), y: num(pt[1], `strokes[${i}].points[${k}][1]`), p: pt[2] === undefined ? undefined : clamp(Number(pt[2]), 0, 1) }
  })
  const hasPressure = raw.some((p) => p.p !== undefined)
  const pts = smooth && raw.length > 2 ? smoothPoints(raw, false) : raw
  if (hasPressure || !taper || pts.length < 3) return pts.map((p) => ({ x: p.x, y: p.y, p: p.p ?? 1 }))
  // Taper both ends by distance along the stroke.
  const cum = [0]
  for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y))
  const total = cum[cum.length - 1] || 1
  return pts.map((p, k) => {
    const s = cum[k] / total
    return { x: p.x, y: p.y, p: 0.3 + 0.7 * Math.min(1, s / 0.15, (1 - s) / 0.15) }
  })
}

// ── Text ──────────────────────────────────────────────────────────────────

function fontString(family: string | undefined, size: number, bold?: boolean, italic?: boolean): string {
  const fam = family?.trim() || 'Instrument Sans Variable'
  const quoted = /[,"']/.test(fam) ? fam : `"${fam}"`
  return `${italic ? 'italic ' : ''}${bold ? '700' : '400'} ${size}px ${quoted}, system-ui, sans-serif`
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number | undefined): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    if (!maxWidth) {
      out.push(para)
      continue
    }
    let line = ''
    for (const word of para.split(/(\s+)/)) {
      const next = line + word
      if (line.trim() && ctx.measureText(next).width > maxWidth) {
        out.push(line.trimEnd())
        line = word.trimStart()
      } else line = next
    }
    out.push(line)
  }
  return out
}

// ── Command handlers ──────────────────────────────────────────────────────

const ANCHORS: Record<string, Point> = {
  'top-left': { x: 0, y: 0 }, top: { x: 0.5, y: 0 }, 'top-right': { x: 1, y: 0 },
  left: { x: 0, y: 0.5 }, center: { x: 0.5, y: 0.5 }, right: { x: 1, y: 0.5 },
  'bottom-left': { x: 0, y: 1 }, bottom: { x: 0.5, y: 1 }, 'bottom-right': { x: 1, y: 1 }
}

function canvasInfo(): Record<string, unknown> {
  let objects3d: unknown[] = []
  let presets: string[] = []
  try {
    objects3d = threeApi.listObjects()
    presets = threeApi.presets
  } catch {
    /* 3D module unavailable */
  }
  let filters: unknown[] = []
  try {
    filters = FILTERS.map((f) => ({
      id: f.id,
      label: f.label,
      group: f.group,
      description: f.description,
      params: f.params.map((p) => ({ key: p.key, min: p.min, max: p.max, default: p.default }))
    }))
  } catch {
    /* filters unavailable */
  }
  return {
    width: editor.width,
    height: editor.height,
    name: editor.name,
    path: editor.path,
    unsaved_changes: editor.dirty,
    active_layer: editor.activeLayer.id,
    layers: editor.layers.map(layerInfo),
    colors: { primary: toHex(ui().primary, true), secondary: toHex(ui().secondary, true) },
    selection: round(editor.selection?.bounds ?? null),
    brushes: BRUSH_KINDS,
    shape_types: SHAPE_OP_TYPES,
    filters,
    objects_3d: objects3d,
    lighting_presets: presets
  }
}

const handlers: Record<string, (p: Params) => unknown | Promise<unknown>> = {
  get_canvas_info: () => canvasInfo(),

  new_canvas: (p) => {
    const w = Math.round(clamp(num(p.width, 'width'), 1, 8192))
    const h = Math.round(clamp(num(p.height, 'height'), 1, 8192))
    const bg = p.background === undefined ? 'white' : String(p.background)
    const fill = bg === 'transparent' ? null : color(bg, 'background')
    // Undoable, unlike File > New: the user's previous picture is one undo away.
    editor.structural('AI: New canvas', () => {
      const layer = new Layer(w, h, 'Background')
      if (fill && fill.a > 0) {
        layer.ctx.fillStyle = toCss(fill)
        layer.ctx.fillRect(0, 0, w, h)
        layer.paper = fill.a >= 1
      }
      editor.layers = [layer]
      editor.activeId = layer.id
      editor.width = w
      editor.height = h
      editor.selection = null
    })
    editor.setDocInfo(typeof p.name === 'string' && p.name.trim() ? p.name.trim() : 'Untitled', null)
    editor.fitToWindow()
    point({ x: w / 2, y: h / 2 }, 'setting up')
    return { width: w, height: h, layers: editor.layers.map(layerInfo) }
  },

  draw_shapes: (p) => {
    const shapes = p.shapes as ShapeOp[]
    if (!Array.isArray(shapes) || shapes.length === 0) fail('shapes must be a non-empty array.')
    const label = typeof p.label === 'string' && p.label ? p.label : shapes.length === 1 ? shapeLabel(shapes[0].type) : `${shapes.length} shapes`
    return { drawn: shapes.length, ...draw(label, p.layer, (ctx) => {
      let all: Rect | null = null
      shapes.forEach((op, i) => {
        all = unionRect(all, drawShape(ctx, op, i))
      })
      return all
    }) }
  },

  draw_svg: async (p) => {
    const markup = String(p.svg ?? '').trim()
    if (!/<svg[\s>]/i.test(markup)) fail('svg must be full SVG markup starting with <svg …>.')
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml')
    const err = doc.querySelector('parsererror')
    if (err) fail(`The SVG could not be parsed: ${(err.textContent ?? '').trim().slice(0, 240)}`)
    const root = doc.documentElement
    if (root.localName !== 'svg') fail('The root element must be <svg>.')
    // These can taint the canvas or run code; images drawn from SVG never need them.
    root.querySelectorAll('foreignObject, script, iframe').forEach((n) => n.remove())
    root.setAttribute('xmlns', SVG_NS)
    const attr = (n: string): number | undefined => {
      const v = root.getAttribute(n)
      if (!v || v.trim().endsWith('%')) return undefined
      const f = parseFloat(v)
      return Number.isFinite(f) && f > 0 ? f : undefined
    }
    const vb = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number)
    const iw = attr('width') ?? (vb && vb[2] > 0 ? vb[2] : editor.width)
    const ih = attr('height') ?? (vb && vb[3] > 0 ? vb[3] : editor.height)
    if (!vb) root.setAttribute('viewBox', `0 0 ${iw} ${ih}`)
    const pw = p.width === undefined ? undefined : num(p.width, 'width')
    const ph = p.height === undefined ? undefined : num(p.height, 'height')
    const w = pw ?? (ph ? (ph * iw) / ih : iw)
    const h = ph ?? (pw ? (pw * ih) / iw : ih)
    root.setAttribute('width', String(w))
    root.setAttribute('height', String(h))
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' }))
    const img = new Image()
    try {
      img.src = url
      await img.decode()
    } catch {
      fail('The SVG could not be rendered. Check that it is valid, self-contained SVG.')
    } finally {
      URL.revokeObjectURL(url)
    }
    const x = num(p.x, 'x', 0), y = num(p.y, 'y', 0)
    const label = typeof p.label === 'string' && p.label ? p.label : 'SVG illustration'
    return draw(label, p.layer, (ctx) => {
      ctx.globalAlpha = clamp(num(p.opacity, 'opacity', 1), 0, 1)
      ctx.drawImage(img, x, y, w, h)
      return { x, y, w, h }
    })
  },

  draw_brush_stroke: (p) => {
    const strokes = p.strokes as BrushStrokeSpec[]
    if (!Array.isArray(strokes) || strokes.length === 0) fail('strokes must be a non-empty array.')
    const defBrush = (p.brush as BrushKind | undefined) ?? 'round'
    const defColor = p.color === undefined ? ui().primary : color(p.color, 'color')
    const defSize = num(p.size, 'size', 8)
    const defOpacity = clamp(num(p.opacity, 'opacity', 1), 0, 1)
    const smooth = p.smooth !== false
    const taper = p.taper !== false
    const prepared = strokes.map((s, i) => {
      const brush = s.brush ?? defBrush
      if (!BRUSH_KINDS.includes(brush)) fail(`strokes[${i}].brush "${String(brush)}" is unknown. Use one of: ${BRUSH_KINDS.join(', ')}.`)
      const style: StrokeStyle = {
        kind: brush,
        color: s.color === undefined ? defColor : color(s.color, `strokes[${i}].color`),
        size: clamp(s.size ?? defSize, 0.5, 500),
        hardness: 0.8,
        opacity: clamp(s.opacity ?? defOpacity, 0, 1),
        pressureSize: true,
        pressureOpacity: false
      }
      return { style, pts: strokePoints(s, i, smooth, taper) }
    })
    const label = typeof p.label === 'string' && p.label ? p.label : `${prepared.length === 1 ? 'Brush stroke' : `${prepared.length} brush strokes`}`
    const eng = engine()
    return draw(label, p.layer, (ctx) => {
      let all: Rect | null = null
      for (const { style, pts } of prepared) {
        eng.begin(style, pts[0])
        for (let k = 1; k < pts.length; k++) eng.add(pts[k])
        eng.end()
        all = unionRect(all, eng.composite(ctx, style, null))
      }
      return all
    })
  },

  draw_text: async (p) => {
    const text = String(p.text ?? '')
    if (!text) fail('text is required.')
    const size = clamp(num(p.size, 'size', 48), 1, 2000)
    const font = fontString(p.font as string | undefined, size, !!p.bold, !!p.italic)
    try {
      await document.fonts.load(font, text)
    } catch {
      /* system font; nothing to load */
    }
    const x = num(p.x, 'x'), y = num(p.y, 'y')
    const align = (p.align as CanvasTextAlign | undefined) ?? 'left'
    const lineH = size * num(p.line_height, 'line_height', 1.2)
    return draw('Text', p.layer, (ctx) => {
      ctx.font = font
      ctx.textAlign = align
      ctx.textBaseline = 'top'
      const lines = wrapLines(ctx, text, p.max_width === undefined ? undefined : num(p.max_width, 'max_width'))
      const width = Math.max(...lines.map((l) => ctx.measureText(l).width))
      const left = align === 'center' ? x - width / 2 : align === 'right' ? x - width : x
      const box = { x: left, y, w: width, h: lines.length * lineH }
      ctx.globalAlpha = clamp(num(p.opacity, 'opacity', 1), 0, 1)
      const rot = num(p.rotation, 'rotation', 0)
      if (rot) {
        ctx.translate(x, y)
        ctx.rotate((rot * Math.PI) / 180)
        ctx.translate(-x, -y)
      }
      const shadowPad = applyShadow(ctx, p.shadow as ShadowSpec | undefined)
      ctx.fillStyle = p.color === undefined ? primaryCss() : makePaint(ctx, p.color as PaintSpec, box, 'color')
      const sw = p.stroke !== undefined ? num(p.stroke_width, 'stroke_width', Math.max(1, size / 16)) : 0
      lines.forEach((line, i) => {
        if (sw > 0) {
          ctx.lineWidth = sw
          ctx.lineJoin = 'round'
          ctx.strokeStyle = toCss(color(p.stroke, 'stroke'))
          ctx.strokeText(line, x, y + i * lineH)
        }
        ctx.fillText(line, x, y + i * lineH)
      })
      return rotatedBounds(pad(box, sw + shadowPad + size * 0.25), rot, { x, y })
    })
  },

  fill_area: (p) => {
    const fillColor = color(p.color, 'color')
    const layer = paintTarget(p.layer)
    const source = p.sample_all_layers ? editor.flattened() : layer.canvas
    const region = floodRegion(source, num(p.x, 'x'), num(p.y, 'y'), num(p.tolerance, 'tolerance', 15), p.contiguous !== false)
    if (!region) fail(`(${p.x}, ${p.y}) is outside the ${editor.width}x${editor.height} canvas.`)
    return draw('Fill', layer.id, (ctx) => {
      paintMask(ctx, region, fillColor)
      return region.bounds
    })
  },

  fill_gradient: (p) => {
    const g = p.gradient as GradientSpec
    if (!g || typeof g !== 'object') fail('gradient is required.')
    const box = {
      x: num(p.x, 'x', 0),
      y: num(p.y, 'y', 0),
      w: num(p.width, 'width', editor.width - num(p.x, 'x', 0)),
      h: num(p.height, 'height', editor.height - num(p.y, 'y', 0))
    }
    return draw('Gradient', p.layer, (ctx) => {
      ctx.globalAlpha = clamp(num(p.opacity, 'opacity', 1), 0, 1)
      if (p.blend) ctx.globalCompositeOperation = BLEND_TO_OP[p.blend as BlendName] ?? 'source-over'
      ctx.fillStyle = makePaint(ctx, g, box, 'gradient')
      if (p.shape === 'ellipse') {
        ctx.beginPath()
        ctx.ellipse(box.x + box.w / 2, box.y + box.h / 2, Math.abs(box.w / 2), Math.abs(box.h / 2), 0, 0, Math.PI * 2)
        ctx.fill()
      } else ctx.fillRect(box.x, box.y, box.w, box.h)
      return box
    })
  },

  apply_filter: (p) => {
    const id = String(p.filter ?? '')
    const def = FILTERS.find((f) => f.id === id)
    if (!def) fail(`Unknown filter "${id}". Available: ${FILTERS.map((f) => f.id).join(', ')}.`)
    requirePaintableActive()
    const given = (p.params ?? {}) as Record<string, number>
    const params: Record<string, number> = {}
    for (const prm of def.params) {
      const v = given[prm.key] ?? prm.default
      params[prm.key] = clamp(Number(v), prm.min, prm.max)
    }
    const unknown = Object.keys(given).filter((k) => !def.params.some((prm) => prm.key === k))
    point({ x: editor.width / 2, y: editor.height / 2 }, `applying ${def.label.toLowerCase()}`)
    const ok = applyFilter(id, params)
    return { applied: ok, filter: id, params, layer: editor.activeLayer.name, ...(unknown.length ? { ignored_params: unknown } : {}) }
  },

  remove_background: (p) => {
    requirePaintableActive()
    point({ x: editor.width / 2, y: editor.height / 2 }, 'removing the background')
    const ok = removeBackground(clamp(num(p.tolerance, 'tolerance', 20), 0, 100), clamp(num(p.feather, 'feather', 1), 0, 50))
    return { applied: ok, layer: editor.activeLayer.name }
  },

  add_layer: (p) => {
    const blend = layerBlend(p.blend)
    const layer = editor.addLayer({ name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : undefined })
    const patch: Partial<Pick<Layer, 'opacity' | 'blend'>> = {}
    if (p.opacity !== undefined) patch.opacity = clamp(num(p.opacity, 'opacity'), 0, 1)
    if (p.blend !== undefined) patch.blend = blend
    if (Object.keys(patch).length) editor.setLayerProps(layer.id, patch, 'AI: Layer properties')
    return layerInfo(layer)
  },

  update_layer: (p) => {
    const layer = resolveLayer(p.layer)
    const patch: Partial<Pick<Layer, 'name' | 'visible' | 'opacity' | 'blend' | 'locked'>> = {}
    if (typeof p.name === 'string' && p.name.trim()) patch.name = p.name.trim()
    if (typeof p.visible === 'boolean') patch.visible = p.visible
    if (p.opacity !== undefined) patch.opacity = clamp(num(p.opacity, 'opacity'), 0, 1)
    if (p.blend !== undefined) patch.blend = layerBlend(p.blend)
    if (typeof p.locked === 'boolean') patch.locked = p.locked
    if (Object.keys(patch).length) editor.setLayerProps(layer.id, patch, 'AI: Layer properties')
    if (p.move_to !== undefined) editor.moveLayer(layer.id, Math.round(num(p.move_to, 'move_to')))
    if (p.select) editor.setActiveLayer(layer.id)
    return layerInfo(layer)
  },

  delete_layer: (p) => {
    const layer = resolveLayer(p.layer)
    if (editor.layers.length <= 1) fail('The image must keep at least one layer. Use clear_layer instead.')
    editor.deleteLayer(layer.id)
    return { deleted: layer.name, layers: editor.layers.map(layerInfo) }
  },

  merge_down: (p) => {
    const layer = resolveLayer(p.layer)
    const idx = editor.layers.indexOf(layer)
    if (idx <= 0) fail(`"${layer.name}" is the bottom layer; there is nothing below to merge into.`)
    if (editor.layers[idx - 1].kind === '3d') fail('The layer below is a 3D layer; layers can only merge into a 2D layer.')
    editor.mergeDown(layer.id)
    return { layers: editor.layers.map(layerInfo) }
  },

  clear_layer: (p) => {
    const layer = resolveLayer(p.layer)
    if (!editor.canPaint(layer, true)) fail(`Layer "${layer.name}" is locked, hidden or 3D, so it can't be cleared.`)
    const fill = p.color === undefined ? null : color(p.color, 'color')
    return draw(fill ? 'Fill layer' : 'Clear layer', layer.id, (ctx) => {
      ctx.clearRect(0, 0, editor.width, editor.height)
      if (fill) {
        ctx.fillStyle = toCss(fill)
        ctx.fillRect(0, 0, editor.width, editor.height)
      }
      return { x: 0, y: 0, w: editor.width, h: editor.height }
    })
  },

  transform_image: (p) => {
    const kinds = { rotate_cw: 'cw', rotate_ccw: 'ccw', rotate_180: '180', flip_horizontal: 'flip-h', flip_vertical: 'flip-v' } as const
    const kind = kinds[p.operation as keyof typeof kinds]
    if (!kind) fail(`operation must be one of: ${Object.keys(kinds).join(', ')}.`)
    editor.commitPending()
    // Whole-image transform: a user selection would limit it to the selection.
    if (editor.selection) editor.setSelection(null)
    editor.rotateImage(kind)
    return { width: editor.width, height: editor.height }
  },

  resize_image: (p) => {
    let w = p.width === undefined ? undefined : num(p.width, 'width')
    let h = p.height === undefined ? undefined : num(p.height, 'height')
    if (p.scale_percent !== undefined) {
      const k = num(p.scale_percent, 'scale_percent') / 100
      w = editor.width * k
      h = editor.height * k
    }
    if (w === undefined && h === undefined) fail('Give width, height or scale_percent.')
    const keep = p.keep_aspect !== false
    if (w === undefined) w = keep ? (editor.width * h!) / editor.height : editor.width
    if (h === undefined) h = keep ? (editor.height * w) / editor.width : editor.height
    editor.resizeImage(w, h, num(p.skew_x, 'skew_x', 0), num(p.skew_y, 'skew_y', 0), 'AI: Resize image')
    return { width: editor.width, height: editor.height }
  },

  resize_canvas: (p) => {
    const anchor = ANCHORS[String(p.anchor ?? 'top-left')]
    if (!anchor) fail(`anchor must be one of: ${Object.keys(ANCHORS).join(', ')}.`)
    const bg = p.background === undefined || p.background === 'transparent' ? null : color(p.background, 'background')
    editor.resizeCanvas(num(p.width, 'width'), num(p.height, 'height'), anchor, bg, 'AI: Canvas size')
    return { width: editor.width, height: editor.height }
  },

  crop: (p) => {
    const r = { x: num(p.x, 'x'), y: num(p.y, 'y'), w: num(p.width, 'width'), h: num(p.height, 'height') }
    if (r.x >= editor.width || r.y >= editor.height || r.x + r.w <= 0 || r.y + r.h <= 0) {
      fail(`That rectangle is outside the ${editor.width}x${editor.height} canvas.`)
    }
    editor.cropTo(r, 'AI: Crop')
    return { width: editor.width, height: editor.height }
  },

  add_3d_object: (p) => {
    const spec = spec3d(p, true) as Object3DSpec
    const { id } = threeApi.addObject(spec)
    point({ x: spec.x, y: spec.y }, 'sculpting')
    return { id, ...spec }
  },

  update_3d_object: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required. get_canvas_info lists 3D objects.')
    const patch = spec3d(p, false)
    threeApi.updateObject(id, patch)
    const obj = threeApi.listObjects().find((o: { id: string }) => o.id === id)
    if (obj) point({ x: obj.x, y: obj.y }, 'sculpting')
    return obj ?? { id }
  },

  remove_3d_object: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required.')
    threeApi.removeObject(id)
    return { removed: id }
  },

  set_3d_lighting: (p) => {
    const preset = String(p.preset ?? '')
    if (!threeApi.presets.includes(preset)) fail(`Unknown lighting preset "${preset}". Available: ${threeApi.presets.join(', ')}.`)
    threeApi.setLighting(preset, {
      direction: p.direction === undefined ? undefined : num(p.direction, 'direction'),
      intensity: p.intensity === undefined ? undefined : num(p.intensity, 'intensity')
    })
    return { preset }
  },

  undo: (p) => stepHistory('undo', p),
  redo: (p) => stepHistory('redo', p),

  set_colors: (p) => {
    if (p.primary !== undefined) ui().setPrimary(color(p.primary, 'primary'))
    if (p.secondary !== undefined) ui().setSecondary(color(p.secondary, 'secondary'))
    return { primary: toHex(ui().primary, true), secondary: toHex(ui().secondary, true) }
  },

  get_canvas_image: (p): CanvasImageResult => {
    const src = p.layer !== undefined ? resolveLayer(p.layer).canvas : editor.flattened()
    const max = clamp(num(p.max_size, 'max_size', 1024), 64, 2048)
    const scale = Math.min(1, max / Math.max(src.width, src.height))
    const w = Math.max(1, Math.round(src.width * scale)), h = Math.max(1, Math.round(src.height * scale))
    const out = createCanvas(w, h)
    const c = ctx2d(out)
    const bg = (p.background as string | undefined) ?? 'checker'
    if (bg === 'white') {
      c.fillStyle = '#fff'
      c.fillRect(0, 0, w, h)
    } else if (bg === 'checker') {
      const s = 12
      for (let y = 0; y < h; y += s) {
        for (let x = 0; x < w; x += s) {
          c.fillStyle = ((x / s + y / s) & 1) === 0 ? '#ffffff' : '#e6e6e6'
          c.fillRect(x, y, s, s)
        }
      }
    }
    c.imageSmoothingQuality = 'high'
    c.drawImage(src, 0, 0, w, h)
    const data = out.toDataURL('image/png').replace(/^data:image\/png;base64,/, '')
    return { mimeType: 'image/png', data, width: w, height: h, canvas_width: editor.width, canvas_height: editor.height, scale: +scale.toFixed(4) }
  },

  save_image: async (p) => {
    const path = String(p.path ?? '')
    const format = formatFromPath(path)
    if (!format) fail('The file name must end in .png, .jpg, .jpeg, .webp, .bmp or .sxp.')
    const api = window.sxpaint
    if (!api) fail('Saving needs the sxpaint desktop app.')
    point({ x: editor.width / 2, y: editor.height / 2 }, 'saving')
    if (!editor.path) {
      // An untitled picture adopts the file, as Save as would.
      await saveToPath(path)
    } else {
      const bytes = format === 'sxp' ? await encodeProject() : await exportImageBytes(format)
      await api.writeFile(path, bytes)
      void api.addRecentFile(path)
    }
    ui().toast(`${clientLabel} saved ${baseName(path)}`, 'ai')
    return { saved: path, format, width: editor.width, height: editor.height, layers_kept: format === 'sxp' }
  },

  open_image: async (p) => {
    const path = String(p.path ?? '')
    const api = window.sxpaint
    if (!api) fail('Opening files needs the sxpaint desktop app.')
    if (p.as_layer) {
      const file = await api.readFile(path)
      if (!file) fail(`Couldn't read ${path}. Check that the file exists.`)
      const img = await decodeImage(file.data, /\.svg$/i.test(path) ? 'image/svg+xml' : undefined)
      const x = num(p.x, 'x', 0), y = num(p.y, 'y', 0)
      const pw = p.width === undefined ? undefined : num(p.width, 'width')
      const ph = p.height === undefined ? undefined : num(p.height, 'height')
      const w = pw ?? (ph ? (ph * img.width) / img.height : img.width)
      const h = ph ?? (pw ? (pw * img.height) / img.width : img.height)
      const layer = editor.addLayer({ name: baseName(path).replace(/\.[^.]+$/, '') })
      const res = draw(`Insert ${baseName(path)}`, layer.id, (ctx) => {
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(img, x, y, w, h)
        return { x, y, w, h }
      })
      return { ...res, image_width: img.width, image_height: img.height }
    }
    if (editor.dirty && !p.discard_unsaved) {
      fail('The current picture has unsaved changes. Ask the user whether to discard them (then call again with discard_unsaved: true), save first with save_image, or use as_layer: true to add the image as a layer.')
    }
    await openPath(path)
    return canvasInfo()
  }
}

function shapeLabel(type: string): string {
  const s = type.replace(/_/g, ' ')
  return s[0].toUpperCase() + s.slice(1)
}

function requirePaintableActive(): void {
  if (editor.floating) editor.commitFloating()
  const l = editor.activeLayer
  if (!editor.canPaint(l, true)) {
    const why = l.locked ? 'locked' : l.kind === '3d' ? 'a 3D layer' : 'hidden'
    fail(`The active layer "${l.name}" is ${why}. Select a 2D layer first with update_layer { layer, select: true }.`)
  }
}

function spec3d(p: Params, full: boolean): Partial<Object3DSpec> {
  const out: Partial<Object3DSpec> = {}
  const keys = ['shape', 'x', 'y', 'z', 'size', 'width', 'height', 'depth', 'rotation', 'finish', 'points', 'edge'] as const
  for (const k of keys) if (p[k] !== undefined) (out as Record<string, unknown>)[k] = p[k]
  if (p.color !== undefined) out.color = toHex(color(p.color, 'color'))
  if (full) {
    if (!out.shape) fail('shape is required.')
    num(p.x, 'x')
    num(p.y, 'y')
    if (out.shape === 'doodle' && (!Array.isArray(out.points) || out.points.length < 3)) {
      fail('A doodle needs at least 3 points outlining its shape.')
    }
  }
  return out
}

function stepHistory(kind: 'undo' | 'redo', p: Params): Record<string, unknown> {
  const steps = clamp(Math.round(num(p.steps, 'steps', 1)), 1, 50)
  const h = editor.history
  const labels: string[] = []
  for (let i = 0; i < steps; i++) {
    if (kind === 'undo') {
      if (!h.canUndo) break
      labels.push(h.entries[h.index - 1].label)
      editor.undo()
    } else {
      if (!h.canRedo) break
      labels.push(h.entries[h.index].label)
      editor.redo()
    }
  }
  if (labels.length === 0) return { [kind === 'undo' ? 'undone' : 'redone']: [], note: `Nothing to ${kind}.` }
  return { [kind === 'undo' ? 'undone' : 'redone']: labels }
}

// ── Bridge plumbing ───────────────────────────────────────────────────────

const queue: BridgeRequest[] = []
let running = false
let idleTimer: number | null = null
let hideTimer: number | null = null

function clearTimers(): void {
  if (idleTimer) clearTimeout(idleTimer)
  if (hideTimer) clearTimeout(hideTimer)
  idleTimer = hideTimer = null
}

async function pump(): Promise<void> {
  const api = window.sxpaint
  if (running || !api) return
  running = true
  clearTimers()
  try {
    while (queue.length) {
      const req = queue.shift()!
      clientLabel = (req.client || 'AI').slice(0, 40)
      try {
        const handler = handlers[req.method]
        if (!handler) fail(`Unknown method "${req.method}".`)
        const result = await editor.asAi(() => handler(req.params ?? {}))
        api.sendBridgeResponse({ id: req.id, result: result ?? { ok: true } })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!(err instanceof AiError)) console.error(`[ai] ${req.method} failed`, err)
        api.sendBridgeResponse({ id: req.id, error: message })
      }
    }
  } finally {
    running = false
    idleTimer = window.setTimeout(() => editor.aiIdle(), 1500)
    hideTimer = window.setTimeout(() => editor.hideAi(), 6000)
  }
}

function applyStatus(s: BridgeStatus, initial: boolean): void {
  const prev = useAiStatus.getState().clients
  if (!initial) {
    for (const name of s.clients) {
      if (!prev.includes(name) && name !== 'AI client') ui().toast(`${name} connected`, 'ai')
    }
  }
  useAiStatus.setState({ connected: s.connected, clients: s.clients, port: s.port })
}

/** Starts executing AI commands. Returns a cleanup function. */
export function installAiBridge(): () => void {
  const api = window.sxpaint
  if (!api) return () => {}
  const offReq = api.onBridgeRequest((req) => {
    queue.push(req)
    void pump()
  })
  const offStatus = api.onBridgeStatus((s) => applyStatus(s, false))
  void api.getBridgeStatus().then((s) => applyStatus(s, true))
  api.bridgeReady()
  return () => {
    offReq()
    offStatus()
  }
}
