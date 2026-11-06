import { createCanvas, ctx2d } from './geom'

// Deterministic PRNG so textures look the same every launch.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Value noise with a few octaves, returned as an alpha-only tile. Used as
 * "paper tooth": drawn with destination-out it knocks holes into strokes.
 */
function noiseTile(size: number, seed: number, octaves: number[], strength: number, bias: number): HTMLCanvasElement {
  const rand = mulberry32(seed)
  const field = new Float32Array(size * size)
  for (const [cellSize, weight] of octaves.map((o, i) => [o, 1 / (i + 1)] as const)) {
    const cells = Math.max(1, Math.round(size / cellSize))
    const grid = new Float32Array((cells + 1) * (cells + 1))
    for (let i = 0; i < grid.length; i++) grid[i] = rand()
    // Wrap so the tile repeats seamlessly.
    for (let i = 0; i <= cells; i++) {
      grid[i * (cells + 1) + cells] = grid[i * (cells + 1)]
      grid[cells * (cells + 1) + i] = grid[i]
    }
    for (let y = 0; y < size; y++) {
      const gy = (y / size) * cells
      const iy = Math.floor(gy), fy = gy - iy
      const sy = fy * fy * (3 - 2 * fy)
      for (let x = 0; x < size; x++) {
        const gx = (x / size) * cells
        const ix = Math.floor(gx), fx = gx - ix
        const sx = fx * fx * (3 - 2 * fx)
        const g = (cx: number, cy: number): number => grid[cy * (cells + 1) + cx]
        const top = g(ix, iy) + (g(ix + 1, iy) - g(ix, iy)) * sx
        const bot = g(ix, iy + 1) + (g(ix + 1, iy + 1) - g(ix, iy + 1)) * sx
        field[y * size + x] += (top + (bot - top) * sy) * weight
      }
    }
  }
  let min = Infinity, max = -Infinity
  for (const v of field) {
    if (v < min) min = v
    if (v > max) max = v
  }
  const c = createCanvas(size, size)
  const ctx = ctx2d(c)
  const img = ctx.createImageData(size, size)
  for (let i = 0; i < field.length; i++) {
    const n = (field[i] - min) / (max - min || 1)
    const a = Math.max(0, Math.min(1, (n - bias) / (1 - bias))) * strength
    img.data[i * 4 + 3] = Math.round(a * 255)
  }
  ctx.putImageData(img, 0, 0)
  return c
}

const cache = new Map<string, HTMLCanvasElement>()

function cached(key: string, make: () => HTMLCanvasElement): HTMLCanvasElement {
  let c = cache.get(key)
  if (!c) {
    c = make()
    cache.set(key, c)
  }
  return c
}

/** Coarse waxy tooth for crayon. */
export const crayonGrain = (): HTMLCanvasElement =>
  cached('crayon', () => noiseTile(256, 7, [2, 5, 11], 1, 0.38))

/** Fine graphite tooth for the natural pencil. */
export const pencilGrain = (): HTMLCanvasElement =>
  cached('pencil', () => noiseTile(256, 13, [1.5, 3], 0.9, 0.42))

/** Large soft pigment granulation for watercolor. */
export const watercolorGrain = (): HTMLCanvasElement =>
  cached('watercolor', () => noiseTile(512, 29, [48, 18, 6], 0.55, 0.2))

/** Canvas weave used to give oil strokes a little texture. */
export const canvasGrain = (): HTMLCanvasElement =>
  cached('canvas', () => noiseTile(256, 41, [3, 1.5], 0.35, 0.3))

export { mulberry32 }
