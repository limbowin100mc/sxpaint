import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoxGeometry, Matrix4, PlaneGeometry, SphereGeometry, Vector3 } from 'three'
import { closed, fogBoundary, scatterAlbedo } from '../../src/renderer/src/three/sss'
import { rebaseGlass, resolveMaterial } from '../../src/renderer/src/three/materials'

test('subsurface: the step albedo grows with the colour and stays below 1', () => {
  let last = -1
  for (const a of [0, 0.1, 0.3, 0.5, 0.8, 0.95, 1]) {
    const s = scatterAlbedo(a)
    assert.ok(s >= last, `monotonic at ${a}`)
    assert.ok(s >= 0 && s < 1)
    last = s
  }
  // A light colour needs steps that keep nearly all their light.
  assert.ok(scatterAlbedo(0.8) > 0.98)
  assert.ok(scatterAlbedo(0.1) < 0.6)
})

test('subsurface: the fog sits just inside a closed model, welded across its hard edges', () => {
  // A box has split vertices at its edges: welded, it is closed.
  const world = new Matrix4().makeScale(100, 60, 40)
  const fog = fogBoundary(new BoxGeometry(1, 1, 1), world, 0.5)
  assert.ok(fog, 'a box is closed')
  fog!.computeBoundingBox()
  const size = fog!.boundingBox!.getSize(new Vector3())
  for (const [got, want] of [[size.x, 100], [size.y, 60], [size.z, 40]]) {
    assert.ok(got < want && got > want - 1.6, `inset by about a pixel each side: ${got} of ${want}`)
  }
  const ball = fogBoundary(new SphereGeometry(50, 32, 16), new Matrix4(), 0.5)
  assert.ok(ball)
  ball!.computeBoundingSphere()
  assert.ok(Math.abs(ball!.boundingSphere!.radius - 49.5) < 0.2)
})

test('subsurface: a mirrored model still gets a fog facing outward', () => {
  const fog = fogBoundary(new SphereGeometry(50, 24, 12), new Matrix4().makeScale(1, 1, -1), 0.5)
  assert.ok(fog)
  // Outward faces: each triangle's normal points away from the centre.
  const p = fog!.getAttribute('position'), idx = fog!.index!.array
  let out = 0, all = 0
  const a = new Vector3(), b = new Vector3(), c = new Vector3()
  for (let t = 0; t < idx.length; t += 3) {
    a.fromBufferAttribute(p, idx[t]); b.fromBufferAttribute(p, idx[t + 1]); c.fromBufferAttribute(p, idx[t + 2])
    const n = b.clone().sub(a).cross(c.clone().sub(a))
    if (n.lengthSq() < 1e-9) continue
    all++
    if (n.dot(a.clone().add(b).add(c)) > 0) out++
  }
  assert.equal(out, all)
  fog!.computeBoundingSphere()
  assert.ok(fog!.boundingSphere!.radius < 50, 'inset inward, not outward')
})

test('subsurface: an open surface gets no fog', () => {
  assert.equal(fogBoundary(new PlaneGeometry(10, 10), new Matrix4(), 0.5), null)
  assert.equal(closed([0, 1, 2], 3), false)
  assert.equal(closed([0, 1, 2, 0, 2, 1], 3), true)
})

test('subsurface: the radius scales with the object like glass thickness', () => {
  const m = rebaseGlass({ subsurface: 1, subsurfaceRadius: 10 }, 100)
  assert.equal(m.sizeRef, 100)
  assert.equal(resolveMaterial({ finish: 'matte', material: m }, 200).subsurfaceRadius, 20)
  assert.equal(resolveMaterial({ finish: 'matte', material: m }).subsurfaceRadius, 10)
  assert.equal(resolveMaterial({ finish: 'matte' }).subsurface, 0)
})
