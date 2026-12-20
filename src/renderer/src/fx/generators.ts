// Generator layers: procedural content drawn fresh for every frame. Every
// generator is periodic in the timeline (whole-number cycles), so animated
// backgrounds loop without a seam.

import { createCanvas, ctx2d } from '../engine/geom'
import type { LayerGenerator } from '../engine/layer'
import type { FxParam } from './defs'

export interface GenDef {
  type: string
  label: string
  hint: string
  params: FxParam[]
}

const num = (key: string, label: string, def: number, min: number, max: number, step = 1, unit = '', hint?: string): FxParam =>
  ({ key, label, kind: 'number', def, min, max, step, unit, hint })
const color = (key: string, label: string, def: string): FxParam => ({ key, label, kind: 'color', def })
const text = (key: string, label: string, def: string, hint?: string): FxParam => ({ key, label, kind: 'text', def, hint })
const option = (key: string, label: string, def: string, options: { value: string; label: string }[]): FxParam =>
  ({ key, label, kind: 'option', def, options })
const toggle = (key: string, label: string, def: boolean): FxParam => ({ key, label, kind: 'toggle', def: def ? 1 : 0, min: 0, max: 1, step: 1 })

export const PARTICLE_STYLES = [
  'snow', 'rain', 'sparks', 'embers', 'confetti', 'stars', 'bokeh', 'fireflies', 'bubbles', 'dust', 'hearts', 'petals'
] as const

/** Defaults each particle style starts from. */
export const PARTICLE_PRESETS: Record<string, Record<string, number | string>> = {
  snow: { count: 220, size: 4, speed: 1, direction: 90, spread: 30, colors: '#ffffff', opacity: 0.9, glow: 0 },
  rain: { count: 320, size: 1.5, speed: 6, direction: 100, spread: 0, colors: '#a9c7ff', opacity: 0.55, glow: 0 },
  sparks: { count: 140, size: 2.5, speed: 3, direction: -90, spread: 60, colors: '#ffd166,#ff8c42,#ffffff', opacity: 1, glow: 10 },
  embers: { count: 90, size: 3, speed: 1, direction: -95, spread: 50, colors: '#ff7b00,#ffb000,#ff3d00', opacity: 0.9, glow: 14 },
  confetti: { count: 160, size: 9, speed: 1, direction: 90, spread: 40, colors: '#ff3d7f,#ffd23f,#3bceac,#5a67ff,#ffffff', opacity: 1, glow: 0 },
  stars: { count: 260, size: 2.2, speed: 2, direction: 0, spread: 0, colors: '#ffffff,#cfe3ff,#fff4d6', opacity: 1, glow: 6 },
  bokeh: { count: 40, size: 70, speed: 1, direction: -90, spread: 40, colors: '#ff9ad5,#9ad0ff,#ffe29a,#c2a6ff', opacity: 0.35, glow: 0 },
  fireflies: { count: 60, size: 3, speed: 2, direction: 0, spread: 60, colors: '#e8ff6b,#b6ff4a', opacity: 1, glow: 16 },
  bubbles: { count: 50, size: 18, speed: 1, direction: -90, spread: 24, colors: '#bfefff', opacity: 0.8, glow: 0 },
  dust: { count: 300, size: 1.4, speed: 1, direction: 20, spread: 30, colors: '#ffffff', opacity: 0.5, glow: 0 },
  hearts: { count: 40, size: 18, speed: 1, direction: -90, spread: 40, colors: '#ff3d7f,#ff8fab,#ff5c8a', opacity: 0.95, glow: 6 },
  petals: { count: 70, size: 10, speed: 1, direction: 75, spread: 60, colors: '#ffc4d9,#ffd6e5,#ff9ec2', opacity: 0.95, glow: 0 }
}

export const GEN_DEFS: GenDef[] = [
  {
    type: 'particles', label: 'Particles', hint: 'Snow, rain, sparks, embers, confetti, stars, bokeh, fireflies, bubbles, dust, hearts or petals.',
    params: [
      option('style', 'Style', 'snow', PARTICLE_STYLES.map((s) => ({ value: s, label: s[0].toUpperCase() + s.slice(1) }))),
      num('count', 'Count', 220, 1, 3000, 1), num('size', 'Size', 4, 0.5, 200, 0.5, 'px'),
      num('speed', 'Speed', 1, 1, 24, 1, '', 'Trips across the canvas per timeline loop; whole numbers keep it seamless.'),
      num('direction', 'Direction', 90, -360, 360, 1, '°', '90 falls down, -90 rises.'),
      num('spread', 'Sway', 30, 0, 400, 1, 'px'),
      text('colors', 'Colors', '#ffffff', 'Comma-separated CSS colors.'),
      num('opacity', 'Opacity', 0.9, 0, 1, 0.01), num('glow', 'Glow', 0, 0, 80, 1, 'px'),
      num('seed', 'Seed', 1, 0, 9999, 1)
    ]
  },
  {
    type: 'mesh-gradient', label: 'Mesh gradient', hint: 'Soft blobs of color drifting into each other, the modern hero background.',
    params: [
      color('background', 'Background', '#0b0820'), color('color1', 'Color 1', '#7b2ff7'), color('color2', 'Color 2', '#f107a3'),
      color('color3', 'Color 3', '#00d4ff'), color('color4', 'Color 4', '#ffb86b'),
      num('blobs', 'Blobs', 5, 2, 12, 1), num('speed', 'Speed', 1, 1, 6, 1), num('size', 'Blob size', 0.55, 0.1, 1.5, 0.01),
      num('softness', 'Softness', 40, 0, 200, 1, 'px'), num('seed', 'Seed', 3, 0, 9999, 1),
      option('blend', 'Mixing', 'screen', [{ value: 'source-over', label: 'Paint' }, { value: 'screen', label: 'Light' }, { value: 'lighter', label: 'Glow' }])
    ]
  },
  {
    type: 'grid', label: 'Retro grid', hint: 'A synthwave floor racing toward the horizon, with an optional striped sun.',
    params: [
      color('sky1', 'Sky top', '#0d0221'), color('sky2', 'Sky horizon', '#3b0a54'), color('ground', 'Ground', '#0d0221'),
      color('line', 'Lines', '#ff2fd6'), num('horizon', 'Horizon', 0.55, 0.1, 0.9, 0.01), num('spacing', 'Spacing', 90, 20, 400, 1, 'px'),
      num('speed', 'Speed', 2, 1, 24, 1), num('glow', 'Glow', 12, 0, 60, 1, 'px'), num('width', 'Line width', 2, 0.5, 10, 0.5, 'px'),
      toggle('sun', 'Sun', true), color('sun1', 'Sun top', '#ffe066'), color('sun2', 'Sun bottom', '#ff2e88')
    ]
  },
  {
    type: 'rays', label: 'Sunburst', hint: 'Turning rays from a point: comic backgrounds, prize reveals.',
    params: [
      color('color1', 'Color 1', '#ffcf33'), color('color2', 'Color 2', '#ff9f1c'), num('count', 'Rays', 18, 3, 72, 1),
      num('x', 'Center X', 0.5, -0.5, 1.5, 0.01), num('y', 'Center Y', 0.5, -0.5, 1.5, 0.01), num('turns', 'Turns per loop', 1, -12, 12, 1),
      num('softness', 'Softness', 0, 0, 60, 1, 'px'), toggle('fade', 'Fade edges', true)
    ]
  },
  {
    type: 'starfield', label: 'Warp starfield', hint: 'Stars streaming past, like jumping to light speed.',
    params: [
      color('background', 'Background', '#02010a'), color('color', 'Stars', '#ffffff'), num('count', 'Stars', 400, 10, 3000, 1),
      num('speed', 'Speed', 2, 1, 24, 1), num('trail', 'Trails', 0.5, 0, 1, 0.01), num('x', 'Center X', 0.5, 0, 1, 0.01),
      num('y', 'Center Y', 0.5, 0, 1, 0.01), num('seed', 'Seed', 7, 0, 9999, 1)
    ]
  },
  {
    type: 'waves', label: 'Waves', hint: 'Layered rolling waves for footers, oceans and hero sections.',
    params: [
      color('color1', 'Back', '#4facfe'), color('color2', 'Middle', '#3a7bd5'), color('color3', 'Front', '#1e3c72'),
      num('layers', 'Layers', 3, 1, 3, 1), num('level', 'Height', 0.62, 0, 1, 0.01), num('amplitude', 'Wave height', 26, 0, 300, 1, 'px'),
      num('wavelength', 'Wave length', 520, 40, 4000, 1, 'px'), num('speed', 'Speed', 1, 1, 12, 1), num('opacity', 'Opacity', 0.9, 0, 1, 0.01)
    ]
  },
  {
    type: 'code-rain', label: 'Code rain', hint: 'Falling columns of glowing characters.',
    params: [
      color('background', 'Background', '#000000'), color('color', 'Color', '#39ff88'), num('size', 'Character size', 18, 8, 64, 1, 'px'),
      num('speed', 'Speed', 2, 1, 12, 1), num('density', 'Density', 0.7, 0.05, 1, 0.01), text('characters', 'Characters', 'アイウエオカキクケコサシスセソタチツテト0123456789'),
      num('glow', 'Glow', 8, 0, 40, 1, 'px'), num('seed', 'Seed', 2, 0, 9999, 1)
    ]
  }
]

export const GEN_TYPES = GEN_DEFS.map((d) => d.type)
export const genDef = (type: string): GenDef | undefined => GEN_DEFS.find((d) => d.type === type)

export function defaultGenParams(type: string, style?: string): Record<string, number | string> {
  const base = Object.fromEntries((genDef(type)?.params ?? []).map((p) => [p.key, p.def]))
  if (type === 'particles') Object.assign(base, PARTICLE_PRESETS[style ?? String(base.style)] ?? {}, { style: style ?? base.style })
  return base
}

// ── Helpers ───────────────────────────────────────────────────────────────

const TAU = Math.PI * 2
const DEG = Math.PI / 180

function rng(seed: number): () => number {
  let a = (seed | 0) ^ 0x2545f491
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const frac = (v: number): number => v - Math.floor(v)

function colorList(v: string | number | undefined, fallback = '#ffffff'): string[] {
  const list = String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return list.length ? list : [fallback]
}

type P = (key: string) => number
type S = (key: string) => string

function reader(gen: LayerGenerator): { n: P; s: S } {
  const def = genDef(gen.type)
  const d = (key: string): number | string | undefined => def?.params.find((p) => p.key === key)?.def
  return {
    n: (key) => {
      const v = Number(gen.params[key] ?? d(key))
      return Number.isFinite(v) ? v : Number(d(key)) || 0
    },
    s: (key) => String(gen.params[key] ?? d(key) ?? '')
  }
}

/** Soft round sprites, cached by color and radius (glows without per-dot shadowBlur). */
const sprites = new Map<string, HTMLCanvasElement>()

function softDot(color: string, r: number, glow: number): HTMLCanvasElement {
  const rr = Math.max(0.5, Math.round(r * 2) / 2)
  const key = `${color}|${rr}|${Math.round(glow)}`
  let c = sprites.get(key)
  if (c) return c
  if (sprites.size > 400) sprites.clear()
  const R = rr + glow * 1.5 + 2
  c = createCanvas(Math.ceil(R * 2), Math.ceil(R * 2))
  const g = ctx2d(c)
  const cx = c.width / 2
  if (glow > 0) {
    const grad = g.createRadialGradient(cx, cx, 0, cx, cx, R)
    grad.addColorStop(0, color)
    grad.addColorStop(Math.min(0.95, rr / R), color)
    grad.addColorStop(1, 'rgba(0,0,0,0)')
    g.globalAlpha = 0.55
    g.fillStyle = grad
    g.fillRect(0, 0, c.width, c.height)
    g.globalAlpha = 1
  }
  g.beginPath()
  g.arc(cx, cx, rr, 0, TAU)
  g.fillStyle = color
  g.fill()
  sprites.set(key, c)
  return c
}

function heartPath(g: CanvasRenderingContext2D, s: number): void {
  g.beginPath()
  g.moveTo(0, s * 0.35)
  g.bezierCurveTo(-s * 1.1, -s * 0.35, -s * 0.45, -s * 1.05, 0, -s * 0.45)
  g.bezierCurveTo(s * 0.45, -s * 1.05, s * 1.1, -s * 0.35, 0, s * 0.35)
  g.closePath()
}

// ── Renderers ─────────────────────────────────────────────────────────────

function particles(g: CanvasRenderingContext2D, w: number, h: number, u: number, n: P, s: S): void {
  const style = s('style')
  const count = Math.max(1, Math.min(3000, Math.round(n('count'))))
  const size = Math.max(0.5, n('size'))
  const laps = Math.max(1, Math.round(n('speed')))
  const dirA = n('direction') * DEG
  const dx = Math.cos(dirA), dy = Math.sin(dirA)
  const nx = -dy, ny = dx
  const spread = n('spread')
  const colors = colorList(s('colors'))
  const op = Math.max(0, Math.min(1, n('opacity')))
  const glow = Math.max(0, n('glow'))
  const seed = Math.round(n('seed'))
  const margin = size * 4 + spread + glow * 2 + 20
  const A = Math.abs(w * dx) + Math.abs(h * dy) + margin * 2
  const B = Math.abs(w * nx) + Math.abs(h * ny) + margin * 2
  const cx = w / 2, cy = h / 2
  const twinkle = style === 'stars' || style === 'fireflies' || style === 'dust'
  for (let i = 0; i < count; i++) {
    const r = rng(seed * 100003 + i * 7919)
    const col = colors[Math.floor(r() * colors.length) % colors.length]
    const sz = size * (0.45 + r() * 0.9)
    const phase = r()
    const sway = r() * TAU
    const swayK = 1 + Math.floor(r() * 3)
    let x: number, y: number
    let life = 1
    if (twinkle) {
      // Scattered points that wander a little and twinkle.
      const k = 1 + Math.floor(r() * laps)
      x = r() * w + spread * Math.sin(TAU * (k * u) + sway)
      y = r() * h + spread * 0.6 * Math.cos(TAU * (k * u) + sway * 1.7)
      if (style === 'dust') {
        const drift = frac(phase + u * Math.max(1, Math.round(laps)))
        x = ((x + dx * drift * w) % w + w) % w
        y = ((y + dy * drift * h) % h + h) % h
      }
    } else {
      const myLaps = Math.max(1, Math.round(laps * (0.6 + r() * 0.8)))
      const k = frac(phase + myLaps * u)
      const along = -A / 2 + k * A
      // Sparks and embers flare up and burn out on the way.
      if (style === 'sparks' || style === 'embers') life = Math.sin(Math.PI * k) ** 0.6
      const across = -B / 2 + r() * B + spread * Math.sin(TAU * swayK * u + sway)
      x = cx + dx * along + nx * across
      y = cy + dy * along + ny * across
    }
    let alpha = op * life
    if (twinkle) alpha *= 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(TAU * (1 + Math.floor(r() * 4)) * u + phase * TAU))
    if (alpha < 0.01) continue
    g.globalAlpha = alpha
    switch (style) {
      case 'rain': {
        const len = sz * 10
        g.strokeStyle = col
        g.lineWidth = Math.max(0.5, sz * 0.6)
        g.lineCap = 'round'
        g.beginPath()
        g.moveTo(x - dx * len, y - dy * len)
        g.lineTo(x, y)
        g.stroke()
        break
      }
      case 'sparks': {
        // A hot head with a tail that fades out behind it.
        const len = sz * 7
        const tail = g.createLinearGradient(x - dx * len, y - dy * len, x, y)
        tail.addColorStop(0, 'rgba(0,0,0,0)')
        tail.addColorStop(1, col)
        g.strokeStyle = tail
        g.lineWidth = Math.max(0.6, sz * 0.55)
        g.lineCap = 'round'
        g.beginPath()
        g.moveTo(x - dx * len, y - dy * len)
        g.lineTo(x, y)
        g.stroke()
        const dot = softDot(col, sz * 0.45, glow)
        g.globalCompositeOperation = 'lighter'
        g.drawImage(dot, x - dot.width / 2, y - dot.height / 2)
        g.globalCompositeOperation = 'source-over'
        break
      }
      case 'confetti':
      case 'petals': {
        const spin = (1 + Math.floor(r() * 3)) * (r() < 0.5 ? -1 : 1)
        const ang = TAU * spin * u + phase * TAU
        const flip = Math.cos(TAU * (1 + Math.floor(r() * 3)) * u + sway)
        g.save()
        g.translate(x, y)
        g.rotate(ang)
        g.scale(1, Math.max(0.08, Math.abs(flip)))
        g.fillStyle = col
        if (style === 'confetti') g.fillRect(-sz / 2, -sz * 0.3, sz, sz * 0.6)
        else {
          g.beginPath()
          g.ellipse(0, 0, sz * 0.6, sz * 0.35, 0, 0, TAU)
          g.fill()
        }
        g.restore()
        break
      }
      case 'stars': {
        const dot = softDot(col, sz * 0.5, glow)
        g.drawImage(dot, x - dot.width / 2, y - dot.height / 2)
        if (sz > 2.4) {
          // A four-point sparkle on the bigger ones.
          g.strokeStyle = col
          g.lineWidth = 0.8
          g.beginPath()
          g.moveTo(x - sz * 2, y); g.lineTo(x + sz * 2, y)
          g.moveTo(x, y - sz * 2); g.lineTo(x, y + sz * 2)
          g.stroke()
        }
        break
      }
      case 'bokeh': {
        const grad = g.createRadialGradient(x, y, 0, x, y, sz)
        grad.addColorStop(0, col)
        grad.addColorStop(0.8, col)
        grad.addColorStop(1, 'rgba(0,0,0,0)')
        g.fillStyle = grad
        g.beginPath()
        g.arc(x, y, sz, 0, TAU)
        g.fill()
        break
      }
      case 'bubbles': {
        g.strokeStyle = col
        g.lineWidth = Math.max(1, sz * 0.08)
        g.beginPath()
        g.arc(x, y, sz, 0, TAU)
        g.stroke()
        g.globalAlpha = alpha * 0.18
        g.fillStyle = col
        g.fill()
        g.globalAlpha = alpha * 0.9
        g.beginPath()
        g.arc(x - sz * 0.35, y - sz * 0.35, sz * 0.18, 0, TAU)
        g.fillStyle = '#ffffff'
        g.fill()
        break
      }
      case 'hearts': {
        g.save()
        g.translate(x, y)
        g.rotate(0.3 * Math.sin(TAU * swayK * u + sway))
        if (glow > 0) {
          g.shadowColor = col
          g.shadowBlur = glow
        }
        heartPath(g, sz * 0.6)
        g.fillStyle = col
        g.fill()
        g.restore()
        break
      }
      default: {
        const dot = softDot(col, style === 'snow' ? sz / 2 : sz * 0.5, style === 'snow' ? Math.max(glow, sz * 0.6) : glow)
        g.drawImage(dot, x - dot.width / 2, y - dot.height / 2)
      }
    }
  }
  g.globalAlpha = 1
}

function meshGradient(g: CanvasRenderingContext2D, w: number, h: number, u: number, n: P, s: S): void {
  g.fillStyle = s('background') || '#000'
  g.fillRect(0, 0, w, h)
  const colors = [s('color1'), s('color2'), s('color3'), s('color4')].filter((c) => c && c !== 'none')
  if (!colors.length) return
  const blobs = Math.max(2, Math.round(n('blobs')))
  const speed = Math.max(1, Math.round(n('speed')))
  const size = Math.max(0.05, n('size')) * Math.max(w, h)
  const seed = Math.round(n('seed'))
  const soft = Math.max(0, n('softness'))
  g.save()
  if (soft > 0.5) g.filter = `blur(${(soft / 2).toFixed(1)}px)`
  g.globalCompositeOperation = (s('blend') || 'screen') as GlobalCompositeOperation
  for (let i = 0; i < blobs; i++) {
    const r = rng(seed * 4099 + i * 131)
    const a = 1 + Math.floor(r() * speed), b = 1 + Math.floor(r() * speed)
    const ph = r() * TAU, ps = r() * TAU
    const x = w * (0.5 + 0.38 * Math.sin(TAU * a * u + ph))
    const y = h * (0.5 + 0.38 * Math.cos(TAU * b * u + ps))
    const rad = size * (0.6 + r() * 0.6)
    const col = colors[i % colors.length]
    const grad = g.createRadialGradient(x, y, 0, x, y, rad)
    grad.addColorStop(0, col)
    grad.addColorStop(1, 'rgba(0,0,0,0)')
    g.fillStyle = grad
    g.fillRect(0, 0, w, h)
  }
  g.restore()
}

function retroGrid(g: CanvasRenderingContext2D, w: number, h: number, u: number, n: P, s: S): void {
  const hy = Math.round(h * Math.max(0.05, Math.min(0.95, n('horizon'))))
  const sky = g.createLinearGradient(0, 0, 0, hy)
  sky.addColorStop(0, s('sky1'))
  sky.addColorStop(1, s('sky2'))
  g.fillStyle = sky
  g.fillRect(0, 0, w, hy)
  g.fillStyle = s('ground')
  g.fillRect(0, hy, w, h - hy)
  const cx = w / 2
  if (n('sun') >= 0.5) {
    const R = Math.min(w, h) * 0.22
    const sy = hy - R * 0.35
    g.save()
    g.beginPath()
    g.rect(0, 0, w, hy)
    g.clip()
    const sun = g.createLinearGradient(0, sy - R, 0, sy + R)
    sun.addColorStop(0, s('sun1'))
    sun.addColorStop(1, s('sun2'))
    g.shadowColor = s('sun2')
    g.shadowBlur = R * 0.4
    g.fillStyle = sun
    g.beginPath()
    g.arc(cx, sy, R, 0, TAU)
    g.fill()
    g.shadowBlur = 0
    // Stripes across the lower half, scrolling down with the floor.
    g.globalCompositeOperation = 'destination-out'
    const bands = 7
    for (let k = 0; k < bands; k++) {
      const t = (k + frac(u * Math.max(1, Math.round(n('speed'))))) / bands
      const y = sy + R * 0.1 + t * R * 0.95
      const th = 1 + t * R * 0.09
      g.fillRect(cx - R - 2, y, R * 2 + 4, th)
    }
    g.restore()
  }
  const speed = Math.max(1, Math.round(n('speed')))
  const lineW = Math.max(0.5, n('width'))
  const spacing = Math.max(10, n('spacing'))
  g.save()
  g.beginPath()
  g.rect(0, hy, w, h - hy)
  g.clip()
  g.strokeStyle = s('line')
  g.lineWidth = lineW
  g.shadowColor = s('line')
  g.shadowBlur = Math.max(0, n('glow'))
  const depth = h - hy
  const phase = frac(u * speed)
  g.beginPath()
  for (let i = 0; i < 80; i++) {
    const z = i + 1 - phase
    if (z <= 0.02) continue
    const y = hy + depth / z
    if (y > h + lineW) continue
    if (y - hy < 1.2) break
    g.moveTo(0, y)
    g.lineTo(w, y)
  }
  const reach = Math.ceil((w * 3) / spacing)
  for (let k = -reach; k <= reach; k++) {
    g.moveTo(cx + k * spacing * 0.15, hy)
    g.lineTo(cx + k * spacing * 3, h + depth)
  }
  g.stroke()
  g.restore()
  // Haze on the horizon.
  const haze = g.createLinearGradient(0, hy - 30, 0, hy + 40)
  haze.addColorStop(0, 'rgba(0,0,0,0)')
  haze.addColorStop(0.5, s('line'))
  haze.addColorStop(1, 'rgba(0,0,0,0)')
  g.globalAlpha = 0.25
  g.fillStyle = haze
  g.fillRect(0, hy - 30, w, 70)
  g.globalAlpha = 1
}

function rays(g: CanvasRenderingContext2D, w: number, h: number, u: number, n: P, s: S): void {
  const cx = w * n('x'), cy = h * n('y')
  const count = Math.max(3, Math.round(n('count')))
  const turn = TAU * Math.round(n('turns')) * u
  const R = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy)) + 4
  g.fillStyle = s('color2')
  g.fillRect(0, 0, w, h)
  g.save()
  const soft = n('softness')
  if (soft > 0.5) g.filter = `blur(${(soft / 2).toFixed(1)}px)`
  g.fillStyle = s('color1')
  const step = TAU / count
  g.beginPath()
  for (let i = 0; i < count; i++) {
    const a = turn + i * step
    g.moveTo(cx, cy)
    g.arc(cx, cy, R, a, a + step / 2)
    g.closePath()
  }
  g.fill()
  g.restore()
  if (n('fade') >= 0.5) {
    const v = g.createRadialGradient(cx, cy, R * 0.1, cx, cy, R)
    v.addColorStop(0, 'rgba(255,255,255,0.25)')
    v.addColorStop(0.5, 'rgba(0,0,0,0)')
    v.addColorStop(1, 'rgba(0,0,0,0.45)')
    g.fillStyle = v
    g.fillRect(0, 0, w, h)
  }
}

function starfield(g: CanvasRenderingContext2D, w: number, h: number, u: number, n: P, s: S): void {
  g.fillStyle = s('background')
  g.fillRect(0, 0, w, h)
  const cx = w * n('x'), cy = h * n('y')
  const R = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy))
  const count = Math.max(1, Math.round(n('count')))
  const speed = Math.max(1, Math.round(n('speed')))
  const trail = Math.max(0, Math.min(1, n('trail')))
  const seed = Math.round(n('seed'))
  g.strokeStyle = s('color')
  g.lineCap = 'round'
  for (let i = 0; i < count; i++) {
    const r = rng(seed * 50021 + i * 613)
    const a = r() * TAU
    const z = frac(r() + speed * u)
    const k = z * z * z
    const d1 = k * R * 1.05
    const d0 = d1 * (1 - trail * 0.6 * z) - 0.5
    g.globalAlpha = Math.min(1, z * 1.6)
    g.lineWidth = 0.4 + z * 2.6
    g.beginPath()
    g.moveTo(cx + Math.cos(a) * d0, cy + Math.sin(a) * d0)
    g.lineTo(cx + Math.cos(a) * d1, cy + Math.sin(a) * d1)
    g.stroke()
  }
  g.globalAlpha = 1
}

function waves(g: CanvasRenderingContext2D, w: number, h: number, u: number, n: P, s: S): void {
  const layers = Math.max(1, Math.min(3, Math.round(n('layers'))))
  const colors = [s('color1'), s('color2'), s('color3')].slice(3 - layers)
  const amp = n('amplitude')
  const wl = Math.max(20, n('wavelength'))
  const speed = Math.max(1, Math.round(n('speed')))
  const level = h * n('level')
  g.globalAlpha = Math.max(0, Math.min(1, n('opacity')))
  colors.forEach((col, i) => {
    const k = layers - i
    const base = level + (i - (layers - 1)) * -amp * 1.1 + i * amp * 0.9
    const dir = i % 2 === 0 ? 1 : -1
    const ph = TAU * speed * u * dir + i * 1.7
    g.fillStyle = col
    g.beginPath()
    g.moveTo(0, h)
    for (let x = 0; x <= w + 8; x += 8) {
      const y = base + amp * Math.sin((TAU * x) / (wl * (1 + k * 0.12)) + ph) + amp * 0.35 * Math.sin((TAU * x) / (wl * 0.47) - ph * 2)
      g.lineTo(x, y)
    }
    g.lineTo(w, h)
    g.closePath()
    g.fill()
  })
  g.globalAlpha = 1
}

function codeRain(g: CanvasRenderingContext2D, w: number, h: number, u: number, t: number, n: P, s: S): void {
  g.fillStyle = s('background')
  g.fillRect(0, 0, w, h)
  const size = Math.max(6, n('size'))
  const chars = Array.from(s('characters') || '01')
  const cols = Math.ceil(w / size)
  const rows = Math.ceil(h / size)
  const speed = Math.max(1, Math.round(n('speed')))
  const density = Math.max(0, Math.min(1, n('density')))
  const seed = Math.round(n('seed'))
  const color = s('color')
  g.font = `${size}px ui-monospace, "Cascadia Mono", Consolas, monospace`
  g.textAlign = 'center'
  g.textBaseline = 'top'
  g.shadowColor = color
  g.shadowBlur = Math.max(0, n('glow'))
  const tick = Math.floor(t * 12)
  for (let c = 0; c < cols; c++) {
    const r = rng(seed * 7001 + c * 97)
    if (r() > density) continue
    const len = 6 + Math.floor(r() * rows * 0.6)
    const laps = speed * (1 + Math.floor(r() * 2))
    const head = frac(r() + laps * u) * (rows + len) - 1
    for (let k = 0; k < len; k++) {
      const row = Math.floor(head) - k
      if (row < 0 || row >= rows) continue
      const cr = rng(seed + c * 1009 + row * 31 + Math.floor((tick + k) / 3) * 7)
      const ch = chars[Math.floor(cr() * chars.length) % chars.length]
      g.globalAlpha = k === 0 ? 1 : Math.max(0, 1 - k / len) * 0.85
      g.fillStyle = k === 0 ? '#eafff2' : color
      g.fillText(ch, c * size + size / 2, row * size)
    }
  }
  g.globalAlpha = 1
  g.shadowBlur = 0
}

/** Draws a generator's frame at time t (seconds) into a cleared context the size of the canvas. */
export function drawGenerator(gen: LayerGenerator, g: CanvasRenderingContext2D, w: number, h: number, t: number, duration: number): void {
  const { n, s } = reader(gen)
  const u = t / Math.max(1e-6, duration)
  g.save()
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.globalAlpha = 1
  g.globalCompositeOperation = 'source-over'
  g.filter = 'none'
  g.clearRect(0, 0, w, h)
  switch (gen.type) {
    case 'particles': particles(g, w, h, u, n, s); break
    case 'mesh-gradient': meshGradient(g, w, h, u, n, s); break
    case 'grid': retroGrid(g, w, h, u, n, s); break
    case 'rays': rays(g, w, h, u, n, s); break
    case 'starfield': starfield(g, w, h, u, n, s); break
    case 'waves': waves(g, w, h, u, n, s); break
    case 'code-rain': codeRain(g, w, h, u, t, n, s); break
  }
  g.restore()
}
