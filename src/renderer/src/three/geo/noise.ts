// Patterns in space, the same on every machine: a value for any spot, so
// neighbouring points get neighbouring values. Written for this app.

/** A hash of whole numbers to 0..1. */
export function hash4(x: number, y: number, z: number, s: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x9e3779b1) ^ Math.imul(s | 0, 0x5f356495)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10)
const G = [[1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0], [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1], [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]]

/** Smooth noise, about -1..1, zero at whole numbers. */
export function noise3(x: number, y: number, z: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), xf = x - xi, yf = y - yi, zf = z - zi
  const g = (i: number, j: number, k: number): number => {
    const v = G[(hash4(xi + i, yi + j, zi + k, seed) * 12) | 0]
    return v[0] * (xf - i) + v[1] * (yf - j) + v[2] * (zf - k)
  }
  const u = fade(xf), v = fade(yf), w = fade(zf), mix = (a: number, b: number, t: number): number => a + (b - a) * t
  return mix(mix(mix(g(0, 0, 0), g(1, 0, 0), u), mix(g(0, 1, 0), g(1, 1, 0), u), v), mix(mix(g(0, 0, 1), g(1, 0, 1), u), mix(g(0, 1, 1), g(1, 1, 1), u), v), w)
}

/** Layers of noise, each finer (`lacunarity`) and weaker (`roughness`) than the last, about -1..1. `detail` may be between whole layers. */
export function fbm3(x: number, y: number, z: number, detail: number, roughness: number, lacunarity: number, seed: number): number {
  let sum = 0, amp = 1, norm = 0, f = 1
  const layers = Math.max(0, Math.min(15, detail))
  for (let o = 0; o <= Math.floor(layers); o++) {
    sum += amp * noise3(x * f, y * f, z * f, seed + o * 131)
    norm += amp
    amp *= roughness
    f *= lacunarity
  }
  const part = layers - Math.floor(layers)
  if (!part) return sum / norm
  const more = (sum + amp * noise3(x * f, y * f, z * f, seed + (Math.floor(layers) + 1) * 131)) / (norm + amp)
  return (sum / norm) * (1 - part) + more * part
}

/** Cells round scattered seeds: how far the nearest is and the next, where it is, and a number of its own. */
export function voronoi3(x: number, y: number, z: number, jitter: number, seed: number, flat: boolean): { d1: number; d2: number; at: [number, number, number]; cell: number } {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  let d1 = Infinity, d2 = Infinity, cell = 0
  const at: [number, number, number] = [0, 0, 0]
  for (let k = flat ? 0 : -1; k <= (flat ? 0 : 1); k++) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const cx = xi + i, cy = yi + j, cz = flat ? 0 : zi + k
    const px = cx + 0.5 + (hash4(cx, cy, cz, seed) - 0.5) * jitter, py = cy + 0.5 + (hash4(cx, cy, cz, seed + 17) - 0.5) * jitter, pz = flat ? 0 : cz + 0.5 + (hash4(cx, cy, cz, seed + 41) - 0.5) * jitter
    const d = Math.hypot(px - x, py - y, flat ? 0 : pz - z)
    if (d < d1) {
      d2 = d1
      d1 = d
      at[0] = px
      at[1] = py
      at[2] = pz
      cell = hash4(cx, cy, cz, seed + 97)
    } else if (d < d2) d2 = d
  }
  return { d1, d2, at, cell }
}

/** Random numbers in order from one seed. */
export function stream(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A number of its own for every (id, seed), 0..1. */
export const random = (id: number, seed: number, k = 0): number => hash4(id, seed, k, 0x2545f491)
