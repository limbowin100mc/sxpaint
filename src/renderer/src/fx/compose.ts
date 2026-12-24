// The compositor: draws every visible layer in order, at rest or at a moment
// of the animation, with its pose, live effects, clipping mask, track matte
// and generator. The live canvas, flattening, exports and AI previews all go
// through here, so what you see is what you save.

import { createCanvas, ctx2d, type Rect } from '../engine/geom'
import { renderMode, type Layer, type LayerFx } from '../engine/layer'
import { channelAt, fxKey, restPose, sampleTrack, type DocMotion } from '../motion/model'
import { drawPosed, poseOf, posedBounds } from '../motion/render'
import { acquire, applyFx, backdrop, release, type FxEnv, type FxParams } from './apply'
import { fxDef } from './defs'
import { drawGenerator } from './generators'

export interface ComposeOptions {
  /** Seconds into the animation; null draws the picture at rest. */
  t: number | null
  doc: DocMotion
  /** Replaces a layer's pixels (live previews of tools, filters and floating selections). */
  source?: (l: Layer) => HTMLCanvasElement | null
}

export const activeFx = (l: Layer): LayerFx[] => l.fx.filter((f) => f.on && !!fxDef(f.type))

/** True when a layer needs more than a plain draw. */
export function hasLook(l: Layer): boolean {
  return activeFx(l).length > 0 || !!l.matte || l.clip || !!l.generator
}

// ── Effect parameters (keyframable) ───────────────────────────────────────

export function fxParams(l: Layer, f: LayerFx, t: number): FxParams {
  const def = fxDef(f.type)
  const tracks = l.motion?.tracks
  const fallback = (key: string): number | string | undefined => def?.params.find((p) => p.key === key)?.def
  return {
    n: (key) => {
      const k = fxKey(f.id, key)
      const keys = tracks?.[k]
      let v: number
      if (keys?.length) v = sampleTrack(keys, t)
      else {
        const n = Number(f.params[key] ?? fallback(key))
        v = Number.isFinite(n) ? n : Number(fallback(key)) || 0
      }
      return l.motion?.drivers?.[k] ? channelAt(l.motion, k, t, v) : v
    },
    s: (key) => String(f.params[key] ?? fallback(key) ?? '')
  }
}

// ── Generators ────────────────────────────────────────────────────────────

const genCache = new WeakMap<Layer, { canvas: HTMLCanvasElement; key: string }>()

/** The generator's frame at time t (cached while nothing changes). */
export function generatorFrame(l: Layer, t: number, doc: DocMotion): HTMLCanvasElement {
  const w = l.width, h = l.height
  const key = `${t.toFixed(4)}|${doc.duration}|${JSON.stringify(l.generator)}|${w}x${h}`
  let e = genCache.get(l)
  if (e && e.key === key) return e.canvas
  if (!e) {
    e = { canvas: createCanvas(w, h), key: '' }
    genCache.set(l, e)
  }
  if (e.canvas.width !== w || e.canvas.height !== h) {
    e.canvas.width = w
    e.canvas.height = h
  }
  drawGenerator(l.generator!, ctx2d(e.canvas), w, h, t, doc.duration)
  e.key = key
  return e.canvas
}

// ── Track mattes ──────────────────────────────────────────────────────────

let lumaFilter = ''

/** An SVG filter that turns brightness into alpha, for luma mattes. */
function lumaToAlpha(): string {
  if (lumaFilter) return lumaFilter
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('width', '0')
  svg.setAttribute('height', '0')
  svg.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden'
  const filter = document.createElementNS(NS, 'filter')
  filter.setAttribute('id', 'sxpaint-luma-to-alpha')
  filter.setAttribute('color-interpolation-filters', 'sRGB')
  const m = document.createElementNS(NS, 'feColorMatrix')
  m.setAttribute('type', 'luminanceToAlpha')
  filter.appendChild(m)
  svg.appendChild(filter)
  document.body.appendChild(svg)
  lumaFilter = 'url(#sxpaint-luma-to-alpha)'
  return lumaFilter
}

// ── One layer ─────────────────────────────────────────────────────────────

interface Ctx {
  layers: Layer[]
  w: number
  h: number
  o: ComposeOptions
}

/**
 * The layer's finished pixels at the moment: posed, with its effects and
 * matte, but without its own opacity and blend mode. A pooled canvas.
 */
function layerImage(l: Layer, c: Ctx, depth = 0): HTMLCanvasElement {
  const { w, h, o } = c
  const t = o.t
  const time = t ?? 0
  let src = o.source?.(l) ?? null
  if (!src) src = l.generator ? generatorFrame(l, time, o.doc) : l.canvas
  const pose = t === null ? null : poseOf(l, t, o.doc)
  const fx = activeFx(l)
  const img = acquire(w, h)
  const g = ctx2d(img)
  const blur = t !== null && l.motion ? fx.find((f) => f.type === 'motion-blur') : undefined
  if (blur && t !== null) {
    const p = fxParams(l, blur, time)
    const n = Math.max(2, Math.min(24, Math.round(p.n('samples'))))
    const span = Math.max(0, p.n('shutter')) / Math.max(1, o.doc.fps)
    for (let k = 0; k < n; k++) {
      let ts = t - span * (k / (n - 1))
      if (ts < 0) ts = o.doc.loop ? ts + o.doc.duration : 0
      drawPosed(g, l, src, poseOf(l, ts, o.doc) ?? restPose(), 1, { raw: true, alpha: 1 / n, op: 'lighter' })
    }
  } else if (pose) {
    drawPosed(g, l, src, pose, 1, { raw: true })
  } else {
    g.drawImage(src, 0, 0)
  }

  const effects = fx.filter((f) => f.type !== 'motion-blur' && f.type !== 'backdrop-blur')
  let out = img
  if (effects.length) {
    const box: Rect = l.generator ? { x: 0, y: 0, w, h } : posedBounds(l, pose) ?? { x: 0, y: 0, w, h }
    const env: FxEnv = { w, h, t: time, duration: o.doc.duration, fps: o.doc.fps, box }
    for (const f of effects) {
      const next = applyFx(f.type, out, fxParams(l, f, time), env)
      if (next && next !== out) {
        release(out)
        out = next
      }
    }
  }

  if (l.matte && depth < 2) {
    const ml = c.layers.find((x) => x.id === l.matte!.layer)
    if (ml && ml !== l) {
      const mimg = layerImage(ml, c, depth + 1)
      const mask = acquire(w, h)
      const m = ctx2d(mask)
      const luma = l.matte.mode.startsWith('luma')
      const inverted = l.matte.mode.endsWith('inverted')
      m.globalAlpha = ml.opacity
      if (luma) m.filter = lumaToAlpha()
      m.drawImage(mimg, 0, 0)
      m.filter = 'none'
      m.globalAlpha = 1
      release(mimg)
      const og = ctx2d(out)
      og.globalCompositeOperation = inverted ? 'destination-out' : 'destination-in'
      og.drawImage(mask, 0, 0)
      og.globalCompositeOperation = 'source-over'
      release(mask)
    }
  }
  return out
}

function plainSource(l: Layer, c: Ctx): HTMLCanvasElement {
  const s = c.o.source?.(l)
  if (s) return s
  return l.generator ? generatorFrame(l, c.o.t ?? 0, c.o.doc) : l.canvas
}

/** Layers clipped to the layer at index i (the run of clip layers above it). */
function clippedAbove(layers: Layer[], i: number): Layer[] {
  const out: Layer[] = []
  for (let j = i + 1; j < layers.length && layers[j].clip; j++) out.push(layers[j])
  return out
}

/**
 * Composites `layers` (bottom first) onto `ctx`, which must be a
 * document-sized context with an identity transform.
 */
export function composeLayers(ctx: CanvasRenderingContext2D, layers: Layer[], w: number, h: number, o: ComposeOptions): void {
  const c: Ctx = { layers, w, h, o }
  // Layers used as a matte by a visible layer only shape that layer.
  const mattes = new Set(layers.filter((l) => l.visible && l.matte).map((l) => l.matte!.layer))
  ctx.save()
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i]
    if (!l.visible || mattes.has(l.id)) continue
    // A clip layer is drawn with the layer it clips to (if there is one below).
    if (l.clip && layers.slice(0, i).some((b) => !b.clip)) continue
    const clipped = clippedAbove(layers, i).filter((x) => x.visible && !mattes.has(x.id))
    const fx = activeFx(l)
    if (!fx.length && !l.matte && !clipped.length) {
      const src = plainSource(l, c)
      const pose = o.t === null ? null : poseOf(l, o.t, o.doc)
      if (pose) drawPosed(ctx, l, src, pose)
      else {
        ctx.globalAlpha = l.opacity
        ctx.globalCompositeOperation = l.blend
        ctx.drawImage(src, 0, 0)
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = 'source-over'
      }
      continue
    }
    let img = layerImage(l, c)
    if (clipped.length) {
      const group = acquire(w, h)
      const gg = ctx2d(group)
      gg.drawImage(img, 0, 0)
      for (const cl of clipped) {
        const ci = layerImage(cl, c)
        const cg = ctx2d(ci)
        cg.globalCompositeOperation = 'destination-in'
        cg.drawImage(img, 0, 0)
        cg.globalCompositeOperation = 'source-over'
        gg.globalAlpha = cl.opacity
        gg.globalCompositeOperation = cl.blend
        gg.drawImage(ci, 0, 0)
        gg.globalAlpha = 1
        gg.globalCompositeOperation = 'source-over'
        release(ci)
      }
      release(img)
      img = group
    }
    const glass = fx.find((f) => f.type === 'backdrop-blur')
    if (glass && ctx.canvas.width === w && ctx.canvas.height === h) {
      const time = o.t ?? 0
      const pose = o.t === null ? null : poseOf(l, o.t, o.doc)
      const box = posedBounds(l, pose) ?? { x: 0, y: 0, w, h }
      const frosted = backdrop(ctx.canvas as HTMLCanvasElement, img, fxParams(l, glass, time), { w, h, t: time, duration: o.doc.duration, fps: o.doc.fps, box })
      ctx.globalAlpha = l.opacity
      ctx.drawImage(frosted, 0, 0)
      ctx.globalAlpha = 1
      release(frosted)
    }
    ctx.globalAlpha = l.opacity
    ctx.globalCompositeOperation = l.blend
    ctx.drawImage(img, 0, 0)
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    release(img)
  }
  ctx.restore()
}

const accCanvas = { c: null as HTMLCanvasElement | null }

/**
 * Composites every visible layer at time t onto a context that may be scaled
 * (exports at 50%, AI previews). The layers are composed at document size first.
 */
export function renderFrame(ctx: CanvasRenderingContext2D, layers: Layer[], t: number, doc: DocMotion, w?: number, h?: number): void {
  const W = w ?? layers[0]?.width ?? 1, H = h ?? layers[0]?.height ?? 1
  // Frames rendered here are kept (exports, AI previews), so 3D layers give their full quality.
  for (const l of layers) l.scene?.settle?.()
  const wasFinal = renderMode.final
  renderMode.final = true
  try {
    frameInto(ctx, layers, t, doc, W, H)
  } finally {
    renderMode.final = wasFinal
  }
}

function frameInto(ctx: CanvasRenderingContext2D, layers: Layer[], t: number, doc: DocMotion, W: number, H: number): void {
  let acc = accCanvas.c
  if (!acc) acc = accCanvas.c = createCanvas(W, H)
  if (acc.width !== W || acc.height !== H) {
    acc.width = W
    acc.height = H
  }
  const a = ctx2d(acc)
  a.setTransform(1, 0, 0, 1, 0, 0)
  a.clearRect(0, 0, W, H)
  composeLayers(a, layers, W, H, { t, doc })
  ctx.drawImage(acc, 0, 0)
}

/** One layer on its own with its effects (for merging and per-layer exports). */
export function renderLayerAlone(l: Layer, layers: Layer[], t: number | null, doc: DocMotion): HTMLCanvasElement {
  const out = createCanvas(l.width, l.height)
  const img = layerImage(l, { layers, w: l.width, h: l.height, o: { t, doc } })
  ctx2d(out).drawImage(img, 0, 0)
  release(img)
  return out
}
