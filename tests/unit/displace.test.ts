// Raised detail: the surface stays closed, goes as far as it says, and costs no more than it may.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BoxGeometry, CylinderGeometry, PlaneGeometry, SphereGeometry, type BufferGeometry } from 'three'
import { flipRows, heightInput, heightLayer, heightSize, heightsOf, raiseAgain, raiseSurface, sampleHeight, spreadValues, spreadWeights, surfaceMeasure, type HeightMap, type Raised, type RaiseMesh, type RaiseSettings } from '../../src/renderer/src/three/displace'
import { objectGeometry } from '../../src/renderer/src/three/build'
import type { NodeGraph } from '../../src/renderer/src/three/nodes'
import type { ObjectData, TextureLayer } from '../../src/renderer/src/three/types'

const meshOf = (g: BufferGeometry): RaiseMesh => ({
  position: g.getAttribute('position').array as Float32Array,
  normal: g.getAttribute('normal').array as Float32Array,
  uv: g.getAttribute('uv').array as Float32Array,
  index: g.index ? Uint32Array.from(g.index.array) : null,
  groups: g.groups
})
type Size = [number, number, number]
const settings = (o: Partial<RaiseSettings> = {}): RaiseSettings => ({ size: [200, 200, 200], amount: 10, mid: 0.5, detail: 4, scale: 1, weld: true, maxTriangles: 2_000_000, ...o })
const even = (h: number, S = 64): HeightMap => ({ size: S, data: new Float32Array(S * S).fill(h) })
const bricks: TextureLayer[] = [{ kind: 'brick', channel: 'bump', scale: 8, strength: 1 }]
const map = (layers: TextureLayer[], g: BufferGeometry, s: RaiseSettings): HeightMap => heightsOf({ layers }, heightSize(surfaceMeasure(meshOf(g), s.size).perUv, s.detail / s.scale))
const raise = (g: BufferGeometry, layers: TextureLayer[], o: Partial<RaiseSettings> = {}): Raised => {
  const s = settings(o)
  return raiseSurface(meshOf(g), map(layers, g, s), s)!
}

/** Edges that are not walked once each way (holes, cracks), and the volume in true pixels. */
function closed(r: { position: ArrayLike<number>; index: ArrayLike<number> }, size: Size, tol = 1e-3): { open: number; volume: number } {
  const ids = new Map<string, number>()
  const place = Array.from({ length: r.position.length / 3 }, (_, i) => {
    const k = [0, 1, 2].map((c) => Math.round((r.position[i * 3 + c] * size[c]) / tol)).join()
    if (!ids.has(k)) ids.set(k, ids.size)
    return ids.get(k)!
  })
  const edges = new Map<string, number>()
  let volume = 0, open = 0
  for (let t = 0; t < r.index.length; t += 3) {
    const p = [0, 1, 2].map((k) => place[r.index[t + k]])
    for (let k = 0; k < 3; k++) {
      const a = p[k], b = p[(k + 1) % 3]
      if (a === b) continue
      const key = a < b ? `${a}_${b}` : `${b}_${a}`
      edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1))
    }
    const v = [0, 1, 2].map((k) => [0, 1, 2].map((c) => r.position[r.index[t + k] * 3 + c] * size[c]))
    volume += (v[0][0] * (v[1][1] * v[2][2] - v[1][2] * v[2][1]) + v[0][1] * (v[1][2] * v[2][0] - v[1][0] * v[2][2]) + v[0][2] * (v[1][0] * v[2][1] - v[1][1] * v[2][0])) / 6
  }
  for (const n of edges.values()) if (n !== 0) open++
  return { open, volume }
}

test('an even height at the middle changes nothing', () => {
  assert.equal(raiseSurface(meshOf(new BoxGeometry()), even(0.5), settings()), null)
  assert.equal(raiseSurface(meshOf(new BoxGeometry()), even(0.9), settings({ amount: 0 })), null)
})

test('an even height grows a box into a larger box, without more triangles', () => {
  const size: Size = [200, 100, 50]
  const r = raiseSurface(meshOf(new BoxGeometry()), even(1), settings({ size, amount: 10, mid: 0.5 }))!
  assert.equal(r.index.length / 3, 12)
  const c = closed(r, size)
  assert.equal(c.open, 0)
  // 5 px on every side, in true pixels whatever the box is stretched to.
  assert.ok(Math.abs(c.volume - 210 * 110 * 60) < 5, String(c.volume))
  assert.ok(Math.abs(r.box[3] * 200 - 105) < 1e-3 && Math.abs(r.box[4] * 100 - 55) < 1e-3 && Math.abs(r.box[5] * 50 - 30) < 1e-3)
  // Hard edges stay hard: every normal still lies along one axis.
  for (let i = 0; i < r.normal.length; i += 3) assert.ok(Math.max(...[0, 1, 2].map((k) => Math.abs(r.normal[i + k]))) > 0.999)
})

test('an even height grows a ball by as much', () => {
  const r = raiseSurface(meshOf(new SphereGeometry(0.5, 64, 48)), even(1), settings({ amount: 20, mid: 0 }))!
  const c = closed(r, [200, 200, 200])
  assert.equal(c.open, 0)
  assert.ok(Math.abs(c.volume / ((4 / 3) * Math.PI * 120 ** 3) - 1) < 0.01, String(c.volume))
})

for (const [name, g, size] of [
  ['a brick box', new BoxGeometry(), [200, 200, 200]],
  ['a stretched brick box', new BoxGeometry(), [300, 120, 40]],
  ['a brick ball', new SphereGeometry(0.5, 64, 48), [200, 200, 200]],
  ['a brick can', new CylinderGeometry(0.5, 0.5, 1, 64), [200, 80, 200]]
] as [string, BufferGeometry, Size][]) {
  test(`${name} stays closed, with no spikes`, () => {
    const r = raise(g, bricks, { size, amount: 12, detail: 3 })
    assert.ok(r.index.length / 3 > 2000)
    assert.equal(closed(r, size).open, 0)
    // Nothing goes further than twice the lift past the box, corners included.
    for (let k = 0; k < 3; k++) assert.ok(r.box[k + 3] * size[k] < size[k] / 2 + 12.01 && r.box[k] * size[k] > -size[k] / 2 - 12.01, `${r.box}`)
    for (const v of r.position) assert.ok(Number.isFinite(v))
    for (let i = 0; i < r.normal.length; i += 3) assert.ok(Math.abs(Math.hypot(r.normal[i], r.normal[i + 1], r.normal[i + 2]) - 1) < 1e-4)
  })
}

test('a shape from loose triangles (a doodle, a boolean) stays closed too', () => {
  const o = { id: 'a', name: 'a', shape: 'doodle', points: Array.from({ length: 24 }, (_, i) => ({ x: Math.cos((i / 24) * 6.2832) * 100, y: Math.sin((i / 24) * 6.2832) * (i % 2 ? 60 : 100) })), edge: 'sharp', size: { w: 200, h: 200, d: 60 }, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, color: '#888888', finish: 'matte' } as unknown as ObjectData
  const g = objectGeometry(o)
  const size: Size = [200, 200, 60]
  const plain = g.getAttribute('position')
  assert.equal(closed({ position: plain.array, index: g.index?.array ?? Uint32Array.from({ length: plain.count }, (_, i) => i) }, size).open, 0, 'the doodle itself is closed')
  assert.equal(closed(raise(g, bricks, { size, amount: 6, detail: 4 }), size).open, 0)
})

test('bricks stand up by the amount, and the tops get few triangles', () => {
  const size: Size = [400, 400, 1]
  const r = raise(new PlaneGeometry(), [{ kind: 'checker', channel: 'bump', scale: 2, strength: 1 }], { size, amount: 20, detail: 2 })
  assert.ok(Math.abs(r.box[5] - 10) < 0.05 && Math.abs(r.box[2] + 10) < 0.05, `${r.box}`)
  // A plane split evenly to 2 px would take at least 160,000 triangles.
  assert.ok(r.index.length / 3 < 40_000, String(r.index.length / 3))
  // Every point is as high as the picture says.
  for (let w = 0; w < r.uv.length / 2; w += 7) assert.ok(Math.abs(r.position[w * 3 + 2] - (sampleHeight(r.coarse, r.uv[w * 2], r.uv[w * 2 + 1]) - 0.5) * 20) < 1e-3)
})

test('the picture is raised the right way up', () => {
  // A stack's rows run down; brightest at the top of the picture is highest at v = 1.
  const S = 64
  const rows = Float32Array.from({ length: S * S }, (_, i) => 1 - Math.floor(i / S) / (S - 1))
  const r = raiseSurface(meshOf(new PlaneGeometry()), { size: S, data: flipRows(rows, S) }, settings({ size: [100, 100, 1], amount: 10 }))!
  for (let i = 0; i < r.position.length; i += 3) if (r.position[i + 1] > 0.49) assert.ok(r.position[i + 2] > 4.5)
})

test('a slope needs few triangles', () => {
  const S = 256
  const ramp: HeightMap = { size: S, data: Float32Array.from({ length: S * S }, (_, i) => ((i % S) + 0.5) / S) }
  const r = raiseSurface(meshOf(new PlaneGeometry()), ramp, settings({ size: [400, 400, 1], amount: 40, detail: 2 }))!
  // The rim texels hold to the edge, so a strip along two sides is split.
  assert.ok(r.index.length / 3 < 12_000, String(r.index.length / 3))
})

test('the triangle limit holds, and says so', () => {
  const noise: TextureLayer[] = [{ kind: 'noise', channel: 'bump', scale: 6, strength: 1 }]
  const size: Size = [600, 600, 600]
  const r = raise(new BoxGeometry(), noise, { size, amount: 30, detail: 2, maxTriangles: 60_000 })
  assert.ok(r.index.length / 3 <= 60_000 && r.index.length / 3 > 15_000, String(r.index.length / 3))
  assert.equal(r.reduced, true)
  assert.ok(r.detail > 2)
  assert.equal(closed(r, size).open, 0)
  assert.equal(raise(new BoxGeometry(), noise, { size, amount: 30, detail: 16 }).reduced, false)
})

test('however tight the limit, the size it reports is one its faces have', () => {
  // Close to the limit the finished faces alone can fill it: that must not count as faces of any size.
  for (const maxTriangles of [6_000, 9_024, 14_000, 22_926, 24_302, 69_364, 73_526]) {
    const r = raise(new SphereGeometry(0.5, 48, 32), bricks, { size: [380, 380, 380], amount: 20, detail: 1, maxTriangles })
    assert.ok(r.index.length / 3 <= maxTriangles, `${r.index.length / 3} of ${maxTriangles}`)
    assert.equal(r.reduced, true)
    assert.ok(r.detail > 1 && r.detail < 60, `${maxTriangles}: ${r.detail}`)
  }
})

test('beside a sunken face a box ends where that face does', () => {
  // Mortar on the right side, everything else high: nothing may stand out over the mortar.
  const size: Size = [200, 200, 200]
  const g = new BoxGeometry()
  const uv = g.getAttribute('uv')
  // The right side reads the left half of the picture, the other sides the right half.
  for (let i = 0; i < uv.count; i++) uv.setX(i, i < 4 ? 0.1 + uv.getX(i) * 0.2 : 0.7 + uv.getX(i) * 0.2)
  const S = 64
  const heights: HeightMap = { size: S, data: Float32Array.from({ length: S * S }, (_, i) => (i % S < S / 2 ? 0 : 1)) }
  const s = settings({ size, amount: 24, detail: 4 })
  const dense = new BoxGeometry(1, 1, 1, 20, 20, 20)
  const side = 21 * 21, duv = dense.getAttribute('uv')
  for (let i = 0; i < duv.count; i++) duv.setX(i, i < side ? 0.1 + duv.getX(i) * 0.2 : 0.7 + duv.getX(i) * 0.2)
  for (const shape of [g, dense]) {
    const r = raiseSurface(meshOf(shape), heights, s)!
    let right = -Infinity
    for (let i = 0; i < r.position.length; i += 3) right = Math.max(right, r.position[i] * 200)
    assert.ok(Math.abs(right - 88) < 0.01, `the right side is at ${right}, not 88`)
    assert.equal(closed(r, size).open, 0)
  }
})

test('faces are as fine as asked wherever they would miss the height, and never slivers', () => {
  const size: Size = [300, 300, 1]
  const g = new PlaneGeometry()
  const s = settings({ size, amount: 10, detail: 3, track: true })
  const r = raiseSurface(meshOf(g), map(bricks, g, s), s)!
  // Where the points were before they were raised.
  const flat = spreadValues(r.recipe!, g.getAttribute('position').array, 3)
  let worst = 180, long = 0
  for (let t = 0; t < r.index.length; t += 3) {
    let longest = 0, miss = 0
    for (let k = 0; k < 3; k++) {
      const [a, b, c] = [0, 1, 2].map((n) => r.index[t + ((k + n) % 3)])
      const u = [0, 1].map((n) => (flat[b * 3 + n] - flat[a * 3 + n]) * 300), v = [0, 1].map((n) => (flat[c * 3 + n] - flat[a * 3 + n]) * 300)
      worst = Math.min(worst, (Math.acos(Math.min(1, (u[0] * v[0] + u[1] * v[1]) / Math.hypot(...u) / Math.hypot(...v))) * 180) / Math.PI)
      longest = Math.max(longest, Math.hypot(...u))
      const mid = sampleHeight(r.coarse, (r.uv[a * 2] + r.uv[b * 2]) / 2, (r.uv[a * 2 + 1] + r.uv[b * 2 + 1]) / 2)
      miss = Math.max(miss, Math.abs((mid - 0.5) * 10 - (r.position[a * 3 + 2] + r.position[b * 3 + 2]) / 2))
    }
    if (longest > 3.001) { long = Math.max(long, miss) }
  }
  assert.ok(worst > 20, String(worst))
  assert.ok(long < 0.2, String(long))
})

test('seams and hard edges move to one place, and come apart without weld', () => {
  const layers: TextureLayer[] = [{ kind: 'noise', channel: 'bump', scale: 3, strength: 1 }]
  assert.equal(closed(raise(new BoxGeometry(), layers, { amount: 30, detail: 6 }), [200, 200, 200]).open, 0)
  assert.ok(closed(raise(new BoxGeometry(), layers, { amount: 30, detail: 6, weld: false }), [200, 200, 200]).open > 100)
})

test('the same input gives the same numbers', () => {
  const a = raise(new SphereGeometry(0.5, 32, 24), bricks), b = raise(new SphereGeometry(0.5, 32, 24), bricks)
  assert.deepEqual(a.position, b.position)
  assert.deepEqual(a.index, b.index)
})

test('material groups keep their faces', () => {
  const r = raise(new BoxGeometry(), bricks, { amount: 8 })
  assert.equal(r.groups.length, 6)
  assert.equal(r.groups[0].start, 0)
  for (let k = 1; k < 6; k++) assert.equal(r.groups[k].start, r.groups[k - 1].start + r.groups[k - 1].count)
  assert.equal(r.groups[5].start + r.groups[5].count, r.index.length)
})

test('the camera decides where the faces are fine', () => {
  const g = new PlaneGeometry()
  const noise: TextureLayer[] = [{ kind: 'noise', channel: 'bump', scale: 32, detail: 1, strength: 1 }]
  // Looking straight at the middle from 100 px away: 16 canvas pixels to a true one.
  const s = settings({ size: [1000, 1000, 1], amount: 8, detail: 16, scale: 16, view: { matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -100, 1], focal: 1600, width: 1000, height: 1000 }, maxTriangles: 200_000 })
  const r = raiseSurface(meshOf(g), map(noise, g, s), s)!
  let near = 0, far = 0
  for (let i = 0; i < r.position.length; i += 3) {
    const d = Math.max(Math.abs(r.position[i]), Math.abs(r.position[i + 1])) * 1000
    if (d < 31) near++
    else if (d > 300) far++
  }
  assert.ok(near / 62 ** 2 > 40 * (far / (1000 ** 2 - 600 ** 2)), `${near} ${far}`)
  assert.ok(r.index.length / 3 <= 200_000)
})

test('a raised shape bends with the plain one, and its skin weights add up', () => {
  const size: Size = [100, 100, 100]
  const g = new BoxGeometry(1, 1, 1, 2, 2, 2)
  const s = settings({ size, amount: 6, track: true })
  const r = raiseSurface(meshOf(g), map(bricks, g, s), s)!
  const P = g.getAttribute('position').array as Float32Array, N = g.getAttribute('normal').array as Float32Array
  const same = raiseAgain(r.recipe!, r.index, P, N)
  for (let i = 0; i < same.position.length; i++) assert.ok(Math.abs(same.position[i] - r.position[i]) < 1e-5)
  const moved = raiseAgain(r.recipe!, r.index, P.map((v, i) => v + (i % 3 === 0 ? 0.5 : 0)), N)
  for (let i = 0; i < moved.position.length; i += 3) assert.ok(Math.abs(moved.position[i] - r.position[i] - 0.5) < 1e-5)
  const w = new Float32Array((P.length / 3) * 8)
  for (let i = 0; i < P.length / 3; i++) w.set([i % 3, 5, 0, 0, 0.75, 0.25, 0, 0], i * 8)
  const W = spreadWeights(r.recipe!, w, 8)
  for (let i = 0; i < W.length; i += 8) assert.ok(Math.abs(W[i + 4] + W[i + 5] + W[i + 6] + W[i + 7] - 1) < 1e-5)
})

test('a graph is raised by its height, or its bump when it has none', () => {
  const g = (inputs: string[]): NodeGraph => ({ nodes: [{ id: 'n', type: 'brick', x: 0, y: 0 }, { id: 'o', type: 'output', x: 0, y: 0 }], links: inputs.map((input) => ({ from: 'n', to: 'o', input })) }) as NodeGraph
  assert.equal(heightInput(g(['color'])), null)
  assert.equal(heightInput(g(['bump', 'color'])), 'bump')
  assert.equal(heightInput(g(['bump', 'height'])), 'height')
  // At full strength: the amount alone says how far it goes.
  const h = heightsOf({ graph: g(['bump']) }, 128)
  assert.ok(Math.min(...h.data) < 0.01 && Math.max(...h.data) > 0.9)
})

test('heights carried over as a paint layer raise the surface as far as before', () => {
  const size = 32, d = { amount: 24, mid: 0.4 }
  const data = Float32Array.from({ length: size * size }, (_, i) => 0.1 + 0.7 * ((i * 37) % 101) / 100)
  for (const amount of [0.5, 24, 300]) {
    const l = heightLayer(data, { ...d, amount }, 400)
    assert.ok(l.height > 0 && l.height <= 1 && l.mid >= 0 && l.mid <= 1 && l.amount > 0, JSON.stringify([l.height, l.mid, l.amount]))
    assert.ok(l.cover.every((c) => c >= 0 && c <= 1))
    const now = heightsOf({ paint: { size, data: l.cover.map((c) => c * l.height) } }, size)
    for (let i = 0; i < data.length; i += 7) {
      const was = (data[i] - d.mid) * amount, is = (now.data[i] - l.mid) * l.amount
      assert.ok(Math.abs(was - is) < amount * 1e-4, `texel ${i}: ${was} px, now ${is} px`)
    }
  }
})

/** Where a raised shape's points were before, in true pixels. */
function before(r: Raised, g: BufferGeometry, size: Size): Float32Array {
  const P = g.getAttribute('position').array, c = r.recipe!, out = new Float32Array(c.from.length)
  for (let i = 0; i < out.length; i += 3) for (let k = 0; k < 3; k++) for (let x = 0; x < 3; x++) out[i + x] += P[c.from[i + k] * 3 + x] * c.share[i + k] * size[x]
  return out
}

test('where bricks meet round a rim there are no torn notches', () => {
  const g = new CylinderGeometry(0.5, 0.5, 1, 64), size: Size = [420, 420, 420]
  const r = raise(g, [{ kind: 'brick', channel: 'bump', scale: 7, strength: 1 }], { size, amount: 14, detail: 3, track: true })
  assert.equal(closed(r, size).open, 0)
  const was = before(r, g, size), rim: [number, number, number][] = []
  for (let i = 0; i < was.length; i += 3) {
    if (Math.abs(was[i + 1] - 210) > 0.01 || Math.hypot(was[i], was[i + 2]) < 209.5) continue
    rim.push([Math.atan2(was[i + 2], was[i]), Math.hypot(r.position[i], r.position[i + 2]) * 420, r.position[i + 1] * 420])
  }
  rim.sort((a, b) => a[0] - b[0])
  let tall = 0, steep = 0
  for (let i = 1; i < rim.length; i++) {
    const along = (rim[i][0] - rim[i - 1][0]) * 210, up = Math.abs(rim[i][2] - rim[i - 1][2])
    if (along > 0.5) steep = Math.max(steep, up / along)
    else tall = Math.max(tall, up)
  }
  assert.ok(tall < 1.5, `points in one spot part by ${tall}`)
  assert.ok(steep < 1.2, `the rim climbs ${steep} px a pixel`)
})

test('at a ball\'s pole the surface is even, not torn', () => {
  const g = new SphereGeometry(0.5, 32, 16), size: Size = [400, 400, 400]
  const r = raise(g, [{ kind: 'voronoi', channel: 'bump', scale: 9, strength: 1 }], { size, amount: 40, detail: 4, track: true })
  assert.equal(closed(r, size).open, 0)
  const was = before(r, g, size)
  let lo = Infinity, hi = 0
  for (let i = 0; i < was.length; i += 3) {
    if (was[i + 1] < 0 || Math.hypot(was[i], was[i + 2]) > 12) continue
    const far = Math.hypot(r.position[i], r.position[i + 1], r.position[i + 2]) * 400
    lo = Math.min(lo, far)
    hi = Math.max(hi, far)
  }
  assert.ok(hi > 0 && hi - lo < 4, `${lo} to ${hi}`)
})

test('a graph that reads the object gets its heights from what was read of it', () => {
  const S = 32, position = new Float32Array(S * S * 3)
  // The picture's rows run top to bottom, and so does the object's height here.
  for (let i = 0; i < S * S; i++) position[i * 3 + 1] = 100 - (Math.floor(i / S) / (S - 1)) * 200
  const graph: NodeGraph = { nodes: [{ id: 'p', type: 'position', params: { axis: 'y' } }, { id: 'o', type: 'output' }], links: [{ from: 'p', to: 'o', input: 'height' }] }
  const h = heightsOf({ graph, size: S, fields: { pictures: {}, place: { position, extent: 200, lo: [-100, -100, -100], hi: [100, 100, 100] } } }, S)
  assert.equal(h.size, S)
  // The first row of heights is at v = 0: the bottom.
  assert.ok(h.data[0] < 0.01 && h.data[S * S - 1] > 0.99, `${h.data[0]} ${h.data[S * S - 1]}`)
})
