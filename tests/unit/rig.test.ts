import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BufferAttribute, BufferGeometry, Matrix4, Object3D, Vector3 } from 'three'
import {
  autoWeights, boneLocal, boneOrder, boneParents, poseFromLocal, poseValues, restMatrix, setLocal, skinGeometry, solveIk, WEIGHT_STRIDE
} from '../../src/renderer/src/three/rig'
import { bipedBones, bipedJoints, chainBones } from '../../src/renderer/src/three/rig-templates'
import type { BoneData } from '../../src/renderer/src/three/types'

// Doc pixels to the rig's space, as a 400×400 canvas does it (y up).
const to = (x: number, y: number, z: number): Vector3 => new Vector3(x - 200, 200 - y, z)
const near = (a: number, b: number, eps = 1e-3): void => assert.ok(Math.abs(a - b) < eps, `${a} is not ${b}`)

const arm: BoneData[] = [
  { id: 'up', name: 'upper', head: { x: 200, y: 200, z: 0 }, tail: { x: 300, y: 200, z: 0 } },
  { id: 'lo', name: 'lower', parent: 'up', head: { x: 300, y: 200, z: 0 }, tail: { x: 400, y: 200, z: 0 } }
]

/** Builds bone nodes the way the scene does. */
function build(bones: BoneData[]): Map<string, { node: Object3D; rest: Matrix4; parentRest?: Matrix4 }> {
  const root = new Object3D()
  const out = new Map<string, { node: Object3D; rest: Matrix4; parentRest?: Matrix4 }>()
  const parents = boneParents(bones)
  for (const b of boneOrder(bones)) {
    const p = parents.get(b.id)
    const rest = restMatrix(b, to)
    const node = new Object3D()
    node.userData.boneId = b.id
    ;(p ? out.get(p)!.node : root).add(node)
    const parentRest = p ? out.get(p)!.rest : undefined
    setLocal(node, boneLocal(rest, parentRest, poseValues(b.pose)))
    out.set(b.id, { node, rest, parentRest })
  }
  root.updateMatrixWorld(true)
  return out
}

test('bones sit at rest on their joints and point along themselves', () => {
  const nodes = build(arm)
  const lo = nodes.get('lo')!.node
  const head = lo.getWorldPosition(new Vector3())
  near(head.x, 100)
  near(head.y, 0)
  const tail = lo.localToWorld(new Vector3(0, 100, 0))
  near(tail.x, 200)
  near(tail.y, 0)
})

test('turning a bone carries its children, clockwise in the picture for positive z', () => {
  const posed = arm.map((b) => (b.id === 'up' ? { ...b, pose: { rotation: { x: 0, y: 0, z: 90 } } } : b))
  const nodes = build(posed)
  // The upper arm now points down the canvas (world -y), so the lower arm starts 100 px below the shoulder.
  const head = nodes.get('lo')!.node.getWorldPosition(new Vector3())
  near(head.x, 0)
  near(head.y, -100)
  const back = poseFromLocal(nodes.get('up')!.node.matrix, nodes.get('up')!.rest, undefined)
  near(back.rotation_z, 90)
})

test('parents come first, and a loop or a missing parent makes a root', () => {
  const bones: BoneData[] = [
    { id: 'c', name: 'c', parent: 'b', head: { x: 0, y: 0, z: 0 }, tail: { x: 0, y: 1, z: 0 } },
    { id: 'b', name: 'b', parent: 'a', head: { x: 0, y: 0, z: 0 }, tail: { x: 0, y: 1, z: 0 } },
    { id: 'a', name: 'a', head: { x: 0, y: 0, z: 0 }, tail: { x: 0, y: 1, z: 0 } },
    { id: 'x', name: 'x', parent: 'y', head: { x: 0, y: 0, z: 0 }, tail: { x: 0, y: 1, z: 0 } },
    { id: 'y', name: 'y', parent: 'x', head: { x: 0, y: 0, z: 0 }, tail: { x: 0, y: 1, z: 0 } },
    { id: 'z', name: 'z', parent: 'gone', head: { x: 0, y: 0, z: 0 }, tail: { x: 0, y: 1, z: 0 } }
  ]
  const order = boneOrder(bones).map((b) => b.id)
  assert.ok(order.indexOf('a') < order.indexOf('b') && order.indexOf('b') < order.indexOf('c'))
  const parents = boneParents(bones)
  assert.equal(parents.get('c'), 'b')
  assert.equal(parents.get('z'), undefined)
  assert.ok(parents.get('x') === undefined || parents.get('y') === undefined, 'a loop must be broken')
})

test('IK bends a two-bone arm to reach a target, toward the pole', () => {
  const nodes = build(arm)
  const chain = [nodes.get('lo')!.node, nodes.get('up')!.node]
  const target = new Vector3(100, 80, 0)
  solveIk(chain, 100, target, new Vector3(150, 200, 0))
  const tip = nodes.get('lo')!.node.localToWorld(new Vector3(0, 100, 0))
  assert.ok(tip.distanceTo(target) < 0.5, `the tip is ${tip.distanceTo(target)} px off`)
  // The elbow bends up toward the pole, not down.
  assert.ok(nodes.get('lo')!.node.getWorldPosition(new Vector3()).y > 0)
  // Bone lengths hold.
  const elbow = nodes.get('lo')!.node.getWorldPosition(new Vector3())
  near(elbow.length(), 100, 0.01)
})

test('a knee bends toward its pole in front and behind, and the leg does not spin', () => {
  const bones = bipedBones(bipedJoints({ x0: 100, x1: 300, y0: 50, y1: 450, z: 0 }, {}), 'legs')
  const shin = bones.find((b) => b.name === 'shin.L')!, pole = bones.find((b) => b.id === shin.ik!.pole)!
  assert.equal(pole.name, 'knee_pole.L')
  assert.equal(pole.deform, false)
  for (const z of [50, 30, 0, -30, -50]) {
    const nodes = build(bones), low = nodes.get(shin.id)!.node, up = nodes.get(shin.parent!)!.node
    const L = Math.hypot(shin.tail.x - shin.head.x, shin.tail.y - shin.head.y, shin.tail.z - shin.head.z)
    const tip = (): Vector3 => low.localToWorld(new Vector3(0, L, 0)), side = (): Vector3 => new Vector3(1, 0, 0).transformDirection(low.matrixWorld)
    const target = tip().add(new Vector3(0, 30, z)), before = side()
    solveIk([low, up], L, target, nodes.get(pole.id)!.node.getWorldPosition(new Vector3()))
    assert.ok(tip().distanceTo(target) < 0.01, `z ${z}: ${tip().distanceTo(target)} off`)
    const hip = up.getWorldPosition(new Vector3()), knee = low.getWorldPosition(new Vector3())
    const t = (knee.y - hip.y) / (target.y - hip.y)
    assert.ok(knee.z > hip.z + (target.z - hip.z) * t, `z ${z}: the knee should be in front`)
    assert.ok(side().dot(before) > 0.95, `z ${z}: the leg spun`)
  }
})

test('skinning: rest leaves points alone, a turned bone carries its points', () => {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array([10, 0, 0, 150, 0, 0]), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0]), 3))
  const w = new Float32Array(2 * WEIGHT_STRIDE)
  w.set([0, 0, 0, 0, 1, 0, 0, 0], 0)
  w.set([1, 0, 0, 0, 1, 0, 0, 0], WEIGHT_STRIDE)
  const same = skinGeometry(g, w, [new Matrix4(), new Matrix4()])
  assert.deepEqual([...(same.getAttribute('position').array as Float32Array)], [10, 0, 0, 150, 0, 0])
  // Bone 1 turned 90° about its head at (100, 0).
  const turn = new Matrix4().makeTranslation(100, 0, 0).multiply(new Matrix4().makeRotationZ(Math.PI / 2)).multiply(new Matrix4().makeTranslation(-100, 0, 0))
  const out = skinGeometry(g, w, [new Matrix4(), turn], same)
  assert.equal(out, same, 'the geometry is reused')
  const p = out.getAttribute('position').array as Float32Array
  near(p[0], 10)
  near(p[3], 100)
  near(p[4], 50)
  const n = out.getAttribute('normal').array as Float32Array
  near(n[3], -1)
})

test('automatic weights favour the nearest bone and sum to one', () => {
  const segs = [
    { head: new Vector3(0, 0, 0), tail: new Vector3(100, 0, 0) },
    { head: new Vector3(100, 0, 0), tail: new Vector3(200, 0, 0) }
  ]
  const pts = new Float32Array([20, 5, 0, 100, 5, 0, 180, 5, 0])
  const w = autoWeights(pts, segs)
  for (let i = 0; i < 3; i++) {
    const o = i * WEIGHT_STRIDE
    near(w[o + 4] + w[o + 5] + w[o + 6] + w[o + 7], 1)
  }
  assert.equal(w[0], 0)
  assert.ok(w[4] > 0.9)
  // The joint is shared.
  assert.ok(w[WEIGHT_STRIDE + 4] > 0.3 && w[WEIGHT_STRIDE + 4] < 0.7)
  assert.equal(w[2 * WEIGHT_STRIDE], 1)
})

test('the biped template mirrors its sides and gives IK to the arms and legs', () => {
  const j = bipedJoints({ x0: 100, x1: 300, y0: 50, y1: 350, z: 0 }, { wrist_l: { x: 330, y: 120, z: 0 } })
  near(j.wrist_r.x, 70)
  near(j.wrist_r.y, 120)
  const bones = bipedBones(j, 'all')
  const names = bones.map((b) => b.name)
  for (const n of ['hips', 'spine', 'chest', 'neck', 'head', 'upper_arm.L', 'forearm.R', 'hand.L', 'thigh.R', 'shin.L', 'foot.R', 'hand_ik.L', 'foot_ik.R']) assert.ok(names.includes(n), n)
  const fore = bones.find((b) => b.name === 'forearm.L')!
  assert.equal(bones.find((b) => b.id === fore.ik!.target)!.name, 'hand_ik.L')
  assert.equal(bones.find((b) => b.name === 'hand_ik.L')!.deform, false)
  // Every parent exists and comes earlier.
  bones.forEach((b, i) => b.parent && assert.ok(bones.findIndex((x) => x.id === b.parent) < i))
  const tail = chainBones({ x: 0, y: 0, z: 0 }, { x: 0, y: 100, z: 0 }, 4, 'tail')
  assert.equal(tail.length, 4)
  near(tail[3].tail.y, 100)
  assert.equal(tail[2].parent, tail[1].id)
})

test('a bone shift is in canvas pixels whatever way the bone points, and reads back', () => {
  const ctl: BoneData[] = [{ id: 'k', name: 'ctl', head: { x: 200, y: 200, z: 0 }, tail: { x: 200, y: 200, z: 30 }, pose: { position: { x: 20, y: -30, z: 0 }, rotation: { x: 0, y: 0, z: 40 } } }]
  const nodes = build(ctl)
  const at = nodes.get('k')!.node.getWorldPosition(new Vector3())
  near(at.x, 20)
  near(at.y, 30)
  near(at.z, 0)
  const back = poseFromLocal(nodes.get('k')!.node.matrix, nodes.get('k')!.rest, undefined)
  near(back.x, 20)
  near(back.y, -30)
  near(back.rotation_z, 40)
})
