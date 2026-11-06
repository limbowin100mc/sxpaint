// Stroke engine. Every stroke is painted at full strength into a scratch
// buffer, then "developed" (texture, wet edges, opacity, selection clip) when
// composited onto a layer. That keeps opacity uniform within one stroke, like
// a real marker, and lets the live preview match the committed result exactly.

import { toCss, type RGBA } from './color'
import { clamp, createCanvas, ctx2d, pixelRect, unionRect, type Rect } from './geom'
import type { Selection } from './selection'
import { canvasGrain, crayonGrain, mulberry32, pencilGrain, watercolorGrain } from './textures'
import type { BrushType } from '../state/store'

export type StrokeKind = BrushType | 'hard' | 'erase'

export interface StrokeStyle {
  kind: StrokeKind
  color: RGBA
  size: number
  hardness: number
  opacity: number
  pressureSize: boolean
  pressureOpacity: boolean
}

export interface StrokePoint {
  x: number
  y: number
  p: number
}

interface Bristle {
  offset: number
  width: number
  alpha: number
  color: string
}

export const BRUSH_TYPES: { id: BrushType; label: string }[] = [
  { id: 'round', label: 'Brush' },
  { id: 'calligraphy', label: 'Calligraphy' },
  { id: 'calligraphy2', label: 'Calligraphy (reverse)' },
  { id: 'airbrush', label: 'Airbrush' },
  { id: 'oil', label: 'Oil' },
  { id: 'crayon', label: 'Crayon' },
  { id: 'marker', label: 'Marker' },
  { id: 'pencil', label: 'Natural pencil' },
  { id: 'watercolor', label: 'Watercolor' }
]

export class StrokeEngine {
  private buffer: HTMLCanvasElement
  private bctx: CanvasRenderingContext2D
  private fx: HTMLCanvasElement
  private fctx: CanvasRenderingContext2D
  private aux: HTMLCanvasElement
  private actx: CanvasRenderingContext2D
  private style: StrokeStyle | null = null
  private last: StrokePoint | null = null
  private residual = 0
  private travelled = 0
  private stamp: HTMLCanvasElement | null = null
  private bristles: Bristle[] = []
  private angle = 0
  private rand = mulberry32(1)
  dirty: Rect | null = null

  constructor(width: number, height: number) {
    this.buffer = createCanvas(width, height)
    this.bctx = ctx2d(this.buffer)
    this.fx = createCanvas(width, height)
    this.fctx = ctx2d(this.fx)
    this.aux = createCanvas(width, height)
    this.actx = ctx2d(this.aux)
  }

  get active(): boolean {
    return this.style !== null
  }

  resize(width: number, height: number): void {
    for (const c of [this.buffer, this.fx, this.aux]) {
      c.width = width
      c.height = height
    }
  }

  begin(style: StrokeStyle, first: StrokePoint): void {
    if (this.buffer.width === 0) return
    this.bctx.clearRect(0, 0, this.buffer.width, this.buffer.height)
    this.style = style
    this.dirty = null
    this.residual = 0
    this.travelled = 0
    this.last = null
    this.rand = mulberry32((first.x * 73856093) ^ (first.y * 19349663) ^ Date.now())
    this.stamp = this.makeStamp(style)
    if (style.kind === 'oil') this.bristles = this.makeBristles(style)
    this.add(first)
  }

  add(pt: StrokePoint): void {
    const s = this.style
    if (!s) return
    if (!this.last) {
      this.last = pt
      if (s.kind === 'oil') return
      if (s.kind === 'airbrush') this.spray(pt, 1)
      else this.dab(pt)
      return
    }
    const a = this.last
    const d = Math.hypot(pt.x - a.x, pt.y - a.y)
    if (d < 0.01) return
    if (s.kind === 'oil') this.oilSegment(a, pt)
    else if (s.kind === 'airbrush') this.spray(pt, d / Math.max(2, s.size * 0.25))
    else {
      const spacing = this.spacing(s, (a.p + pt.p) / 2)
      let t = spacing - this.residual
      while (t <= d) {
        const k = t / d
        this.dab({ x: a.x + (pt.x - a.x) * k, y: a.y + (pt.y - a.y) * k, p: a.p + (pt.p - a.p) * k })
        t += spacing
      }
      this.residual = d - (t - spacing)
    }
    this.travelled += d
    this.last = pt
  }

  /** Called on a timer while the pointer is held still (airbrush keeps spraying). */
  tick(): void {
    if (this.style?.kind === 'airbrush' && this.last) this.spray(this.last, 0.6)
  }

  end(): void {
    this.style = null
    this.last = null
  }

  /** Draws the developed stroke onto `target` (a layer or its preview copy). */
  composite(target: CanvasRenderingContext2D, style: StrokeStyle, clip: Selection | null): Rect | null {
    // Whole pixels only: a fractional rect would half-clear edge pixels of the
    // scratch buffer and composite leftovers from the previous stroke.
    const r = this.dirty && pixelRect(this.dirty, this.buffer.width, this.buffer.height)
    if (!r) return null
    const f = this.fctx
    f.save()
    f.clearRect(r.x, r.y, r.w, r.h)
    this.develop(style, r)
    if (clip) {
      f.globalCompositeOperation = 'destination-in'
      f.drawImage(clip.mask, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
    }
    f.restore()

    target.save()
    let op: GlobalCompositeOperation = 'source-over'
    let alpha = style.opacity
    if (style.kind === 'erase') op = 'destination-out'
    else if (style.kind === 'marker') {
      op = 'multiply'
      alpha *= 0.7
    } else if (style.kind === 'pencil') alpha *= 0.9
    target.globalCompositeOperation = op
    target.globalAlpha = clamp(alpha, 0, 1)
    target.drawImage(this.fx, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
    if (style.kind === 'marker') {
      // Multiply only darkens where something is underneath; this restores
      // the marker's coverage on transparent pixels.
      target.globalCompositeOperation = 'destination-over'
      target.drawImage(this.fx, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
    }
    target.restore()
    return r
  }

  private develop(style: StrokeStyle, r: Rect): void {
    const f = this.fctx
    const grain = (tile: HTMLCanvasElement, strength: number): void => {
      f.save()
      f.globalCompositeOperation = 'destination-out'
      f.globalAlpha = strength
      f.fillStyle = f.createPattern(tile, 'repeat')!
      f.fillRect(r.x, r.y, r.w, r.h)
      f.restore()
    }
    switch (style.kind) {
      case 'crayon':
        f.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        grain(crayonGrain(), 1)
        break
      case 'pencil':
        f.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        grain(pencilGrain(), 1)
        break
      case 'oil':
        f.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        grain(canvasGrain(), 0.8)
        break
      case 'watercolor': {
        const size = style.size
        // Soft wash.
        f.save()
        f.filter = `blur(${Math.max(1, size * 0.05).toFixed(1)}px)`
        f.globalAlpha = 0.5
        f.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        f.restore()
        // Pigment pooling at the edges: the stroke minus a blurred copy of itself.
        const a = this.actx
        a.save()
        a.clearRect(r.x, r.y, r.w, r.h)
        a.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        a.globalCompositeOperation = 'destination-out'
        a.filter = `blur(${Math.max(2, size * 0.18).toFixed(1)}px)`
        a.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        a.restore()
        f.save()
        f.globalAlpha = 0.55
        f.filter = 'blur(0.6px)'
        f.drawImage(this.aux, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
        f.restore()
        grain(watercolorGrain(), 0.6)
        break
      }
      default:
        f.drawImage(this.buffer, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h)
    }
  }

  private spacing(s: StrokeStyle, p: number): number {
    const size = this.sizeAt(s, p)
    switch (s.kind) {
      case 'hard':
        return 1
      case 'calligraphy':
      case 'calligraphy2':
        return Math.max(0.5, size * 0.04)
      case 'crayon':
        return Math.max(0.5, size * 0.18)
      case 'watercolor':
        return Math.max(0.5, size * 0.08)
      default:
        return Math.max(0.5, size * 0.1)
    }
  }

  private sizeAt(s: StrokeStyle, p: number): number {
    if (!s.pressureSize || s.kind === 'hard') return s.size
    return Math.max(1, s.size * (0.15 + 0.85 * p))
  }

  private alphaAt(s: StrokeStyle, p: number): number {
    return s.pressureOpacity || s.kind === 'pencil' ? clamp(0.1 + p * 0.9, 0, 1) : 1
  }

  private mark(x: number, y: number, rad: number): void {
    const r = { x: x - rad - 2, y: y - rad - 2, w: rad * 2 + 4, h: rad * 2 + 4 }
    this.dirty = unionRect(this.dirty, r)
  }

  private dab(pt: StrokePoint): void {
    const s = this.style!
    const ctx = this.bctx
    const size = this.sizeAt(s, pt.p)
    if (s.kind === 'hard') {
      const n = Math.max(1, Math.round(s.size))
      const x = Math.round(pt.x - n / 2), y = Math.round(pt.y - n / 2)
      ctx.fillStyle = toCss({ ...s.color, a: 1 })
      ctx.fillRect(x, y, n, n)
      this.mark(pt.x, pt.y, n)
      return
    }
    ctx.save()
    ctx.globalAlpha = this.alphaAt(s, pt.p)
    if (s.kind === 'calligraphy' || s.kind === 'calligraphy2') {
      const angle = s.kind === 'calligraphy' ? -Math.PI / 4 : Math.PI / 4
      ctx.translate(pt.x, pt.y)
      ctx.rotate(angle)
      ctx.fillStyle = toCss({ ...s.color, a: 1 })
      const t = Math.max(1, size * 0.16)
      ctx.beginPath()
      ctx.ellipse(0, 0, size / 2, t / 2, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
      this.mark(pt.x, pt.y, size / 2)
      return
    }
    let x = pt.x, y = pt.y, d = size
    if (s.kind === 'crayon') {
      x += (this.rand() - 0.5) * size * 0.08
      y += (this.rand() - 0.5) * size * 0.08
    } else if (s.kind === 'watercolor') {
      d *= 0.85 + this.rand() * 0.3
    } else if (s.kind === 'pencil') {
      d = Math.max(1, size * 0.6)
    }
    const stamp = this.stamp!
    ctx.drawImage(stamp, x - d / 2, y - d / 2, d, d)
    ctx.restore()
    this.mark(x, y, d / 2)
  }

  private spray(pt: StrokePoint, amount: number): void {
    const s = this.style!
    const ctx = this.bctx
    const rad = this.sizeAt(s, pt.p) / 2
    const count = Math.ceil(clamp(rad * rad * 0.08, 6, 600) * amount)
    const dot = Math.max(1, rad / 22)
    ctx.fillStyle = toCss({ ...s.color, a: 1 })
    ctx.globalAlpha = this.alphaAt(s, pt.p)
    for (let i = 0; i < count; i++) {
      // Square root keeps the spray uniform across the disc.
      const a = this.rand() * Math.PI * 2
      const r = Math.sqrt(this.rand()) * rad
      ctx.fillRect(pt.x + Math.cos(a) * r, pt.y + Math.sin(a) * r, dot, dot)
    }
    ctx.globalAlpha = 1
    this.mark(pt.x, pt.y, rad + dot)
  }

  private oilSegment(a: StrokePoint, b: StrokePoint): void {
    const s = this.style!
    const ctx = this.bctx
    const target = Math.atan2(b.y - a.y, b.x - a.x)
    if (this.travelled === 0) this.angle = target
    // Ease the bristle direction so the brush doesn't twitch on jittery input.
    let diff = target - this.angle
    while (diff > Math.PI) diff -= Math.PI * 2
    while (diff < -Math.PI) diff += Math.PI * 2
    const prevAngle = this.angle
    this.angle += diff * 0.35
    const load = Math.max(0.2, 1 - this.travelled / (s.size * 40))
    const ra = this.sizeAt(s, a.p) / 2, rb = this.sizeAt(s, b.p) / 2
    const na = { x: -Math.sin(prevAngle), y: Math.cos(prevAngle) }
    const nb = { x: -Math.sin(this.angle), y: Math.cos(this.angle) }
    ctx.save()
    ctx.lineCap = 'round'
    for (const br of this.bristles) {
      ctx.strokeStyle = br.color
      ctx.globalAlpha = br.alpha * (0.55 + 0.45 * load) * this.alphaAt(s, b.p)
      ctx.lineWidth = br.width * (0.6 + 0.4 * load)
      ctx.beginPath()
      ctx.moveTo(a.x + na.x * br.offset * ra, a.y + na.y * br.offset * ra)
      ctx.lineTo(b.x + nb.x * br.offset * rb, b.y + nb.y * br.offset * rb)
      ctx.stroke()
    }
    ctx.restore()
    this.mark(a.x, a.y, ra + 2)
    this.mark(b.x, b.y, rb + 2)
  }

  private makeBristles(s: StrokeStyle): Bristle[] {
    const count = Math.round(clamp(s.size / 1.6, 6, 48))
    const list: Bristle[] = []
    for (let i = 0; i < count; i++) {
      const offset = -1 + (2 * (i + 0.5)) / count + (this.rand() - 0.5) * (1.4 / count)
      const shade = 1 + (this.rand() - 0.5) * 0.22
      const c = { r: s.color.r * shade, g: s.color.g * shade, b: s.color.b * shade, a: 1 }
      list.push({
        offset,
        width: Math.max(1, (s.size / count) * (1.4 + this.rand() * 1.2)),
        alpha: 0.55 + this.rand() * 0.45,
        color: toCss({ r: Math.min(255, c.r), g: Math.min(255, c.g), b: Math.min(255, c.b), a: 1 })
      })
    }
    return list
  }

  private makeStamp(s: StrokeStyle): HTMLCanvasElement | null {
    if (s.kind === 'hard' || s.kind === 'airbrush' || s.kind === 'oil') return null
    const res = Math.max(4, Math.min(512, Math.ceil(s.size * 2) * 2))
    const c = createCanvas(res, res)
    const ctx = ctx2d(c)
    const r = res / 2
    const color = toCss({ ...s.color, a: 1 })
    let hardness = s.hardness
    if (s.kind === 'crayon' || s.kind === 'marker' || s.kind === 'pencil') hardness = 0.92
    if (s.kind === 'watercolor') hardness = 0.55
    if (hardness >= 0.98) {
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.arc(r, r, r - 0.5, 0, Math.PI * 2)
      ctx.fill()
    } else {
      const g = ctx.createRadialGradient(r, r, r * hardness, r, r, r)
      g.addColorStop(0, color)
      g.addColorStop(1, toCss({ ...s.color, a: 0 }))
      ctx.fillStyle = g
      ctx.fillRect(0, 0, res, res)
    }
    return c
  }
}

/** Exponential smoothing for pointer input ("lazy brush"). */
export class Smoother {
  private cur: StrokePoint | null = null
  constructor(private amount: number) {}

  push(p: StrokePoint): StrokePoint {
    if (!this.cur || this.amount <= 0) {
      this.cur = p
      return p
    }
    const k = 1 - clamp(this.amount, 0, 0.95) * 0.92
    this.cur = {
      x: this.cur.x + (p.x - this.cur.x) * k,
      y: this.cur.y + (p.y - this.cur.y) * k,
      p: this.cur.p + (p.p - this.cur.p) * k
    }
    return this.cur
  }
}

/** Renders a short S-curve sample of a brush, for previews in the options bar. */
export function brushPreview(kind: StrokeKind, color: RGBA, width: number, height: number, size: number): HTMLCanvasElement {
  const engine = new StrokeEngine(width, height)
  const style: StrokeStyle = { kind, color, size, hardness: 0.8, opacity: 1, pressureSize: true, pressureOpacity: false }
  const pts: StrokePoint[] = []
  for (let i = 0; i <= 40; i++) {
    const t = i / 40
    pts.push({
      x: size + t * (width - size * 2),
      y: height / 2 + Math.sin(t * Math.PI * 2) * (height / 2 - size * 0.8),
      p: 0.35 + Math.sin(t * Math.PI) * 0.65
    })
  }
  engine.begin(style, pts[0])
  for (const p of pts.slice(1)) engine.add(p)
  engine.end()
  const out = createCanvas(width, height)
  engine.composite(ctx2d(out), style, null)
  return out
}
