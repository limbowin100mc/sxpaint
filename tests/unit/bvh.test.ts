import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Matrix4, Object3D, Vector3 } from 'three'
import { mapJoints, parseBvh, reduceKeys, retarget, type RigBone } from '../../src/renderer/src/motion/bvh'
import { sampleTrack, newKeyframe } from '../../src/renderer/src/motion/model'
import { boneLocal, boneOrder, boneParents, poseValues, restMatrix, setLocal } from '../../src/renderer/src/three/rig'
import type { BoneData } from '../../src/renderer/src/three/types'

const zero = (n: number): string => Array(n).fill('0').join(' ')
// A T-pose capture: the left arm drops to straight down in the second frame, the hips rise 5.
const BVH = `HIERARCHY
ROOT Hips
{
  OFFSET 0 0 0
  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation
  JOINT Spine
  {
    OFFSET 0 10 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT Neck
    {
      OFFSET 0 10 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT Head
      {
        OFFSET 0 3 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        End Site
        {
          OFFSET 0 8 0
        }
      }
    }
    JOINT LeftArm
    {
      OFFSET 3 9 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT LeftForeArm
      {
        OFFSET 10 0 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        End Site
        {
          OFFSET 10 0 0
        }
      }
    }
  }
  JOINT LeftUpLeg
  {
    OFFSET 2 0 0
    CHANNELS 3 Zrotation Xrotation Yrotation
    JOINT LeftLeg
    {
      OFFSET 0 -9 0
      CHANNELS 3 Zrotation Xrotation Yrotation
      JOINT LeftFoot
      {
        OFFSET 0 -9 0
        CHANNELS 3 Zrotation Xrotation Yrotation
        End Site
        {
          OFFSET 0 0 3
        }
      }
    }
  }
}
MOTION
Frames: 2
Frame Time: 0.5
${zero(30)}
0 5 0 ${zero(3)} ${zero(9)} -90 0 0 ${zero(3)} ${zero(9)}
`

// Our A-pose rig (doc pixels; y down) with mascot proportions.
const doc: BoneData[] = [
  { id: 'hips', name: 'hips', head: { x: 200, y: 280, z: 0 }, tail: { x: 200, y: 250, z: 0 } },
  { id: 'spine', name: 'spine', parent: 'hips', head: { x: 200, y: 250, z: 0 }, tail: { x: 200, y: 208, z: 0 } },
  { id: 'ua', name: 'upper_arm.L', parent: 'spine', head: { x: 240, y: 200, z: 0 }, tail: { x: 272, y: 232, z: 0 } },
  { id: 'fa', name: 'forearm.L', parent: 'ua', head: { x: 272, y: 232, z: 0 }, tail: { x: 296, y: 264, z: 0 } },
  { id: 'th', name: 'thigh.L', parent: 'hips', head: { x: 224, y: 288, z: 0 }, tail: { x: 224, y: 320, z: 0 } },
  { id: 'sh', name: 'shin.L', parent: 'th', head: { x: 224, y: 320, z: 0 }, tail: { x: 224, y: 352, z: 0 } },
  { id: 'ft', name: 'foot.L', parent: 'sh', head: { x: 224, y: 352, z: 0 }, tail: { x: 224, y: 356, z: 12 } }
]
const to = (x: number, y: number, z: number): Vector3 => new Vector3(x - 200, 200 - y, z)
const rig: RigBone[] = doc.map((b) => ({ name: b.name, parent: doc.find((p) => p.id === b.parent)?.name, head: to(b.head.x, b.head.y, b.head.z), tail: to(b.tail.x, b.tail.y, b.tail.z) }))

/** Where a bone points once the action's values at t are on it. */
function direction(channels: Record<string, { t: number; v: number }[]>, t: number, name: string): Vector3 {
  const root = new Object3D()
  const nodes = new Map<string, { node: Object3D; rest: Matrix4 }>()
  const parents = boneParents(doc)
  for (const b of boneOrder(doc)) {
    const p = parents.get(b.id)
    const rest = restMatrix(b, to)
    const node = new Object3D()
    ;(p ? nodes.get(p)!.node : root).add(node)
    const v = poseValues(undefined)
    for (const prop of ['rotation_x', 'rotation_y', 'rotation_z', 'x', 'y', 'z'] as const) {
      const keys = channels[`${b.name}:${prop}`]
      if (keys) v[prop] = sampleTrack(keys as never, t)
    }
    setLocal(node, boneLocal(rest, p ? nodes.get(p)!.rest : undefined, v))
    nodes.set(b.id, { node, rest })
  }
  root.updateMatrixWorld(true)
  const n = nodes.get(doc.find((b) => b.name === name)!.id)!.node
  const head = n.getWorldPosition(new Vector3())
  return n.localToWorld(new Vector3(0, 10, 0)).sub(head).normalize()
}

test('a BVH file reads: joints, channels and frames', () => {
  const b = parseBvh(BVH)
  assert.deepEqual(b.joints.map((j) => j.name), ['Hips', 'Spine', 'Neck', 'Head', 'LeftArm', 'LeftForeArm', 'LeftUpLeg', 'LeftLeg', 'LeftFoot'])
  assert.equal(b.frames.length, 2)
  assert.equal(b.frames[0].length, 30)
  assert.equal(b.frameTime, 0.5)
  assert.throws(() => parseBvh('HELLO'), /not a BVH file/)
})

test('mocap joints find the biped bones by their usual names', () => {
  const m = mapJoints(parseBvh(BVH), rig)
  const b = parseBvh(BVH)
  assert.equal(b.joints[m.get('upper_arm.L')!].name, 'LeftArm')
  assert.equal(b.joints[m.get('shin.L')!].name, 'LeftLeg')
  assert.equal(b.joints[m.get('spine')!].name, 'Spine')
})

test('retargeting points our bones the way the capture points its bones, T-pose onto A-pose', () => {
  const { channels, length, mapped } = retarget(parseBvh(BVH), rig, { rootMotion: true })
  assert.equal(length, 0.5)
  assert.equal(mapped['forearm.L'], 'LeftForeArm')
  // Frame 0 is a T-pose: our A-pose arm comes up level.
  const d0 = direction(channels as never, 0, 'upper_arm.L')
  assert.ok(d0.distanceTo(new Vector3(1, 0, 0)) < 0.02, `arm at rest points ${d0.toArray()}`)
  // Frame 1 drops it straight down; the forearm follows.
  const d1 = direction(channels as never, 0.5, 'upper_arm.L')
  assert.ok(d1.distanceTo(new Vector3(0, -1, 0)) < 0.02, `arm down points ${d1.toArray()}`)
  assert.ok(direction(channels as never, 0.5, 'forearm.L').distanceTo(new Vector3(0, -1, 0)) < 0.02)
  // The legs stand straight; the hips rise, scaled to our legs (72 px for 18 units).
  assert.ok(direction(channels as never, 0, 'shin.L').distanceTo(new Vector3(0, -1, 0)) < 0.02)
  const rise = sampleTrack(channels['hips:y']!, 0.5)
  assert.ok(Math.abs(rise - -5 * (72 / 18)) < 0.1, `the hips rise ${rise}`)
})

test('keys a straight line gives are dropped', () => {
  const keys = [0, 1, 2, 3, 4].map((t) => newKeyframe(`k${t}`, t, t * 10))
  assert.equal(reduceKeys(keys, 0.1).length, 2)
  keys[2] = newKeyframe('k2', 2, 50)
  assert.equal(reduceKeys(keys, 0.1).length, 5)
})
