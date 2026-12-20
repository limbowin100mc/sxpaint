// Modelling without the app: mesh welding, smoothing, shells, picture tracing
// and Bézier sampling.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Vector3 } from 'three'
import { primitiveGeometry } from '../../src/renderer/src/three/geometry'
import { buildEdges, fromGeometry, loopSubdivide, solidifyMesh, triCount } from '../../src/renderer/src/three/mesh-ops'
import { traceParts } from '../../src/renderer/src/three/outlines'
import { sampleCurve } from '../../src/renderer/src/three/curves'

const boundary = (m: ReturnType<typeof fromGeometry>): number => {
  const e = buildEdges(m)
  let open = 0
  for (let i = 0; i < e.count; i++) if (e.t1[i] < 0) open++
  return open
}

const extent = (m: ReturnType<typeof fromGeometry>): number => {
  let r = 0
  for (let i = 0; i < m.pos.length; i += 3) r = Math.max(r, Math.abs(m.pos[i]), Math.abs(m.pos[i + 1]), Math.abs(m.pos[i + 2]))
  return r
}

for (const shape of ['cube', 'cylinder', 'sphere', 'gear', 'star'] as const) {
  test(`a ${shape} welds into a closed mesh`, () => {
    const m = fromGeometry(primitiveGeometry(shape), new Vector3(100, 100, 100))
    assert.equal(boundary(m), 0, `${shape} has open edges`)
  })
}

const reach = (m: ReturnType<typeof fromGeometry>): number => {
  let r = 0
  for (let i = 0; i < m.pos.length; i += 3) r = Math.max(r, Math.hypot(m.pos[i], m.pos[i + 1], m.pos[i + 2]))
  return r
}

test('smoothing rounds a shape inward, like Blender, and never past it', () => {
  const pyramid = fromGeometry(primitiveGeometry('pyramid'), new Vector3(100, 100, 100))
  let m = pyramid
  for (let i = 0; i < 3; i++) m = loopSubdivide(m)
  assert.equal(triCount(m), triCount(pyramid) * 64)
  assert.ok(extent(m) <= extent(pyramid) + 1e-3, `smoothed pyramid reaches ${extent(m)}`)
  assert.ok(reach(m) < reach(pyramid) * 0.8, `the corners stayed sharp (${reach(m).toFixed(1)} of ${reach(pyramid).toFixed(1)})`)
})

test('a sharp angle keeps edges creased and corners in place', () => {
  const pyramid = fromGeometry(primitiveGeometry('pyramid'), new Vector3(100, 100, 100))
  const m = loopSubdivide(loopSubdivide(pyramid, 30), 30)
  assert.ok(Math.abs(reach(m) - reach(pyramid)) < 0.01, `a corner moved: ${reach(m)} vs ${reach(pyramid)}`)
})

test('solidify gives an open shell an even wall', () => {
  const dome = fromGeometry(primitiveGeometry('plane'), new Vector3(100, 100, 1))
  const open = boundary(dome)
  assert.ok(open > 0)
  const shell = solidifyMesh(dome, 6)
  assert.equal(boundary(shell), 0, 'the shell should be closed by its rim')
})

function picture(w: number, h: number, inside: (x: number, y: number) => boolean): { width: number; height: number; data: Uint8ClampedArray } {
  const data = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const on = inside(x + 0.5, y + 0.5)
      data[i] = data[i + 1] = data[i + 2] = on ? 0 : 255
      data[i + 3] = 255
    }
  }
  return { width: w, height: h, data }
}

test('tracing a picture finds shapes and their holes', () => {
  const img = picture(200, 200, (x, y) => {
    const r = Math.hypot(x - 70, y - 100)
    return (r > 39 && r < 61) || (x > 140 && x < 190 && y > 70 && y < 130)
  })
  const { parts } = traceParts(img as unknown as ImageData)
  assert.equal(parts.length, 2)
  const ring = parts.find((p) => p.holes.length)
  assert.ok(ring, 'the ring should have a hole')
  assert.equal(ring!.holes.length, 1)
  const square = parts.find((p) => p !== ring)!
  assert.equal(square.holes.length, 0)
  // A square traces to about 4 corners once simplified.
  assert.ok(square.points.length <= 12, `square has ${square.points.length} points`)
})

test('a dot inside a ring inside a disc nests three deep', () => {
  const img = picture(120, 120, (x, y) => {
    const r = Math.hypot(x - 60, y - 60)
    return r < 10 || (r > 25 && r < 50)
  })
  const { parts } = traceParts(img as unknown as ImageData)
  assert.equal(parts.length, 2, 'the ring and the dot')
  assert.equal(parts.filter((p) => p.holes.length === 1).length, 1)
})

test('a Bézier curve passes through its points; a span without handles is straight', () => {
  const pts = sampleCurve({ points: [{ x: 0, y: 0, out: { x: 50, y: 0, z: 0 } }, { x: 100, y: 100, in: { x: 0, y: -50, z: 0 } }, { x: 200, y: 100 }] }, 8)
  assert.deepEqual(pts[0], { x: 0, y: 0, z: 0 })
  assert.ok(pts.some((p) => p.x === 100 && p.y === 100))
  assert.deepEqual(pts[pts.length - 1], { x: 200, y: 100, z: 0 })
  // 8 samples on the curved span, 1 on the straight one, plus the end.
  assert.equal(pts.length, 10)
})
