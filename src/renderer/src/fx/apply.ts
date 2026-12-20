// Draws live layer effects. Every effect takes the layer's posed pixels (a
// canvas the size of the document) and returns a new canvas from the pool.
// Everything runs on Canvas 2D composite operations and filters, so it stays
// on the GPU: no pixel readback per frame.

import { createCanvas, ctx2d, type Rect } from '../engine/geom'

// ── Canvas pool ───────────────────────────────────────────────────────────

const pool: HTMLCanvasElement[] = []

/** A cleared canvas of the given size with a reset context. */
export function acquire(w: number, h: number): HTMLCanvasElement {
  let c = pool.pop()
  if (!c) c = createCanvas(w, h)
  if (c.width !== w || c.height !== h) {
    c.width = w
    c.height = h
  }
  const g = ctx2d(c)
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.globalAlpha = 1
  g.globalCompositeOperation = 'source-over'
  g.filter = 'none'
  g.imageSmoothingEnabled = true
  g.imageSmoothingQuality = 'high'
  g.shadowColor = 'transparent'
  g.clearRect(0, 0, w, h)
  return c
}

export function release(c: HTMLCanvasElement | null | undefined): void {
  if (c && pool.length < 16 && !pool.includes(c)) pool.push(c)
}

const g2 = (c: HTMLCanvasElement): CanvasRenderingContext2D => ctx2d(c)

// ── Parameters ────────────────────────────────────────────────────────────

export interface FxParams {
  n(key: string): number
  s(key: string): string
}

export interface FxEnv {
  w: number
  h: number
  /** Seconds (0 at rest). */
  t: number
  duration: number
  fps: number
  /** Where the layer's pixels are, in canvas pixels. */
  box: Rect
}

const DEG = Math.PI / 180

/** The box grown by a margin and clipped to the canvas. */
function region(env: FxEnv, margin: number): Rect {
  const x = Math.max(0, Math.floor(env.box.x - margin))
  const y = Math.max(0, Math.floor(env.box.y - margin))
  const x2 = Math.min(env.w, Math.ceil(env.box.x + env.box.w + margin))
  const y2 = Math.min(env.h, Math.ceil(env.box.y + env.box.h + margin))
  return { x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y) }
}

/** Draws only part of `src` (cheaper filters), shifted by (dx, dy). */
function drawRegion(ctx: CanvasRenderingContext2D, src: HTMLCanvasElement, r: Rect, dx = 0, dy = 0): void {
  ctx.drawImage(src, r.x, r.y, r.w, r.h, r.x + dx, r.y + dy, r.w, r.h)
}

function copy(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = acquire(src.width, src.height)
  g2(out).drawImage(src, 0, 0)
  return out
}

/** The layer's silhouette in one color. */
function tinted(src: HTMLCanvasElement, color: string): HTMLCanvasElement {
  const out = copy(src)
  const c = g2(out)
  c.globalCompositeOperation = 'source-in'
  c.fillStyle = color || '#000'
  c.fillRect(0, 0, out.width, out.height)
  c.globalCompositeOperation = 'source-over'
  return out
}

/** Everything outside the silhouette, in one color (optionally shifted). */
function inverse(src: HTMLCanvasElement, color: string, dx = 0, dy = 0): HTMLCanvasElement {
  const out = acquire(src.width, src.height)
  const c = g2(out)
  c.fillStyle = color || '#000'
  c.fillRect(0, 0, out.width, out.height)
  c.globalCompositeOperation = 'destination-out'
  c.drawImage(src, dx, dy)
  c.globalCompositeOperation = 'source-over'
  return out
}

/** Grows a silhouette by `r` pixels (union of shifted copies over a disc). */
function dilate(sil: HTMLCanvasElement, r: number, reg: Rect): HTMLCanvasElement {
  const out = copy(sil)
  if (r <= 0.25) return out
  const c = g2(out)
  const rings = r <= 2 ? [r] : r <= 6 ? [r, r / 2] : [r, (r * 2) / 3, r / 3]
  for (const rho of rings) {
    const n = Math.max(8, Math.ceil((2 * Math.PI * rho) / 1.5))
    for (let k = 0; k < n; k++) {
      const a = (2 * Math.PI * k) / n
      drawRegion(c, sil, reg, Math.cos(a) * rho, Math.sin(a) * rho)
    }
  }
  return out
}

function blurred(src: HTMLCanvasElement, sigma: number, reg: Rect): HTMLCanvasElement {
  const out = acquire(src.width, src.height)
  const c = g2(out)
  if (sigma > 0.2) c.filter = `blur(${sigma.toFixed(2)}px)`
  drawRegion(c, src, reg)
  c.filter = 'none'
  return out
}

/** Paints `paint` (already limited to the layer's shape) onto a copy of src with a blend mode. */
function overlayOnto(src: HTMLCanvasElement, paint: HTMLCanvasElement, blend: string, opacity: number): HTMLCanvasElement {
  const out = copy(src)
  const c = g2(out)
  c.globalAlpha = Math.max(0, Math.min(1, opacity))
  c.globalCompositeOperation = (blend || 'source-over') as GlobalCompositeOperation
  c.drawImage(paint, 0, 0)
  c.globalAlpha = 1
  c.globalCompositeOperation = 'destination-in'
  c.drawImage(src, 0, 0)
  c.globalCompositeOperation = 'source-over'
  return out
}

/** Limits a painted canvas to the shape of src, in place. */
function maskTo(paint: HTMLCanvasElement, src: HTMLCanvasElement): void {
  const c = g2(paint)
  c.globalCompositeOperation = 'destination-in'
  c.drawImage(src, 0, 0)
  c.globalCompositeOperation = 'source-over'
}

/** Seeded random numbers (mulberry32). */
function rng(seed: number): () => number {
  let a = (seed | 0) ^ 0x9e3779b9
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── Gradients ─────────────────────────────────────────────────────────────

function gradientColors(p: FxParams): string[] {
  return [p.s('color1'), p.s('color2'), p.s('color3')].filter((c) => c && c !== 'none')
}

/** Adds stops that run through the colors and back, repeating, so sliding the offset loops. */
function mirroredStops(grad: CanvasGradient, colors: string[], periods: number): void {
  const seq: string[] = []
  for (let k = 0; k < periods; k++) {
    const run = k % 2 === 0 ? colors : [...colors].reverse()
    for (let i = k === 0 ? 0 : 1; i < run.length; i++) seq.push(run[i])
  }
  seq.forEach((c, i) => grad.addColorStop(i / (seq.length - 1), c))
}

function gradientPaint(w: number, h: number, box: Rect, p: FxParams): HTMLCanvasElement {
  const out = acquire(w, h)
  const c = g2(out)
  const colors = gradientColors(p)
  if (colors.length < 2) colors.push(colors[0] ?? '#fff')
  const off = p.n('offset')
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2
  const style = p.s('style')
  let grad: CanvasGradient
  if (style === 'radial') {
    const r = Math.max(1, Math.hypot(box.w, box.h) / 2)
    // Rings move outward as the offset grows.
    const periods = 8
    const span = r * periods
    const shift = (((off % 2) + 2) % 2) * r
    grad = c.createRadialGradient(cx, cy, 0, cx, cy, span + shift)
    const seq: string[] = []
    for (let k = 0; k < periods + 2; k++) seq.push(...(k % 2 === 0 ? colors : [...colors].reverse()).slice(k === 0 ? 0 : 1))
    const total = span + shift
    seq.forEach((col, i) => {
      const at = (i / (colors.length - 1)) * r - shift
      if (at >= 0 && at <= total) grad.addColorStop(at / total, col)
    })
    grad.addColorStop(0, seq[0])
  } else if (style === 'conic') {
    grad = c.createConicGradient((p.n('angle') * DEG) + off * Math.PI * 2, cx, cy)
    const ring = [...colors, colors[0]]
    ring.forEach((col, i) => grad.addColorStop(i / (ring.length - 1), col))
  } else {
    const a = p.n('angle') * DEG
    const dx = Math.cos(a), dy = Math.sin(a)
    const half = (Math.abs(box.w * dx) + Math.abs(box.h * dy)) / 2 || 1
    // One pass of the colors spans the box; 3 passes either side let the offset slide.
    const u0 = off - 3, u1 = off + 3
    const at = (u: number): [number, number] => [cx + dx * half * (2 * u - 1), cy + dy * half * (2 * u - 1)]
    const [x0, y0] = at(u0), [x1, y1] = at(u1)
    grad = c.createLinearGradient(x0, y0, x1, y1)
    mirroredStops(grad, colors, 6)
  }
  c.fillStyle = grad
  c.fillRect(0, 0, w, h)
  return out
}

// ── Noise tile ────────────────────────────────────────────────────────────

let noiseTile: HTMLCanvasElement | null = null

function noise(): HTMLCanvasElement {
  if (noiseTile) return noiseTile
  const s = 256
  noiseTile = createCanvas(s, s)
  const c = ctx2d(noiseTile, true)
  const img = c.createImageData(s, s)
  const r = rng(1337)
  for (let i = 0; i < s * s; i++) {
    const v = Math.round(r() * 255)
    img.data[i * 4] = v
    img.data[i * 4 + 1] = v
    img.data[i * 4 + 2] = v
    img.data[i * 4 + 3] = 255
  }
  c.putImageData(img, 0, 0)
  return noiseTile
}

const smallCanvases = new Map<string, HTMLCanvasElement>()

function small(w: number, h: number): HTMLCanvasElement {
  const key = `${w}x${h}`
  let c = smallCanvases.get(key)
  if (!c) {
    if (smallCanvases.size > 8) smallCanvases.clear()
    c = createCanvas(w, h)
    smallCanvases.set(key, c)
  }
  return c
}

// ── Chromatic split (shared with glitch) ──────────────────────────────────

function channel(src: HTMLCanvasElement, color: string): HTMLCanvasElement {
  const out = copy(src)
  const c = g2(out)
  c.globalCompositeOperation = 'multiply'
  c.fillStyle = color
  c.fillRect(0, 0, out.width, out.height)
  c.globalCompositeOperation = 'destination-in'
  c.drawImage(src, 0, 0)
  c.globalCompositeOperation = 'source-over'
  return out
}

function splitChannels(src: HTMLCanvasElement, amount: number, angle: number): HTMLCanvasElement {
  if (amount < 0.1) return copy(src)
  const dx = Math.cos(angle * DEG) * amount, dy = Math.sin(angle * DEG) * amount
  const r = channel(src, '#ff0000'), gr = channel(src, '#00ff00'), b = channel(src, '#0000ff')
  const out = acquire(src.width, src.height)
  const c = g2(out)
  c.globalCompositeOperation = 'lighter'
  c.drawImage(r, dx, dy)
  c.drawImage(gr, 0, 0)
  c.drawImage(b, -dx, -dy)
  c.globalCompositeOperation = 'source-over'
  release(r)
  release(gr)
  release(b)
  return out
}

// ── The effects ───────────────────────────────────────────────────────────

type FxFn = (src: HTMLCanvasElement, p: FxParams, env: FxEnv) => HTMLCanvasElement

const shadowLike = (src: HTMLCanvasElement, p: FxParams, env: FxEnv, spread: number): HTMLCanvasElement => {
  const a = p.n('angle') * DEG, dist = p.n('distance')
  const dx = Math.cos(a) * dist, dy = Math.sin(a) * dist
  const blur = p.n('blur')
  const reg = region(env, blur * 1.6 + dist + spread + 4)
  let sil = tinted(src, p.s('color'))
  if (spread > 0) {
    const grown = dilate(sil, spread, reg)
    release(sil)
    sil = grown
  }
  const out = acquire(env.w, env.h)
  const c = g2(out)
  c.globalAlpha = Math.max(0, Math.min(1, p.n('opacity')))
  if (blur > 0.4) c.filter = `blur(${(blur / 2).toFixed(2)}px)`
  drawRegion(c, sil, reg, dx, dy)
  c.filter = 'none'
  c.globalAlpha = 1
  c.drawImage(src, 0, 0)
  release(sil)
  return out
}

const FX: Record<string, FxFn> = {
  'drop-shadow': (src, p, env) => shadowLike(src, p, env, p.n('spread')),

  'outer-glow': (src, p, env) => {
    const size = p.n('size')
    const reg = region(env, size * 1.6 + 4)
    const sil = tinted(src, p.s('color'))
    const out = acquire(env.w, env.h)
    const c = g2(out)
    c.globalAlpha = Math.max(0, Math.min(1, p.n('opacity')))
    c.globalCompositeOperation = p.s('mode') === 'lighter' ? 'lighter' : 'source-over'
    if (size > 0.4) c.filter = `blur(${(size / 2).toFixed(2)}px)`
    const passes = Math.max(1, Math.min(6, Math.round(p.n('strength'))))
    for (let i = 0; i < passes; i++) drawRegion(c, sil, reg)
    c.filter = 'none'
    c.globalAlpha = 1
    c.globalCompositeOperation = 'source-over'
    c.drawImage(src, 0, 0)
    release(sil)
    return out
  },

  'inner-shadow': (src, p, env) => {
    const a = p.n('angle') * DEG, dist = p.n('distance')
    const size = p.n('size')
    const inv = inverse(src, p.s('color'), Math.cos(a) * dist, Math.sin(a) * dist)
    const bl = blurred(inv, size / 2, region(env, size * 1.6 + dist + 4))
    maskTo(bl, src)
    const out = copy(src)
    const c = g2(out)
    c.globalAlpha = Math.max(0, Math.min(1, p.n('opacity')))
    c.drawImage(bl, 0, 0)
    release(inv)
    release(bl)
    return out
  },

  'inner-glow': (src, p, env) => {
    const size = p.n('size')
    const inv = inverse(src, p.s('color'))
    const bl = blurred(inv, size / 2, region(env, size * 1.6 + 4))
    maskTo(bl, src)
    const out = overlayOnto(src, bl, p.s('mode'), p.n('opacity'))
    release(inv)
    release(bl)
    return out
  },

  'long-shadow': (src, p, env) => {
    const a = p.n('angle') * DEG, len = Math.max(1, p.n('length'))
    const dx = Math.cos(a), dy = Math.sin(a)
    const reg = region(env, 2)
    const sil = tinted(src, p.s('color'))
    const out = acquire(env.w, env.h)
    const c = g2(out)
    const step = Math.max(1, len / 160)
    const fade = p.n('fade') >= 0.5
    const op = Math.max(0, Math.min(1, p.n('opacity')))
    for (let d = len; d >= 1; d -= step) {
      c.globalAlpha = fade ? op * (1 - d / (len + 1)) : op
      drawRegion(c, sil, reg, dx * d, dy * d)
    }
    c.globalAlpha = 1
    c.drawImage(src, 0, 0)
    release(sil)
    return out
  },

  stroke: (src, p, env) => {
    const width = Math.max(0.5, p.n('width'))
    const pos = p.s('position')
    const color = p.s('color')
    const op = Math.max(0, Math.min(1, p.n('opacity')))
    const reg = region(env, width + 3)
    const out = acquire(env.w, env.h)
    const c = g2(out)
    const outside = pos === 'inside' ? 0 : pos === 'center' ? width / 2 : width
    const inside = pos === 'outside' ? 0 : pos === 'center' ? width / 2 : width
    if (outside > 0) {
      const sil = tinted(src, color)
      const grown = dilate(sil, outside, reg)
      c.globalAlpha = op
      c.drawImage(grown, 0, 0)
      c.globalAlpha = 1
      release(sil)
      release(grown)
    }
    c.drawImage(src, 0, 0)
    if (inside > 0) {
      const inv = inverse(src, color)
      const band = dilate(inv, inside, region(env, inside + 3))
      maskTo(band, src)
      c.globalAlpha = op
      c.globalCompositeOperation = 'source-atop'
      c.drawImage(band, 0, 0)
      c.globalAlpha = 1
      c.globalCompositeOperation = 'source-over'
      release(inv)
      release(band)
    }
    return out
  },

  'color-overlay': (src, p) => {
    const paint = tinted(src, p.s('color'))
    const out = overlayOnto(src, paint, p.s('blend'), p.n('opacity'))
    release(paint)
    return out
  },

  'gradient-overlay': (src, p, env) => {
    const paint = gradientPaint(env.w, env.h, env.box, p)
    maskTo(paint, src)
    const out = overlayOnto(src, paint, p.s('blend'), p.n('opacity'))
    release(paint)
    return out
  },

  shine: (src, p, env) => {
    let pos = p.n('position')
    const cycles = Math.round(p.n('cycles'))
    if (cycles > 0) {
      const u = (cycles * env.t) / Math.max(1e-6, env.duration)
      const phase = u - Math.floor(u)
      const active = Math.max(0.05, 1 - p.n('pause'))
      if (phase >= active) return copy(src)
      const k = phase / active
      pos = -0.25 + 1.5 * (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2)
    }
    const box = env.box
    const a = p.n('angle') * DEG
    // The band moves left to right, leaning by the angle.
    const dx = Math.cos(a), dy = Math.sin(a)
    const span = Math.abs(box.w * dx) + Math.abs(box.h * dy)
    const bandW = Math.max(2, (p.n('width') / 100) * Math.hypot(box.w, box.h))
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2
    const along = -span / 2 + pos * span
    const mx = cx + dx * along, my = cy + dy * along
    const paint = acquire(env.w, env.h)
    const c = g2(paint)
    const grad = c.createLinearGradient(mx - dx * bandW / 2, my - dy * bandW / 2, mx + dx * bandW / 2, my + dy * bandW / 2)
    const col = p.s('color') || '#ffffff'
    grad.addColorStop(0, 'rgba(0,0,0,0)')
    grad.addColorStop(0.5, col)
    grad.addColorStop(1, 'rgba(0,0,0,0)')
    // A transparent stop needs the band's own color to fade cleanly.
    c.fillStyle = grad
    const reg = region(env, 2)
    c.fillRect(reg.x, reg.y, reg.w, reg.h)
    maskTo(paint, src)
    const out = overlayOnto(src, paint, p.s('blend') || 'screen', p.n('opacity'))
    release(paint)
    return out
  },

  bloom: (src, p, env) => {
    const th = Math.max(0, Math.min(1, p.n('threshold')))
    const radius = Math.max(1, p.n('radius'))
    const reg = region(env, radius * 1.6 + 4)
    const bright = acquire(env.w, env.h)
    const b = g2(bright)
    b.filter = `brightness(${(1.15 - th * 0.5).toFixed(3)}) contrast(${(1 + th * 4).toFixed(3)}) saturate(1.25)`
    drawRegion(b, src, reg)
    b.filter = 'none'
    maskTo(bright, src)
    const glow = blurred(bright, radius / 2, reg)
    const out = copy(src)
    const c = g2(out)
    c.globalCompositeOperation = 'lighter'
    let s = Math.max(0, p.n('strength'))
    while (s > 0.001) {
      c.globalAlpha = Math.min(1, s)
      c.drawImage(glow, 0, 0)
      s -= 1
    }
    c.globalAlpha = 1
    c.globalCompositeOperation = 'source-over'
    release(bright)
    release(glow)
    return out
  },

  chromatic: (src, p) => splitChannels(src, p.n('amount'), p.n('angle')),

  glitch: (src, p, env) => {
    const amount = Math.max(0, Math.min(1, p.n('amount')))
    if (amount <= 0) return copy(src)
    const frame = Math.floor(env.t * Math.max(1, p.n('speed')))
    const r = rng(Math.round(p.n('seed')) * 7919 + frame * 104729)
    if (r() > p.n('frequency')) return copy(src)
    const box = env.box
    const out = copy(src)
    const c = g2(out)
    const n = Math.max(1, Math.round(p.n('slices')))
    for (let i = 0; i < n; i++) {
      const y = Math.round(box.y + r() * box.h)
      const hh = Math.max(1, Math.round((0.015 + r() * 0.1) * box.h))
      const dx = Math.round((r() * 2 - 1) * amount * Math.max(24, box.w * 0.12))
      c.clearRect(0, y, env.w, hh)
      c.drawImage(src, 0, y, env.w, hh, dx, y, env.w, hh)
    }
    const rgb = p.n('rgb') * amount * (0.5 + r())
    if (rgb < 0.3) return out
    const split = splitChannels(out, rgb, r() < 0.5 ? 0 : 180)
    release(out)
    return split
  },

  noise: (src, p, env) => {
    const amount = Math.max(0, Math.min(1, p.n('amount')))
    if (amount <= 0) return copy(src)
    const paint = acquire(env.w, env.h)
    const c = g2(paint)
    const pattern = c.createPattern(noise(), 'repeat')
    if (!pattern) {
      release(paint)
      return copy(src)
    }
    const size = Math.max(1, p.n('size'))
    const frame = p.n('animated') >= 0.5 ? Math.round(env.t * env.fps) : 0
    const r = rng(frame * 31 + 7)
    pattern.setTransform(new DOMMatrix().translate(Math.floor(r() * 256), Math.floor(r() * 256)).scale(size))
    c.imageSmoothingEnabled = false
    c.fillStyle = pattern
    const reg = region(env, 1)
    c.fillRect(reg.x, reg.y, reg.w, reg.h)
    maskTo(paint, src)
    const out = overlayOnto(src, paint, 'overlay', amount)
    release(paint)
    return out
  },

  scanlines: (src, p, env) => {
    const spacing = Math.max(2, Math.round(p.n('spacing')))
    const tile = createCanvas(1, spacing)
    const tc = ctx2d(tile)
    tc.fillStyle = '#000'
    tc.fillRect(0, 0, 1, Math.max(1, Math.round(spacing / 2.5)))
    const paint = acquire(env.w, env.h)
    const c = g2(paint)
    const pattern = c.createPattern(tile, 'repeat')
    if (!pattern) {
      release(paint)
      return copy(src)
    }
    const roll = Math.round(p.n('roll'))
    const u = roll > 0 ? (roll * env.t) / Math.max(1e-6, env.duration) : 0
    pattern.setTransform(new DOMMatrix().translate(0, Math.round((u - Math.floor(u)) * spacing * 4) % spacing))
    c.fillStyle = pattern
    c.fillRect(0, 0, env.w, env.h)
    maskTo(paint, src)
    const out = copy(src)
    const o = g2(out)
    o.globalAlpha = Math.max(0, Math.min(1, p.n('opacity')))
    o.globalCompositeOperation = 'source-atop'
    o.drawImage(paint, 0, 0)
    release(paint)
    return out
  },

  pixelate: (src, p, env) => {
    const size = Math.max(1, Math.round(p.n('size')))
    if (size <= 1) return copy(src)
    const sw = Math.max(1, Math.ceil(env.w / size)), sh = Math.max(1, Math.ceil(env.h / size))
    const s = small(sw, sh)
    const sc = ctx2d(s)
    sc.clearRect(0, 0, sw, sh)
    sc.imageSmoothingEnabled = true
    sc.imageSmoothingQuality = 'medium'
    sc.drawImage(src, 0, 0, sw * size, sh * size, 0, 0, sw, sh)
    const out = acquire(env.w, env.h)
    const c = g2(out)
    c.imageSmoothingEnabled = false
    c.drawImage(s, 0, 0, sw, sh, 0, 0, sw * size, sh * size)
    return out
  },

  reflection: (src, p, env) => {
    const box = env.box
    const gap = p.n('gap')
    const base = box.y + box.h
    const len = Math.max(1, p.n('length') * box.h)
    const mirror = acquire(env.w, env.h)
    const m = g2(mirror)
    m.setTransform(1, 0, 0, -1, 0, 2 * base + gap)
    m.drawImage(src, box.x, box.y, box.w, box.h, box.x, box.y, box.w, box.h)
    m.setTransform(1, 0, 0, 1, 0, 0)
    const fade = m.createLinearGradient(0, base + gap, 0, base + gap + len)
    fade.addColorStop(0, `rgba(0,0,0,${Math.max(0, Math.min(1, p.n('opacity')))})`)
    fade.addColorStop(1, 'rgba(0,0,0,0)')
    m.globalCompositeOperation = 'destination-in'
    m.fillStyle = fade
    m.fillRect(0, 0, env.w, env.h)
    const blur = p.n('blur')
    const out = acquire(env.w, env.h)
    const c = g2(out)
    if (blur > 0.3) c.filter = `blur(${(blur / 2).toFixed(2)}px)`
    c.drawImage(mirror, 0, 0)
    c.filter = 'none'
    c.drawImage(src, 0, 0)
    release(mirror)
    return out
  },

  reveal: (src, p, env) => {
    const prog = Math.max(0, Math.min(1, p.n('progress')))
    if (prog >= 0.9999) return copy(src)
    const style = p.s('style')
    const s = Math.max(0, p.n('softness'))
    const box = env.box
    const mask = acquire(env.w, env.h)
    const c = g2(mask)
    const solid = 'rgba(0,0,0,1)', clear = 'rgba(0,0,0,0)'
    const linear = (x0: number, y0: number, x1: number, y1: number, lead: number): void => {
      // Shown before the edge `lead` along the line, hidden after it.
      const len = Math.hypot(x1 - x0, y1 - y0) || 1
      const ux = (x1 - x0) / len, uy = (y1 - y0) / len
      const e = -s + lead * (len + 2 * s)
      const a = { x: x0 + ux * (e - s), y: y0 + uy * (e - s) }
      const b = { x: x0 + ux * e, y: y0 + uy * e }
      if (s < 0.5) {
        const grad = c.createLinearGradient(x0 + ux * (e - 1), y0 + uy * (e - 1), x0 + ux * e, y0 + uy * e)
        grad.addColorStop(0, solid)
        grad.addColorStop(1, clear)
        c.fillStyle = grad
      } else {
        const grad = c.createLinearGradient(a.x, a.y, b.x, b.y)
        grad.addColorStop(0, solid)
        grad.addColorStop(1, clear)
        c.fillStyle = grad
      }
      c.fillRect(0, 0, env.w, env.h)
    }
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2
    switch (style) {
      case 'wipe-left': linear(box.x + box.w, cy, box.x, cy, prog); break
      case 'wipe-down': linear(cx, box.y, cx, box.y + box.h, prog); break
      case 'wipe-up': linear(cx, box.y + box.h, cx, box.y, prog); break
      case 'diagonal': linear(box.x, box.y, box.x + box.w, box.y + box.h, prog); break
      case 'iris': {
        const R = prog * (Math.hypot(box.w, box.h) / 2 + s)
        const grad = c.createRadialGradient(cx, cy, Math.max(0, R - Math.max(1, s)), cx, cy, Math.max(0.01, R))
        grad.addColorStop(0, solid)
        grad.addColorStop(1, clear)
        c.fillStyle = grad
        c.fillRect(0, 0, env.w, env.h)
        break
      }
      case 'split': {
        const half = prog * (box.w / 2 + s)
        const L = cx - half, R = cx + half
        const span = Math.max(1, R - L)
        const grad = c.createLinearGradient(L, 0, R, 0)
        const k = Math.min(0.5, s / span)
        grad.addColorStop(0, clear)
        grad.addColorStop(k, solid)
        grad.addColorStop(1 - k, solid)
        grad.addColorStop(1, clear)
        c.fillStyle = grad
        c.fillRect(L, 0, span, env.h)
        break
      }
      case 'blinds': {
        const bars = Math.max(2, Math.round(p.n('bars')))
        const bh = box.h / bars
        c.fillStyle = solid
        for (let i = 0; i < bars; i++) c.fillRect(0, box.y + i * bh, env.w, Math.max(0, prog * bh + 0.5))
        break
      }
      case 'clock': {
        const R = Math.hypot(env.w, env.h)
        c.fillStyle = solid
        c.beginPath()
        c.moveTo(cx, cy)
        c.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + prog * Math.PI * 2)
        c.closePath()
        c.fill()
        break
      }
      default: linear(box.x, cy, box.x + box.w, cy, prog)
    }
    const out = copy(src)
    const o = g2(out)
    o.globalCompositeOperation = 'destination-in'
    o.drawImage(mask, 0, 0)
    release(mask)
    return out
  }
}

/** Applies one effect; returns a new pooled canvas (the caller releases src). */
export function applyFx(type: string, src: HTMLCanvasElement, p: FxParams, env: FxEnv): HTMLCanvasElement | null {
  const fn = FX[type]
  return fn ? fn(src, p, env) : null
}

/**
 * Frosted glass: blurs `below` (what is under the layer) and keeps it inside
 * the layer's shape. Returns a pooled canvas to draw under the layer.
 */
export function backdrop(below: HTMLCanvasElement, img: HTMLCanvasElement, p: FxParams, env: FxEnv): HTMLCanvasElement {
  const blur = Math.max(0, p.n('blur'))
  const reg = region(env, blur * 1.6 + 4)
  const out = acquire(env.w, env.h)
  const c = g2(out)
  const f: string[] = []
  if (blur > 0.3) f.push(`blur(${(blur / 2).toFixed(2)}px)`)
  const sat = p.n('saturation'), br = p.n('brightness')
  if (Math.abs(sat - 1) > 1e-3) f.push(`saturate(${sat.toFixed(3)})`)
  if (Math.abs(br - 1) > 1e-3) f.push(`brightness(${br.toFixed(3)})`)
  c.filter = f.length ? f.join(' ') : 'none'
  drawRegion(c, below, reg)
  c.filter = 'none'
  // The shape: translucent panels still frost fully, so harden the alpha.
  const mask = copy(img)
  const m = g2(mask)
  m.globalCompositeOperation = 'lighter'
  for (let i = 0; i < 4; i++) m.drawImage(mask, 0, 0)
  c.globalCompositeOperation = 'destination-in'
  c.drawImage(mask, 0, 0)
  c.globalCompositeOperation = 'source-over'
  release(mask)
  return out
}
