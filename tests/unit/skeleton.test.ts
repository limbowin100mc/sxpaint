import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AnimationClip, Bone, BufferAttribute, BufferGeometry, Euler, Group, Matrix4, MeshStandardMaterial, Quaternion, QuaternionKeyframeTrack, Skeleton, SkinnedMesh, Vector3, VectorKeyframeTrack
} from 'three'
import { boneLocal, boneOrder, boneParents, poseValues, restMatrix, setLocal, skinGeometry, WEIGHT_STRIDE } from '../../src/renderer/src/three/rig'
import { clipName, isPosed, nearAngles, partWeights, poseReader, readSkeleton, skeletonActions, skeletonBones, skinnedMatrix, type Placement } from '../../src/renderer/src/three/skeleton-import'
import { sampleTrack } from '../../src/renderer/src/motion/model'
import type { BoneData } from '../../src/renderer/src/three/types'
import { Object3D } from 'three'

const DEG = Math.PI / 180
const W = 400, H = 400
const to = (x: number, y: number, z: number): Vector3 => new Vector3(x - W / 2, H / 2 - y, z)
const toDoc = (v: Vector3): { x: number; y: number; z: number } => ({ x: v.x + W / 2, y: H / 2 - v.y, z: v.z })
const near = (a: number, b: number, eps: number, what = ''): void => assert.ok(Math.abs(a - b) < eps, `${what} ${a} is not ${b}`)

interface Kit { root: Group; mesh: SkinnedMesh; bones: Bone[] }

/**
 * A three-joint arm along x with `turn` applied to every joint's own axes, so
 * the joints point any way a file likes. `unit` binds it in other units and
 * scales it back above the joints (as Mixamo files do).
 */
function armFile(turn = new Quaternion(), unit = 1): Kit {
  const root = new Group()
  const holder = new Group()
  holder.scale.setScalar(1 / unit)
  root.add(holder)
  const at = [new Vector3(0, 1, 0), new Vector3(1, 1, 0), new Vector3(2, 1, 0)].map((v) => v.multiplyScalar(unit))
  const bones = at.map((_, i) => {
    const b = new Bone()
    b.name = ['upper', 'lower', 'hand'][i]
    return b
  })
  bones[0].position.copy(at[0])
  bones[0].quaternion.copy(turn)
  for (const i of [1, 2]) bones[i].position.copy(at[i].clone().sub(at[i - 1]).applyQuaternion(turn.clone().invert()))
  holder.add(bones[0])
  bones[0].add(bones[1])
  bones[1].add(bones[2])
  // Bound in `unit`s: the joints' matrices without the holder.
  const inverses = at.map((p) => new Matrix4().compose(p, turn, new Vector3(1, 1, 1)).invert())
  const pts: number[] = [], si: number[] = [], sw: number[] = []
  for (let i = 0; i <= 20; i++) {
    const x = i / 8
    for (const y of [0.9, 1.1]) {
      pts.push(x * unit, y * unit, 0.05 * unit)
      const j = x < 1 ? 0 : x < 2 ? 1 : 2
      si.push(j, Math.min(2, j + 1), 0, 0)
      sw.push(0.75, 0.25, 0, 0)
    }
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(new Float32Array(pts), 3))
  g.setAttribute('normal', new BufferAttribute(new Float32Array(pts.length).fill(0).map((_, i) => (i % 3 === 2 ? 1 : 0)), 3))
  g.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(si), 4))
  g.setAttribute('skinWeight', new BufferAttribute(new Float32Array(sw), 4))
  const mesh = new SkinnedMesh(g, new MeshStandardMaterial())
  root.add(mesh)
  root.updateMatrixWorld(true)
  mesh.bind(new Skeleton(bones, inverses), new Matrix4())
  return { root, mesh, bones }
}

/** Where sxpaint draws the points of an imported rig with these poses. */
function drawn(kit: Kit, bones: BoneData[], place: Placement, weights: Float32Array, sk: NonNullable<ReturnType<typeof readSkeleton>>): Vector3[] {
  const M = new Matrix4().makeScale(place.s, place.s, place.s).multiply(new Matrix4().makeTranslation(place.offset.x, place.offset.y, place.offset.z)).multiply(skinnedMatrix(sk, kit.mesh))
  const geo = kit.mesh.geometry.clone().applyMatrix4(M)
  const root = new Object3D()
  const nodes = new Map<string, Object3D>(), rests = new Map<string, Matrix4>()
  const parents = boneParents(bones)
  for (const b of boneOrder(bones)) {
    const p = parents.get(b.id)
    rests.set(b.id, restMatrix(b, to))
    const n = new Object3D()
    ;(p ? nodes.get(p)! : root).add(n)
    setLocal(n, boneLocal(rests.get(b.id)!, p ? rests.get(p) : undefined, poseValues(b.pose)))
    nodes.set(b.id, n)
  }
  root.updateMatrixWorld(true)
  const out = skinGeometry(geo, weights, bones.map((b) => nodes.get(b.id)!.matrixWorld.clone().multiply(rests.get(b.id)!.clone().invert())))
  const pos = out.getAttribute('position')
  return Array.from({ length: pos.count }, (_, i) => new Vector3().fromBufferAttribute(pos, i))
}

/** Where three.js draws the file's points, in document-space pixels. */
function wanted(kit: Kit, place: Placement): Vector3[] {
  kit.root.updateMatrixWorld(true)
  const n = kit.mesh.geometry.getAttribute('position').count
  return Array.from({ length: n }, (_, i) => {
    const v = kit.mesh.getVertexPosition(i, new Vector3()).applyMatrix4(kit.mesh.matrixWorld)
    return v.add(place.offset).multiplyScalar(place.s)
  })
}

const place: Placement = { s: 100, offset: new Vector3(-1, -1, 0) }
const turns: [string, Quaternion][] = [
  ['joints with x along the bone', new Quaternion()],
  ['joints with y along the bone', new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -Math.PI / 2)],
  ['joints at odd angles', new Quaternion().setFromEuler(new Euler(0.7, -1.2, 2.1))]
]

for (const [name, turn] of turns) {
  for (const unit of [1, 100]) {
    test(`an imported arm bends as its file does: ${name}${unit > 1 ? ', bound in centimetres' : ''}`, () => {
      const kit = armFile(turn, unit)
      // The file is saved posed.
      kit.bones[0].quaternion.multiply(new Quaternion().setFromEuler(new Euler(0.4, 0.2, -0.5)))
      kit.bones[1].quaternion.multiply(new Quaternion().setFromEuler(new Euler(-0.3, 0.9, 0.6)))
      kit.root.updateMatrixWorld(true)
      const sk = readSkeleton(kit.root)!
      assert.equal(sk.joints.length, 3)
      const bones = skeletonBones(sk, place, toDoc, to)
      // Bones run joint to joint, 100 px each.
      near(bones[0].tail.x - bones[0].head.x, 100, 0.01, 'bone length')
      const si = kit.mesh.geometry.getAttribute('skinIndex'), sw = kit.mesh.geometry.getAttribute('skinWeight')
      const weights = partWeights(sk, kit.mesh, 0, si.count, { index: (i, k) => si.getComponent(i, k), weight: (i, k) => sw.getComponent(i, k) })
      assert.equal(weights.length, si.count * WEIGHT_STRIDE)
      const now = poseReader(sk, bones, place, to)()
      assert.ok(isPosed(now[0]))
      const posed = bones.map((b, i) => ({ ...b, pose: { rotation: { x: now[i].rotation_x, y: now[i].rotation_y, z: now[i].rotation_z }, position: { x: now[i].x, y: now[i].y, z: now[i].z }, scale: now[i].scale } }))
      const a = drawn(kit, posed, place, weights, sk), b = wanted(kit, place)
      a.forEach((v, i) => near(v.distanceTo(b[i]), 0, 0.05, `point ${i}`))
    })
  }
}

test('imported clips become actions that play the same moves', () => {
  const kit = armFile(turns[2][1])
  const sk = readSkeleton(kit.root)!
  const bones = skeletonBones(sk, place, toDoc, to)
  assert.ok(poseReader(sk, bones, place, to)().every((v) => !isPosed(v)), 'the bind pose should be rest')
  const q0 = kit.bones[1].quaternion.clone()
  const qs = [0, 0.5, 1].map((t) => q0.clone().multiply(new Quaternion().setFromAxisAngle(new Vector3(0.3, 1, 0.2).normalize(), Math.sin(t * Math.PI) * 1.4)))
  const p0 = kit.bones[0].position
  const clip = new AnimationClip('Armature|Bend', 1, [
    new QuaternionKeyframeTrack('lower.quaternion', [0, 0.5, 1], qs.flatMap((q) => q.toArray())),
    new VectorKeyframeTrack('upper.position', [0, 1], [...p0.toArray(), p0.x, p0.y + 0.5, p0.z])
  ])
  const prop = new AnimationClip('Fan', 1, [new VectorKeyframeTrack('fan.position', [0, 1], [0, 0, 0, 1, 1, 1])])
  const { actions, other } = skeletonActions(kit.root, [clip, prop], sk, bones, place, to)
  assert.equal(other, 1)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].name, 'Bend')
  assert.equal(actions[0].length, 1)
  // Half a unit up is 50 px up the canvas (y counts down).
  near(sampleTrack(actions[0].channels['upper:y']!, 1), -50, 0.1, 'shift')
  assert.ok(!Object.keys(actions[0].channels).some((k) => k.startsWith('hand:')), 'a still joint needs no keys')
  // At a time between keys the drawn points agree with three.js.
  const si = kit.mesh.geometry.getAttribute('skinIndex'), sw = kit.mesh.geometry.getAttribute('skinWeight')
  const weights = partWeights(sk, kit.mesh, 0, si.count, { index: (i, k) => si.getComponent(i, k), weight: (i, k) => sw.getComponent(i, k) })
  for (const t of [0.2, 0.5, 0.83]) {
    const v = (b: string, p: string, d: number): number => (actions[0].channels[`${b}:${p}`] ? sampleTrack(actions[0].channels[`${b}:${p}`]!, t) : d)
    const posed = bones.map((b) => ({ ...b, pose: { rotation: { x: v(b.name, 'rotation_x', 0), y: v(b.name, 'rotation_y', 0), z: v(b.name, 'rotation_z', 0) }, position: { x: v(b.name, 'x', 0), y: v(b.name, 'y', 0), z: v(b.name, 'z', 0) }, scale: v(b.name, 'scale', 1) } }))
    const i = t < 0.5 ? 0 : 1
    kit.bones[1].quaternion.copy(qs[i]).slerp(qs[i + 1], (t - i * 0.5) / 0.5)
    kit.bones[0].position.set(p0.x, 1 + 0.5 * t, p0.z)
    const a = drawn(kit, posed, place, weights, sk), b = wanted(kit, place)
    a.forEach((x, n) => near(x.distanceTo(b[n]), 0, 0.6, `t ${t} point ${n}`))
    kit.bones[1].quaternion.copy(q0)
    kit.bones[0].position.set(p0.x, 1, p0.z)
  }
})

test('angles stay near the frame before, by either way of writing them', () => {
  const v = { x: 0, y: 0, z: 0, rotation_x: -179, rotation_y: 10, rotation_z: 0, scale: 1 }
  near(nearAngles(v, { ...v, rotation_x: 178 }).rotation_x, 181, 1e-9)
  const flip = nearAngles({ ...v, rotation_x: 170, rotation_y: 89, rotation_z: 170 }, { ...v, rotation_x: -9, rotation_y: 92, rotation_z: -9 })
  const q = (p: typeof v): Quaternion => new Quaternion().setFromEuler(new Euler(p.rotation_x * DEG, p.rotation_y * DEG, -p.rotation_z * DEG, 'XYZ'))
  near(flip.rotation_y, 91, 1e-6)
  near(Math.abs(q(flip).dot(q({ ...v, rotation_x: 170, rotation_y: 89, rotation_z: 170 }))), 1, 1e-9)
})

test('clip names lose what exporters put before them', () => {
  assert.equal(clipName('Armature|Walk|BaseLayer'), 'Walk')
  assert.equal(clipName('Run'), 'Run')
  assert.equal(clipName('Armature'), 'Armature')
})
