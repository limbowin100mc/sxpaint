// A material from a photo: the picture becomes a square tile that repeats
// without a seam, with the light it was taken in taken out, plus a relief map
// from its fine detail. A node graph then puts the tile on as colour, the
// relief as bump, and roughness that is rougher in the cracks.
//
// Pure maths on pixel arrays, so it runs in the unit tests; the API turns the
// arrays into pictures.

import type { NodeGraph } from './nodes'

export interface Pixels {
  data: Uint8ClampedArray | Uint8Array
  width: number
  height: number
}

export interface PhotoTile {
  size: number
  /** RGBA, sRGB: the surface colour, flattened and seamless. */
  albedo: Uint8ClampedArray
  /** RGBA grey: 0.5 is the mean surface, lighter stands up. */
  height: Uint8ClampedArray
  /** The tile's average colour. */
  color: string
}

const toLinear = (v: number): number => {
  const c = v / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}
const toSrgb = (c: number): number => {
  const v = Math.max(0, Math.min(1, c))
  return 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)
}

/** The centred square of `src`, `size` across, in linear light (3 floats a pixel). */
function square(src: Pixels, size: number): Float32Array {
  const side = Math.min(src.width, src.height)
  const ox = (src.width - side) / 2, oy = (src.height - side) / 2
  const scale = side / size
  const lut = new Float32Array(256)
  for (let i = 0; i < 256; i++) lut[i] = toLinear(i)
  const out = new Float32Array(size * size * 3)
  const at = (x: number, y: number, c: number): number => {
    const xi = Math.max(0, Math.min(src.width - 1, x)), yi = Math.max(0, Math.min(src.height - 1, y))
    return lut[src.data[(yi * src.width + xi) * 4 + c]]
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 3
      if (scale > 1) {
        // Shrinking: the average of the pixels this one covers.
        const x0 = Math.floor(ox + x * scale), x1 = Math.max(x0 + 1, Math.floor(ox + (x + 1) * scale))
        const y0 = Math.floor(oy + y * scale), y1 = Math.max(y0 + 1, Math.floor(oy + (y + 1) * scale))
        let r = 0, g = 0, b = 0, n = 0
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { r += at(xx, yy, 0); g += at(xx, yy, 1); b += at(xx, yy, 2); n++ }
        out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n
      } else {
        // Growing: bilinear.
        const fx = ox + (x + 0.5) * scale - 0.5, fy = oy + (y + 0.5) * scale - 0.5
        const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0
        for (let c = 0; c < 3; c++) {
          const top = at(x0, y0, c) * (1 - tx) + at(x0 + 1, y0, c) * tx
          const bottom = at(x0, y0 + 1, c) * (1 - tx) + at(x0 + 1, y0 + 1, c) * tx
          out[o + c] = top * (1 - ty) + bottom * ty
        }
      }
    }
  }
  return out
}

/**
 * A blur of one channel (three box passes, close to a Gaussian). Wrapped
 * round for a tile that repeats; mirrored at the edges for one that doesn't
 * yet, so light falling across a photo isn't blended with its other side.
 */
export function blurWrap(v: Float32Array, size: number, radius: number, wrap = true): Float32Array {
  const r = Math.max(1, Math.round(radius))
  let a = Float32Array.from(v)
  let b = new Float32Array(v.length)
  for (let pass = 0; pass < 3; pass++) {
    for (const horizontal of [true, false]) {
      for (let line = 0; line < size; line++) {
        const idx = (i: number): number => {
          let k: number
          if (wrap) k = ((i % size) + size) % size
          else {
            const p = 2 * size
            k = ((i % p) + p) % p
            if (k >= size) k = p - 1 - k
          }
          return horizontal ? line * size + k : k * size + line
        }
        let sum = 0
        for (let i = -r; i <= r; i++) sum += a[idx(i)]
        for (let i = 0; i < size; i++) {
          b[idx(i)] = sum / (2 * r + 1)
          sum += a[idx(i + r + 1)] - a[idx(i - r)]
        }
      }
      ;[a, b] = [b, a]
    }
  }
  return a
}

/** 0 at the tile's edges, 1 from a quarter in: how much of the unshifted picture shows. */
function edgeWeight(i: number, size: number): number {
  const d = Math.min(i + 0.5, size - i - 0.5) / (size * 0.25)
  const t = Math.max(0, Math.min(1, d))
  return t * t * (3 - 2 * t)
}

/**
 * Makes `rgb` repeat without a seam: blended with itself shifted by half, the
 * shifted copy showing at the edges (where it runs on across the wrap) and the
 * picture itself in the middle (where the shifted copy has its seam). Once
 * across, then once down.
 */
function seamless(rgb: Float32Array, size: number): Float32Array {
  const half = size >> 1
  let src = rgb
  for (const across of [true, false]) {
    const out = new Float32Array(src.length)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const w = edgeWeight(across ? x : y, size)
        const sx = across ? (x + half) % size : x, sy = across ? y : (y + half) % size
        const o = (y * size + x) * 3, s = (sy * size + sx) * 3
        for (let c = 0; c < 3; c++) out[o + c] = src[o + c] * w + src[s + c] * (1 - w)
      }
    }
    src = out
  }
  return src
}

const luma = (rgb: Float32Array, n: number): Float32Array => {
  const l = new Float32Array(n)
  for (let i = 0; i < n; i++) l[i] = 0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2]
  return l
}

/**
 * The tile for a photo. `flatten` (0 to 1) is how much of the photo's own
 * lighting (broad shading across it) is taken out.
 */
export function photoTile(src: Pixels, opts: { size?: number; flatten?: number } = {}): PhotoTile {
  const size = Math.max(16, Math.min(2048, Math.round(opts.size ?? 512)))
  const n = size * size
  let rgb = square(src, size)

  // The light it was taken in: brightness blurred broadly, divided out.
  const flatten = Math.max(0, Math.min(1, opts.flatten ?? 1))
  if (flatten > 0) {
    const broad = blurWrap(luma(rgb, n), size, size / 6, false)
    let mean = 0
    for (let i = 0; i < n; i++) mean += broad[i]
    mean /= n
    for (let i = 0; i < n; i++) {
      const gain = Math.pow(mean / Math.max(1e-4, broad[i]), flatten)
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.min(1, rgb[i * 3 + c] * gain)
    }
  }
  rgb = seamless(rgb, size)

  // Relief: the fine detail of brightness, around mid grey, a little softened.
  const l = blurWrap(luma(rgb, n), size, 1)
  const coarse = blurWrap(l, size, size / 24)
  const detail = new Float32Array(n)
  let sq = 0
  for (let i = 0; i < n; i++) {
    detail[i] = l[i] - coarse[i]
    sq += detail[i] * detail[i]
  }
  const spread = Math.sqrt(sq / n) || 1
  const albedo = new Uint8ClampedArray(n * 4)
  const height = new Uint8ClampedArray(n * 4)
  let r = 0, g = 0, b = 0
  for (let i = 0; i < n; i++) {
    albedo[i * 4] = toSrgb(rgb[i * 3])
    albedo[i * 4 + 1] = toSrgb(rgb[i * 3 + 1])
    albedo[i * 4 + 2] = toSrgb(rgb[i * 3 + 2])
    albedo[i * 4 + 3] = 255
    r += rgb[i * 3]; g += rgb[i * 3 + 1]; b += rgb[i * 3 + 2]
    const h = 255 * Math.max(0, Math.min(1, 0.5 + detail[i] / (5 * spread)))
    height[i * 4] = height[i * 4 + 1] = height[i * 4 + 2] = h
    height[i * 4 + 3] = 255
  }
  const hex = (v: number): string => Math.round(toSrgb(v / n)).toString(16).padStart(2, '0')
  return { size, albedo, height, color: `#${hex(r)}${hex(g)}${hex(b)}` }
}

/**
 * The node graph for a photo tile: the colour picture as colour, the relief as
 * bump, and roughness around `roughness`, rougher where the relief is low.
 */
export function photoGraph(p: { albedo: string; height: string; repeat?: number; roughness?: number; bump?: number }): NodeGraph {
  const repeat = Math.max(1, Math.min(64, Math.round(p.repeat ?? 2)))
  const r = Math.max(0, Math.min(1, p.roughness ?? 0.6))
  const spread = 0.14
  return {
    nodes: [
      { id: 'photo', type: 'image', x: 20, y: 20, params: { picture: p.albedo, repeat } },
      { id: 'relief', type: 'image', x: 20, y: 240, params: { picture: p.height, repeat } },
      { id: 'rough', type: 'map_range', x: 260, y: 240, params: { from_min: 0, from_max: 1, to_min: Math.min(1, r + spread), to_max: Math.max(0, r - spread) } },
      { id: 'output', type: 'output', x: 500, y: 60, params: { strength: Math.max(0, Math.min(1, p.bump ?? 0.35)) } }
    ],
    links: [
      { from: 'photo', to: 'output', input: 'color' },
      { from: 'relief', to: 'rough', input: 'value' },
      { from: 'rough', to: 'output', input: 'roughness' },
      { from: 'relief', to: 'output', input: 'bump' }
    ]
  }
}
