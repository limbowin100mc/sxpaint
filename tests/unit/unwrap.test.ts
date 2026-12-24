import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import createXAtlas from 'xatlas-wasm'
import { BoxGeometry, SphereGeometry, type BufferGeometry } from 'three'
import { apartBy, forNewPoints, unwrapArrays } from '../../src/renderer/src/three/uv-unwrap'

const module = createXAtlas({ wasmBinary: readFileSync(join(process.cwd(), 'node_modules', 'xatlas-wasm', 'dist', 'xatlas.wasm')) })

const arrays = (g: BufferGeometry) => ({
  positions: g.getAttribute('position').array as Float32Array,
  normals: g.getAttribute('normal').array as Float32Array,
  indices: Uint32Array.from(g.index!.array as ArrayLike<number>)
})

/** How many texels of a coarse grid more than one triangle covers. */
function overlaps(uvs: Float32Array, indices: Uint32Array, n = 256): number {
  const grid = new Uint16Array(n * n)
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]].map((i) => [uvs[i * 2] * n, uvs[i * 2 + 1] * n])
    const minX = Math.floor(Math.min(a[0], b[0], c[0])), maxX = Math.ceil(Math.max(a[0], b[0], c[0]))
    const minY = Math.floor(Math.min(a[1], b[1], c[1])), maxY = Math.ceil(Math.max(a[1], b[1], c[1]))
    const edge = (p: number[], q: number[], x: number, y: number) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0])
    const area = edge(a, b, c[0], c[1])
    for (let y = Math.max(0, minY); y < Math.min(n, maxY); y++)
      for (let x = Math.max(0, minX); x < Math.min(n, maxX); x++) {
        const px = x + 0.5, py = y + 0.5
        const w0 = edge(b, c, px, py) / area, w1 = edge(c, a, px, py) / area, w2 = edge(a, b, px, py) / area
        // Strictly inside, so neighbours sharing an edge don't count twice.
        if (w0 > 0.02 && w1 > 0.02 && w2 > 0.02) grid[y * n + x]++
      }
  }
  let twice = 0
  for (const v of grid) if (v > 1) twice++
  return twice
}

test('a box unwraps into six islands that fit the square without overlapping', async () => {
  const xa = await module
  const out = unwrapArrays(xa, arrays(new BoxGeometry(200, 100, 50)), { resolution: 512 })
  assert.equal(out.charts, 6)
  assert.equal(out.indices.length, 36)
  for (const v of out.uvs) assert.ok(v >= 0 && v <= 1, `uv ${v} is inside the square`)
  assert.equal(overlaps(out.uvs, out.indices), 0)
  assert.ok(out.utilization > 0.4, `the islands fill the square well enough (${out.utilization})`)
  // Texel density follows true size: the 200 x 100 face gets 4x the area of the 100 x 50 one.
  const area = (t: number) => {
    const [a, b, c] = [out.indices[t], out.indices[t + 1], out.indices[t + 2]]
    return Math.abs((out.uvs[b * 2] - out.uvs[a * 2]) * (out.uvs[c * 2 + 1] - out.uvs[a * 2 + 1]) - (out.uvs[c * 2] - out.uvs[a * 2]) * (out.uvs[b * 2 + 1] - out.uvs[a * 2 + 1])) / 2
  }
  // BoxGeometry faces: +x, -x (100 x 50), +y, -y (200 x 50), +z, -z (200 x 100).
  const front = area(24) + area(27), side = area(0) + area(3)
  assert.ok(Math.abs(front / side - 4) < 0.6, `front/side texel area ${front / side}`)
})

test('a sphere unwraps with every vertex kept and nothing overlapping', async () => {
  const xa = await module
  const g = new SphereGeometry(1, 48, 24)
  const out = unwrapArrays(xa, arrays(g), { resolution: 1024 })
  assert.ok(out.positions.length / 3 >= g.getAttribute('position').count * 0.5)
  assert.equal(overlaps(out.uvs, out.indices, 512), 0)
  assert.ok(out.charts >= 1 && out.charts < 80, `${out.charts} islands`)
})

test('a layout that overlaps scores high, an unwrapped one about 0', async () => {
  const { layoutOverlap } = await import('../../src/renderer/src/three/uv-unwrap')
  const g = new BoxGeometry(1, 1, 1)
  // Three.js boxes give every face the whole square: they all overlap.
  assert.ok(layoutOverlap(g.getAttribute('uv').array as Float32Array, Uint32Array.from(g.index!.array as ArrayLike<number>)) > 0.5)
  const xa = await module
  const out = unwrapArrays(xa, { ...arrays(g), uvs: g.getAttribute('uv').array as Float32Array })
  assert.ok(layoutOverlap(out.uvs, out.indices) < 0.01)
  assert.ok(out.oldUvs && out.oldUvs.length === out.uvs.length, 'old UVs are carried through')
})

test('what belongs to the points follows them into the new layout, and points a shape key parts are not joined', async () => {
  const xa = await module
  // Loose triangles: every corner of the box is there several times.
  const g = new BoxGeometry(1, 1, 1, 3, 3, 3).toNonIndexed()
  const positions = g.getAttribute('position').array as Float32Array, normals = g.getAttribute('normal').array as Float32Array
  const n = positions.length / 3
  // A key that pushes each triangle its own way: corners that share a place in the basis part in it.
  const key = positions.map((v, i) => v + 0.1 * Math.sin(Math.floor(i / 9) * 7 + (i % 3)))
  const apart = apartBy([{ values: key, each: 3 }], n)!
  const out = unwrapArrays(xa, { positions, normals, apart })
  const moved = forNewPoints(key, out.source, 3)
  assert.equal(moved.length, out.positions.length)
  // Every triangle of the key is still one of the key's own triangles.
  const corners = (a: ArrayLike<number>, at: number[]): string => at.map((i) => [0, 1, 2].map((c) => a[i * 3 + c].toFixed(5)).join()).sort().join('|')
  const own = new Set(Array.from({ length: n / 3 }, (_, t) => corners(key, [t * 3, t * 3 + 1, t * 3 + 2])))
  for (let t = 0; t < out.indices.length; t += 3) assert.ok(own.has(corners(moved, [...out.indices.subarray(t, t + 3)])), `triangle ${t / 3} of the key came apart`)
  // Without it the same corners are joined, and the key's triangles with them.
  assert.ok(unwrapArrays(xa, { positions, normals }).positions.length < out.positions.length)
})

test('islands keep their proportions: the faces of a cube come out square', async () => {
  const out = unwrapArrays(await module, arrays(new BoxGeometry(100, 100, 100)), { resolution: 512 })
  for (let t = 0; t < out.indices.length; t += 6) {
    const at = [...out.indices.subarray(t, t + 6)], u = at.map((i) => out.uvs[i * 2]), v = at.map((i) => out.uvs[i * 2 + 1])
    const wide = Math.max(...u) - Math.min(...u), tall = Math.max(...v) - Math.min(...v)
    assert.ok(Math.abs(wide / tall - 1) < 0.03, `${wide} by ${tall}`)
  }
})
