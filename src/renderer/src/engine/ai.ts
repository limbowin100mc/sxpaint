// Executes AI commands arriving over the bridge (from the MCP server). Every
// change goes through the editor's history, tagged as AI, so the user can
// undo anything the AI does.

import { METAL_FINISHES, METALS } from '../three/metals'
import { create } from 'zustand'
import type { BridgeRequest, BridgeStatus } from '@shared/ipc'
import type {
  BlendName, BrushKind, BrushStrokeSpec, CanvasImageResult, GradientSpec, PaintSpec, ShadowSpec, ShapeOp
} from '@shared/protocol'
import { BRUSH_KINDS, PATTERNS_3D, SHAPE_OP_TYPES, SHAPES_3D, SURFACES_3D } from '@shared/protocol'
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
import { planRender, runRender, type Render3dSpec } from '../three/render-job'
import { checkFinish } from '../three/finish-check'
import { planViews, renderViews, setStudio, type ViewsPlan } from '../three/studio'
import { getPower, readHardware, setPower, type PowerMode } from '../three/resources'
import { lastFit } from '../three/texture-fit'
import { importTool, listAssetsTool, placeAssetTool, planBlenderProcess, planBlenderRender, planExport, planGameVersion, saveAssetTool, sceneById } from '../three/model-tools'
import { checkPrint } from '../three/print'
import { threeApi, trimToPixels, type LightSpec, type Object3DSpec, type PhotoSpec, type ViewSpec } from '../three/api'
import { describeMaterial } from '../three/describe'
import { rigCall } from '../three/rig-api'
import { clipsCall } from '../motion/clips'
import { soundtrackCall } from '../motion/audio'
import { SequenceInputError, sequenceCall, sequenceInfo } from '../motion/sequence-edit'
import { physicsCall, physicsInfo } from '../three/physics'
import { clothCall } from '../three/cloth'
import { smokeCall } from '../three/smoke'
import { allScenes } from '../three/state'
import { bodyApi, loftOut } from '../three/body-tools'
import { buildObject, type BuildSpec } from '../three/workshop/host'
import type { ModifierSpec } from '../three/modeling'
import type { GraphSpec } from '../three/geo/api'
import { graphOut, listNodes } from '../three/geo/edit'
import { readyGraph } from '../three/geo/library'
import { ui, type ShapeKind } from '../state/store'
import {
  animateCamera, animateLayer, animateLayers, animationVocabulary, contactSheet, exportFrames, exportToPath, frameImage,
  setTimeline, timelineInfo
} from '../motion/api'
import { defaultDocMotion } from '../motion/model'
import { MotionInputError } from '../motion/motion'
import { characterCall } from '../three/character-api'
import { pivotOf } from '../motion/render'
import { exportSidebarToFolder } from '../web/api'
import { ComponentExportError, exportWebComponent } from '../web/component'
import { WebExportError } from '../web/sidebar'
import {
  FxInputError, MATTE_MODES, addGeneratorLayer, bakeGenerator, coerceParams, lookEdit, makeGenerator, setClip, updateGenerator
} from '../fx/api'
import { FX_DEFS, FX_LOOKS, defaultFxParams, fxDef } from '../fx/defs'
import { GEN_DEFS, PARTICLE_PRESETS, genDef } from '../fx/generators'
import { embeddedFontCss, loadFontFile, loadGoogleFont, loadedFamilies } from './fonts'
import { newId } from './geom'
import { MAX_WAIT_S, cancelJob, findJob, jobInfo, latestJob, runningJob, startJob, waitForJob, type JobContext } from './jobs'
import type { MatteMode } from './layer'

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
    active: l === editor.activeLayer,
    ...(l.fx.length ? { effects: l.fx.map((f) => ({ id: f.id, type: f.type, ...(f.on ? {} : { on: false }) })) } : {}),
    ...(l.clip ? { clip: true } : {}),
    ...(l.matte ? { matte: { layer: editor.layerById(l.matte.layer)?.name ?? l.matte.layer, mode: l.matte.mode } } : {}),
    ...(l.generator ? { generator: l.generator.type } : {})
  }
}

/** A layer's effects with every setting, for the AI. */
function fxInfo(l: Layer): Record<string, unknown> {
  return {
    ...layerInfo(l),
    effects: l.fx.map((f) => ({ id: f.id, type: f.type, on: f.on, ...f.params })),
    ...(l.generator ? { generator: { type: l.generator.type, ...l.generator.params } } : {})
  }
}

/** Runs effect code, turning its input errors into AI-facing errors. */
function viaFx<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof FxInputError || err instanceof MotionInputError) fail(err.message)
    throw err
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

function fontString(family: string | undefined, size: number, bold?: boolean, italic?: boolean, weight?: number): string {
  const fam = family?.trim() || 'Instrument Sans Variable'
  const quoted = /[,"']/.test(fam) ? fam : `"${fam}"`
  const w = weight !== undefined ? Math.round(clamp(weight, 100, 900)) : bold ? 700 : 400
  return `${italic ? 'italic ' : ''}${w} ${size}px ${quoted}, system-ui, sans-serif`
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

/**
 * draw_text with `split`: every letter, word or line on its own layer, laid
 * out exactly as the whole text would be, so they can be animated one after
 * another (kinetic typography). One undo step.
 */
function splitText(
  p: Params, text: string, font: string, size: number, x: number, y: number, align: CanvasTextAlign, lineH: number, spacing: number
): Record<string, unknown> {
  const mode = p.split as 'letters' | 'words' | 'lines'
  const m = ctx2d(createCanvas(1, 1))
  m.font = font
  if (spacing) m.letterSpacing = `${spacing}px`
  const lines = wrapLines(m, text, p.max_width === undefined ? undefined : num(p.max_width, 'max_width'))
  const pieces: { text: string; x: number; y: number }[] = []
  lines.forEach((line, i) => {
    const lw = m.measureText(line).width
    const left = align === 'center' ? x - lw / 2 : align === 'right' || align === 'end' ? x - lw : x
    const top = y + i * lineH
    if (mode === 'lines') {
      if (line.trim()) pieces.push({ text: line, x: left, y: top })
      return
    }
    if (mode === 'words') {
      for (const w of line.matchAll(/\S+/g)) pieces.push({ text: w[0], x: left + m.measureText(line.slice(0, w.index)).width, y: top })
      return
    }
    let prefix = ''
    for (const ch of Array.from(line)) {
      if (ch.trim()) pieces.push({ text: ch, x: left + m.measureText(prefix).width, y: top })
      prefix += ch
    }
  })
  if (!pieces.length) fail('The text has nothing to split.')
  if (pieces.length > 300) fail(`That makes ${pieces.length} layers; split by words or lines instead (at most 300).`)
  const width = Math.max(...lines.map((l) => m.measureText(l).width))
  const left = align === 'center' ? x - width / 2 : align === 'right' || align === 'end' ? x - width : x
  const box = { x: left, y, w: width, h: lines.length * lineH }
  const base = (typeof p.name === 'string' && p.name.trim() ? p.name.trim() : text.replace(/\s+/g, ' ').slice(0, 24)) || 'Text'
  const created: Layer[] = []
  editor.structural(`AI: Split text into ${mode}`, () => {
    let idx = editor.layers.indexOf(editor.activeLayer)
    for (const pc of pieces) {
      const l = new Layer(editor.width, editor.height, `${base} · ${pc.text}`.slice(0, 60))
      const ctx = l.ctx
      ctx.save()
      ctx.font = font
      if (spacing) ctx.letterSpacing = `${spacing}px`
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.globalAlpha = clamp(num(p.opacity, 'opacity', 1), 0, 1)
      applyShadow(ctx, p.shadow as ShadowSpec | undefined)
      ctx.fillStyle = p.color === undefined ? primaryCss() : makePaint(ctx, p.color as PaintSpec, box, 'color')
      if (p.stroke !== undefined) {
        ctx.lineWidth = num(p.stroke_width, 'stroke_width', Math.max(1, size / 16))
        ctx.lineJoin = 'round'
        ctx.strokeStyle = toCss(color(p.stroke, 'stroke'))
        ctx.strokeText(pc.text, pc.x, pc.y)
      }
      ctx.fillText(pc.text, pc.x, pc.y)
      ctx.restore()
      l.touch()
      editor.layers.splice(++idx, 0, l)
      created.push(l)
    }
    editor.activeId = created[created.length - 1].id
  })
  point(box)
  return {
    split: mode,
    count: created.length,
    layers: created.map((l) => ({ id: l.id, name: l.name })),
    bounds: round(box),
    next: 'Animate them in sequence with animate_layer { layers: [ids…], stagger: 0.04, presets: [{ name: "rise" }] }.'
  }
}

// ── Command handlers ──────────────────────────────────────────────────────

const ANCHORS: Record<string, Point> = {
  'top-left': { x: 0, y: 0 }, top: { x: 0.5, y: 0 }, 'top-right': { x: 1, y: 0 },
  left: { x: 0, y: 0.5 }, center: { x: 0.5, y: 0.5 }, right: { x: 1, y: 0.5 },
  'bottom-left': { x: 0, y: 1 }, bottom: { x: 0.5, y: 1 }, 'bottom-right': { x: 1, y: 1 }
}

type Listed3D = ReturnType<typeof threeApi.listObjects>[number]

/**
 * A 3D object as most answers need it: every setting, but the outline, holes,
 * profile and path as point counts. A detailed logo outline is thousands of
 * numbers, and echoing it back on every edit wastes the AI's context.
 */
function lean3d(o: Listed3D): Record<string, unknown> {
  const { points, holes, profile, path, ...rest } = o
  const out: Record<string, unknown> = { ...rest }
  const geometry: Record<string, number> = {}
  if (points) geometry.outline_points = points.length
  if (holes?.length) geometry.holes = holes.length
  if (profile) geometry.profile_points = profile.length
  if (path) geometry.path_points = path.length
  if (Object.keys(geometry).length) out.geometry = geometry
  if (o.shape !== 'sweep' && o.width !== undefined && o.height !== undefined) {
    // Before rotation; enough to place things next to each other.
    const r = (v: number): number => Math.round(v * 10) / 10
    out.box = { left: r(o.x - o.width / 2), top: r(o.y - o.height / 2), right: r(o.x + o.width / 2), bottom: r(o.y + o.height / 2) }
  }
  // Constraints and bones move it from where its data puts it: say where it is drawn.
  if ((o as { constraints?: unknown[] }).constraints?.length || (o as { skin?: unknown }).skin) {
    const b = threeApi.drawnBox(o.id)
    if (b) out.drawn_box = b
  }
  return out
}

/** Full detail when `geometry` is true, the lean form otherwise. */
function shown3d(o: Listed3D, geometry: unknown): Record<string, unknown> {
  return geometry === true ? { ...o } : lean3d(o)
}

function canvasInfo(geometry3d = false): Record<string, unknown> {
  let objects3d: unknown[] = []
  let presets: string[] = []
  let finishes: string[] = []
  let render3d: unknown = null
  let groups3d: unknown[] = []
  let physics3d: unknown[] = []
  let lights3d: unknown[] = []
  let cameras3d: unknown[] = []
  let view3d: unknown = null
  let world3d: unknown = null
  try {
    objects3d = threeApi.listObjects().map((o) => shown3d(o, geometry3d))
    groups3d = threeApi.listGroups()
    physics3d = allScenes().flatMap((s) => {
      const info = physicsInfo(s)
      return info ? [{ layer: s.layer.id, ...info }] : []
    })
    lights3d = threeApi.listLights()
    cameras3d = threeApi.listCameras()
    view3d = threeApi.viewInfo()
    world3d = threeApi.lightingInfo()
    presets = threeApi.presets
    finishes = threeApi.finishes
    render3d = threeApi.renderSettings()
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
    groups_3d: groups3d,
    ...(physics3d.length ? { physics_3d: physics3d } : {}),
    lights_3d: lights3d,
    ...(cameras3d.length ? { cameras_3d: cameras3d } : {}),
    view_3d: view3d,
    lighting_3d: world3d,
    lighting_presets: presets,
    finishes_3d: finishes,
    shapes_3d: SHAPES_3D,
    patterns_3d: PATTERNS_3D,
    surfaces_3d: SURFACES_3D,
    render_3d: render3d,
    animation: { ...timelineInfo(), ...animationVocabulary() },
    layer_effects: FX_DEFS.map((d) => ({
      type: d.type,
      group: d.group,
      description: d.hint,
      params: d.params.map((p) => ({
        name: p.key,
        kind: p.kind,
        default: p.def,
        ...(p.min !== undefined && p.kind === 'number' ? { min: p.min, max: p.max } : {}),
        ...(p.options ? { options: p.options.map((o) => o.value) } : {})
      }))
    })),
    effect_looks: FX_LOOKS.map((l) => ({ name: l.id, description: l.hint })),
    generators: GEN_DEFS.map((d) => ({
      type: d.type,
      description: d.hint,
      params: d.params.map((p) => ({ name: p.key, kind: p.kind, default: p.def, ...(p.options ? { options: p.options.map((o) => o.value) } : {}) }))
    })),
    particle_styles: Object.keys(PARTICLE_PRESETS),
    loaded_fonts: loadedFamilies()
  }
}

/**
 * Runs long work as a job. The request waits up to wait_seconds (default and
 * most MAX_WAIT_S; 0 with background: true) and answers with the result if the
 * job finished, or with the job's id and progress if it is still running.
 */
async function asJob(method: string, p: Params, run: (job: JobContext) => Promise<unknown>): Promise<unknown> {
  const wait = p.background === true ? 0 : clamp(num(p.wait_seconds, 'wait_seconds', MAX_WAIT_S), 0, MAX_WAIT_S)
  const job = startJob(method, run)
  await waitForJob(job, wait)
  if (job.status === 'done') return job.result
  if (job.status === 'failed') fail(job.error ?? `${method} failed.`)
  if (job.status === 'cancelled') fail(`${method} was cancelled.`)
  return jobInfo(job)
}

/** Runs motion code, turning its input errors into AI-facing errors. */
async function viaMotion<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof MotionInputError) fail(err.message)
    throw err
  }
}

/** The tiles parameter of unwrap_uv and paint_3d. */
function tilesOf(v: unknown): number | undefined {
  if (v === undefined) return undefined
  const n = num(v, 'tiles')
  if (![1, 4, 9, 16].includes(n)) fail('tiles must be 1, 4, 9 or 16.')
  return n
}

/** Methods a batch can't hold: jobs (they may outlive the call), files that replace the document, and the job tools. */
const NOT_IN_BATCH = new Set([
  'batch', 'undo', 'redo', 'get_job', 'cancel_job', 'open_image', 'blender_process', 'blender_render', 'export_3d', 'export_animation', 'export_frames',
  'export_web_sidebar', 'export_web_component', 'import_3d', 'render_3d', 'render_views', 'simulate', 'cloth', 'smoke', 'game_version_3d', 'character_3d'
])

/** A string that is exactly "$<step>" or "$<step>.<field>..." stands for that part of an earlier step's answer. */
const STEP_REF = /^\$(\d+)((?:\.[A-Za-z0-9_]+)*)$/

function resolveRefs(v: unknown, results: unknown[], at: number): unknown {
  if (typeof v === 'string') {
    const m = STEP_REF.exec(v)
    if (!m) return v
    const i = Number(m[1])
    if (i >= at) fail(`steps[${at}] refers to "${v}", but step ${i} hasn't run yet: a step can only use earlier ones.`)
    let out: unknown = results[i]
    for (const key of m[2].split('.').slice(1)) {
      if (out === null || typeof out !== 'object' || !(key in (out as Record<string, unknown>))) fail(`steps[${at}] refers to "${v}", but step ${i}'s answer has no ${m[2].slice(1)}.`)
      out = Array.isArray(out) && /^\d+$/.test(key) ? out[Number(key)] : (out as Record<string, unknown>)[key]
    }
    return out
  }
  if (Array.isArray(v)) return v.map((x) => resolveRefs(x, results, at))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, resolveRefs(x, results, at)]))
  return v
}

const handlers: Record<string, (p: Params) => unknown | Promise<unknown>> = {
  get_canvas_info: (p) => canvasInfo(p.geometry_3d === true),

  batch: async (p) => {
    const steps = p.steps
    if (!Array.isArray(steps) || !steps.length) fail('steps must list at least one { method, params }.')
    const list = steps as unknown[]
    if (list.length > 200) fail(`That is ${list.length} steps; a batch holds at most 200.`)
    list.forEach((raw, i) => {
      const st = raw as { method?: unknown }
      if (!raw || typeof raw !== 'object' || typeof st.method !== 'string') fail(`steps[${i}] must be { method, params }.`)
      const method = st.method as string
      if (!handlers[method]) fail(`steps[${i}]: unknown method "${method}".`)
      if (NOT_IN_BATCH.has(method)) fail(`steps[${i}]: ${method} can't go in a batch${method === 'batch' ? '' : ' (it runs as a job or replaces the document); call it on its own'}.`)
    })
    const atomic = p.atomic !== false
    const label = typeof p.label === 'string' && p.label.trim() ? `AI: ${p.label.trim().slice(0, 60)}` : `AI: ${list.length} steps`
    const results: unknown[] = []
    const before = editor.history.index
    let failed: { at: number; method: string; message: string } | null = null
    await editor.bundle(label, async () => {
      for (let i = 0; i < list.length; i++) {
        const st = list[i] as { method: string; params?: unknown }
        try {
          const params = resolveRefs(st.params ?? {}, results, i)
          if (params === null || typeof params !== 'object' || Array.isArray(params)) fail(`steps[${i}].params must be an object.`)
          results.push((await handlers[st.method](params as Params)) ?? { ok: true })
        } catch (err) {
          failed = { at: i, method: st.method, message: err instanceof Error ? err.message : String(err) }
          return
        }
      }
    })
    if (failed) {
      const f = failed as { at: number; method: string; message: string }
      const changed = editor.history.index > before
      if (atomic && changed) editor.undo()
      fail(
        `steps[${f.at}] (${f.method}) failed: ${f.message} ` +
          (atomic ? (changed ? 'Nothing was changed: the steps before it were undone.' : 'Nothing was changed.') : `Steps 0 to ${f.at - 1} stay done, as one undo step.`)
      )
    }
    return { steps: results, done: results.length, undo: editor.history.index > before ? `one step, "${label}"` : 'nothing to undo' }
  },

  new_canvas: (p) => {
    const w = Math.round(clamp(num(p.width, 'width'), 1, 8192))
    const h = Math.round(clamp(num(p.height, 'height'), 1, 8192))
    const bg = p.background === undefined ? 'white' : String(p.background)
    const fill = bg === 'transparent' ? null : color(bg, 'background')
    // Undoable, unlike File > New: the user's previous picture is one undo away.
    // The timeline starts afresh too: the last picture's clips, camera and sound belong to it.
    const from = editor.history.index
    const was = editor.motion, fresh = defaultDocMotion()
    const motion = (m: typeof was) => (): void => {
      editor.motion = m
      editor.emit('motion')
    }
    editor.pushHistory({ label: 'AI: New canvas', bytes: 0, undo: motion(was), redo: motion(fresh) })
    motion(fresh)()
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
    editor.history.squash(from, 'AI: New canvas')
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
    // An SVG drawn as an image can't see the app's fonts: embed the ones it uses.
    const fontCss = await embeddedFontCss(markup)
    if (fontCss) {
      const style = doc.createElementNS(SVG_NS, 'style')
      style.textContent = fontCss
      root.insertBefore(style, root.firstChild)
    }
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

  unwrap_uv: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object to unwrap.')
    try {
      await threeApi.ready()
      return await threeApi.unwrapUv(id, { force: p.force === true, size: p.size === undefined ? undefined : num(p.size, 'size'), tiles: tilesOf(p.tiles) })
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  paint_3d: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object to paint.')
    const specs = (p.strokes as (BrushStrokeSpec & { erase?: boolean })[] | undefined) ?? []
    if (!Array.isArray(specs)) fail('strokes must be an array.')
    const defBrush = (p.brush as BrushKind | undefined) ?? 'round'
    const defColor = p.color === undefined ? ui().primary : color(p.color, 'color')
    const defSize = num(p.size, 'size', 24)
    const defOpacity = clamp(num(p.opacity, 'opacity', 1), 0, 1)
    // Each stroke is drawn flat with the 2D brushes, then projected onto the model.
    const strokes = specs.map((s, i) => {
      const brush = s.brush ?? defBrush
      if (!BRUSH_KINDS.includes(brush)) fail(`strokes[${i}].brush "${String(brush)}" is unknown. Use one of: ${BRUSH_KINDS.join(', ')}.`)
      const style: StrokeStyle = {
        kind: brush,
        color: s.color === undefined ? defColor : color(s.color, `strokes[${i}].color`),
        size: clamp(s.size ?? defSize, 0.5, 800),
        hardness: 0.8,
        opacity: clamp(s.opacity ?? defOpacity, 0, 1),
        pressureSize: true,
        pressureOpacity: false
      }
      const pts = strokePoints(s, i, p.smooth !== false, p.taper !== false)
      const canvas = document.createElement('canvas')
      canvas.width = editor.width
      canvas.height = editor.height
      const eng = engine()
      eng.begin(style, pts[0])
      for (let k = 1; k < pts.length; k++) eng.add(pts[k])
      eng.end()
      eng.composite(canvas.getContext('2d')!, style, null)
      return { canvas, erase: s.erase === true }
    })
    try {
      await threeApi.ready()
      const out = await threeApi.paint3d(id, {
        size: p.texture_size === undefined ? undefined : num(p.texture_size, 'texture_size'),
        tiles: tilesOf(p.tiles),
        add: p.add as never,
        update: p.update as never,
        remove: p.remove as string[] | undefined,
        order: p.order as string[] | undefined,
        clear: p.clear as string[] | undefined,
        target: p.target === undefined ? undefined : String(p.target),
        unwrap: p.unwrap === true,
        strokes
      }, typeof p.label === 'string' && p.label ? p.label : strokes.length ? `Paint on 3D (${strokes.length} stroke${strokes.length === 1 ? '' : 's'})` : 'Paint layers')
      if (strokes.length) point({ x: num((specs[0].points[0] ?? [0])[0], 'x', 0), y: num((specs[0].points[0] ?? [0, 0])[1], 'y', 0) }, 'painting')
      return out
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  edit_mesh: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object to edit.')
    const ops = p.ops as { op?: unknown }[] | undefined
    if (!Array.isArray(ops) || !ops.length) fail('ops is required: a list of edits, such as [{ "op": "select", "facing": "up" }, { "op": "extrude", "distance": 40 }].')
    ops.forEach((o, i) => {
      if (!o || typeof o !== 'object' || typeof o.op !== 'string') fail(`ops[${i}] needs an "op".`)
    })
    try {
      await threeApi.ready()
      const out = await threeApi.editMesh(id, ops as never, typeof p.label === 'string' && p.label ? p.label : `Edit mesh (${ops.map((o) => o.op).filter((o) => o !== 'select').join(', ') || 'select'})`)
      return out
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  shape_keys_3d: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the model.')
    try {
      return threeApi.setShapeKeys(id, p as never)
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e))
    }
  },

  soundtrack: async (p) => {
    try {
      return await soundtrackCall(p as never)
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e))
    }
  },

  edit_sequence: async (p) => {
    try {
      return await sequenceCall(p)
    } catch (e) {
      if (e instanceof SequenceInputError || e instanceof MotionInputError) fail(e.message)
      throw e
    }
  },

  get_sequence: async (p) => {
    try {
      return await sequenceInfo(p)
    } catch (e) {
      if (e instanceof SequenceInputError) fail(e.message)
      throw e
    }
  },

  clips_3d: async (p) => {
    const bvh = p.import_bvh as Record<string, unknown> | undefined
    if (bvh && typeof bvh.path === 'string' && bvh.text === undefined) {
      const api = window.sxpaint
      if (!api) fail('Reading a BVH file needs the sxpaint desktop app.')
      if (!/\.bvh$/i.test(bvh.path)) fail('import_bvh.path should be a .bvh file.')
      const file = await api!.readFile(bvh.path)
      if (!file) fail(`Couldn't read ${bvh.path}. Check that the file exists.`)
      if (file!.data.byteLength > 64 * 1024 * 1024) fail('That BVH file is over 64 MB.')
      p = { ...p, import_bvh: { ...bvh, text: new TextDecoder().decode(file!.data) } }
    }
    try {
      return clipsCall(p as never)
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e))
    }
  },

  rig_3d: (p) => {
    try {
      const out = rigCall(p as never) as { bones?: { now?: { head: number[] } }[] }
      const at = out.bones?.[0]?.now?.head
      if (at) point({ x: at[0], y: at[1] }, 'rigging')
      return out
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e))
    }
  },

  simulate: async (p) => {
    await threeApi.ready()
    return asJob('simulate', p, async (job) => {
      try {
        const out = await physicsCall(p as never, { signal: job.signal, progress: job.progress })
        if (out.baked) ui().toast(`${clientLabel} simulated ${(out.bodies as { active: number }).active} bodies over ${out.frames} frames`, 'ai')
        return out
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') throw e
        return fail(e instanceof Error ? e.message : String(e))
      }
    })
  },

  cloth: async (p) => {
    await threeApi.ready()
    return asJob('cloth', p, async (job) => {
      try {
        const out = await clothCall(p as never, { signal: job.signal, progress: job.progress })
        if (out.frames) ui().toast(`${clientLabel} simulated ${out.kind === 'soft' ? 'a soft body' : 'cloth'} over ${out.frames} frames`, 'ai')
        return out
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') throw e
        return fail(e instanceof Error ? e.message : String(e))
      }
    })
  },

  smoke: async (p) => {
    await threeApi.ready()
    try {
      const out = await smokeCall(p as never)
      if (out.preset) ui().toast(`${clientLabel} added ${out.kind === 'fire' ? 'fire' : 'smoke'} (${out.preset})`, 'ai')
      return out
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e))
    }
  },

  constrain_3d: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object or group to constrain.')
    if (!p.add && !p.update && !p.remove && p.clear !== true) fail('Nothing to do: give add, update, remove or clear.')
    try {
      return threeApi.setConstraints(id, p as never)
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e))
    }
  },

  sculpt_3d: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object to sculpt.')
    const strokes = p.strokes as { points: number[][] }[] | undefined
    if (!Array.isArray(strokes) || !strokes.length) fail('strokes is required: [{ "points": [[x, y], [x, y, pressure], …] }] in canvas pixels.')
    try {
      await threeApi.ready()
      const out = threeApi.sculpt3d(id, {
        brush: String(p.brush ?? 'draw') as never,
        strokes,
        radius: p.radius === undefined ? undefined : num(p.radius, 'radius'),
        strength: p.strength === undefined ? undefined : num(p.strength, 'strength'),
        invert: p.invert === true,
        symmetry: p.symmetry === undefined ? 'x' : (p.symmetry as never),
        detail: p.detail === undefined ? undefined : num(p.detail, 'detail'),
        frontOnly: p.front_only === true,
        ...(typeof p.shape_key === 'string' && p.shape_key.trim() ? { shapeKey: p.shape_key } : {})
      })
      const first = strokes[0].points?.[0]
      if (first) point({ x: num(first[0], 'x', 0), y: num(first[1], 'y', 0) }, 'sculpting')
      return out
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  bake_3d: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object to bake.')
    try {
      await threeApi.ready()
      const out = await threeApi.bake3d(id, {
        occlusion: p.occlusion === true,
        flatten: p.flatten !== false,
        folder: p.folder === undefined ? undefined : String(p.folder),
        maps: p.maps as string[] | undefined,
        rays: p.rays === undefined ? undefined : num(p.rays, 'rays'),
        neighbours: p.neighbours === true,
        from: p.from === undefined ? undefined : String(p.from),
        cage: p.cage === undefined ? undefined : num(p.cage, 'cage'),
        hideFrom: p.hide_from !== false
      })
      ui().toast(`${clientLabel} baked ${out.pictures.length ? out.pictures.join(', ') : 'maps'}`, 'ai')
      return out
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  draw_text: async (p) => {
    const text = String(p.text ?? '')
    if (!text) fail('text is required.')
    const size = clamp(num(p.size, 'size', 48), 1, 2000)
    const font = fontString(p.font as string | undefined, size, !!p.bold, !!p.italic, p.weight === undefined ? undefined : num(p.weight, 'weight'))
    try {
      await document.fonts.load(font, text)
    } catch {
      /* system font; nothing to load */
    }
    const x = num(p.x, 'x'), y = num(p.y, 'y')
    const align = (p.align as CanvasTextAlign | undefined) ?? 'left'
    const lineH = size * num(p.line_height, 'line_height', 1.2)
    const spacing = num(p.letter_spacing, 'letter_spacing', 0)
    if (p.split === 'letters' || p.split === 'words' || p.split === 'lines') return splitText(p, text, font, size, x, y, align, lineH, spacing)
    return draw('Text', p.layer, (ctx) => {
      ctx.font = font
      if (spacing) ctx.letterSpacing = `${spacing}px`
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
    if (typeof p.clip === 'boolean' && p.clip !== layer.clip) viaFx(() => setClip(layer, p.clip as boolean))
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

  add_3d_object: async (p) => {
    if (p.card !== undefined) {
      const c = (typeof p.card === 'string' ? { layer: p.card } : p.card ?? {}) as { layer?: unknown; hide_layer?: unknown }
      if (c.layer === undefined) fail('card needs layer: the 2D layer (id or name) to stand in 3D.')
      const layer = resolveLayer(c.layer)
      const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k))
      const made = await threeApi.addCard({
        layer, x: n('x'), y: n('y'), z: n('z'), finish: typeof p.finish === 'string' ? p.finish : undefined,
        name: typeof p.name === 'string' ? p.name : undefined, hideLayer: c.hide_layer !== false,
        rotation: p.rotation && typeof p.rotation === 'object' ? (p.rotation as { x?: number; y?: number; z?: number }) : undefined
      })
      point({ x: made.box.x + made.box.w / 2, y: made.box.y + made.box.h / 2 }, 'sculpting')
      const obj = threeApi.listObjects().find((o) => o.id === made.id)
      return { id: made.id, kind: 'object', card: { layer: layer.id, hidden: c.hide_layer !== false, box: made.box }, ...(obj ? { name: obj.name, x: obj.x, y: obj.y, z: obj.z, width: obj.width, height: obj.height } : {}) }
    }
    if (p.text !== undefined || p.svg !== undefined || p.image !== undefined) {
      const x = num(p.x, 'x'), y = num(p.y, 'y')
      const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k))
      const s = (k: string): string | undefined => (typeof p[k] === 'string' ? (p[k] as string) : undefined)
      const channel = s('channel')
      if (channel !== undefined && !['alpha', 'dark', 'light'].includes(channel)) fail('channel must be alpha, dark or light.')
      const edge = s('edge')
      const made = await threeApi.addArt({
        x, y, z: n('z'), size: n('size'), depth: n('depth'), bevel: n('bevel'),
        edge: edge === 'soft' ? 'soft' : edge === 'sharp' ? 'sharp' : undefined,
        color: p.color === undefined ? undefined : toHex(color(p.color, 'color')),
        finish: s('finish') as Object3DSpec['finish'], name: s('name'),
        text: p.text === undefined ? undefined : String(p.text), font: s('font'), weight: n('weight'), italic: p.italic === true,
        spacing: n('spacing'), line_height: n('line_height'),
        svg: s('svg'), image: s('image'),
        channel: channel as 'alpha' | 'dark' | 'light' | undefined, threshold: n('threshold'), tolerance: n('tolerance')
      })
      point({ x, y }, 'sculpting')
      const group = made.kind === 'group' ? threeApi.listGroups().find((g) => g.id === made.id) : undefined
      const obj = made.kind === 'object' ? threeApi.listObjects().find((o) => o.id === made.id) : undefined
      return {
        id: made.id,
        kind: made.kind,
        parts: made.parts,
        ...(made.font ? { font: made.font } : {}),
        ...(made.skipped.length ? { left_out: made.skipped } : {}),
        ...(group ? { group } : {}),
        ...(obj ? { object: shown3d(obj, p.geometry) } : {})
      }
    }
    const spec = spec3d(p, true) as Object3DSpec
    const { id } = threeApi.addObject(spec)
    point({ x: spec.x, y: spec.y }, 'sculpting')
    const added = threeApi.listObjects().find((o) => o.id === id)
    return added ? shown3d(added, p.geometry) : { id }
  },

  update_3d_object: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required. get_canvas_info lists 3D objects.')
    if (threeApi.listGroups().some((g) => g.id === id)) {
      const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k))
      return threeApi.updateGroup(id, {
        x: n('x'), y: n('y'), z: n('z'), scale: n('scale'),
        rotation: p.rotation as { x?: number; y?: number; z?: number } | undefined,
        pivot: pivotParam(p.pivot),
        visible: typeof p.visible === 'boolean' ? p.visible : undefined,
        locked: typeof p.locked === 'boolean' ? p.locked : undefined,
        name: typeof p.name === 'string' ? p.name : undefined,
        parent: p.parent === null ? null : typeof p.parent === 'string' ? p.parent : undefined
      })
    }
    if (threeApi.listLights().some((l) => l.id === id)) fail(`"${id}" is a light: change it with update_3d_light.`)
    if (threeApi.listCameras().some((c) => c.id === id)) fail(`"${id}" is a camera: change it with update_3d_camera.`)
    const patch = spec3d(p, false)
    const pivot = pivotParam(p.pivot)
    if (pivot !== undefined) patch.pivot = pivot
    threeApi.updateObject(id, patch)
    const obj = threeApi.listObjects().find((o) => o.id === id)
    if (obj) point({ x: obj.x, y: obj.y }, 'sculpting')
    return obj ? shown3d(obj, p.geometry) : { id }
  },

  add_curve: (p) => {
    if (!Array.isArray(p.points)) fail('points is required: the curve\'s points, each {x, y} with optional z and in/out handles.')
    const spec = spec3d(p, false)
    const as = p.as === 'path' ? 'path' : 'shape'
    const { id } = threeApi.addCurve({ ...spec, as, points: p.points as unknown[], closed: p.closed === true } as Parameters<typeof threeApi.addCurve>[0])
    const obj = threeApi.listObjects().find((o) => o.id === id)
    if (obj) point({ x: obj.x, y: obj.y }, 'sculpting')
    return obj ? shown3d(obj, p.geometry) : { id }
  },

  surface_3d: async (p) => {
    const id = p.id === undefined ? undefined : String(p.id)
    try {
      const spec = {
        curves: p.curves, guides: p.guides, closed: p.closed, loop: p.loop, straight: p.straight, caps: p.caps, flip: p.flip,
        thickness: p.thickness, detail: p.detail, mirror: p.mirror, setPoints: p.set_points
      }
      for (const k of Object.keys(spec) as (keyof typeof spec)[]) if (spec[k] === undefined) delete spec[k]
      const { thickness: _t, closed: _c, ...look } = spec3d(p, false)
      const made = threeApi.surface(id, spec as never, look)
      const obj = threeApi.listObjects().find((o) => o.id === made.id)
      if (!obj) return made
      point({ x: obj.x, y: obj.y }, 'sculpting')
      const scene = allScenes().find((s) => s.getObject(made.id))!
      return { ...shown3d(obj, p.geometry), ...(p.geometry === true ? { surface_curves: loftOut(scene.getObject(made.id)!) } : {}), ...(made.notes.length ? { notes: made.notes } : {}) }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  build_3d: async (p) => {
    try {
      const spec: BuildSpec = {}
      for (const k of ['id', 'code', 'name'] as const) if (p[k] !== undefined) spec[k] = String(p[k])
      for (const k of ['x', 'y', 'z', 'size', 'seed', 'soft_edges'] as const) if (p[k] !== undefined) spec[k] = num(p[k], k)
      if (p.sizes && typeof p.sizes === 'object') spec.sizes = p.sizes as Record<string, number>
      if (p.fonts && typeof p.fonts === 'object') spec.fonts = p.fonts as Record<string, string>
      if (p.shuffle === true) spec.seed = 1 + Math.floor(Math.random() * 99999)
      if (p.read === true) {
        const g = allScenes().flatMap((s) => s.groups).find((x) => x.id === spec.id)
        if (!g?.build) return fail('read needs the id of a group made by build_3d.')
        return { id: g.id, name: g.name, code: g.build.code, sizes: g.build.sizes, seed: g.build.seed, fonts: g.build.fonts }
      }
      const out = await buildObject(spec)
      return { ...out, notes: out.notes.length ? out.notes : undefined, warnings: out.warnings.length ? out.warnings : undefined }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  set_studio: async (p) => {
    await threeApi.ready()
    try {
      const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k)), b = (k: string): boolean | undefined => (typeof p[k] === 'boolean' ? (p[k] as boolean) : undefined)
      return setStudio({
        layer: p.layer_id === undefined ? undefined : String(p.layer_id), kind: p.kind as never, seed: p.shuffle === true ? 1 + Math.floor(Math.random() * 99999) : n('seed'),
        accent: p.accent === undefined ? undefined : toHex(color(p.accent, 'accent')), turn: n('turn'), boxes: p.boxes, exposure: n('exposure'), floor: b('floor'), wall: b('wall'), cameras: b('cameras')
      })
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  check_finish: async (p) => {
    try {
      await threeApi.ready()
      return await checkFinish({ layer: p.layer_id === undefined ? undefined : String(p.layer_id), triangles: p.triangles === undefined ? undefined : num(p.triangles, 'triangles') })
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  render_views: async (p) => {
    let plan: ViewsPlan
    try {
      await threeApi.ready()
      const n = (k: string, lo: number, hi: number): number | undefined => (p[k] === undefined ? undefined : clamp(num(p[k], k), lo, hi))
      plan = planViews({
        layer: p.layer_id === undefined ? undefined : String(p.layer_id), views: Array.isArray(p.views) ? (p.views as never) : undefined, width: n('width', 160, 2560), samples: n('samples', 8, 1024),
        engine: p.engine === 'standard' ? 'standard' : 'path', columns: n('columns', 1, 8), labels: p.labels !== false
      })
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
    return asJob('render_views', p, async (job) => {
      point({ x: editor.width / 2, y: editor.height / 2 }, 'rendering')
      const { sheet, ...rest } = await renderViews(plan, job)
      const blob = await new Promise<Blob | null>((done) => sheet.toBlob(done, 'image/png'))
      if (!blob) throw new Error('Could not encode the sheet as PNG.')
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (p.file !== undefined) {
        if (!window.sxpaint) throw new Error('Saving needs the sxpaint desktop app.')
        await window.sxpaint.writeFile(String(p.file), bytes)
      }
      let bin = ''
      for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768))
      return { ...rest, width: sheet.width, height: sheet.height, ...(p.file !== undefined ? { file: String(p.file) } : {}), picture: btoa(bin) }
    })
  },

  cut_panel: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the body to cut.')
    try {
      await threeApi.ready()
      const hex = (v: unknown, field: string): string | undefined => (v === undefined ? undefined : toHex(color(v, field)))
      const out = bodyApi.cutPanel(id, {
        outline: p.outline as never, outlineObject: p.outline_object === undefined ? undefined : String(p.outline_object), from: p.from as never,
        name: typeof p.name === 'string' ? p.name : undefined, gap: p.gap as number, corner: p.corner as number, edge: p.edge as number,
        thickness: p.thickness as number, lip: p.lip as number, bay: p.bay as number, bayColor: hex(p.bay_color, 'bay_color'),
        innerColor: hex(p.inner_color, 'inner_color'), innerFinish: p.inner_finish as never, cell: p.cell as number, hinge: p.hinge as never,
        opened: p.opened as number, mirror: p.mirror as never
      })
      const obj = threeApi.listObjects().find((o) => o.id === out.panels[0].panel)
      if (obj) point({ x: obj.x, y: obj.y }, 'sculpting')
      return { ...out, notes: out.notes.length ? out.notes : undefined }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  check_surface: async (p) => {
    try {
      await threeApi.ready()
      const ids = Array.isArray(p.ids) ? (p.ids as unknown[]).map(String) : p.id !== undefined ? [String(p.id)] : undefined
      const out = bodyApi.checkSurface(ids, { limit: p.limit === undefined ? undefined : num(p.limit, 'limit'), most: p.most === undefined ? undefined : num(p.most, 'most') })
      if (p.picture === undefined) return out
      const src = bodyApi.picture(p.picture as never, ids?.length === 1 ? ids[0] : null)
      const k = Math.min(1, clamp(num(p.max_size, 'max_size', 1024), 64, 2048) / Math.max(src.width, src.height))
      const pic = createCanvas(Math.max(1, Math.round(src.width * k)), Math.max(1, Math.round(src.height * k)))
      const c = ctx2d(pic)
      c.fillStyle = '#ffffff'
      c.fillRect(0, 0, pic.width, pic.height)
      c.imageSmoothingQuality = 'high'
      c.drawImage(src, 0, 0, pic.width, pic.height)
      return { ...out, picture: pic.toDataURL('image/png').replace(/^data:image\/png;base64,/, '') }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  add_modifier: async (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the object the modifier goes on.')
    if (p.kind === undefined && p.recipe === undefined) fail('Give kind (a modifier) or recipe (coin-edge, engrave, emboss).')
    return threeApi.addModifier(id, modifierSpec(p))
  },

  geometry_nodes: async (p) => {
    await threeApi.ready()
    try {
      const { id: _i, graph: _g, inputs: _n, size: _s, ...rest } = p
      const spec: GraphSpec = {}
      for (const k of ['id', 'step', 'ready'] as const) if (p[k] !== undefined) spec[k] = String(p[k])
      for (const k of ['own', 'remove', 'on', 'real'] as const) if (typeof p[k] === 'boolean') spec[k] = p[k] as boolean
      if (p.graph !== undefined) spec.graph = p.graph
      if (Array.isArray(p.ops)) spec.ops = p.ops as GraphSpec['ops']
      if (p.inputs && typeof p.inputs === 'object') spec.inputs = p.inputs as Record<string, unknown>
      if (p.size !== undefined) spec.size = num(p.size, 'size')
      if (!spec.id && spec.graph === undefined && !spec.ready && !spec.ops) fail('Give graph (nodes and links), ready (a ready-made graph) or ops. With id it goes on that object; without, it makes a new one.')
      const at = Object.fromEntries((['x', 'y', 'z'] as const).filter((k) => p[k] !== undefined).map((k) => [k, num(p[k], k)]))
      const out = await threeApi.geometryNodes(spec, at, spec.id ? {} : spec3d({ ...rest, x: at.x ?? 0, y: at.y ?? 0 }, false))
      const obj = threeApi.listObjects().find((o) => o.id === out.id)
      if (obj) point({ x: obj.x, y: obj.y }, 'sculpting')
      return obj && !spec.id ? { ...out, x: Math.round(obj.x), y: Math.round(obj.y), name: obj.name } : out
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  explain_geometry: async (p) => {
    if (!p.id) fail('id is required: the object whose graph to explain.')
    try {
      return await threeApi.explainGraph(String(p.id), p.step === undefined ? undefined : String(p.step), p.node === undefined ? undefined : String(p.node))
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  },

  list_geometry_nodes: (p) => {
    if (p.ready) return { id: String(p.ready), graph: graphOut(readyGraph(String(p.ready))) }
    return listNodes(p.find === undefined ? undefined : String(p.find))
  },

  update_modifier: (p) => {
    const id = String(p.id ?? '')
    const mod = String(p.modifier ?? '')
    if (!id || !mod) fail('id (the object) and modifier (the step\'s id) are required.')
    return threeApi.updateModifier(id, mod, modifierSpec(p))
  },

  remove_modifier: (p) => {
    const id = String(p.id ?? '')
    const mod = String(p.modifier ?? '')
    if (!id || !mod) fail('id (the object) and modifier (the step\'s id) are required.')
    return threeApi.removeModifier(id, mod)
  },

  remove_3d_object: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required.')
    threeApi.removeObject(id)
    return { removed: id }
  },

  group_3d_objects: (p) => {
    if (!Array.isArray(p.ids) || !p.ids.length) fail('ids must list the objects and groups to group.')
    return threeApi.groupObjects((p.ids as unknown[]).map(String), typeof p.name === 'string' ? p.name : undefined)
  },

  ungroup_3d: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required: the group to dissolve.')
    return threeApi.ungroup(id)
  },

  add_3d_light: (p) => {
    const light = threeApi.addLight(lightSpec(p))
    point({ x: Number(light.x), y: Number(light.y) }, 'placing a light')
    return light
  },

  update_3d_light: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required. get_canvas_info lists lights_3d.')
    return threeApi.updateLight(id, lightSpec(p))
  },

  set_3d_view: (p) => {
    return threeApi.setView({
      ...viewParams(p),
      ...(p.camera !== undefined ? { camera: p.camera === null ? null : String(p.camera) } : {})
    })
  },

  add_3d_camera: (p) => {
    return threeApi.addCamera({ ...viewParams(p), name: typeof p.name === 'string' ? p.name : undefined, active: p.active === true })
  },

  update_3d_camera: (p) => {
    const id = String(p.id ?? '')
    if (!id) fail('id is required. get_canvas_info lists cameras_3d.')
    return threeApi.updateCamera(id, { ...viewParams(p), name: typeof p.name === 'string' ? p.name : undefined, active: typeof p.active === 'boolean' ? p.active : undefined })
  },

  set_3d_lighting: async (p) => {
    const preset = p.preset === undefined || p.preset === null || p.preset === '' ? undefined : String(p.preset)
    if (preset !== undefined && !threeApi.presets.some((n) => n.toLowerCase() === preset.toLowerCase())) {
      fail(`Unknown lighting preset "${preset}". Available: ${threeApi.presets.join(', ')}.`)
    }
    if (p.hdri !== undefined) {
      const h = p.hdri as Record<string, unknown> | null
      await threeApi.setHdri(
        h === null
          ? null
          : {
              path: String(h.path ?? ''),
              rotation: h.rotation === undefined ? undefined : num(h.rotation, 'hdri.rotation'),
              intensity: h.intensity === undefined ? undefined : num(h.intensity, 'hdri.intensity'),
              background: typeof h.background === 'boolean' ? h.background : undefined
            }
      )
    }
    const opts = {
      direction: p.direction === undefined ? undefined : num(p.direction, 'direction'),
      intensity: p.intensity === undefined ? undefined : num(p.intensity, 'intensity'),
      shadows: typeof p.shadows === 'boolean' ? p.shadows : undefined
    }
    if (preset !== undefined || Object.values(opts).some((v) => v !== undefined)) threeApi.setLighting(preset, opts)
    return threeApi.lightingInfo()
  },

  set_3d_render: (p) => {
    const n = (key: string): number | undefined => (p[key] === undefined ? undefined : num(p[key], key))
    return threeApi.setRender({
      quality: p.quality === undefined ? undefined : (String(p.quality) as 'standard' | 'high' | 'path'),
      samples: n('samples'),
      bounces: n('bounces'),
      denoise: typeof p.denoise === 'boolean' ? p.denoise : undefined,
      contact: n('contact'),
      softness: n('softness'),
      shadow: n('shadow'),
      bloom: n('bloom'),
      bloom_radius: n('bloom_radius'),
      view: p.view === undefined ? undefined : (String(p.view) as 'neutral' | 'agx' | 'agx-contrast' | 'standard'),
      exposure: n('exposure')
    })
  },

  set_material: async (p) => {
    const ids = Array.isArray(p.ids) ? (p.ids as unknown[]).map(String) : p.id !== undefined ? [String(p.id)] : []
    if (!ids.length) fail('ids is required: the objects or groups to put the material on.')
    if (p.preset === undefined && p.finish === undefined && p.color === undefined && p.material === undefined && p.describe === undefined && p.photo === undefined && p.photo_layer === undefined) {
      fail('Give a preset, a finish, a color, material settings, describe (words) or a photo.')
    }
    if (p.photo !== undefined && p.photo_layer !== undefined) fail('Give photo (a file) or photo_layer, not both.')
    try {
      let photo: PhotoSpec | undefined
      if (p.photo !== undefined || p.photo_layer !== undefined) {
        const opt = (v: unknown, field: string): number | undefined => (v === undefined ? undefined : num(v, field))
        photo = { repeat: opt(p.photo_repeat, 'photo_repeat'), flatten: opt(p.photo_flatten, 'photo_flatten'), bump: opt(p.photo_bump, 'photo_bump') }
        if (p.photo !== undefined) photo.file = String(p.photo)
        else {
          const layer = resolveLayer(p.photo_layer)
          if (layer.kind === '3d') fail(`${layer.name} is a 3D layer; photo_layer takes a 2D layer with a picture on it.`)
          const cut = trimToPixels(layer.canvas)
          if (!cut) fail(`${layer.name} is empty.`)
          photo.canvas = cut!.canvas
        }
      }
      const describe = p.describe === undefined ? undefined : String(p.describe).slice(0, 300)
      const objects = await threeApi.setMaterial(ids, {
        preset: p.preset === undefined ? undefined : String(p.preset),
        describe,
        finish: p.finish === undefined ? undefined : String(p.finish),
        color: p.color === undefined ? undefined : String(p.color),
        material: p.material === null ? null : (p.material as Record<string, unknown> | undefined),
        photo,
        merge: p.merge !== false
      })
      // What the words were taken to mean, so the caller can say what was ignored.
      const words = describe !== undefined ? describeMaterial(describe, await threeApi.listMaterials()) : undefined
      return {
        objects: objects.map((o) => ({ id: o.id, name: o.name, finish: o.finish, color: o.color, ...(o.material ? { material: o.material } : {}) })),
        ...(words ? { described: { ...(words.base ? { from: words.base } : {}), understood: words.understood, ignored: words.ignored } } : {})
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  save_material: async (p) => {
    try {
      if (p.list === true) {
        const lib = await threeApi.listMaterials()
        // Metals come by name only, in their groups: each is a colour and one of the finishes.
        const metals: Record<string, string[]> = {}
        for (const m of METALS) (metals[m.group] ??= []).push(m.id)
        return { metals, metal_finishes: METAL_FINISHES.map((f) => `${f.id}: ${f.hint}`), materials: lib.filter((m) => !m.builtIn || !METALS.some((x) => x.id === m.id)).map((m) => ({ id: m.id, label: m.label, finish: m.finish, ...(m.color ? { color: m.color } : {}), ...(m.material ? { material: m.material } : {}), ...(m.builtIn ? { built_in: true } : {}) })) }
      }
      const m = await threeApi.saveMaterial(String(p.name ?? ''), {
        id: p.id === undefined ? undefined : String(p.id),
        preset: p.preset === undefined ? undefined : String(p.preset),
        finish: p.finish === undefined ? undefined : String(p.finish),
        color: p.color === undefined ? undefined : String(p.color),
        material: p.material as Record<string, unknown> | undefined
      })
      ui().toast(`${clientLabel} saved the material ${m.label}`, 'ai')
      return { saved: m }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  render_3d: async (p) => {
    const denoiserOf = (v: unknown): Render3dSpec['denoiser'] => {
      if (v === 'auto' || v === 'oidn' || v === 'built-in') return v
      throw new Error('denoiser must be one of: auto, oidn, built-in.')
    }
    const who = clientLabel
    const spec: Render3dSpec = {
      layer: p.layer_id === undefined ? undefined : String(p.layer_id),
      engine: p.engine === undefined ? undefined : (String(p.engine) as Render3dSpec['engine']),
      samples: p.samples === undefined ? undefined : clamp(num(p.samples, 'samples'), 8, 4096),
      bounces: p.bounces === undefined ? undefined : clamp(num(p.bounces, 'bounces'), 1, 16),
      denoise: typeof p.denoise === 'boolean' ? p.denoise : undefined,
      denoiser: p.denoiser === undefined ? undefined : denoiserOf(p.denoiser),
      passes: Array.isArray(p.passes) ? (p.passes as unknown[]).map(String) : undefined,
      region: p.region as Render3dSpec['region'],
      variants: p.variants as Render3dSpec['variants'],
      folder: p.folder === undefined ? undefined : String(p.folder),
      layers: p.layers !== false,
      ...(p.time !== undefined ? { time: num(p.time, 'time') } : {})
    }
    let plan: Awaited<ReturnType<typeof planRender>>
    try {
      await threeApi.ready()
      plan = await planRender(spec)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
    return asJob('render_3d', p, async (job) => {
      point({ x: editor.width / 2, y: editor.height / 2 }, 'rendering')
      const result = await runRender(spec, plan!, job)
      // What had to be made smaller than the picture asked for, so the caller can say so or give it more room.
      const reduced: Record<string, unknown>[] = plan!.scene.objects.flatMap((o) => {
        const r = plan!.scene.raisedInfo(o.id)
        return r?.reduced ? [{ what: 'raised detail', object: o.id, asked_face_px: r.asked, used_face_px: r.used, triangles: r.triangles }] : []
      })
      // The path tracer's own fit; the other engines take textures as they are.
      if (lastFit && plan!.settings.quality === 'path') {
        reduced.push({ what: 'textures', pictures: lastFit.pictures, asked_px: lastFit.asked, used_px: lastFit.used })
      }
      if (reduced.length) Object.assign(result, { reduced })
      ui().toast(`${who} rendered ${result.outputs.length} picture${result.outputs.length === 1 ? '' : 's'} in ${result.seconds} s`, 'ai')
      return result
    })
  },

  power_3d: async (p) => {
    if (p.mode !== undefined) {
      const mode = String(p.mode) as PowerMode
      if (!['gentle', 'balanced', 'full'].includes(mode)) fail('mode must be one of: gentle, balanced, full.')
      const was = getPower().mode
      await setPower(mode)
      if (mode !== was) ui().toast(`${clientLabel} set 3D power to ${mode}`, 'ai')
    }
    // What other programs hold of the graphics card changes all the time.
    await readHardware(1000)
    const { mode, limits, hardware, usedMB } = getPower()
    return {
      mode,
      hardware: {
        graphics_card: hardware.gpu, video_memory_mb: hardware.videoTotalMB, video_memory_free_mb: hardware.videoFreeMB,
        processor: hardware.cpu, threads: hardware.threads, memory_mb: hardware.memoryMB, memory_free_mb: hardware.freeMemoryMB
      },
      limits: {
        video_memory_mb: limits.videoMB, largest_texture: limits.maxTexture, raised_detail_triangles: limits.maxTriangles,
        processor_threads: limits.cpuThreads, graphics_slice_ms: limits.gpuSliceMs, graphics_rest: limits.gpuRest
      },
      video_memory_used_mb: usedMB
    }
  },

  import_3d: async (p) => {
    await threeApi.ready()
    return asJob('import_3d', p, async () => {
      const out = await importTool(p)
      ui().toast(`${clientLabel} imported ${(out as { name: string }).name}`, 'ai')
      return out
    })
  },

  export_3d: async (p) => {
    let run: () => Promise<unknown>
    try {
      run = planExport(p)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
    return asJob('export_3d', p, async () => {
      const out = (await run!()) as { files: string[] }
      ui().toast(`${clientLabel} exported ${out.files[0].split(/[\\/]/).pop()}`, 'ai')
      return out
    })
  },

  game_version_3d: async (p) => {
    await threeApi.ready()
    let run: ReturnType<typeof planGameVersion>
    try {
      run = planGameVersion(p)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
    return asJob('game_version_3d', p, async (job) => {
      const out = (await run!({ progress: (s) => job.progress(s) })) as { triangles: { from: number; to: number } }
      ui().toast(`${clientLabel} made a game version: ${out.triangles.from.toLocaleString('en')} to ${out.triangles.to.toLocaleString('en')} triangles`, 'ai')
      return out
    })
  },

  character_3d: async (p) => {
    await threeApi.ready()
    return asJob('character_3d', p, async () => {
      try {
        return characterCall(p as never)
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
    })
  },

  check_print: async (p) => {
    await threeApi.ready()
    try {
      const scene = sceneById(p.layer_id, 'check')
      const ids = Array.isArray(p.objects) ? (p.objects as unknown[]).map(String) : undefined
      const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k))
      return await checkPrint(scene, { objects: ids, size_mm: n('size_mm'), min_wall: n('min_wall'), max_overhang: n('max_overhang'), fix: p.fix === true })
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  save_asset: async (p) => {
    try {
      const out = await saveAssetTool(p)
      ui().toast(`${clientLabel} saved the asset ${String(p.name)}`, 'ai')
      return out
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  place_asset: async (p) => {
    try {
      await threeApi.ready()
      return await placeAssetTool(p)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  list_assets: async (p) => {
    try {
      return await listAssetsTool(p)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  },

  blender_render: async (p) => {
    let run: () => Promise<unknown>
    try {
      run = planBlenderRender(p)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
    return asJob('blender_render', p, async () => {
      point({ x: editor.width / 2, y: editor.height / 2 }, 'rendering in Blender')
      return run!()
    })
  },

  blender_process: async (p) => {
    let run: () => Promise<unknown>
    try {
      run = planBlenderProcess(p)
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
    return asJob('blender_process', p, () => run!())
  },

  undo: (p) => stepHistory('undo', p),
  redo: (p) => stepHistory('redo', p),

  set_colors: (p) => {
    if (p.primary !== undefined) ui().setPrimary(color(p.primary, 'primary'))
    if (p.secondary !== undefined) ui().setSecondary(color(p.secondary, 'secondary'))
    return { primary: toHex(ui().primary, true), secondary: toHex(ui().secondary, true) }
  },

  animate_layer: (p) =>
    viaMotion(() => {
      if (Array.isArray(p.layers) && p.layers.length) {
        const layers = (p.layers as unknown[]).map((r) => resolveLayer(r))
        if (new Set(layers).size !== layers.length) fail('layers lists the same layer twice.')
        point(pivotOf(layers[0]), 'animating')
        return animateLayers(layers, p)
      }
      let layer: Layer | undefined
      if (p.layer === undefined || p.layer === null || p.layer === '') {
        // Keyframes for a 3D object find the object's own layer.
        const keys = [
          ...(Array.isArray(p.keyframes) ? (p.keyframes as { object?: unknown }[]) : []),
          ...(Array.isArray(p.drivers) ? (p.drivers as { object?: unknown }[]) : [])
        ]
        const ref = keys.find((k) => k?.object)?.object ?? (p.path as { object?: unknown } | undefined)?.object
        if (ref) {
          const o = threeApi.listObjects().find((x) => x.id === String(ref)) ?? threeApi.listGroups().find((x) => x.id === String(ref))
          const bone = !o ? threeApi.boneLayer(String(ref)) : null
          if (!o && !bone) fail(`There is no 3D object, group or bone "${String(ref)}". get_canvas_info lists objects_3d and groups_3d; rig_3d lists bones.`)
          layer = editor.layerById(String(o ? o.layerId : bone))
        }
      }
      layer ??= resolveLayer(p.layer)
      point(pivotOf(layer), 'animating')
      return animateLayer(layer, p)
    }),

  animate_camera: (p) =>
    viaMotion(() => {
      point({ x: editor.width / 2, y: editor.height / 2 }, 'moving the camera')
      return animateCamera(p)
    }),

  set_layer_effects: (p) =>
    viaFx(() => {
      const layer = resolveLayer(p.layer)
      const list = (v: unknown, field: string): Record<string, unknown>[] => {
        if (v === undefined) return []
        if (!Array.isArray(v)) fail(`${field} must be an array.`)
        return v as Record<string, unknown>[]
      }
      const adds = list(p.add, 'add')
      const updates = list(p.update, 'update')
      const removes = (p.remove === undefined ? [] : Array.isArray(p.remove) ? p.remove : [p.remove]).map(String)
      const ignored: string[] = []
      // Validate everything first.
      const made = adds.map((a, i) => {
        const type = String(a.type ?? '')
        const def = fxDef(type)
        if (!def) fail(`add[${i}].type "${type}" is unknown. Use one of: ${FX_DEFS.map((d) => d.type).join(', ')}.`)
        const { params, unknown } = coerceParams(def!.params, a, `add[${i}]`)
        ignored.push(...unknown.map((k) => `add[${i}].${k}`))
        return { id: newId('lfx'), type, on: a.on !== false, params: { ...defaultFxParams(type), ...params } }
      })
      const changes = updates.map((u, i) => {
        const ref = String(u.id ?? u.type ?? '')
        const f = layer.fx.find((x) => x.id === ref) ?? layer.fx.find((x) => x.type === ref)
        if (!f) fail(`update[${i}]: layer "${layer.name}" has no effect "${ref}". Its effects: ${layer.fx.map((x) => `${x.id} (${x.type})`).join(', ') || 'none'}.`)
        const { params, unknown } = coerceParams(fxDef(f!.type)!.params, u, `update[${i}]`)
        ignored.push(...unknown.map((k) => `update[${i}].${k}`))
        return { f: f!, params, on: typeof u.on === 'boolean' ? u.on : undefined }
      })
      for (const r of removes) {
        if (!layer.fx.some((x) => x.id === r || x.type === r)) fail(`remove: layer "${layer.name}" has no effect "${r}".`)
      }
      const look = p.look === undefined ? null : FX_LOOKS.find((l) => l.id === p.look)
      if (p.look !== undefined && !look) fail(`look "${String(p.look)}" is unknown. Use one of: ${FX_LOOKS.map((l) => l.id).join(', ')}.`)
      let matte: { layer: Layer; mode: MatteMode } | null | undefined
      if (p.matte === null) matte = null
      else if (p.matte !== undefined) {
        const mt = p.matte as { layer?: unknown; mode?: unknown }
        const mode = (mt.mode ?? 'alpha') as MatteMode
        if (!MATTE_MODES.includes(mode)) fail(`matte.mode must be one of: ${MATTE_MODES.join(', ')}.`)
        const ml = resolveLayer(mt.layer)
        if (ml === layer) fail('A layer can\'t be its own matte.')
        matte = { layer: ml, mode }
      }
      const nothing = !made.length && !changes.length && !removes.length && !look && p.clear !== true && typeof p.clip !== 'boolean' && matte === undefined
      if (nothing) fail('Nothing to do: give add, update, remove, look, clear, clip or matte.')
      point(pivotOf(layer), 'styling')
      lookEdit(layer, `AI: Effects on ${layer.name}`, () => {
        if (p.clear === true) {
          for (const f of layer.fx) for (const k of Object.keys(layer.motion?.tracks ?? {})) if (k.startsWith(`fx:${f.id}:`)) delete layer.motion!.tracks[k]
          layer.fx = []
        }
        for (const r of removes) {
          const f = layer.fx.find((x) => x.id === r) ?? layer.fx.find((x) => x.type === r)
          if (!f) continue
          for (const k of Object.keys(layer.motion?.tracks ?? {})) if (k.startsWith(`fx:${f.id}:`)) delete layer.motion!.tracks[k]
          layer.fx = layer.fx.filter((x) => x !== f)
        }
        for (const c of changes) {
          Object.assign(c.f.params, c.params)
          if (c.on !== undefined) c.f.on = c.on
        }
        if (look) {
          for (const e of look.effects) layer.fx.push({ id: newId('lfx'), type: e.type, on: true, params: { ...defaultFxParams(e.type), ...(e.params ?? {}) } })
        }
        layer.fx.push(...made)
        if (typeof p.clip === 'boolean') layer.clip = p.clip
        if (matte === null) layer.matte = null
        else if (matte) layer.matte = { layer: matte.layer.id, mode: matte.mode }
      })
      return { ...fxInfo(layer), ...(ignored.length ? { ignored_params: ignored } : {}) }
    }),

  add_generator_layer: (p) =>
    viaFx(() => {
      const type = String(p.type ?? '')
      const given = { ...p }
      delete given.type
      delete given.name
      const { unknown } = makeGenerator(type, given)
      const layer = addGeneratorLayer(type, given, typeof p.name === 'string' ? p.name : undefined)
      point({ x: editor.width / 2, y: editor.height / 2 }, 'generating')
      return { ...fxInfo(layer), ...(unknown.length ? { ignored_params: unknown } : {}), note: 'It animates on the timeline: set_timeline { play: true } shows it moving.' }
    }),

  update_generator: (p) =>
    viaFx(() => {
      const layer = resolveLayer(p.layer)
      if (!layer.generator) fail(`Layer "${layer.name}" is not a generator layer. Generator layers: ${editor.layers.filter((l) => l.generator).map((l) => `"${l.name}"`).join(', ') || 'none'}.`)
      if (p.bake === true) {
        bakeGenerator(layer)
        return layerInfo(layer)
      }
      const given = { ...p }
      delete given.layer
      delete given.bake
      const def = genDef(layer.generator!.type)!
      const unknown = Object.keys(given).filter((k) => !def.params.some((d) => d.key === k))
      updateGenerator(layer, given)
      return { ...fxInfo(layer), ...(unknown.length ? { ignored_params: unknown } : {}) }
    }),

  load_font: async (p) => {
    try {
      if (typeof p.path === 'string' && p.path) {
        const r = await loadFontFile(p.path, typeof p.family === 'string' ? p.family : undefined)
        return { ...r, use: `font: "${r.family}" in draw_text, or font-family="${r.family}" in draw_svg.` }
      }
      const family = String(p.family ?? '').trim()
      if (!family) fail('Give family (a Google Fonts name such as "Inter" or "Space Grotesk") or path (a font file).')
      const weights = Array.isArray(p.weights) ? (p.weights as unknown[]).map(Number).filter(Number.isFinite) : [400, 500, 600, 700, 800]
      const r = await loadGoogleFont(family, weights, p.italic === true)
      return { ...r, weights, use: `font: "${r.family}" with weight in draw_text, or font-family="${r.family}" font-weight="700" in draw_svg.` }
    } catch (err) {
      if (err instanceof AiError) throw err
      fail(`Couldn't load the font: ${(err as Error).message}`)
    }
  },

  export_frames: (p) => {
    const folder = String(p.folder ?? '')
    if (!folder) fail('folder is required.')
    const who = clientLabel
    return asJob('export_frames', p, (job) =>
      viaMotion(async () => {
        point({ x: editor.width / 2, y: editor.height / 2 }, 'exporting')
        const result = await exportFrames(folder, p, job)
        ui().toast(`${who} exported frames to ${baseName(folder)}`, 'ai')
        return result
      })
    )
  },

  duplicate_layer: (p) => {
    const layer = resolveLayer(p.layer)
    editor.duplicateLayer(layer.id)
    const copy = editor.activeLayer
    if (typeof p.name === 'string' && p.name.trim()) editor.setLayerProps(copy.id, { name: p.name.trim() }, 'AI: Rename layer')
    return layerInfo(copy)
  },

  set_timeline: (p) => viaMotion(() => setTimeline(p)),

  export_animation: (p) => {
    const path = String(p.path ?? '')
    const who = clientLabel
    return asJob('export_animation', p, (job) =>
      viaMotion(async () => {
        point({ x: editor.width / 2, y: editor.height / 2 }, 'exporting')
        const result = await exportToPath(path, p, job)
        ui().toast(`${who} exported ${baseName(path)}`, 'ai')
        return result
      })
    )
  },

  export_web_sidebar: (p) => {
    const who = clientLabel
    return asJob('export_web_sidebar', p, async (job) => {
      try {
        job.progress(0, 'rendering icons')
        point({ x: editor.width / 2, y: editor.height / 2 }, 'exporting')
        const result = await exportSidebarToFolder(p, resolveLayer)
        ui().toast(`${who} exported a web sidebar to ${baseName(String(p.folder ?? ''))}`, 'ai')
        return result
      } catch (err) {
        if (err instanceof WebExportError) fail(err.message)
        throw err
      }
    })
  },

  export_web_component: (p) => {
    const who = clientLabel
    return asJob('export_web_component', p, async (job) => {
      try {
        job.progress(0, 'rendering')
        point({ x: editor.width / 2, y: editor.height / 2 }, 'exporting')
        const result = await viaMotion(() => exportWebComponent(p, resolveLayer, job))
        ui().toast(`${who} exported a web component to ${baseName(String(p.folder ?? ''))}`, 'ai')
        return result
      } catch (err) {
        if (err instanceof ComponentExportError) fail(err.message)
        throw err
      }
    })
  },

  get_job: async (p) => {
    const job = p.id === undefined ? latestJob() : findJob(String(p.id))
    if (!job) fail(p.id === undefined ? 'No job has run yet.' : `There is no job "${String(p.id)}". Jobs are kept until 20 newer ones have ended.`)
    await waitForJob(job!, clamp(num(p.wait_seconds, 'wait_seconds', 0), 0, MAX_WAIT_S))
    return jobInfo(job!)
  },

  cancel_job: async (p) => {
    const job = p.id === undefined ? runningJob() : findJob(String(p.id))
    if (!job) fail(p.id === undefined ? 'No job is running.' : `There is no job "${String(p.id)}".`)
    cancelJob(job!)
    await waitForJob(job!, 5)
    return jobInfo(job!)
  },

  get_canvas_image: async (p): Promise<CanvasImageResult> => {
    // Booleans and arrays need the modelling library; a picture taken before it loads would leave them out.
    await threeApi.ready()
    const max = clamp(num(p.max_size, 'max_size', 1024), 64, 2048)
    if (Array.isArray(p.times) && p.times.length) {
      // Several frames in one picture, to judge motion at a glance.
      const times = (p.times as unknown[]).slice(0, 24).map((t, i) => num(t, `times[${i}]`))
      const f = contactSheet(times, max, (p.background as string | undefined) ?? 'checker')
      return { mimeType: 'image/png', data: f.data, width: f.width, height: f.height, canvas_width: editor.width, canvas_height: editor.height, scale: f.scale }
    }
    if (p.time !== undefined) {
      // A frame of the animation (all layers, posed at that moment).
      const f = frameImage(num(p.time, 'time'), max, (p.background as string | undefined) ?? 'checker')
      return { mimeType: 'image/png', data: f.data, width: f.width, height: f.height, canvas_width: editor.width, canvas_height: editor.height, scale: f.scale }
    }
    // A 3D layer may still be showing its quick preview; get the finished render.
    await threeApi.settle()
    const src = p.layer !== undefined ? resolveLayer(p.layer).canvas : editor.flattened()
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

function lightSpec(p: Params): LightSpec {
  const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k))
  const t = p.target as Record<string, unknown> | undefined
  return {
    kind: p.kind === undefined ? undefined : (String(p.kind) as LightSpec['kind']),
    name: typeof p.name === 'string' ? p.name : undefined,
    x: n('x'), y: n('y'), z: n('z'),
    target: t && typeof t === 'object'
      ? { x: t.x === undefined ? undefined : num(t.x, 'target.x'), y: t.y === undefined ? undefined : num(t.y, 'target.y'), z: t.z === undefined ? undefined : num(t.z, 'target.z') }
      : undefined,
    color: p.color === undefined ? undefined : toHex(color(p.color, 'color')),
    power: n('power'), radius: n('radius'), width: n('width'), height: n('height'), angle: n('angle'), blend: n('blend'),
    shadows: typeof p.shadows === 'boolean' ? p.shadows : undefined,
    visible: typeof p.visible === 'boolean' ? p.visible : undefined
  }
}

/** Modifier fields from the bridge, passed on as given; the 3D module checks them. */
function modifierSpec(p: Params): ModifierSpec {
  const keys = [
    'kind', 'recipe', 'enabled', 'operation', 'object', 'hide_object', 'count', 'mode', 'offset', 'axis', 'angle', 'center', 'path', 'align',
    'axes', 'thickness', 'levels', 'sharp', 'width', 'index', 'depth', 'height', 'fit', 'seed', 'scale', 'turn', 'facing'
  ] as const
  const out: Record<string, unknown> = {}
  for (const k of keys) if (p[k] !== undefined) out[k] = p[k]
  return out as ModifierSpec
}

/** The view fields of set_3d_view, add_3d_camera and update_3d_camera. */
function viewParams(p: Params): ViewSpec {
  const n = (k: string): number | undefined => (p[k] === undefined ? undefined : num(p[k], k))
  const pt = (k: string): { x?: number; y?: number; z?: number } | undefined => {
    const v = p[k]
    if (v === undefined) return undefined
    if (!v || typeof v !== 'object') fail(`${k} must be { x, y, z } in canvas pixels (z toward the viewer).`)
    const o = v as Record<string, unknown>
    return { x: o.x === undefined ? undefined : num(o.x, `${k}.x`), y: o.y === undefined ? undefined : num(o.y, `${k}.y`), z: o.z === undefined ? undefined : num(o.z, `${k}.z`) }
  }
  return {
    yaw: n('yaw'), pitch: n('pitch'), zoom: n('zoom'), pan_x: n('pan_x'), pan_y: n('pan_y'), pan_z: n('pan_z'), lens: n('lens'), roll: n('roll'),
    position: pt('position'), target: pt('target'),
    reset: p.reset === true
  }
}

/** A pivot field: undefined leaves it alone, null puts it back in the middle. */
function pivotParam(v: unknown): { x?: number; y?: number; z?: number } | null | undefined {
  if (v === undefined || v === null) return v as null | undefined
  if (typeof v !== 'object') fail('pivot must be { x, y, z } in canvas pixels, or null for the middle.')
  const o = v as Record<string, unknown>
  return { x: o.x === undefined ? undefined : num(o.x, 'pivot.x'), y: o.y === undefined ? undefined : num(o.y, 'pivot.y'), z: o.z === undefined ? undefined : num(o.z, 'pivot.z') }
}

function spec3d(p: Params, full: boolean): Partial<Object3DSpec> {
  const out: Partial<Object3DSpec> = {}
  const keys = [
    'shape', 'x', 'y', 'z', 'size', 'width', 'height', 'depth', 'rotation', 'finish', 'points', 'holes', 'exact', 'edge', 'gradient',
    'round', 'bevel', 'profile', 'path', 'smooth', 'section', 'stroke', 'thickness', 'closed', 'taper', 'roll', 'twist',
    'deform', 'glow', 'opacity', 'pattern', 'surface', 'visible', 'parent', 'locked', 'name', 'curve'
  ] as const
  for (const k of keys) if (p[k] !== undefined) (out as Record<string, unknown>)[k] = p[k]
  if (p.color !== undefined) out.color = toHex(color(p.color, 'color'))
  if (full) {
    if (!out.shape) fail('shape is required.')
    num(p.x, 'x')
    num(p.y, 'y')
    if (out.shape === 'doodle' && (!Array.isArray(out.points) || out.points.length < 3)) {
      fail('A doodle needs at least 3 points outlining its shape.')
    }
    if (out.shape === 'lathe' && (!Array.isArray(out.profile) || out.profile.length < 2)) {
      fail('A lathe needs profile: at least 2 points, x the radius and y the height above the base.')
    }
    if (out.shape === 'sweep' && (!Array.isArray(out.path) || out.path.length < 2)) {
      fail('A sweep needs path: at least 2 points for its centre line.')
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

/** Methods answered at once, outside the queue, so they work while a long request waits on its job. */
const OUT_OF_BAND = new Set(['get_job', 'cancel_job'])
/** Methods that may run while a job owns the document. */
const JOB_SAFE = new Set(['get_job', 'cancel_job', 'get_canvas_info'])

async function answer(req: BridgeRequest): Promise<void> {
  const api = window.sxpaint
  if (!api) return
  try {
    const handler = handlers[req.method]
    if (!handler) fail(`Unknown method "${req.method}".`)
    const busy = runningJob()
    if (busy && !JOB_SAFE.has(req.method)) {
      fail(
        `sxpaint is busy with ${busy.method} (${busy.id}, ${Math.round(busy.progress * 100)}% done). ` +
          `Call get_job { id: "${busy.id}", wait_seconds: 60 } to wait for it, or cancel_job { id: "${busy.id}" } to stop it, then try again.`
      )
    }
    const result = await editor.asAi(() => handler(req.params ?? {}))
    api.sendBridgeResponse({ id: req.id, result: result ?? { ok: true } })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!(err instanceof AiError)) console.error(`[ai] ${req.method} failed`, err)
    api.sendBridgeResponse({ id: req.id, error: message })
  }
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
      await answer(req)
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
    if (OUT_OF_BAND.has(req.method)) {
      void answer(req)
      return
    }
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
