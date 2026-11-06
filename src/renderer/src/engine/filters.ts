// Adjustments and effects. Each filter transforms a rectangle of a canvas in
// place; `applyFilter` wraps that in an undoable edit (selection clipping is
// handled by editor.editPixels) and `previewFilter` renders the same thing
// into the editor's live layer preview.

import { editor } from './editor'
import { registerCommands, type Command } from './commands'
import { createCanvas, ctx2d, type Rect } from './geom'
import { mulberry32 } from './textures'
import { ui } from '../state/store'

export interface FilterParam {
  key: string
  label: string
  min: number
  max: number
  step: number
  default: number
  unit?: string
  /** Display multiplier (0..1 shown as 0..100). */
  scale?: number
  /** A 0/1 switch rather than a slider. */
  toggle?: boolean
}

export type FilterParams = Record<string, number>

export interface FilterDef {
  id: string
  label: string
  group: 'adjust' | 'effects'
  /** One line shown under the dialog title. */
  description: string
  params: FilterParam[]
  shortcut?: string
  /** Preview debounce tier: 0 = GPU/cheap, 1 = pixel loop, 2 = heavy. */
  cost: 0 | 1 | 2
  /** Transforms `region` of the context's canvas in place. */
  render(ctx: CanvasRenderingContext2D, region: Rect, p: FilterParams): void
}

const LUM_R = 0.2126, LUM_G = 0.7152, LUM_B = 0.0722
const TAU = Math.PI * 2

// ── Helpers ───────────────────────────────────────────────────────────────

function copyOf(ctx: CanvasRenderingContext2D): HTMLCanvasElement {
  const c = createCanvas(ctx.canvas.width, ctx.canvas.height)
  ctx2d(c).drawImage(ctx.canvas, 0, 0)
  return c
}

function clipTo(ctx: CanvasRenderingContext2D, r: Rect): void {
  ctx.beginPath()
  ctx.rect(r.x, r.y, r.w, r.h)
  ctx.clip()
}

/** Redraws the region through a canvas filter string (GPU, exact for CSS filters). */
function cssFilter(ctx: CanvasRenderingContext2D, r: Rect, filter: string): void {
  const src = copyOf(ctx)
  ctx.save()
  clipTo(ctx, r)
  ctx.clearRect(r.x, r.y, r.w, r.h)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = filter
  ctx.drawImage(src, 0, 0)
  ctx.restore()
}

/** Runs `fn` on every non-transparent pixel of the region (unpremultiplied RGBA). */
function eachPixel(ctx: CanvasRenderingContext2D, r: Rect, fn: (d: Uint8ClampedArray, i: number) => void): void {
  const img = ctx.getImageData(r.x, r.y, r.w, r.h)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] !== 0) fn(d, i)
  ctx.putImageData(img, r.x, r.y)
}

function makeLut(fn: (v: number) => number): Uint8ClampedArray {
  const t = new Uint8ClampedArray(256)
  for (let v = 0; v < 256; v++) t[v] = fn(v)
  return t
}

function applyLut(ctx: CanvasRenderingContext2D, r: Rect, lr: Uint8ClampedArray, lg = lr, lb = lr): void {
  eachPixel(ctx, r, (d, i) => {
    d[i] = lr[d[i]]
    d[i + 1] = lg[d[i + 1]]
    d[i + 2] = lb[d[i + 2]]
  })
}

const toLinear = (v: number): number => {
  const c = v / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

const toSrgb = (l: number): number => {
  const c = l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055
  return c * 255
}

function hue2rgb(p: number, q: number, t: number): number {
  if (t < 0) t += 1
  if (t > 1) t -= 1
  if (t < 1 / 6) return p + (q - p) * 6 * t
  if (t < 1 / 2) return q
  if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
  return p
}

/** Shifts hue (turns), scales saturation and pushes lightness (both -1..1). */
export function hueSatLight(d: Uint8ClampedArray, i: number, dh: number, ds: number, dl: number): void {
  const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  let h = 0, s = 0
  let l = (max + min) / 2
  const delta = max - min
  if (delta > 1e-6) {
    s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min)
    if (max === r) h = (g - b) / delta + (g < b ? 6 : 0)
    else if (max === g) h = (b - r) / delta + 2
    else h = (r - g) / delta + 4
    h /= 6
  }
  h += dh
  h -= Math.floor(h)
  s = Math.min(1, s * (1 + ds))
  l = dl >= 0 ? l + (1 - l) * dl : l * (1 + dl)
  if (s <= 1e-6) {
    d[i] = d[i + 1] = d[i + 2] = l * 255
    return
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  d[i] = hue2rgb(p, q, h + 1 / 3) * 255
  d[i + 1] = hue2rgb(p, q, h) * 255
  d[i + 2] = hue2rgb(p, q, h - 1 / 3) * 255
}

// ── Pixel kernels (pure; operate on raw RGBA buffers) ─────────────────────

/**
 * Kuwahara filter ("oil paint"). `src` is a (w+2r)×(h+2r) padded buffer;
 * writes w×h pixels into `out` at row offset `outRow`. Uses alpha-weighted
 * summed-area tables, so cost doesn't grow with the radius.
 */
export function kuwaharaKernel(
  src: Uint8ClampedArray, W: number, H: number, r: number,
  out: Uint8ClampedArray, outW: number, outRow: number
): void {
  const IW = W + 1
  const size = IW * (H + 1)
  const SA = new Float64Array(size), SR = new Float64Array(size), SG = new Float64Array(size)
  const SB = new Float64Array(size), SL = new Float64Array(size), SL2 = new Float64Array(size)
  for (let y = 0; y < H; y++) {
    let ra = 0, rr = 0, rg = 0, rb = 0, rl = 0, rl2 = 0
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      const a = src[i + 3] / 255
      const R = src[i], G = src[i + 1], B = src[i + 2]
      const L = LUM_R * R + LUM_G * G + LUM_B * B
      ra += a
      rr += R * a
      rg += G * a
      rb += B * a
      rl += L * a
      rl2 += L * L * a
      const o = (y + 1) * IW + x + 1, up = y * IW + x + 1
      SA[o] = SA[up] + ra
      SR[o] = SR[up] + rr
      SG[o] = SG[up] + rg
      SB[o] = SB[up] + rb
      SL[o] = SL[up] + rl
      SL2[o] = SL2[up] + rl2
    }
  }
  const h = H - 2 * r, w = W - 2 * r
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const cx = x + r, cy = y + r
      const alpha = src[(cy * W + cx) * 4 + 3]
      const o = ((outRow + y) * outW + x) * 4
      if (alpha === 0) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0
        continue
      }
      let best = Infinity, br = 0, bg = 0, bb = 0
      for (let q = 0; q < 4; q++) {
        const x0 = q & 1 ? cx : cx - r, y0 = q & 2 ? cy : cy - r
        const x1 = x0 + r + 1, y1 = y0 + r + 1
        const i11 = y1 * IW + x1, i01 = y0 * IW + x1, i10 = y1 * IW + x0, i00 = y0 * IW + x0
        const a = SA[i11] - SA[i01] - SA[i10] + SA[i00]
        if (a <= 1e-6) continue
        const mL = (SL[i11] - SL[i01] - SL[i10] + SL[i00]) / a
        const v = (SL2[i11] - SL2[i01] - SL2[i10] + SL2[i00]) / a - mL * mL
        if (v < best) {
          best = v
          br = (SR[i11] - SR[i01] - SR[i10] + SR[i00]) / a
          bg = (SG[i11] - SG[i01] - SG[i10] + SG[i00]) / a
          bb = (SB[i11] - SB[i01] - SB[i10] + SB[i00]) / a
        }
      }
      out[o] = br
      out[o + 1] = bg
      out[o + 2] = bb
      out[o + 3] = alpha
    }
  }
}

/** Exact alpha-weighted average over square cells aligned to the region origin. */
export function pixelateKernel(d: Uint8ClampedArray, w: number, h: number, cell: number): void {
  for (let cy = 0; cy < h; cy += cell) {
    for (let cx = 0; cx < w; cx += cell) {
      const ex = Math.min(w, cx + cell), ey = Math.min(h, cy + cell)
      let sa = 0, sr = 0, sg = 0, sb = 0, n = 0
      for (let y = cy; y < ey; y++) {
        for (let x = cx; x < ex; x++) {
          const i = (y * w + x) * 4
          const a = d[i + 3]
          sa += a
          sr += d[i] * a
          sg += d[i + 1] * a
          sb += d[i + 2] * a
          n++
        }
      }
      const ar = sa / n
      const r = sa ? sr / sa : 0, g = sa ? sg / sa : 0, b = sa ? sb / sa : 0
      for (let y = cy; y < ey; y++) {
        for (let x = cx; x < ex; x++) {
          const i = (y * w + x) * 4
          d[i] = r
          d[i + 1] = g
          d[i + 2] = b
          d[i + 3] = ar
        }
      }
    }
  }
}

/** Levels: input shadows/highlights (0-255) and midtone gamma. */
export function levelsLut(black: number, white: number, gamma: number): Uint8ClampedArray {
  const lo = Math.min(black, 254), hi = Math.max(white, lo + 1)
  const g = Math.max(0.01, gamma)
  return makeLut((v) => {
    const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)))
    return t ** (1 / g) * 255
  })
}

/** Finds the 0.5% / 99.5% points of the combined RGB histogram. */
export function autoContrastRange(d: Uint8ClampedArray): [number, number] | null {
  const hist = new Uint32Array(256)
  let total = 0
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue
    hist[d[i]]++
    hist[d[i + 1]]++
    hist[d[i + 2]]++
    total += 3
  }
  if (total === 0) return null
  const cut = total * 0.005
  let lo = 0, hi = 255, acc = 0
  for (; lo < 255; lo++) if ((acc += hist[lo]) > cut) break
  acc = 0
  for (; hi > 0; hi--) if ((acc += hist[hi]) > cut) break
  return hi - lo >= 2 ? [lo, hi] : null
}

// ── Filter implementations ────────────────────────────────────────────────

function motionBlur(ctx: CanvasRenderingContext2D, r: Rect, angle: number, distance: number): void {
  const dist = Math.max(1, distance)
  const pad = Math.ceil(dist) + 2
  const W = r.w + pad * 2, H = r.h + pad * 2
  let a = createCanvas(W, H)
  ctx2d(a).drawImage(ctx.canvas, r.x - pad, r.y - pad, W, H, 0, 0, W, H)
  const dx = Math.cos((angle * Math.PI) / 180), dy = -Math.sin((angle * Math.PI) / 180)
  // Averaging two copies shifted by d/2, then d/4, ... builds a uniform box
  // of 2^k taps across the distance with only 2k draws.
  const steps = Math.max(1, Math.ceil(Math.log2(dist)))
  let span = 0
  for (let j = 1; j <= steps; j++) {
    const shift = dist / 2 ** j
    span += shift
    const b = createCanvas(W, H)
    const bc = ctx2d(b)
    bc.imageSmoothingEnabled = true
    bc.globalCompositeOperation = 'lighter'
    bc.globalAlpha = 0.5
    bc.drawImage(a, 0, 0)
    bc.drawImage(a, dx * shift, dy * shift)
    a = b
  }
  const mean = span / 2
  ctx.save()
  clipTo(ctx, r)
  ctx.clearRect(r.x, r.y, r.w, r.h)
  ctx.imageSmoothingEnabled = true
  ctx.drawImage(a, r.x - pad - dx * mean, r.y - pad - dy * mean)
  ctx.restore()
}

function unsharp(ctx: CanvasRenderingContext2D, r: Rect, amount: number, radius: number): void {
  const pad = Math.ceil(radius * 3) + 1
  const W = r.w + pad * 2, H = r.h + pad * 2
  const blurred = createCanvas(W, H)
  const bc = ctx2d(blurred, true)
  bc.filter = `blur(${radius}px)`
  bc.drawImage(ctx.canvas, r.x - pad, r.y - pad, W, H, 0, 0, W, H)
  const bd = bc.getImageData(pad, pad, r.w, r.h).data
  eachPixel(ctx, r, (d, i) => {
    d[i] = d[i] + amount * (d[i] - bd[i])
    d[i + 1] = d[i + 1] + amount * (d[i + 1] - bd[i + 1])
    d[i + 2] = d[i + 2] + amount * (d[i + 2] - bd[i + 2])
  })
}

function addNoise(ctx: CanvasRenderingContext2D, r: Rect, amount: number, mono: boolean): void {
  // Fixed seed so the preview matches what Apply produces.
  const rand = mulberry32(0x5eed)
  const k = (amount / 100) * 128 * 1.732
  const gauss = (): number => (rand() + rand() + rand() + rand() - 2) * k
  eachPixel(ctx, r, (d, i) => {
    if (mono) {
      const n = gauss()
      d[i] += n
      d[i + 1] += n
      d[i + 2] += n
    } else {
      d[i] += gauss()
      d[i + 1] += gauss()
      d[i + 2] += gauss()
    }
  })
}

function emboss(ctx: CanvasRenderingContext2D, r: Rect, angle: number, amount: number, keepColor: boolean): void {
  const W = r.w + 2
  const src = ctx.getImageData(r.x - 1, r.y - 1, W, r.h + 2).data
  const out = ctx.createImageData(r.w, r.h)
  const od = out.data
  // Light direction (y up), rounded to a pixel neighbour.
  const lx = Math.round(Math.cos((angle * Math.PI) / 180))
  const ly = -Math.round(Math.sin((angle * Math.PI) / 180))
  const lum = (i: number): number => ((LUM_R * src[i] + LUM_G * src[i + 1] + LUM_B * src[i + 2]) * src[i + 3]) / 255
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      const c = ((y + 1) * W + x + 1) * 4
      const o = (y * r.w + x) * 4
      const alpha = src[c + 3]
      if (alpha === 0) continue
      const toLight = ((y + 1 + ly) * W + x + 1 + lx) * 4
      const away = ((y + 1 - ly) * W + x + 1 - lx) * 4
      const diff = (lum(toLight) - lum(away)) * amount * 0.5
      if (keepColor) {
        od[o] = src[c] - diff
        od[o + 1] = src[c + 1] - diff
        od[o + 2] = src[c + 2] - diff
      } else {
        od[o] = od[o + 1] = od[o + 2] = 128 - diff
      }
      od[o + 3] = alpha
    }
  }
  ctx.putImageData(out, r.x, r.y)
}

function findEdges(ctx: CanvasRenderingContext2D, r: Rect, strength: number): void {
  const W = r.w + 2, H = r.h + 2
  const src = ctx.getImageData(r.x - 1, r.y - 1, W, H).data
  // Flatten onto white first, so transparent areas read as paper, not black.
  const v = new Float32Array(W * H * 3)
  for (let p = 0; p < W * H; p++) {
    const a = src[p * 4 + 3] / 255
    for (let c = 0; c < 3; c++) v[p * 3 + c] = src[p * 4 + c] * a + 255 * (1 - a)
  }
  const out = ctx.createImageData(r.w, r.h)
  const od = out.data
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      const o = (y * r.w + x) * 4
      const alpha = src[((y + 1) * W + x + 1) * 4 + 3]
      if (alpha === 0) continue
      for (let c = 0; c < 3; c++) {
        const at = (dx: number, dy: number): number => v[((y + 1 + dy) * W + x + 1 + dx) * 3 + c]
        const gx = -at(-1, -1) - 2 * at(-1, 0) - at(-1, 1) + at(1, -1) + 2 * at(1, 0) + at(1, 1)
        const gy = -at(-1, -1) - 2 * at(0, -1) - at(1, -1) + at(-1, 1) + 2 * at(0, 1) + at(1, 1)
        od[o + c] = 255 - (Math.sqrt(gx * gx + gy * gy) / 4) * strength
      }
      od[o + 3] = alpha
    }
  }
  ctx.putImageData(out, r.x, r.y)
}

function oilPaint(ctx: CanvasRenderingContext2D, r: Rect, radius: number): void {
  const rad = Math.max(1, Math.round(radius))
  const out = ctx.createImageData(r.w, r.h)
  // Bands keep the summed-area tables small on large images.
  const BAND = 128
  for (let by = 0; by < r.h; by += BAND) {
    const bh = Math.min(BAND, r.h - by)
    const W = r.w + rad * 2, H = bh + rad * 2
    const src = ctx.getImageData(r.x - rad, r.y + by - rad, W, H).data
    kuwaharaKernel(src, W, H, rad, out.data, r.w, by)
  }
  ctx.putImageData(out, r.x, r.y)
}

function vignette(ctx: CanvasRenderingContext2D, r: Rect, amount: number, size: number, softness: number): void {
  // Drawn in a space squashed to a circle so the vignette follows the frame's shape.
  const k = r.h / r.w
  const corner = (r.w / 2) * Math.SQRT2
  const outer = corner * (0.55 + (size / 100) * 0.75)
  const inner = outer * (0.9 - (softness / 100) * 0.85)
  ctx.save()
  clipTo(ctx, r)
  ctx.translate(r.x + r.w / 2, r.y + r.h / 2)
  ctx.scale(1, k)
  const g = ctx.createRadialGradient(0, 0, Math.max(0, inner), 0, 0, Math.max(inner + 1, outer))
  for (let s = 0; s <= 8; s++) {
    const t = s / 8
    const e = t * t * (3 - 2 * t)
    g.addColorStop(t, `rgba(0,0,0,${((amount / 100) * e).toFixed(4)})`)
  }
  ctx.globalCompositeOperation = 'source-atop'
  ctx.fillStyle = g
  ctx.fillRect(-r.w / 2, -r.h / 2 / k, r.w, r.h / k)
  ctx.restore()
}

function glow(ctx: CanvasRenderingContext2D, r: Rect, radius: number, strength: number): void {
  const src = copyOf(ctx)
  ctx.save()
  clipTo(ctx, r)
  ctx.globalCompositeOperation = 'screen'
  ctx.filter = `blur(${radius}px) brightness(1.15)`
  let left = strength / 100
  while (left > 0.001) {
    ctx.globalAlpha = Math.min(1, left)
    ctx.drawImage(src, 0, 0)
    left -= 1
  }
  ctx.restore()
}

function halftone(ctx: CanvasRenderingContext2D, r: Rect, size: number, angle: number, color: boolean): void {
  const { x, y, w, h } = r
  const sample = createCanvas(w, h)
  const sc = ctx2d(sample, true)
  sc.filter = `blur(${(size / 3).toFixed(2)}px)`
  sc.drawImage(ctx.canvas, x, y, w, h, 0, 0, w, h)
  const sd = sc.getImageData(0, 0, w, h).data
  const original = createCanvas(w, h)
  ctx2d(original).drawImage(ctx.canvas, x, y, w, h, 0, 0, w, h)

  const out = createCanvas(w, h)
  const oc = ctx2d(out)
  oc.fillStyle = '#fff'
  oc.fillRect(0, 0, w, h)
  const a = (angle * Math.PI) / 180
  const cos = Math.cos(a), sin = Math.sin(a)
  const cx = w / 2, cy = h / 2
  const n = Math.ceil((Math.hypot(w, h) / 2 + size) / size)
  const mono = new Path2D()
  for (let v = -n; v <= n; v++) {
    for (let u = -n; u <= n; u++) {
      const px = cx + (u * cos - v * sin) * size
      const py = cy + (u * sin + v * cos) * size
      if (px < -size || py < -size || px > w + size || py > h + size) continue
      const sx = Math.max(0, Math.min(w - 1, Math.round(px)))
      const sy = Math.max(0, Math.min(h - 1, Math.round(py)))
      const i = (sy * w + sx) * 4
      if (sd[i + 3] < 5) continue
      const L = (LUM_R * sd[i] + LUM_G * sd[i + 1] + LUM_B * sd[i + 2]) / 255
      const rad = size * Math.SQRT1_2 * Math.sqrt(color ? 1 - L * 0.85 : 1 - L)
      if (rad < 0.3) continue
      if (color) {
        oc.fillStyle = `rgb(${sd[i]},${sd[i + 1]},${sd[i + 2]})`
        oc.beginPath()
        oc.arc(px, py, rad, 0, TAU)
        oc.fill()
      } else {
        mono.moveTo(px + rad, py)
        mono.arc(px, py, rad, 0, TAU)
      }
    }
  }
  if (!color) {
    oc.fillStyle = '#000'
    oc.fill(mono)
  }
  // Keep the original coverage, so transparent areas stay transparent.
  oc.globalCompositeOperation = 'destination-in'
  oc.drawImage(original, 0, 0)
  ctx.save()
  ctx.clearRect(x, y, w, h)
  ctx.globalCompositeOperation = 'source-over'
  ctx.drawImage(out, x, y)
  ctx.restore()
}

function chromaticAberration(ctx: CanvasRenderingContext2D, r: Rect, amount: number): void {
  const pad = Math.ceil(amount) + 2
  const W = r.w + pad * 2, H = r.h + pad * 2
  const src = ctx.getImageData(r.x - pad, r.y - pad, W, H).data
  // Premultiplied floats, so samples near transparency don't pull in black.
  const P = new Float32Array(W * H * 4)
  for (let p = 0; p < W * H; p++) {
    const a = src[p * 4 + 3] / 255
    P[p * 4] = src[p * 4] * a
    P[p * 4 + 1] = src[p * 4 + 1] * a
    P[p * 4 + 2] = src[p * 4 + 2] * a
    P[p * 4 + 3] = a
  }
  const bil = (fx: number, fy: number, c: number): number => {
    const x0 = Math.floor(fx), y0 = Math.floor(fy)
    const tx = fx - x0, ty = fy - y0
    const cl = (v: number, m: number): number => (v < 0 ? 0 : v > m ? m : v)
    const xa = cl(x0, W - 1), xb = cl(x0 + 1, W - 1), ya = cl(y0, H - 1), yb = cl(y0 + 1, H - 1)
    const p00 = P[(ya * W + xa) * 4 + c], p10 = P[(ya * W + xb) * 4 + c]
    const p01 = P[(yb * W + xa) * 4 + c], p11 = P[(yb * W + xb) * 4 + c]
    return (p00 * (1 - tx) + p10 * tx) * (1 - ty) + (p01 * (1 - tx) + p11 * tx) * ty
  }
  const out = ctx.createImageData(r.w, r.h)
  const od = out.data
  const cx = r.w / 2, cy = r.h / 2
  const maxD = Math.hypot(cx, cy) || 1
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      const dx = ((x + 0.5 - cx) / maxD) * amount, dy = ((y + 0.5 - cy) / maxD) * amount
      const gx = x + pad, gy = y + pad
      const rP = bil(gx - dx, gy - dy, 0), rA = bil(gx - dx, gy - dy, 3)
      const gI = (gy * W + gx) * 4
      const gP = P[gI + 1], gA = P[gI + 3]
      const bP = bil(gx + dx, gy + dy, 2), bA = bil(gx + dx, gy + dy, 3)
      const a = Math.max(rA, gA, bA)
      const o = (y * r.w + x) * 4
      if (a <= 1e-4) continue
      od[o] = rP / a
      od[o + 1] = gP / a
      od[o + 2] = bP / a
      od[o + 3] = a * 255
    }
  }
  ctx.putImageData(out, r.x, r.y)
}

// ── Catalogue ─────────────────────────────────────────────────────────────

export const FILTERS: FilterDef[] = [
  {
    id: 'brightness-contrast',
    label: 'Brightness and contrast',
    group: 'adjust',
    description: 'Lightens or darkens the image and widens or flattens its tonal range.',
    cost: 0,
    params: [
      { key: 'brightness', label: 'Brightness', min: -100, max: 100, step: 1, default: 0 },
      { key: 'contrast', label: 'Contrast', min: -100, max: 100, step: 1, default: 0 }
    ],
    render: (ctx, r, p) => cssFilter(ctx, r, `brightness(${1 + p.brightness / 100}) contrast(${1 + p.contrast / 100})`)
  },
  {
    id: 'hue-saturation',
    label: 'Hue and saturation',
    group: 'adjust',
    shortcut: 'Ctrl+U',
    description: 'Rotates every color around the color wheel and sets how vivid and light it is.',
    cost: 1,
    params: [
      { key: 'hue', label: 'Hue', min: -180, max: 180, step: 1, default: 0, unit: '°' },
      { key: 'saturation', label: 'Saturation', min: -100, max: 100, step: 1, default: 0 },
      { key: 'lightness', label: 'Lightness', min: -100, max: 100, step: 1, default: 0 }
    ],
    render: (ctx, r, p) => {
      const dh = p.hue / 360, ds = p.saturation / 100, dl = p.lightness / 100
      eachPixel(ctx, r, (d, i) => hueSatLight(d, i, dh, ds, dl))
    }
  },
  {
    id: 'exposure',
    label: 'Exposure',
    group: 'adjust',
    description: 'Brightens or darkens in camera stops, the way a longer or shorter exposure would.',
    cost: 1,
    params: [
      { key: 'exposure', label: 'Exposure', min: -4, max: 4, step: 0.1, default: 0, unit: ' EV' },
      { key: 'gamma', label: 'Gamma', min: 0.2, max: 3, step: 0.05, default: 1 }
    ],
    render: (ctx, r, p) => {
      const gain = 2 ** p.exposure, g = 1 / Math.max(0.01, p.gamma)
      applyLut(ctx, r, makeLut((v) => toSrgb(Math.min(1, toLinear(v) * gain) ** g)))
    }
  },
  {
    id: 'temperature',
    label: 'Temperature',
    group: 'adjust',
    description: 'Warms the image toward amber or cools it toward blue, with a green–magenta tint.',
    cost: 1,
    params: [
      { key: 'temperature', label: 'Warmth', min: -100, max: 100, step: 1, default: 0 },
      { key: 'tint', label: 'Tint', min: -100, max: 100, step: 1, default: 0 }
    ],
    render: (ctx, r, p) => {
      const t = p.temperature / 100, k = p.tint / 100
      const rg = 1 + 0.22 * t + 0.06 * k, gg = 1 - 0.18 * k, bg = 1 - 0.22 * t + 0.06 * k
      applyLut(ctx, r, makeLut((v) => v * rg), makeLut((v) => v * gg), makeLut((v) => v * bg))
    }
  },
  {
    id: 'vibrance',
    label: 'Vibrance',
    group: 'adjust',
    description: 'Boosts muted colors more than ones that are already vivid, so skin tones stay natural.',
    cost: 1,
    params: [{ key: 'vibrance', label: 'Vibrance', min: -100, max: 100, step: 1, default: 30 }],
    render: (ctx, r, p) => {
      const amt = p.vibrance / 100
      eachPixel(ctx, r, (d, i) => {
        const R = d[i], G = d[i + 1], B = d[i + 2]
        const max = Math.max(R, G, B), min = Math.min(R, G, B)
        const sat = max === 0 ? 0 : (max - min) / max
        const factor = amt >= 0 ? 1 + amt * (1 - sat) : 1 + amt
        const L = LUM_R * R + LUM_G * G + LUM_B * B
        d[i] = L + (R - L) * factor
        d[i + 1] = L + (G - L) * factor
        d[i + 2] = L + (B - L) * factor
      })
    }
  },
  {
    id: 'levels',
    label: 'Levels',
    group: 'adjust',
    shortcut: 'Ctrl+L',
    description: 'Sets the darkest and lightest points of the image and how bright its midtones are.',
    cost: 1,
    params: [
      { key: 'black', label: 'Shadows', min: 0, max: 254, step: 1, default: 0 },
      { key: 'gamma', label: 'Midtones', min: 0.1, max: 5, step: 0.05, default: 1 },
      { key: 'white', label: 'Highlights', min: 1, max: 255, step: 1, default: 255 }
    ],
    render: (ctx, r, p) => applyLut(ctx, r, levelsLut(p.black, p.white, p.gamma))
  },
  {
    id: 'auto-contrast',
    label: 'Auto contrast',
    group: 'adjust',
    shortcut: 'Ctrl+Shift+L',
    description: 'Stretches the tones so the image uses the full range from black to white.',
    cost: 1,
    params: [],
    render: (ctx, r) => {
      const range = autoContrastRange(ctx.getImageData(r.x, r.y, r.w, r.h).data)
      if (!range) return
      const [lo, hi] = range
      applyLut(ctx, r, makeLut((v) => ((v - lo) / (hi - lo)) * 255))
    }
  },
  {
    id: 'invert',
    label: 'Invert colors',
    group: 'adjust',
    description: 'Swaps every color for its opposite, like a photo negative.',
    cost: 0,
    params: [],
    render: (ctx, r) => cssFilter(ctx, r, 'invert(1)')
  },
  {
    id: 'black-and-white',
    label: 'Black and white',
    group: 'adjust',
    shortcut: 'Ctrl+Shift+U',
    description: 'Removes color, keeping each pixel’s brightness.',
    cost: 0,
    params: [{ key: 'strength', label: 'Strength', min: 0, max: 100, step: 1, default: 100, unit: '%' }],
    render: (ctx, r, p) => cssFilter(ctx, r, `grayscale(${p.strength / 100})`)
  },
  {
    id: 'sepia',
    label: 'Sepia',
    group: 'adjust',
    description: 'Tones the image in warm browns, like an old photograph.',
    cost: 0,
    params: [{ key: 'strength', label: 'Strength', min: 0, max: 100, step: 1, default: 100, unit: '%' }],
    render: (ctx, r, p) => cssFilter(ctx, r, `sepia(${p.strength / 100})`)
  },
  {
    id: 'posterize',
    label: 'Posterize',
    group: 'adjust',
    description: 'Reduces each color channel to a few flat steps, like a screen print.',
    cost: 1,
    params: [{ key: 'levels', label: 'Levels', min: 2, max: 32, step: 1, default: 6 }],
    render: (ctx, r, p) => {
      const n = Math.max(2, Math.round(p.levels)) - 1
      applyLut(ctx, r, makeLut((v) => (Math.round((v / 255) * n) / n) * 255))
    }
  },
  {
    id: 'threshold',
    label: 'Threshold',
    group: 'adjust',
    description: 'Turns pixels pure black or pure white depending on how bright they are.',
    cost: 1,
    params: [{ key: 'level', label: 'Level', min: 1, max: 255, step: 1, default: 128 }],
    render: (ctx, r, p) => {
      eachPixel(ctx, r, (d, i) => {
        const v = LUM_R * d[i] + LUM_G * d[i + 1] + LUM_B * d[i + 2] >= p.level ? 255 : 0
        d[i] = d[i + 1] = d[i + 2] = v
      })
    }
  },
  {
    id: 'gaussian-blur',
    label: 'Gaussian blur',
    group: 'effects',
    description: 'Softens the image evenly in every direction.',
    cost: 0,
    params: [{ key: 'radius', label: 'Radius', min: 0, max: 100, step: 0.5, default: 4, unit: ' px' }],
    render: (ctx, r, p) => {
      if (p.radius > 0) cssFilter(ctx, r, `blur(${p.radius}px)`)
    }
  },
  {
    id: 'motion-blur',
    label: 'Motion blur',
    group: 'effects',
    description: 'Smears the image along one direction, as if it moved during the shot.',
    cost: 1,
    params: [
      { key: 'angle', label: 'Angle', min: 0, max: 360, step: 1, default: 0, unit: '°' },
      { key: 'distance', label: 'Distance', min: 1, max: 300, step: 1, default: 24, unit: ' px' }
    ],
    render: (ctx, r, p) => motionBlur(ctx, r, p.angle, p.distance)
  },
  {
    id: 'sharpen',
    label: 'Sharpen',
    group: 'effects',
    description: 'Crisps up edges by increasing contrast where tones change.',
    cost: 1,
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 5, step: 0.05, default: 1, scale: 100, unit: '%' },
      { key: 'radius', label: 'Radius', min: 0.5, max: 20, step: 0.5, default: 1.5, unit: ' px' }
    ],
    render: (ctx, r, p) => unsharp(ctx, r, p.amount, p.radius)
  },
  {
    id: 'pixelate',
    label: 'Pixelate',
    group: 'effects',
    description: 'Breaks the image into square blocks of averaged color.',
    cost: 1,
    params: [{ key: 'size', label: 'Cell size', min: 2, max: 200, step: 1, default: 12, unit: ' px' }],
    render: (ctx, r, p) => {
      const img = ctx.getImageData(r.x, r.y, r.w, r.h)
      pixelateKernel(img.data, r.w, r.h, Math.max(1, Math.round(p.size)))
      ctx.putImageData(img, r.x, r.y)
    }
  },
  {
    id: 'add-noise',
    label: 'Add noise',
    group: 'effects',
    description: 'Sprinkles random grain over the image, like film.',
    cost: 1,
    params: [
      { key: 'amount', label: 'Amount', min: 0, max: 100, step: 1, default: 20, unit: '%' },
      { key: 'monochrome', label: 'Monochrome grain', min: 0, max: 1, step: 1, default: 1, toggle: true }
    ],
    render: (ctx, r, p) => addNoise(ctx, r, p.amount, p.monochrome >= 0.5)
  },
  {
    id: 'halftone',
    label: 'Halftone',
    group: 'effects',
    description: 'Rebuilds the image from a grid of dots that grow in darker areas, like newsprint.',
    cost: 2,
    params: [
      { key: 'size', label: 'Dot spacing', min: 3, max: 64, step: 1, default: 8, unit: ' px' },
      { key: 'angle', label: 'Angle', min: 0, max: 90, step: 1, default: 45, unit: '°' },
      { key: 'color', label: 'Colored dots', min: 0, max: 1, step: 1, default: 0, toggle: true }
    ],
    render: (ctx, r, p) => halftone(ctx, r, p.size, p.angle, p.color >= 0.5)
  },
  {
    id: 'emboss',
    label: 'Emboss',
    group: 'effects',
    description: 'Presses the image into a raised relief lit from one side.',
    cost: 1,
    params: [
      { key: 'angle', label: 'Light angle', min: 0, max: 360, step: 1, default: 135, unit: '°' },
      { key: 'amount', label: 'Depth', min: 0.5, max: 10, step: 0.5, default: 2 },
      { key: 'color', label: 'Keep colors', min: 0, max: 1, step: 1, default: 0, toggle: true }
    ],
    render: (ctx, r, p) => emboss(ctx, r, p.angle, p.amount, p.color >= 0.5)
  },
  {
    id: 'find-edges',
    label: 'Find edges',
    group: 'effects',
    description: 'Traces the outlines in the image as dark lines on white.',
    cost: 1,
    params: [{ key: 'strength', label: 'Strength', min: 0.2, max: 5, step: 0.1, default: 1 }],
    render: (ctx, r, p) => findEdges(ctx, r, p.strength)
  },
  {
    id: 'oil-paint',
    label: 'Oil paint',
    group: 'effects',
    description: 'Smooths detail into flat, brushy patches of color while keeping edges sharp.',
    cost: 2,
    params: [{ key: 'radius', label: 'Brush size', min: 1, max: 12, step: 1, default: 4, unit: ' px' }],
    render: (ctx, r, p) => oilPaint(ctx, r, p.radius)
  },
  {
    id: 'vignette',
    label: 'Vignette',
    group: 'effects',
    description: 'Darkens the corners to draw the eye toward the middle.',
    cost: 0,
    params: [
      { key: 'amount', label: 'Darkness', min: 0, max: 100, step: 1, default: 55, unit: '%' },
      { key: 'size', label: 'Clear area', min: 0, max: 100, step: 1, default: 50, unit: '%' },
      { key: 'softness', label: 'Softness', min: 0, max: 100, step: 1, default: 60, unit: '%' }
    ],
    render: (ctx, r, p) => vignette(ctx, r, p.amount, p.size, p.softness)
  },
  {
    id: 'glow',
    label: 'Glow',
    group: 'effects',
    description: 'Adds a soft bloom around bright areas.',
    cost: 0,
    params: [
      { key: 'radius', label: 'Radius', min: 1, max: 100, step: 1, default: 18, unit: ' px' },
      { key: 'strength', label: 'Strength', min: 0, max: 200, step: 1, default: 70, unit: '%' }
    ],
    render: (ctx, r, p) => glow(ctx, r, p.radius, p.strength)
  },
  {
    id: 'chromatic-aberration',
    label: 'Chromatic aberration',
    group: 'effects',
    description: 'Splits red and blue apart toward the edges, like a cheap lens.',
    cost: 2,
    params: [{ key: 'amount', label: 'Spread', min: 0, max: 40, step: 0.5, default: 6, unit: ' px' }],
    render: (ctx, r, p) => {
      if (p.amount > 0) chromaticAberration(ctx, r, p.amount)
    }
  }
]

export function getFilter(id: string): FilterDef | undefined {
  return FILTERS.find((f) => f.id === id)
}

export function defaultParams(def: FilterDef): FilterParams {
  return Object.fromEntries(def.params.map((p) => [p.key, p.default]))
}

/** Fills in defaults and clamps every value to its range. */
export function normalizeParams(def: FilterDef, params: FilterParams): FilterParams {
  const out: FilterParams = {}
  for (const p of def.params) {
    const v = Number(params[p.key])
    out[p.key] = Number.isFinite(v) ? Math.max(p.min, Math.min(p.max, v)) : p.default
  }
  return out
}

// ── Apply & preview ───────────────────────────────────────────────────────

function region(): Rect {
  return editor.selection?.bounds ?? { x: 0, y: 0, w: editor.width, h: editor.height }
}

let previewTimer: number | null = null

/** Renders `run` on a copy of the active layer and shows it as the live preview. */
function showPreview(run: (ctx: CanvasRenderingContext2D, r: Rect) => void): void {
  const layer = editor.activeLayer
  if (!layer || !editor.canPaint(layer, true)) return
  const work = createCanvas(editor.width, editor.height)
  const wc = ctx2d(work)
  wc.drawImage(layer.canvas, 0, 0)
  wc.save()
  run(wc, region())
  wc.restore()
  const sel = editor.selection
  if (sel) {
    wc.globalCompositeOperation = 'destination-in'
    wc.drawImage(sel.mask, 0, 0)
    editor.filterPreview = (ctx) => {
      ctx.save()
      ctx.globalCompositeOperation = 'destination-out'
      ctx.drawImage(sel.mask, 0, 0)
      ctx.globalCompositeOperation = 'source-over'
      ctx.drawImage(work, 0, 0)
      ctx.restore()
    }
  } else {
    editor.filterPreview = (ctx) => {
      ctx.save()
      ctx.globalCompositeOperation = 'copy'
      ctx.drawImage(work, 0, 0)
      ctx.restore()
    }
  }
  editor.invalidate()
}

function schedulePreview(cost: 0 | 1 | 2, run: (ctx: CanvasRenderingContext2D, r: Rect) => void): void {
  if (previewTimer !== null) clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => {
    previewTimer = null
    showPreview(run)
  }, [16, 60, 160][cost])
}

export function previewFilter(id: string, params: FilterParams): void {
  const def = getFilter(id)
  if (!def) return
  if (!editor.filterPreview) editor.commitPending()
  const p = normalizeParams(def, params)
  schedulePreview(def.cost, (ctx, r) => def.render(ctx, r, p))
}

export function clearPreview(): void {
  if (previewTimer !== null) clearTimeout(previewTimer)
  previewTimer = null
  if (editor.filterPreview) {
    editor.filterPreview = null
    editor.invalidate()
  }
}

/** Applies a filter to the active layer (inside the selection, if any). Undoable. */
export function applyFilter(id: string, params: FilterParams = {}): boolean {
  const def = getFilter(id)
  if (!def) return false
  clearPreview()
  editor.commitPending()
  if (!editor.canPaint(editor.activeLayer)) return false
  const p = normalizeParams(def, params)
  const r = region()
  return editor.editPixels(def.label, (ctx) => {
    def.render(ctx, r, p)
    return r
  })
}

// ── Remove background ─────────────────────────────────────────────────────

/**
 * Builds a mask of background pixels: everything connected to the region's
 * border whose color is close to the border's dominant colors. Exported for
 * tests; `d` is unpremultiplied RGBA, returns 1 for background.
 */
export function backgroundMask(d: Uint8ClampedArray, w: number, h: number, tolerance: number): Uint8Array {
  const n = w * h
  const bg = new Uint8Array(n)
  const tol = (Math.max(0, Math.min(100, tolerance)) / 100) * 255
  const tolSq = tol * tol * 3
  const dist2 = (i: number, j: number): number => {
    const a = i * 4, b = j * 4
    const dr = d[a] - d[b], dg = d[a + 1] - d[b + 1], db = d[a + 2] - d[b + 2], da = d[a + 3] - d[b + 3]
    return dr * dr + dg * dg + db * db + da * da
  }
  const transparent = (i: number): boolean => d[i * 4 + 3] < 12

  // Border pixels, and the colors that dominate them.
  const border: number[] = []
  for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x)
  for (let y = 1; y < h - 1; y++) border.push(y * w, y * w + w - 1)
  const buckets = new Map<number, { count: number; idx: number }>()
  for (const i of border) {
    const o = i * 4
    const key = ((d[o] >> 4) << 8) | ((d[o + 1] >> 4) << 4) | (d[o + 2] >> 4) | (transparent(i) ? 1 << 12 : 0)
    const b = buckets.get(key)
    if (b) b.count++
    else buckets.set(key, { count: 1, idx: i })
  }
  // The most common border colors until they cover half the border, plus any
  // single color that covers a fifth of it. A subject touching the frame
  // rarely qualifies, so it doesn't seed its own removal.
  const palette: number[] = []
  let covered = 0
  for (const b of [...buckets.values()].sort((a, c) => c.count - a.count)) {
    if (covered >= border.length * 0.5 && b.count < border.length * 0.2) break
    palette.push(b.idx)
    covered += b.count
  }

  const seed = new Int32Array(n).fill(-1)
  const queue = new Int32Array(n)
  let qt = 0
  for (const i of border) {
    if (bg[i]) continue
    // A subject touching the frame shouldn't seed its own removal.
    if (!transparent(i) && !palette.some((p) => dist2(i, p) <= tolSq)) continue
    bg[i] = 1
    seed[i] = i
    queue[qt++] = i
  }
  const loose = tolSq * 6.25 // 2.5× tolerance, for smooth gradients
  const step = tolSq * 0.1225 // 0.35× tolerance between neighbours
  for (let qh = 0; qh < qt; qh++) {
    const i = queue[qh]
    const s = seed[i]
    const x = i % w, y = (i - x) / w
    for (let k = 0; k < 4; k++) {
      const nx = k === 0 ? x - 1 : k === 1 ? x + 1 : x
      const ny = k === 2 ? y - 1 : k === 3 ? y + 1 : y
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue
      const j = ny * w + nx
      if (bg[j]) continue
      const ds = dist2(j, s)
      if (transparent(j) || ds <= tolSq || (ds <= loose && dist2(j, i) <= step)) {
        bg[j] = 1
        seed[j] = s
        queue[qt++] = j
      }
    }
  }
  return bg
}

function renderRemoveBackground(ctx: CanvasRenderingContext2D, r: Rect, tolerance: number, feather: number): void {
  const d = ctx.getImageData(r.x, r.y, r.w, r.h).data
  const bg = backgroundMask(d, r.w, r.h, tolerance)
  const mask = createCanvas(r.w, r.h)
  const mc = ctx2d(mask)
  const img = mc.createImageData(r.w, r.h)
  for (let i = 0; i < bg.length; i++) if (bg[i]) img.data[i * 4 + 3] = 255
  mc.putImageData(img, 0, 0)
  ctx.save()
  clipTo(ctx, r)
  ctx.globalCompositeOperation = 'destination-out'
  ctx.filter = `blur(${Math.max(0.5, feather)}px)`
  ctx.drawImage(mask, r.x, r.y)
  ctx.restore()
}

export function previewRemoveBackground(tolerance: number, feather: number): void {
  if (!editor.filterPreview) editor.commitPending()
  schedulePreview(2, (ctx, r) => renderRemoveBackground(ctx, r, tolerance, feather))
}

export function removeBackground(tolerance: number, feather: number): boolean {
  clearPreview()
  editor.commitPending()
  if (!editor.canPaint(editor.activeLayer)) return false
  const r = region()
  return editor.editPixels('Remove background', (ctx) => {
    renderRemoveBackground(ctx, r, tolerance, feather)
    return r
  })
}

// ── Commands & menus ──────────────────────────────────────────────────────

export const ADJUST_MENU: string[] = [
  'filter.brightness-contrast',
  'filter.hue-saturation',
  'filter.exposure',
  'filter.temperature',
  'filter.vibrance',
  'filter.levels',
  '-',
  'filter.auto-contrast',
  'image.invert-colors',
  'filter.black-and-white',
  'filter.sepia',
  '-',
  'filter.posterize',
  'filter.threshold'
]

export const EFFECTS_MENU: string[] = [
  'filter.gaussian-blur',
  'filter.motion-blur',
  'filter.sharpen',
  '-',
  'filter.pixelate',
  'filter.add-noise',
  'filter.halftone',
  '-',
  'filter.emboss',
  'filter.find-edges',
  'filter.oil-paint',
  '-',
  'filter.vignette',
  'filter.glow',
  'filter.chromatic-aberration'
]

export function registerFilterCommands(): void {
  const canPaint = (): boolean => !!editor.activeLayer && editor.canPaint(editor.activeLayer, true)
  const cmds: Command[] = FILTERS.filter((f) => f.id !== 'invert').map((f) => ({
    id: `filter.${f.id}`,
    label: f.params.length ? `${f.label}…` : f.label,
    shortcut: f.shortcut,
    group: f.group === 'adjust' ? 'Adjust' : 'Effects',
    enabled: canPaint,
    run: () => {
      if (f.params.length) ui().openDialog('filter', { filter: f.id })
      else applyFilter(f.id)
    }
  }))
  cmds.push(
    {
      id: 'image.invert-colors',
      label: 'Invert colors',
      shortcut: 'Ctrl+I',
      group: 'Image',
      enabled: canPaint,
      run: () => {
        applyFilter('invert')
      }
    },
    {
      id: 'image.remove-background',
      label: 'Remove background…',
      group: 'Image',
      enabled: canPaint,
      run: () => ui().openDialog('remove-bg')
    }
  )
  registerCommands(cmds)
}
