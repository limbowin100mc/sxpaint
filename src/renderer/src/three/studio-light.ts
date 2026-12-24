// Studio light, worked out instead of photographed: soft boxes with faded
// edges round the object, as a picture of the surroundings. It is described by
// a short text (`studio:{...}`) that stands where an HDRI's path would, so it
// is saved, undone, turned and traced exactly like one, and needs no file.

import { Color, DataTexture, DataUtils, EquirectangularReflectionMapping, HalfFloatType, LinearFilter, LinearSRGBColorSpace, RGBAFormat } from 'three'

/** One soft box: where it hangs (degrees; azimuth 0 is behind the camera, 90 to its right), its size and its light. */
export interface SoftBox {
  az: number
  el: number
  w: number
  h: number
  power: number
  color?: string
  /** Share of its half width over which its light fades out at the edges. */
  fade: number
}

export interface StudioLight {
  /** Light from everywhere, and from below. */
  sky: number
  ground: number
  tint?: string
  /** How far off the lights hang, in radii of what is being shown. Without it they are endlessly far. */
  near?: number
  boxes: SoftBox[]
}

export type StudioKind = 'dark' | 'light' | 'dramatic' | 'warm' | 'jewel'
export const STUDIO_KINDS: StudioKind[] = ['dark', 'light', 'dramatic', 'warm', 'jewel']

interface Look {
  light: StudioLight
  /** Stops on top. */
  exposure: number
  /** A little light spilling off the brightest edges, as a lens does. */
  bloom?: number
  view: 'agx' | 'agx-contrast' | 'neutral'
  /** Middle and edge of the wall behind, and the floor. */
  wall: [string, string]
  floor: { color: string; roughness: number; specular: number }
}

const LOOKS: Record<StudioKind, Look> = {
  // Black round it, long strips for the edges: metal and carbon.
  dark: {
    light: {
      sky: 0.026, ground: 0.008, near: 2.8,
      boxes: [
        // Boxes end above the horizon: the floor would show their outlines from low down.
        // Warm from above and the right, cool from the left and behind: dark things get their shape from the difference.
        { az: -16, el: 58, w: 66, h: 24, power: 8, color: '#fff3e4', fade: 0.55 },
        { az: -70, el: 25, w: 13, h: 56, power: 9.5, color: '#e6efff', fade: 0.5 },
        { az: 64, el: 24, w: 10, h: 52, power: 7.5, color: '#ffe6cd', fade: 0.5 },
        { az: 24, el: 16, w: 9, h: 46, power: 5, color: '#f0f5ff', fade: 0.6 },
        { az: 166, el: 32, w: 62, h: 15, power: 6.5, color: '#d2e2ff', fade: 0.6 },
        { az: -128, el: 34, w: 16, h: 34, power: 4.5, color: '#dfeaff', fade: 0.7 },
        { az: 10, el: 6, w: 84, h: 38, power: 0.75, fade: 1 }
      ]
    },
    exposure: 0.8, bloom: 0.06, view: 'agx-contrast', wall: ['#5a5e64', '#090a0c'], floor: { color: '#17191c', roughness: 0.55, specular: 0.03 }
  },
  // White room: products and catalogues.
  light: {
    light: {
      sky: 0.62, ground: 0.42,
      boxes: [
        { az: -20, el: 62, w: 100, h: 56, power: 2.4, fade: 0.8 },
        { az: -80, el: 16, w: 40, h: 90, power: 1.9, fade: 0.7 },
        { az: 78, el: 14, w: 22, h: 90, power: 1.5, fade: 0.7 },
        { az: 165, el: 28, w: 60, h: 40, power: 1.6, fade: 0.8 }
      ]
    },
    exposure: -0.1, view: 'neutral', wall: ['#f4f5f6', '#cfd3d8'], floor: { color: '#e9ebed', roughness: 0.6, specular: 0.4 }
  },
  // Only edges and one hard-working key: a silhouette with a story.
  dramatic: {
    light: {
      sky: 0.008, ground: 0.004,
      boxes: [
        { az: -118, el: 26, w: 22, h: 100, power: 16, fade: 0.55 },
        { az: 128, el: 18, w: 16, h: 90, power: 13, fade: 0.55 },
        { az: -34, el: 72, w: 46, h: 24, power: 6.5, fade: 0.8 },
        { az: 52, el: -4, w: 9, h: 60, power: 1.6, fade: 0.8 }
      ]
    },
    exposure: 0.3, view: 'agx', wall: ['#1c1f24', '#050506'], floor: { color: '#101113', roughness: 0.28, specular: 0.4 }
  },
  // Late sun on one side, a cool window on the other.
  warm: {
    light: {
      sky: 0.07, ground: 0.05, tint: '#f3e6d6',
      boxes: [
        { az: -58, el: 34, w: 58, h: 58, power: 6.4, color: '#ffd2a1', fade: 0.8 },
        { az: 74, el: 14, w: 28, h: 90, power: 3.2, color: '#a9c4ff', fade: 0.6 },
        { az: 160, el: 30, w: 34, h: 60, power: 6, color: '#ffc58c', fade: 0.6 },
        { az: 0, el: 80, w: 70, h: 40, power: 1.8, fade: 0.9 }
      ]
    },
    exposure: 0.25, view: 'agx', wall: ['#4a4038', '#14100d'], floor: { color: '#171310', roughness: 0.34, specular: 0.4 }
  },
  // Small polished things, black metal above all: something bright to show on every side.
  jewel: {
    light: {
      sky: 0.03, ground: 0.01, near: 3.2,
      boxes: [
        { az: 0, el: 70, w: 84, h: 40, power: 5, color: '#fff6ea', fade: 0.7 },
        // Narrow ones in front draw streaks on brushed and turned faces.
        { az: 32, el: 12, w: 10, h: 66, power: 7.5, color: '#fff1e2', fade: 0.8 },
        { az: -14, el: 30, w: 58, h: 8, power: 6.5, color: '#f6f8ff', fade: 0.8 },
        { az: -46, el: 20, w: 18, h: 60, power: 4.5, color: '#eef3ff', fade: 0.9 },
        // Broad ones behind light the flanks and the top.
        { az: -148, el: 22, w: 38, h: 52, power: 5.5, color: '#eaf0fb', fade: 0.7 },
        { az: 146, el: 22, w: 38, h: 52, power: 5, color: '#fff4e8', fade: 0.7 },
        { az: -96, el: 26, w: 9, h: 60, power: 9, color: '#e8f0ff', fade: 0.5 },
        { az: 98, el: 26, w: 9, h: 60, power: 9, color: '#fff0e0', fade: 0.5 },
        // A faint wide one, or flat faces that look at the camera go black.
        { az: 8, el: 4, w: 100, h: 60, power: 0.22, fade: 1 },
        { az: -20, el: 4, w: 12, h: 54, power: 1.6, color: '#f2f5ff', fade: 0.7 },
        { az: 62, el: 8, w: 18, h: 40, power: 1.8, color: '#fff3e6', fade: 0.95 }
      ]
    },
    exposure: 0.7, bloom: 0.04, view: 'agx-contrast', wall: ['#4a4d53', '#08090b'], floor: { color: '#141518', roughness: 0.5, specular: 0.05 }
  }
}

export const studioLook = (kind: StudioKind): Look => LOOKS[kind]

/** The light of a studio, a little different for every seed (0 leaves it as drawn), with one light in the accent colour if asked. */
export function studioLight(kind: StudioKind, seed = 0, accent?: string): StudioLight {
  const base = LOOKS[kind].light
  let s = (seed * 2654435761) >>> 0
  const wobble = (by: number): number => {
    if (!seed) return 0
    s = Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9
    return (((s ^ (s >>> 13)) >>> 0) / 4294967296 - 0.5) * 2 * by
  }
  // Now and then the key comes from the other side.
  const side = seed && wobble(1) > 0.2 ? -1 : 1
  const boxes = base.boxes.map((b) => ({
    ...b, az: Math.round(side * (b.az + wobble(12))), el: Math.round(b.el + wobble(7)), w: Math.round(b.w * (1 + wobble(0.22))), h: Math.round(b.h * (1 + wobble(0.12))),
    power: Math.round(b.power * (1 + wobble(0.18)) * 100) / 100
  }))
  if (accent) {
    // The rim on the far side takes the colour, so it only touches the edges.
    const rim = boxes.filter((b) => Math.abs(b.az) > 110).sort((a, b) => a.power - b.power)[0]
    if (rim) { rim.color = accent; rim.power = Math.round(rim.power * 130) / 100 }
  }
  return { ...base, boxes }
}

/** Checks soft boxes from a caller. */
export function cleanBoxes(input: unknown): SoftBox[] {
  if (!Array.isArray(input) || !input.length || input.length > 32) throw new Error('boxes must be a list of 1 to 32 soft boxes: { az, el, w, h, power, color, fade }.')
  return input.map((b: Record<string, unknown>, i) => {
    const num = (key: string, or: number, lo: number, hi: number): number => {
      const v = b?.[key]
      if (v === undefined || v === null) return or
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`boxes[${i}].${key} must be a number.`)
      return Math.max(lo, Math.min(hi, v))
    }
    if (typeof b !== 'object' || !b) throw new Error(`boxes[${i}] must be a soft box: { az, el, w, h, power, color, fade }.`)
    if (b.color !== undefined && !/^#[0-9a-f]{6}$/i.test(String(b.color))) throw new Error(`boxes[${i}].color must be a colour such as "#fff1e0".`)
    return { az: num('az', 0, -360, 360), el: num('el', 20, -90, 90), w: num('w', 40, 1, 170), h: num('h', 40, 1, 170), power: num('power', 4, 0, 1000), ...(b.color ? { color: String(b.color) } : {}), fade: num('fade', 0.6, 0.02, 1) }
  })
}

/** The floor set_studio lays: part of the room, not of what is shown in it. */
export const FLOOR_NAME = 'Studio floor'

export const STUDIO_PREFIX = 'studio:'
export const isStudio = (path: string | undefined): boolean => !!path?.startsWith(STUDIO_PREFIX)
export const studioPath = (light: StudioLight): string => STUDIO_PREFIX + JSON.stringify(light)

/** `near` of a studio path, or 0. Asked for at every draw, so the last answer is kept. */
let lastNear = { path: '', near: 0 }
export function studioNear(path: string | undefined): number {
  if (!path || !isStudio(path)) return 0
  if (lastNear.path !== path) {
    let near = 0
    try {
      const v = (JSON.parse(path.slice(STUDIO_PREFIX.length)) as StudioLight).near
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) near = Math.max(1.5, Math.min(100, v))
    } catch { /* studioTexture says what is wrong with it */ }
    lastNear = { path, near }
  }
  return lastNear.near
}

const W = 1024, H = 512, RAD = Math.PI / 180

/** The surroundings a `studio:` path describes, as an equirectangular picture. */
export function studioTexture(path: string): DataTexture {
  let light: StudioLight
  try {
    light = JSON.parse(path.slice(STUDIO_PREFIX.length)) as StudioLight
    if (!Array.isArray(light.boxes)) throw new Error('no boxes')
  } catch {
    throw new Error('This studio light can\'t be read.')
  }
  const n = (v: unknown, or: number, lo: number, hi: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : or)
  const tint = new Color(light.tint ?? '#ffffff'), sky = n(light.sky, 0, 0, 100), ground = n(light.ground, 0, 0, 100)
  const data = new Float32Array(W * H * 3)
  for (let y = 0; y < H; y++) {
    const up = Math.sin(((y + 0.5) / H - 0.5) * Math.PI), k = ground + (sky - ground) * (0.5 + 0.5 * Math.max(-1, Math.min(1, up * 2.5)))
    for (let x = 0; x < W; x++) data.set([tint.r * k, tint.g * k, tint.b * k], (y * W + x) * 3)
  }
  const smooth = (t: number): number => { const c = Math.max(0, Math.min(1, t)); return c * c * (3 - 2 * c) }
  for (const b of light.boxes.slice(0, 32)) {
    const az = n(b.az, 0, -360, 360) * RAD, el = n(b.el, 0, -90, 90) * RAD, c = new Color(b.color ?? '#ffffff'), power = n(b.power, 1, 0, 1000), fade = n(b.fade, 0.5, 0.02, 1)
    const hx = Math.tan((n(b.w, 30, 1, 170) * RAD) / 2), hy = Math.tan((n(b.h, 30, 1, 170) * RAD) / 2)
    // Its middle, its right and its up: x right, y up, z toward the viewer.
    const d = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)], r = [Math.cos(az), 0, -Math.sin(az)], u = [-Math.sin(az) * Math.sin(el), Math.cos(el), -Math.cos(az) * Math.sin(el)]
    for (let y = 0; y < H; y++) {
      const phi = ((y + 0.5) / H - 0.5) * Math.PI, cp = Math.cos(phi), dy = Math.sin(phi)
      for (let x = 0; x < W; x++) {
        const th = ((x + 0.5) / W - 0.5) * 2 * Math.PI, dx = Math.cos(th) * cp, dz = Math.sin(th) * cp
        const f = dx * d[0] + dy * d[1] + dz * d[2]
        if (f <= 0.02) continue
        const px = Math.abs(dx * r[0] + dz * r[2]) / f / hx, py = Math.abs(dx * u[0] + dy * u[1] + dz * u[2]) / f / hy
        if (px >= 1 || py >= 1) continue
        const v = power * smooth((1 - px) / fade) * smooth((1 - py) / fade), i = (y * W + x) * 3
        data[i] += c.r * v
        data[i + 1] += c.g * v
        data[i + 2] += c.b * v
      }
    }
  }
  const half = new Uint16Array(W * H * 4), one = DataUtils.toHalfFloat(1)
  for (let i = 0; i < W * H; i++) {
    for (let k = 0; k < 3; k++) half[i * 4 + k] = DataUtils.toHalfFloat(Math.min(60000, data[i * 3 + k]))
    half[i * 4 + 3] = one
  }
  const t = new DataTexture(half, W, H, RGBAFormat, HalfFloatType)
  t.mapping = EquirectangularReflectionMapping
  t.colorSpace = LinearSRGBColorSpace
  t.minFilter = t.magFilter = LinearFilter
  t.generateMipmaps = false
  t.needsUpdate = true
  return t
}
