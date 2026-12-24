import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Euler, Group, Object3D, Quaternion, Vector3 } from 'three'
import { constraintOrder, restOf, solveConstraints } from '../../src/renderer/src/three/constraints'
import type { ConstraintData } from '../../src/renderer/src/three/types'

const near = (a: number, b: number, what: string, tol = 1e-4): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)
const at = (x: number, y: number, z: number, parent?: Object3D): Object3D => {
  const n = new Object3D()
  n.position.set(x, y, z)
  ;(parent ?? new Group()).add(n)
  n.updateWorldMatrix(true, true)
  return n
}
const worldPos = (n: Object3D): Vector3 => new Vector3().setFromMatrixPosition(n.matrixWorld)
const facing = (n: Object3D, axis = new Vector3(0, 0, 1)): Vector3 => axis.clone().applyQuaternion(n.getWorldQuaternion(new Quaternion()))

test('track_to points the front at the target, and other sides on request', () => {
  const owner = at(0, 0, 0), target = at(100, 0, 0)
  const c: ConstraintData = { id: 'c', kind: 'track_to', target: 't' }
  solveConstraints(owner, [c], () => target)
  const f = facing(owner)
  near(f.x, 1, 'front faces +x')
  near(Math.abs(f.y) + Math.abs(f.z), 0, 'and nowhere else')
  // The top (+y) facing a target above-right.
  const up = at(0, 0, 0), high = at(50, 50, 0)
  solveConstraints(up, [{ id: 'c', kind: 'track_to', target: 't', aim: '+y' }], () => high)
  const top = facing(up, new Vector3(0, 1, 0))
  near(top.x, Math.SQRT1_2, 'top x')
  near(top.y, Math.SQRT1_2, 'top y')
  // Half influence turns half way.
  const half = at(0, 0, 0)
  solveConstraints(half, [{ id: 'c', kind: 'track_to', target: 't', influence: 0.5 }], () => target)
  const h = facing(half)
  near(Math.atan2(h.x, h.z), Math.PI / 4, 'half way is 45 degrees')
})

test('copy_location: chosen axes, offset keeps the gap, inside a moved parent', () => {
  const parent = new Group()
  parent.position.set(10, 0, 0)
  const owner = at(5, 5, 5, parent)
  const target = at(100, 200, 300)
  solveConstraints(owner, [{ id: 'c', kind: 'copy_location', target: 't', axes: { x: true, y: false, z: false } }], () => target)
  const p = worldPos(owner)
  near(p.x, 100, 'x copied in world space')
  near(p.y, 5, 'y kept')
  near(owner.position.x, 90, 'local x accounts for the parent')
  // Offset: the target has moved 20 since the constraint was made.
  const o2 = at(0, 0, 0), t2 = at(50, 0, 0)
  const rest = restOf(t2)
  t2.position.x = 70
  t2.updateWorldMatrix(true, false)
  solveConstraints(o2, [{ id: 'c', kind: 'copy_location', target: 't', offset: true, rest }], () => t2)
  near(worldPos(o2).x, 20, 'moved by the change only')
})

test('child_of rides along with the target from its starting point', () => {
  const owner = at(100, 0, 0), target = at(0, 0, 0)
  const rest = restOf(target)
  const c: ConstraintData = { id: 'c', kind: 'child_of', target: 't', rest }
  solveConstraints(owner, [c], () => target)
  near(worldPos(owner).x, 100, 'nothing moves at the start')
  // Target turns 90° about y and steps forward.
  owner.position.set(100, 0, 0)
  owner.quaternion.identity()
  target.position.set(0, 0, 50)
  target.quaternion.setFromEuler(new Euler(0, Math.PI / 2, 0))
  target.updateWorldMatrix(true, false)
  owner.updateWorldMatrix(true, false)
  solveConstraints(owner, [c], () => target)
  const p = worldPos(owner)
  near(p.x, 0, 'swung round')
  near(p.z, -50, 'about the target')
})

test('limits clamp position (y down) and turn (z clockwise)', () => {
  const owner = at(500, -300, 0)
  solveConstraints(owner, [{ id: 'c', kind: 'limit_location', max: { x: 200, y: 100 } }], () => null)
  const p = worldPos(owner)
  near(p.x, 200, 'x limited')
  near(p.y, -100, 'y limited (world y is up, doc y down)')
  const r = at(0, 0, 0)
  r.rotation.set(0, 0, -80 * Math.PI / 180) // 80° clockwise
  r.updateWorldMatrix(true, false)
  solveConstraints(r, [{ id: 'c', kind: 'limit_rotation', min: { z: -30 }, max: { z: 30 } }], () => null)
  near(new Euler().setFromQuaternion(r.quaternion).z, -30 * Math.PI / 180, 'turn limited to 30° clockwise')
})

test('owners are solved after their targets; rings do not hang', () => {
  const owners = new Map<string, ConstraintData[]>([
    ['c', [{ id: '1', kind: 'copy_location', target: 'b' }]],
    ['b', [{ id: '2', kind: 'copy_location', target: 'a' }]],
    ['a', [{ id: '3', kind: 'limit_location', max: { x: 0 } }]]
  ])
  assert.deepEqual(constraintOrder(owners), ['a', 'b', 'c'])
  const ring = new Map<string, ConstraintData[]>([
    ['x', [{ id: '1', kind: 'track_to', target: 'y' }]],
    ['y', [{ id: '2', kind: 'track_to', target: 'x' }]]
  ])
  assert.equal(constraintOrder(ring).length, 2)
})
