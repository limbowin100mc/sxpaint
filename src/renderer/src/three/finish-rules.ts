// What check_finish measures, as plain functions.

import { Box3, Color, Vector3 } from 'three'

/** How strongly coloured and how light, 0 to 1. */
export function colourOf(hex: string): { chroma: number; light: number; hue: number } {
  const c = new Color(hex), srgb = c.getRGB({ r: 0, g: 0, b: 0 }, 'srgb'), hi = Math.max(srgb.r, srgb.g, srgb.b), lo = Math.min(srgb.r, srgb.g, srgb.b)
  return { chroma: hi - lo, light: (hi + lo) / 2, hue: c.getHSL({ h: 0, s: 0, l: 0 }).h * 360 }
}

export interface PartFacts { name: string; color: string; metal: boolean; look: string; area: number; size: number; soft: boolean }

/** Colour that stands out while staying the exception: strong, and on a small share of the surface. */
export function accentOf(parts: PartFacts[]): { share: number; names: string[] } {
  const all = parts.reduce((n, p) => n + p.area, 0) || 1, strong = parts.filter((p) => colourOf(p.color).chroma > 0.38)
  return { share: strong.reduce((n, p) => n + p.area, 0) / all, names: strong.map((p) => p.name) }
}

/** What a small picture shows: how much of the frame the object fills, its range of light, how much there is to see on it. */
export function readPicture(px: Uint8ClampedArray, w: number, h: number): { fill: number; low: number; high: number; clipped: number; detail: number } {
  const lum = new Float32Array(w * h), on = new Uint8Array(w * h), values: number[] = []
  let clipped = 0
  for (let i = 0; i < w * h; i++) {
    if (px[i * 4 + 3] < 200) continue
    on[i] = 1
    lum[i] = (0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2]) / 255
    values.push(lum[i])
    if (lum[i] > 0.985) clipped++
  }
  if (!values.length) return { fill: 0, low: 0, high: 0, clipped: 0, detail: 0 }
  values.sort((a, b) => a - b)
  let edges = 0
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    if (!on[i] || !on[i + 1] || !on[i + w]) continue
    if (Math.abs(lum[i] - lum[i + 1]) + Math.abs(lum[i] - lum[i + w]) > 0.07) edges++
  }
  return { fill: values.length / (w * h), low: values[Math.floor(values.length * 0.05)], high: values[Math.floor(values.length * 0.97)], clipped: clipped / values.length, detail: edges / values.length }
}

/** Whether something would stay up: its middle is above what it stands on. */
export function standing(points: Float32Array, box: Box3): boolean {
  const size = box.getSize(new Vector3()), reach = box.min.y + size.y * 0.012, foot = new Box3()
  for (let i = 0; i < points.length; i += 3) if (points[i + 1] <= reach) foot.expandByPoint(new Vector3(points[i], 0, points[i + 2]))
  if (foot.isEmpty()) return false
  const mid = box.getCenter(new Vector3()), f = foot.getSize(new Vector3())
  // Wide enough both ways, too: a ball or a wheel on edge touches at a point or a line.
  return mid.x > foot.min.x && mid.x < foot.max.x && mid.z > foot.min.z && mid.z < foot.max.z && f.x > size.x * 0.12 && f.z > size.z * 0.12
}
