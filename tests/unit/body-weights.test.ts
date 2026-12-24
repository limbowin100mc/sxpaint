import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoxGeometry, BufferGeometry, CapsuleGeometry, Matrix4, Vector3 } from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { BodyGrid, dabWeights, smoothWeights } from '../../src/renderer/src/three/body-weights'
import { findFingers, rollToward } from '../../src/renderer/src/three/hand-fit'
import { autoWeights, restMatrix, rigidWeights, WEIGHT_STRIDE } from '../../src/renderer/src/three/rig'
import { SDF_HAND } from './hand-mesh'

const pts = (g: BufferGeometry): Float32Array => Float32Array.from(g.getAttribute('position').array)
const shareOf = (w: Float32Array, i: number, bone: number): number => {
  let s = 0
  for (let k = 0; k < 4; k++) if (w[i * WEIGHT_STRIDE + k] === bone) s += w[i * WEIGHT_STRIDE + 4 + k]
  return s
}

test('a coat side near the arm stays with the body', () => {
  // A torso 60 wide with an arm hanging beside it, joined only at the shoulder.
  const torso = new BoxGeometry(60, 160, 40, 12, 32, 8)
  const arm = new BoxGeometry(20, 140, 24, 4, 28, 4).translate(48, -10, 0)
  const joint = new BoxGeometry(20, 18, 24, 4, 4, 4).translate(34, 70, 0)
  const all = mergeGeometries([torso, arm, joint].map((g) => g.toNonIndexed()))
  const points = pts(all)
  const bones = [
    { head: new Vector3(0, -80, 0), tail: new Vector3(0, 75, 0) },
    { head: new Vector3(46, 68, 0), tail: new Vector3(48, -80, 0) }
  ]
  const grid = new BodyGrid([{ points }], 120)
  const extra = grid.detours(points, bones)
  const girths = grid.girths(bones)
  assert.ok(girths[0].side > girths[1].side * 1.8, JSON.stringify(girths))
  const near = autoWeights(points, bones)
  const body = autoWeights(points, bones, null, 4, extra, girths)
  let side = 0, was = 0, now = 0, sleeve = 1
  for (let i = 0; i < points.length / 3; i++) {
    const [x, y] = [points[i * 3], points[i * 3 + 1]]
    if (y > 0) continue
    if (Math.abs(x - 30) < 0.01) {
      side++
      was = Math.max(was, shareOf(near, i, 1))
      now = Math.max(now, shareOf(body, i, 1))
    } else if (x > 39) sleeve = Math.min(sleeve, shareOf(body, i, 1))
  }
  assert.ok(side > 50)
  assert.ok(was > 0.5, `by distance alone the arm has ${was}`)
  assert.ok(now < 0.05, `through the body the arm still has ${now}`)
  assert.ok(sleeve > 0.95, `the sleeve lost the arm: ${sleeve}`)
})

test('smoothing evens weights out and keeps them whole', () => {
  const g = new BoxGeometry(100, 10, 10, 50, 1, 1)
  const points = pts(g), n = points.length / 3
  const w = rigidWeights(n, 0)
  for (let i = 0; i < n; i++) if (points[i * 3] > 0) w[i * WEIGHT_STRIDE] = 1
  const out = smoothWeights(w, points, g.index!.array, 10)
  let mixed = 0
  for (let i = 0; i < n; i++) {
    const a = shareOf(out, i, 0), b = shareOf(out, i, 1)
    assert.ok(Math.abs(a + b - 1) < 1e-5)
    if (a > 0.1 && b > 0.1) mixed++
    if (Math.abs(points[i * 3]) > 45) assert.ok(Math.max(a, b) > 0.99)
  }
  assert.ok(mixed > 8, `${mixed} points share`)
})

test('a dab gives a bone its share and the others the rest', () => {
  const w = new Float32Array([0, 1, 2, 0, 0.5, 0.3, 0.2, 0, 0, 0, 0, 0, 1, 0, 0, 0])
  dabWeights(w, 2, Float32Array.from([0.3, 0.4]), 'add')
  assert.ok(Math.abs(shareOf(w, 0, 2) - 0.5) < 1e-5)
  assert.ok(Math.abs(shareOf(w, 0, 0) / shareOf(w, 0, 1) - 5 / 3) < 1e-4)
  assert.ok(Math.abs(shareOf(w, 1, 2) - 0.4) < 1e-5 && Math.abs(shareOf(w, 1, 0) - 0.6) < 1e-5)
  dabWeights(w, 0, Float32Array.from([0, 1]), 'set', 0)
  assert.equal(shareOf(w, 1, 2), 1)
  // The last bone can't be taken away.
  dabWeights(w, 2, Float32Array.from([0, 1]), 'subtract')
  assert.equal(shareOf(w, 1, 2), 1)
})

test('the fingers of a hand are found, named and jointed', () => {
  const { points, indices, tips, wrist, along } = SDF_HAND()
  const f = findFingers(points, indices, wrist, along)
  assert.deepEqual(f.map((x) => x.name), ['thumb', 'index', 'middle', 'ring', 'pinky'])
  for (const x of f) {
    assert.ok(x.joints[3].distanceTo(tips[x.name]) < 5, `${x.name} tip is ${x.joints[3].toArray()}`)
    const run = x.joints.map((p) => p.distanceTo(wrist))
    assert.ok(run[0] < run[1] && run[1] < run[2] && run[2] < run[3], `${x.name}: ${run}`)
    // The palm is toward +z.
    assert.ok(x.palm.z > 0.3, `${x.name} palm ${x.palm.toArray()}`)
  }
  // Curling about x takes the tip toward the palm.
  const [a, b] = f[2].joints
  const to = (x: number, y: number, z: number): Vector3 => new Vector3(x, y, z)
  const bone = (roll: number): Matrix4 => restMatrix({ id: 'b', name: 'b', head: a, tail: b, roll }, to)
  const roll = rollToward(a, b, f[2].palm, () => ({ x: new Vector3().setFromMatrixColumn(bone(0), 0), z: new Vector3().setFromMatrixColumn(bone(0), 2) }))
  const z = new Vector3().setFromMatrixColumn(bone(roll), 2)
  assert.ok(z.dot(f[2].palm) > 0.9)
  // A mitten has none.
  const mitten = new CapsuleGeometry(20, 40, 24, 48)
  assert.equal(findFingers(pts(mitten), mitten.index!.array, new Vector3(0, -30, 0), new Vector3(0, 0, 0)).length, 0)
})
