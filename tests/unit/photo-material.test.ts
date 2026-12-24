import { test } from 'node:test'
import assert from 'node:assert/strict'
import { photoGraph, photoTile, type Pixels } from '../../src/renderer/src/three/photo-material'
import { cleanGraph } from '../../src/renderer/src/three/nodes'

/** A made-up photo: blobs of two colours with fine grain, lit from the left. */
function photo(w: number, h: number, light = true): Pixels {
  const data = new Uint8ClampedArray(w * h * 4)
  let s = 7
  const rand = (): number => ((s = (s * 16807) % 2147483647) / 2147483647)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const blob = Math.sin(x * 0.07) * Math.cos(y * 0.05 + 1) > 0
      const grain = 0.85 + 0.3 * rand()
      const lit = light ? 0.35 + 0.65 * (x / w) : 1
      const base = blob ? [190, 120, 80] : [120, 140, 170]
      for (let c = 0; c < 3; c++) data[(y * w + x) * 4 + c] = base[c] * grain * lit
      data[(y * w + x) * 4 + 3] = 255
    }
  }
  return { data, width: w, height: h }
}

const lum = (a: Uint8ClampedArray, i: number): number => 0.2126 * a[i * 4] + 0.7152 * a[i * 4 + 1] + 0.0722 * a[i * 4 + 2]

test('the tile repeats without a seam: across the wrap it changes no more than inside it', () => {
  const t = photoTile(photo(300, 200), { size: 128 })
  assert.equal(t.albedo.length, 128 * 128 * 4)
  const n = t.size
  let inside = 0, wrap = 0
  for (let i = 0; i < n; i++) {
    inside += Math.abs(lum(t.albedo, i * n + n / 2) - lum(t.albedo, i * n + n / 2 - 1)) + Math.abs(lum(t.albedo, (n / 2) * n + i) - lum(t.albedo, (n / 2 - 1) * n + i))
    wrap += Math.abs(lum(t.albedo, i * n) - lum(t.albedo, i * n + n - 1)) + Math.abs(lum(t.albedo, i) - lum(t.albedo, (n - 1) * n + i))
  }
  assert.ok(wrap < inside * 1.25, `wrap ${wrap.toFixed(0)} vs inside ${inside.toFixed(0)}`)
  // A photo that doesn't wrap at all, for comparison: its raw edges differ a lot.
  const raw = photoTile(photo(300, 200), { size: 128, flatten: 0 })
  assert.ok(raw.albedo.some((v, i) => v !== t.albedo[i]))
})

test('the light the photo was taken in is taken out', () => {
  const side = (a: Uint8ClampedArray, n: number, left: boolean): number => {
    let sum = 0
    for (let y = 0; y < n; y++) for (let x = left ? 0 : n / 2; x < (left ? n / 2 : n); x++) sum += lum(a, y * n + x)
    return sum / (n * n / 2)
  }
  const kept = photoTile(photo(256, 256), { size: 128, flatten: 0 })
  const flat = photoTile(photo(256, 256), { size: 128 })
  const before = Math.abs(side(kept.albedo, 128, true) - side(kept.albedo, 128, false))
  const after = Math.abs(side(flat.albedo, 128, true) - side(flat.albedo, 128, false))
  assert.ok(after < before * 0.35, `left/right difference ${before.toFixed(1)} → ${after.toFixed(1)}`)
})

test('the relief is mid grey on average and follows the fine detail', () => {
  const t = photoTile(photo(200, 200, false), { size: 64 })
  let sum = 0, lo = 255, hi = 0
  for (let i = 0; i < 64 * 64; i++) {
    sum += t.height[i * 4]
    lo = Math.min(lo, t.height[i * 4]); hi = Math.max(hi, t.height[i * 4])
  }
  assert.ok(Math.abs(sum / 4096 - 128) < 12, `mean ${sum / 4096}`)
  assert.ok(hi - lo > 60, 'it has relief')
  assert.match(t.color, /^#[0-9a-f]{6}$/)
})

test('a small photo is scaled up, and the graph is a valid material graph', () => {
  const t = photoTile(photo(20, 40), { size: 32 })
  assert.equal(t.size, 32)
  const g = photoGraph({ albedo: 'pabcdef', height: 'pbcdefg', repeat: 3, roughness: 0.5 })
  const clean = cleanGraph(g, (c) => c)
  assert.equal(clean.nodes.length, 4)
  assert.equal(clean.links.length, 4)
  const rough = clean.nodes.find((n) => n.id === 'rough')!
  assert.ok((rough.params!.to_min as number) > (rough.params!.to_max as number), 'low relief is rougher')
})
