// Draws layers in their animated pose. Used by the compositor (fx/compose.ts)
// for the live canvas, export frames and AI previews.

import type { Layer } from '../engine/layer'
import { createCanvas, ctx2d, type Point, type Rect } from '../engine/geom'
import {
  isRestPose, restPose, sampleCamera, samplePose, sampleScene, type CamPose, type DocMotion, type Pose
} from './model'

// ── Content bounds (the pivot for scale and rotation) ─────────────────────

const PROBE = 192
const probe = createCanvas(PROBE, PROBE)
const probeCtx = ctx2d(probe, true)
const boundsCache = new WeakMap<Layer, { version: number; w: number; h: number; rect: Rect | null }>()

/** Bounding box of the layer's visible pixels (approximate, cached per edit). */
export function contentBounds(layer: Layer): Rect | null {
  const w = layer.width, h = layer.height
  const hit = boundsCache.get(layer)
  if (hit && hit.version === layer.version && hit.w === w && hit.h === h) return hit.rect
  const k = Math.min(1, PROBE / Math.max(w, h))
  const pw = Math.max(1, Math.round(w * k)), ph = Math.max(1, Math.round(h * k))
  probeCtx.clearRect(0, 0, PROBE, PROBE)
  probeCtx.drawImage(layer.canvas, 0, 0, pw, ph)
  const d = probeCtx.getImageData(0, 0, pw, ph).data
  let x0 = pw, y0 = ph, x1 = -1, y1 = -1
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      if (d[(y * pw + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  const rect = x1 < 0 ? null : {
    x: Math.max(0, x0 / k - 1), y: Math.max(0, y0 / k - 1),
    w: Math.min(w, (x1 + 1) / k + 1) - Math.max(0, x0 / k - 1),
    h: Math.min(h, (y1 + 1) / k + 1) - Math.max(0, y0 / k - 1)
  }
  boundsCache.set(layer, { version: layer.version, w, h, rect })
  return rect
}

/** Scale and rotation happen around the layer's pivot: set by hand, or the center of what's painted. */
export function pivotOf(layer: Layer): Point {
  const fixed = layer.motion?.pivot
  if (fixed) return { x: fixed.x, y: fixed.y }
  const b = contentBounds(layer)
  return b ? { x: b.x + b.w / 2, y: b.y + b.h / 2 } : { x: layer.width / 2, y: layer.height / 2 }
}

// ── Poses ─────────────────────────────────────────────────────────────────

/** The camera as seen by a layer with the given parallax (0 = fixed to the frame). */
function cameraFor(cam: CamPose, parallax: number): CamPose | null {
  if (Math.abs(parallax) < 1e-6) return null
  return {
    x: cam.x * parallax,
    y: cam.y * parallax,
    zoom: Math.pow(cam.zoom, parallax),
    rotation: cam.rotation * parallax
  }
}

/** The layer's pose at time t, or null if it isn't animated at that moment. */
export function poseOf(layer: Layer, t: number, doc: DocMotion): Pose | null {
  const m = layer.motion
  const cam = sampleCamera(doc, t)
  const timed = layer.kind === '3d' && !!layer.scene?.timed?.()
  if (!m && !cam && !timed) return null
  const p = m ? samplePose(m, t, doc, layer.width, layer.height) : restPose()
  if (m && layer.kind === '3d') p.scene = sampleScene(m, t, doc)
  if (timed) (p.scene ??= { objects: {}, values: {} }).time = t
  if (cam) p.cam = cameraFor(cam, m?.parallax ?? 1)
  return isRestPose(p) ? null : p
}

/** Canvas space → canvas space through the document camera. */
export function cameraMatrix(cam: CamPose | null, w: number, h: number): DOMMatrix {
  if (!cam) return new DOMMatrix()
  const cx = w / 2, cy = h / 2
  return new DOMMatrix()
    .translate(cx, cy)
    .rotate(-cam.rotation)
    .scale(cam.zoom, cam.zoom)
    .translate(-cx - cam.x, -cy - cam.y)
}

/** Layer space → document space, without the camera. */
function localMatrix(layer: Layer, p: Pose): DOMMatrix {
  const c = pivotOf(layer)
  const tx = p.path ? p.path.x : c.x
  const ty = p.path ? p.path.y : c.y
  const m = new DOMMatrix().translate(tx + p.x, ty + p.y).rotate(p.rotation)
  if (Math.abs(p.skew_x) > 1e-4) m.skewXSelf(p.skew_x)
  if (Math.abs(p.skew_y) > 1e-4) m.skewYSelf(p.skew_y)
  return m.scale(p.scale * p.scale_x, p.scale * p.scale_y).translate(-c.x, -c.y)
}

/** Layer space → document space (ignores tiling and waves). */
export function poseMatrix(layer: Layer, p: Pose): DOMMatrix {
  const local = localMatrix(layer, p)
  return p.cam ? cameraMatrix(p.cam, layer.width, layer.height).multiply(local) : local
}

/** Where the layer's painted pixels land in a pose (axis-aligned box). */
export function posedBounds(layer: Layer, p: Pose | null): Rect | null {
  const b = contentBounds(layer)
  if (!b || !p) return b
  if (p.tile || p.wave) return { x: 0, y: 0, w: layer.width, h: layer.height }
  const m = poseMatrix(layer, p)
  const pts = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]].map(([x, y]) => m.transformPoint(new DOMPoint(x, y)))
  const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y)
  const x = Math.min(...xs), y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

function filterOf(p: Pose, scale: number): string {
  const f: string[] = []
  if (p.blur >= 0.05) f.push(`blur(${(p.blur * scale).toFixed(2)}px)`)
  const hue = p.hue % 360
  if (Math.abs(hue) >= 0.05) f.push(`hue-rotate(${hue.toFixed(2)}deg)`)
  if (Math.abs(p.brightness - 1) >= 0.001) f.push(`brightness(${p.brightness.toFixed(4)})`)
  if (Math.abs(p.saturation - 1) >= 0.001) f.push(`saturate(${p.saturation.toFixed(4)})`)
  if (Math.abs(p.contrast - 1) >= 0.001) f.push(`contrast(${p.contrast.toFixed(4)})`)
  return f.length ? f.join(' ') : 'none'
}

// Per-layer scratch buffers for warped, tiled or re-rendered sources.
type BufferKind = 'wave' | 'spin' | 'tile'
const scratch = new WeakMap<Layer, Partial<Record<BufferKind, HTMLCanvasElement>>>()

function buffer(layer: Layer, kind: BufferKind, w: number, h: number): HTMLCanvasElement {
  let s = scratch.get(layer)
  if (!s) scratch.set(layer, (s = {}))
  let c = s[kind]
  if (!c || c.width !== w || c.height !== h) c = s[kind] = createCanvas(w, h)
  return c
}

function warp(layer: Layer, src: CanvasImageSource, w: number, h: number, p: Pose): HTMLCanvasElement {
  const wave = p.wave!
  const out = buffer(layer, 'wave', w, h)
  const c = ctx2d(out)
  c.clearRect(0, 0, w, h)
  const k = (Math.PI * 2) / wave.wavelength
  const along = wave.axis === 'horizontal' ? h : w
  // Thin strips; finer on small canvases.
  const strip = along > 1200 ? 3 : along > 500 ? 2 : 1
  for (let s = 0; s < along; s += strip) {
    // Tiled copies must meet on whole pixels, or the seam shows through.
    const raw = wave.amplitude * Math.sin(s * k + wave.phase)
    const off = p.tile ? Math.round(raw) : raw
    const n = Math.min(strip, along - s)
    if (wave.axis === 'horizontal') {
      c.drawImage(src, 0, s, w, n, off, s, w, n)
      if (p.tile) c.drawImage(src, 0, s, w, n, off - Math.sign(off || 1) * w, s, w, n)
    } else {
      c.drawImage(src, s, 0, n, h, s, off, n, h)
      if (p.tile) c.drawImage(src, s, 0, n, h, s, off - Math.sign(off || 1) * h, n, h)
    }
  }
  return out
}

const mod = (a: number, n: number): number => ((a % n) + n) % n

/**
 * The layer scrolled by (dx, dy) and wrapped around its edges, composed at
 * whole-pixel offsets so the wrap has no seam at any output scale.
 */
function scrolled(layer: Layer, src: HTMLCanvasElement, w: number, h: number, dx: number, dy: number): HTMLCanvasElement {
  const x = mod(Math.round(dx), w), y = mod(Math.round(dy), h)
  if (x === 0 && y === 0) return src
  const out = buffer(layer, 'tile', w, h)
  const c = ctx2d(out)
  c.clearRect(0, 0, w, h)
  c.drawImage(src, x, y)
  if (x) c.drawImage(src, x - w, y)
  if (y) c.drawImage(src, x, y - h)
  if (x && y) c.drawImage(src, x - w, y - h)
  return out
}

export interface DrawOptions {
  /**
   * Leave out the layer's own opacity and blend mode (the compositor applies
   * them after effects). The pose's opacity still applies.
   */
  raw?: boolean
  /** Extra alpha multiplier (motion blur samples). */
  alpha?: number
  /** Composite operation for this draw (motion blur accumulates with "lighter"). */
  op?: GlobalCompositeOperation
}

/**
 * Draws `src` (the layer's pixels, or a preview of them) in its pose onto a
 * document-space context. `scale` is the output scale (export at 50% etc.).
 */
export function drawPosed(ctx: CanvasRenderingContext2D, layer: Layer, src: HTMLCanvasElement, p: Pose, scale = 1, o: DrawOptions = {}): void {
  const w = layer.width, h = layer.height
  let img: HTMLCanvasElement = src
  if ((Math.abs(p.spin3d) > 1e-5 || p.scene) && layer.scene?.renderPosed && src === layer.canvas) {
    const out = buffer(layer, 'spin', w, h)
    layer.scene.renderPosed(out, { spin: p.spin3d, anim: p.scene })
    img = out
  }
  if (p.wave) img = warp(layer, img, w, h, p)

  ctx.save()
  ctx.globalAlpha = (o.raw ? 1 : layer.opacity) * p.opacity * (o.alpha ?? 1)
  ctx.globalCompositeOperation = o.op ?? (o.raw ? 'source-over' : layer.blend)
  ctx.filter = filterOf(p, scale)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  let base = ctx.getTransform()
  if (p.cam) base = base.multiply(cameraMatrix(p.cam, w, h))
  if (p.tile) {
    const m = localMatrix(layer, { ...p, x: 0, y: 0, path: null })
    const turned = Math.abs(p.rotation % 360) > 0.01 || Math.abs(p.scale * p.scale_x - 1) > 1e-3 ||
      Math.abs(p.scale * p.scale_y - 1) > 1e-3 || Math.abs(p.skew_x) > 1e-3 || Math.abs(p.skew_y) > 1e-3
    if (!turned) {
      ctx.setTransform(base)
      ctx.drawImage(scrolled(layer, img, w, h, p.x, p.y), 0, 0)
    } else {
      // Turned or scaled tiles need copies past the edges to cover the canvas.
      const ox = Math.round(mod(p.x, w)), oy = Math.round(mod(p.y, h))
      for (const i of [-1, 0, 1]) {
        for (const j of [-1, 0, 1]) {
          ctx.setTransform(base.multiply(new DOMMatrix().translate(ox + i * w, oy + j * h).multiply(m)))
          ctx.drawImage(img, 0, 0)
        }
      }
    }
  } else {
    ctx.setTransform(base.multiply(localMatrix(layer, p)))
    ctx.drawImage(img, 0, 0)
  }
  ctx.restore()
}
