// Skeletons, weights and animations of an imported model, as sxpaint rigs and
// actions. A joint in a file can point any way; a bone here has its Y axis
// along it. What a joint does to the skin is its change from the bind pose
// (posed · bind⁻¹), which doesn't depend on which way it points, so each bone
// gets a rest frame of its own and is moved by the same change.

import { AnimationClip, AnimationMixer, Matrix4, Quaternion, Vector3, type Bone, type Object3D, type SkinnedMesh } from 'three'
import { newId } from '../engine/geom'
import { reduceKeys } from '../motion/bvh'
import { MAX_DURATION, type ActionData, type Tracks } from '../motion/model'
import { poseFromLocal, restMatrix, WEIGHT_STRIDE, type PoseValues, type ToSpace } from './rig'
import type { BoneData } from './types'

/** Model space to the rig's: moved by `offset`, then scaled by `s`. */
export interface Placement {
  s: number
  offset: Vector3
}

interface Joint {
  node: Object3D
  name: string
  parent: number
  /** Bind matrix in the model's space. */
  bind: Matrix4
}

export interface FileSkeleton {
  joints: Joint[]
  index: Map<Object3D, number>
  /** Turns bind space into the space the model is shown in (centimetres to metres, z-up to y-up). */
  fix: Matrix4
}

const Y = new Vector3(0, 1, 0)
const DEG = Math.PI / 180

const isSkinned = (o: Object3D): o is SkinnedMesh => (o as SkinnedMesh).isSkinnedMesh && !!(o as SkinnedMesh).skeleton?.bones?.length

const invertible = (m: Matrix4): boolean => Number.isFinite(m.determinant()) && Math.abs(m.determinant()) > 1e-18

/** The file's joints with their bind matrices, parents first, or null when nothing is skinned. */
export function readSkeleton(root: Object3D): FileSkeleton | null {
  root.updateMatrixWorld(true)
  const binds = new Map<Object3D, Matrix4>()
  const skinned: SkinnedMesh[] = []
  root.traverse((n) => {
    if (isSkinned(n)) skinned.push(n)
  })
  if (!skinned.length) return null
  for (const m of skinned) {
    // Meshes can be bound in spaces of their own: read later ones through a joint they share.
    const C = bindSpace(m, binds)
    m.skeleton.bones.forEach((b, i) => {
      const inv = m.skeleton.boneInverses[i]
      if (b && !binds.has(b)) binds.set(b, inv && invertible(inv) ? C.clone().multiply(inv.clone().invert()) : b.matrixWorld.clone())
    })
  }
  // Joints no mesh uses that sit between ones that are used keep the chain whole.
  for (const b of [...binds.keys()]) {
    for (let p = b.parent; p && (p as Bone).isBone; p = p.parent) {
      if (binds.has(p)) continue
      // Where it stood against its child.
      binds.set(p, binds.get(b)!.clone().multiply(b.matrixWorld.clone().invert()).multiply(p.matrixWorld))
    }
  }
  const order: Object3D[] = []
  root.traverse((n) => {
    if (binds.has(n)) order.push(n)
  })
  const index = new Map(order.map((n, i) => [n, i]))
  const joints = order.map((node) => {
    let p = node.parent
    while (p && !index.has(p)) p = p.parent
    const u = node.userData as { name?: string; originalName?: string }
    return { node, name: String(u.originalName ?? u.name ?? node.name ?? '').trim() || 'Bone', parent: p ? index.get(p)! : -1, bind: binds.get(node)! }
  })
  return { joints, index, fix: spaceFix(joints) }
}

/** What takes a mesh's own bind space to the one the joints were first read in. */
export function bindSpace(m: SkinnedMesh, binds: Map<Object3D, Matrix4>): Matrix4 {
  for (let i = 0; i < m.skeleton.bones.length; i++) {
    const known = binds.get(m.skeleton.bones[i])
    if (known && m.skeleton.boneInverses[i]) return known.clone().multiply(m.skeleton.boneInverses[i])
  }
  return new Matrix4()
}

/**
 * Some files bind in other units or with another axis up than they show the
 * model in; the nodes above the joints make up for it. That size and quarter
 * turns go into the bind pose, so the rig doesn't rest at a hundredth of its size.
 */
function spaceFix(joints: Joint[]): Matrix4 {
  const top = joints.find((j) => j.parent < 0)
  if (!top || !invertible(top.bind)) return new Matrix4()
  const q = new Quaternion(), s = new Vector3()
  top.node.matrixWorld.clone().multiply(top.bind.clone().invert()).decompose(new Vector3(), q, s)
  const size = (Math.abs(s.x) + Math.abs(s.y) + Math.abs(s.z)) / 3
  const out = new Matrix4()
  if (2 * Math.acos(Math.min(1, Math.abs(q.w))) > 45 * DEG) {
    const e = new Matrix4().makeRotationFromQuaternion(q).elements.map((v) => Math.round(v))
    const snapped = new Matrix4().fromArray(e)
    // Only a clean quarter turn: anything else is a pose.
    if (Math.abs(snapped.determinant() - 1) < 1e-6 && new Quaternion().setFromRotationMatrix(snapped).angleTo(q) < 3 * DEG) out.copy(snapped)
  }
  if (Math.abs(size - 1) > 0.01) out.multiply(new Matrix4().makeScale(size, size, size))
  return out
}

/** Takes a skinned mesh's points to the space the rig rests in. */
export function skinnedMatrix(sk: FileSkeleton, m: SkinnedMesh): Matrix4 {
  const binds = new Map(sk.joints.map((j) => [j.node, j.bind]))
  return sk.fix.clone().multiply(bindSpace(m, binds)).multiply(m.bindMatrix)
}

/** For a plain mesh hanging from a joint: the joint, and the matrix that puts it where it is in the bind pose. */
export function rideOn(sk: FileSkeleton, m: Object3D): { joint: number; matrix: Matrix4 } | null {
  let p = m.parent
  while (p && !sk.index.has(p)) p = p.parent
  if (!p) return null
  const joint = sk.index.get(p)!
  return { joint, matrix: sk.fix.clone().multiply(sk.joints[joint].bind).multiply(p.matrixWorld.clone().invert()).multiply(m.matrixWorld) }
}

/** Weights for a part's points: four joints and four weights each, as sxpaint keeps them. */
export function partWeights(sk: FileSkeleton, m: SkinnedMesh | null, joint: number, count: number, get: { index(i: number, k: number): number; weight(i: number, k: number): number } | null): Float32Array {
  const out = new Float32Array(count * WEIGHT_STRIDE)
  const to = m ? m.skeleton.bones.map((b) => sk.index.get(b) ?? 0) : []
  for (let i = 0; i < count; i++) {
    const o = i * WEIGHT_STRIDE
    let total = 0
    if (m && get) for (let k = 0; k < 4; k++) total += Math.max(0, get.weight(i, k))
    if (total < 1e-6) {
      out[o] = Math.max(0, joint)
      out[o + 4] = 1
      continue
    }
    for (let k = 0; k < 4; k++) {
      const w = Math.max(0, get!.weight(i, k)) / total
      out[o + k] = w > 0 ? to[get!.index(i, k)] ?? 0 : 0
      out[o + 4 + k] = w
    }
  }
  return out
}

/** A joint's own bind frame, freed of scale, in the rig's space (document pixels, y up). */
function frameIn(m: Matrix4, place: Placement): { at: Vector3; q: Quaternion; scale: number } {
  const at = new Vector3(), q = new Quaternion(), s = new Vector3()
  m.decompose(at, q, s)
  return { at: at.add(place.offset).multiplyScalar(place.s), q, scale: (s.x + s.y + s.z) / 3 }
}

/**
 * The joints as bones. `toDoc` turns a point of the rig's space into document
 * coordinates and `to` is its inverse (what the scene builds rest frames with).
 */
export function skeletonBones(sk: FileSkeleton, place: Placement, toDoc: (v: Vector3) => { x: number; y: number; z: number }, to: ToSpace): BoneData[] {
  const J = sk.joints
  const frames = J.map((j) => frameIn(sk.fix.clone().multiply(j.bind), place))
  const kids = J.map((_, i) => J.map((c, k) => (c.parent === i ? k : -1)).filter((k) => k >= 0))
  const under = J.map(() => 0)
  for (let i = J.length - 1; i >= 0; i--) if (J[i].parent >= 0) under[J[i].parent] += under[i] + 1
  const height = Math.max(1, ...frames.map((f) => f.at.length()))
  const least = Math.max(0.5, height * 0.002)
  const reach = (i: number, k: number): Vector3 => frames[k].at.clone().sub(frames[i].at)
  const yOf = (i: number): Vector3 => Y.clone().applyQuaternion(frames[i].q)
  const aligned = (i: number): number | undefined => kids[i].find((k) => {
    const v = reach(i, k)
    return v.length() > least && v.normalize().dot(yOf(i)) > 0.9995
  })
  // Files from Blender or sxpaint have the Y axis along the bone: then every bone can keep its joint's frame.
  const parents = J.map((_, i) => i).filter((i) => kids[i].some((k) => reach(i, k).length() > least))
  const alongY = parents.length > 0 && parents.filter((i) => aligned(i) !== undefined).length >= parents.length * 0.5
  const dirs: Vector3[] = [], lengths: number[] = []
  J.forEach((j, i) => {
    const parent = j.parent
    const given = Number((j.node.userData as { length?: number }).length)
    const worldScale = new Vector3().setFromMatrixScale(sk.fix.clone().multiply(j.bind)).x
    const straight = aligned(i)
    const far = kids[i].filter((k) => reach(i, k).length() > least)
    let dir: Vector3, len: number
    if (straight !== undefined) {
      dir = yOf(i)
      len = reach(i, straight).length()
    } else if (alongY) {
      dir = yOf(i)
      len = far.length ? Math.max(least, ...far.map((k) => reach(i, k).dot(dir))) : parent >= 0 ? lengths[parent] * 0.5 : height * 0.1
    } else if (far.length) {
      // Toward the child that carries on: the straightest one, or from the top bone the one with most below it.
      const pick = far.length === 1 ? far[0] : parent >= 0 && dirs[parent]
        ? far.reduce((a, b) => (reach(i, b).normalize().dot(dirs[parent]) > reach(i, a).normalize().dot(dirs[parent]) ? b : a))
        : far.reduce((a, b) => (under[b] > under[a] ? b : a))
      const v = reach(i, pick)
      len = v.length()
      dir = v.normalize()
    } else {
      dir = parent >= 0 ? dirs[parent].clone() : yOf(i)
      len = parent >= 0 ? lengths[parent] * 0.5 : height * 0.1
    }
    if (alongY && given > 0 && Number.isFinite(given)) len = given * worldScale * place.s
    dirs.push(dir)
    lengths.push(Math.max(least, len))
  })
  const taken = new Set<string>()
  const ids = J.map(() => newId('bone'))
  return J.map((j, i) => {
    let name = j.name.slice(0, 60)
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${j.name.slice(0, 54)}.${String(n).padStart(3, '0')}`
    taken.add(name.toLowerCase())
    const b: BoneData = {
      id: ids[i],
      name,
      ...(j.parent >= 0 ? { parent: ids[j.parent] } : {}),
      head: toDoc(frames[i].at),
      tail: toDoc(frames[i].at.clone().addScaledVector(dirs[i], lengths[i]))
    }
    if (dirs[i].dot(yOf(i)) > 0.9995) {
      // Same Y axis: the roll that makes the two frames one.
      const own = new Quaternion().setFromRotationMatrix(restMatrix(b, to))
      const twist = own.invert().multiply(frames[i].q)
      const roll = (2 * Math.atan2(twist.y, twist.w)) / DEG
      const r = ((((roll + 180) % 360) + 360) % 360) - 180
      if (Math.abs(r) > 1e-4) b.roll = r
    }
    return b
  })
}

/** Reads poses off the file's nodes as they stand, for the bones made from them. */
export function poseReader(sk: FileSkeleton, bones: BoneData[], place: Placement, to: ToSpace): () => PoseValues[] {
  const rests = bones.map((b) => restMatrix(b, to))
  const W = new Matrix4().makeScale(place.s, place.s, place.s).multiply(new Matrix4().makeTranslation(place.offset.x, place.offset.y, place.offset.z))
  const Winv = W.clone().invert()
  // posed bone = W · node · (fix · bind)⁻¹ · W⁻¹ · rest
  const back = sk.joints.map((j, i) => sk.fix.clone().multiply(j.bind).invert().multiply(Winv).multiply(rests[i]))
  return () => {
    const posed = sk.joints.map((j, i) => W.clone().multiply(j.node.matrixWorld).multiply(back[i]))
    return sk.joints.map((j, i) => {
      const parent = j.parent >= 0 ? j.parent : -1
      const local = parent >= 0 ? posed[parent].clone().invert().multiply(posed[i]) : posed[i]
      return poseFromLocal(local, rests[i], parent >= 0 ? rests[parent] : undefined)
    })
  }
}

const PROPS = ['x', 'y', 'z', 'rotation_x', 'rotation_y', 'rotation_z', 'scale'] as const

/** The same turn in angles near the ones before, so a clip never spins the long way round. */
export function nearAngles(v: PoseValues, prev: PoseValues): PoseValues {
  const near = (a: number, b: number): number => a + 360 * Math.round((b - a) / 360)
  const cost = (p: PoseValues): number => Math.abs(p.rotation_x - prev.rotation_x) + Math.abs(p.rotation_y - prev.rotation_y) + Math.abs(p.rotation_z - prev.rotation_z)
  const fit = (x: number, y: number, z: number): PoseValues => ({ ...v, rotation_x: near(x, prev.rotation_x), rotation_y: near(y, prev.rotation_y), rotation_z: near(z, prev.rotation_z) })
  const a = fit(v.rotation_x, v.rotation_y, v.rotation_z)
  const b = fit(v.rotation_x + 180, 180 - v.rotation_y, v.rotation_z + 180)
  return cost(b) < cost(a) - 1e-6 ? b : a
}

/** A clip's name without what exporters put in front of it (Armature|Walk). */
export function clipName(name: string): string {
  return (name.split('|').filter((s) => s && !/^(armature|baselayer|animlayer\d*)$/i.test(s)).pop() ?? name).trim().slice(0, 80) || 'Action'
}

/** The file's clips as actions on these bones. Clips that move no joint are counted in `other`. */
export function skeletonActions(root: Object3D, clips: AnimationClip[], sk: FileSkeleton, bones: BoneData[], place: Placement, to: ToSpace, fps = 30): { actions: Omit<ActionData, 'id'>[]; other: number; cut: number } {
  const read = poseReader(sk, bones, place, to)
  const mixer = new AnimationMixer(root)
  const actions: Omit<ActionData, 'id'>[] = []
  let other = 0, cut = 0
  const jointNames = new Set(sk.joints.flatMap((j) => [j.node.name, j.node.uuid]))
  const start = sk.joints.map((j) => ({ n: j.node, p: j.node.position.clone(), q: j.node.quaternion.clone(), s: j.node.scale.clone() }))
  for (const clip of clips) {
    if (!clip.tracks.some((t) => jointNames.has(t.name.replace(/\.(position|quaternion|scale|morphTargetInfluences.*)$/, '')))) {
      other++
      continue
    }
    const length = Math.min(MAX_DURATION, clip.duration)
    if (clip.duration > MAX_DURATION) cut++
    const pose = length < 0.05
    const frames = pose ? 1 : Math.max(2, Math.round(length * fps) + 1)
    const act = mixer.clipAction(clip)
    act.reset().play()
    const channels: Tracks = {}
    let prev: PoseValues[] | null = null
    for (let f = 0; f < frames; f++) {
      const t = frames > 1 ? (length * f) / (frames - 1) : 0
      // Never quite the end: the mixer wraps there.
      mixer.setTime(Math.min(t, clip.duration * (1 - 1e-7)))
      root.updateMatrixWorld(true)
      const now = read().map((v, i) => (prev ? nearAngles(v, prev[i]) : v))
      now.forEach((v, i) => {
        for (const p of PROPS) (channels[`${bones[i].name}:${p}`] ??= []).push({ id: '', t: Math.round(t * 10000) / 10000, v: Math.round(v[p] * 1000) / 1000, ease: 'linear' })
      })
      prev = now
    }
    act.stop()
    mixer.uncacheAction(clip)
    for (const j of start) {
      j.n.position.copy(j.p)
      j.n.quaternion.copy(j.q)
      j.n.scale.copy(j.s)
    }
    for (const [key, keys] of Object.entries(channels)) {
      const prop = key.slice(key.lastIndexOf(':') + 1)
      const rest = prop === 'scale' ? 1 : 0
      const tol = prop === 'scale' ? 0.001 : prop.startsWith('rotation') ? 0.05 : 0.05
      // A channel that stays at rest says nothing.
      if (keys!.every((k) => Math.abs(k.v - rest) <= tol * 0.5)) {
        delete channels[key]
        continue
      }
      const still = keys!.every((k) => Math.abs(k.v - keys![0].v) <= tol * 0.5)
      channels[key] = (still ? keys!.slice(0, 1) : reduceKeys(keys!, tol)).map((k) => ({ ...k, id: newId('k') }))
    }
    if (!Object.keys(channels).length) {
      // The clip holds the bind pose: keep one key so it is still a clip.
      channels[`${bones[0].name}:rotation_x`] = [{ id: newId('k'), t: 0, v: 0, ease: 'linear' }]
    }
    actions.push({ name: clipName(clip.name), kind: pose ? 'pose' : 'action', length: pose ? 0 : Math.round(length * 1000) / 1000, channels })
  }
  root.updateMatrixWorld(true)
  return { actions, other, cut }
}

/** Whether a pose is more than rounding away from rest. */
export function isPosed(v: PoseValues): boolean {
  return Math.abs(v.x) > 0.05 || Math.abs(v.y) > 0.05 || Math.abs(v.z) > 0.05 || Math.abs(v.rotation_x) > 0.05 || Math.abs(v.rotation_y) > 0.05 || Math.abs(v.rotation_z) > 0.05 || Math.abs(v.scale - 1) > 0.002
}

