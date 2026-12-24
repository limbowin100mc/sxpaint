// Procedural textures: patterns computed from numbers, baked into square
// pictures that the object's paint coordinates cover once. Every pattern is
// periodic over the square, so it repeats without a seam, and seeded, so the
// same settings always give the same pixels. Plain math, no DOM: the bake
// into canvases lives in materials.ts.

import type { TextureLayer } from './types'

/** A seeded random stream (mulberry32). */
export function seeded(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A hash of three integers to 0..1, the same on every machine. */
function hash3(x: number, y: number, s: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(s | 0, 0x9e3779b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const mod = (a: number, n: number): number => ((a % n) + n) % n
const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)

/** Gradient noise that repeats every `period` cells, about -1..1. */
function periodicNoise(x: number, y: number, period: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y)
  const xf = x - xi, yf = y - yi
  const grad = (ix: number, iy: number, dx: number, dy: number): number => {
    const a = hash3(mod(ix, period), mod(iy, period), seed) * Math.PI * 2
    return Math.cos(a) * dx + Math.sin(a) * dy
  }
  const u = fade(xf), v = fade(yf)
  const n00 = grad(xi, yi, xf, yf), n10 = grad(xi + 1, yi, xf - 1, yf)
  const n01 = grad(xi, yi + 1, xf, yf - 1), n11 = grad(xi + 1, yi + 1, xf - 1, yf - 1)
  const nx0 = n00 + (n10 - n00) * u, nx1 = n01 + (n11 - n01) * u
  return (nx0 + (nx1 - nx0) * v) * 1.41421356
}

/** Layers of noise, each twice as fine and half as strong, 0..1. */
function fbm(u: number, v: number, cells: number, octaves: number, seed: number): number {
  let sum = 0, amp = 0.5, norm = 0, f = cells
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicNoise(u * f, v * f, f, seed + o * 101)
    norm += amp
    amp *= 0.5
    f *= 2
  }
  return Math.max(0, Math.min(1, 0.5 + (sum / norm) * 0.62))
}

/**
 * Distances to the nearest and second-nearest cell points on a grid that
 * wraps every `n` cells, and the nearest cell's own random value (0..1, the
 * same wherever in the cell, and across the wrap).
 */
function voronoiAt(u: number, v: number, n: number, seed: number): [number, number, number] {
  const x = u * n, y = v * n
  const xi = Math.floor(x), yi = Math.floor(y)
  let d1 = 9, d2 = 9, cell = 0
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cy = yi + j
      const wx = mod(cx, n), wy = mod(cy, n)
      const px = cx + hash3(wx, wy, seed), py = cy + hash3(wx, wy, seed + 7)
      const d = Math.hypot(px - x, py - y)
      if (d < d1) {
        d2 = d1
        d1 = d
        cell = wy * n + wx
      } else if (d < d2) d2 = d
    }
  }
  return [d1, d2, cell]
}

/**
 * A Voronoi layer's `detail` picks what it gives: 0 the distance to the
 * cell's point (cells), 1 the cracks between cells, and -1 (from the node
 * graph only; a texture stack's detail never goes below 0) one random value
 * per cell, for chips that each take one colour.
 */
export const VORONOI_RANDOM = -1

/** A direction with whole-number repeats across the square, close to `angle`, so the pattern still tiles. */
export function tilingVector(repeats: number, angleDeg: number): [number, number] {
  const a = (angleDeg * Math.PI) / 180
  let kx = Math.round(repeats * Math.cos(a)), ky = Math.round(repeats * Math.sin(a))
  if (kx === 0 && ky === 0) kx = 1
  return [kx, ky]
}

export interface Scratch {
  /** Where it starts, 0..1 across and down the square. */
  x: number
  y: number
  /** Its direction (radians) and its length as a share of the square. */
  angle: number
  length: number
  /** 0..1, at its middle. */
  depth: number
}

/** The scratches of a texture layer, always the same for the same settings. */
export function scratchLines(t: TextureLayer): Scratch[] {
  const rnd = seeded(Math.round(t.seed ?? 1) * 7919 + 17)
  const count = Math.round(Math.max(1, Math.min(256, Math.round(t.scale ?? 4))) * 18)
  const base = ((t.angle ?? 0) * Math.PI) / 180
  const out: Scratch[] = []
  for (let k = 0; k < count; k++) {
    const x = rnd(), y = rnd()
    // Mostly one way, as wear from use is, with some strays.
    const angle = base + (rnd() - 0.5) * (rnd() < 0.8 ? 0.5 : 3)
    const length = 0.03 + rnd() * 0.12
    out.push({ x, y, angle, length, depth: 0.35 + rnd() * 0.65 })
  }
  return out
}

/** The 0..1 value of a texture layer at each pixel of a `size` x `size` square, rows top to bottom. */
export function textureValues(t: TextureLayer, size: number): Float32Array {
  const out = new Float32Array(size * size)
  const seed = Math.round(t.seed ?? 1) * 7919 + 17
  const scale = Math.max(1, Math.min(256, Math.round(t.scale ?? 4)))
  const angle = t.angle ?? 0
  const at = (fn: (u: number, v: number) => number): Float32Array => {
    for (let y = 0; y < size; y++) {
      const v = (y + 0.5) / size
      for (let x = 0; x < size; x++) out[y * size + x] = fn((x + 0.5) / size, v)
    }
    return out
  }
  switch (t.kind) {
    case 'noise': {
      const octaves = Math.max(1, Math.min(8, Math.round(t.detail ?? 4)))
      return at((u, v) => fbm(u, v, scale, octaves, seed))
    }
    case 'voronoi': {
      const detail = t.detail ?? 0
      if (detail < 0) {
        // Random: each cell one value, hashed from the cell (seeded apart from where its point sits).
        return at((u, v) => hash3(voronoiAt(u, v, scale, seed)[2], 0, seed + 31))
      }
      const cracks = detail >= 0.5
      return at((u, v) => {
        const [d1, d2] = voronoiAt(u, v, scale, seed)
        // Cells: distance to the cell's own point. Cracks: how close to the border between two cells.
        return cracks ? Math.min(1, (d2 - d1) * 4) : Math.min(1, d1 / 0.85)
      })
    }
    case 'wave': {
      const [kx, ky] = tilingVector(scale, angle)
      const warp = Math.max(0, Math.min(8, t.detail ?? 0))
      return at((u, v) => {
        const w = warp > 0 ? (fbm(u, v, 3, 3, seed) - 0.5) * warp : 0
        return 0.5 + 0.5 * Math.sin(Math.PI * 2 * (kx * u + ky * v + w))
      })
    }
    case 'checker': {
      const [kx, ky] = tilingVector(scale, angle)
      return at((u, v) => {
        // Two families of lines at right angles, both whole repeats across the square.
        const a = Math.floor(2 * (kx * u + ky * v)), b = Math.floor(2 * (-ky * u + kx * v))
        return mod(a + b, 2)
      })
    }
    case 'brick': {
      const rows = scale
      // Bricks twice as long as they are tall: half as many across as there are rows.
      const across = Math.max(1, Math.round(rows / 2))
      const mortar = Math.max(0.01, Math.min(0.4, 0.06 * (t.detail ?? 1)))
      return at((u, v) => {
        const ry = v * rows, row = Math.floor(ry)
        const rx = u * across + (row % 2) * 0.5, col = Math.floor(rx)
        const fx = rx - col, fy = ry - row
        // Mortar measured in brick heights, so the joints are as wide across as along.
        const edge = Math.min(fx * 2, (1 - fx) * 2, fy, 1 - fy)
        if (edge < mortar) return 0
        return 0.62 + 0.38 * hash3(mod(col, across), mod(row, rows), seed)
      })
    }
    case 'scratches': {
      out.fill(0)
      for (const { x, y, angle: a, length, depth } of scratchLines(t)) {
        const x0 = x * size, y0 = y * size
        const steps = Math.ceil(size * length)
        for (let s = 0; s <= steps; s++) {
          const px = Math.round(x0 + Math.cos(a) * s), py = Math.round(y0 + Math.sin(a) * s)
          // Thin at the ends.
          const k2 = 1 - Math.abs(s / steps - 0.5) * 2
          const i = mod(py, size) * size + mod(px, size)
          out[i] = Math.max(out[i], depth * (0.4 + 0.6 * k2))
        }
      }
      return out
    }
    default:
      return out.fill(0.5)
  }
}

/**
 * Turns heights (0..1, white high) into a tangent-space normal map, RGB
 * bytes. The edges wrap, so a tiling height map gives a tiling normal map.
 * `strength` is how steep a full step from 0 to 1 is across one pixel's width,
 * relative to the picture's size.
 */
export function heightToNormals(h: Float32Array, size: number, strength: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(size * size * 4)
  const k = strength * size * 0.02
  for (let y = 0; y < size; y++) {
    const up = mod(y - 1, size) * size, down = mod(y + 1, size) * size, row = y * size
    for (let x = 0; x < size; x++) {
      const l = mod(x - 1, size), r = mod(x + 1, size)
      const dx = (h[row + r] - h[row + l]) * k
      // Picture rows run down while paint coordinates run up: heights rising down the picture slope toward -v.
      const dy = (h[up + x] - h[down + x]) * k
      const len = Math.hypot(dx, dy, 1)
      const i = (row + x) * 4
      out[i] = Math.round((0.5 - (0.5 * dx) / len) * 255)
      out[i + 1] = Math.round((0.5 - (0.5 * dy) / len) * 255)
      out[i + 2] = Math.round((0.5 + 0.5 / len) * 255)
      out[i + 3] = 255
    }
  }
  return out
}

function hash4(x: number, y: number, z: number, s: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ Math.imul(s, 1274126177)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295
}

const ease = (t: number): number => t * t * (3 - 2 * t)

/** The same noise as texelNoise (bake.ts) at places on an object: `position` in px, three a place. */
export function surfaceNoise(position: Float32Array, extent: number, scale: number, seed: number): Float32Array {
  const out = new Float32Array(position.length / 3)
  const k = Math.max(0.1, scale) / extent
  for (let i = 0; i < out.length; i++) {
    let amp = 0.5, f = k, sum = 0
    for (let o = 0; o < 4; o++) {
      const x = position[i * 3] * f, y = position[i * 3 + 1] * f, z = position[i * 3 + 2] * f
      const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
      const u = ease(x - xi), v = ease(y - yi), w = ease(z - zi)
      let at = 0
      for (let c = 0; c < 8; c++) {
        const dx = c & 1, dy = (c >> 1) & 1, dz = c >> 2
        at += (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w) * hash4(xi + dx, yi + dy, zi + dz, seed + o)
      }
      sum += amp * at
      amp *= 0.5
      f *= 2.03
    }
    out[i] = sum / 0.9375
  }
  return out
}

/** A colour from a ramp of stops at `t` (0..1), each stop's colour as linear-ish 0..1 RGB. */
export function rampAt(stops: { at: number; rgb: [number, number, number] }[], t: number): [number, number, number] {
  if (!stops.length) return [t, t, t]
  if (t <= stops[0].at) return stops[0].rgb
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i]
    if (t <= b.at) {
      const f = b.at > a.at ? (t - a.at) / (b.at - a.at) : 0
      return [a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f, a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f, a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f]
    }
  }
  return stops[stops.length - 1].rgb
}
