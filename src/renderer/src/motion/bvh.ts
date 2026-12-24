// Motion capture: BVH files read and retargeted onto a rig as an action.
//
// A BVH file is a joint hierarchy (offsets in its rest pose, where every
// joint's frame is the world's) and frames of channel values. Retargeting
// works by bone direction: each of our bones turns so that it points the way
// its mocap bone points, frame by frame, which also copes with a T-pose
// capture on an A-pose character. The rest twist comes along with the turn.

import { Euler, Quaternion, Vector3 } from 'three'
import { newId } from '../engine/geom'
import type { Keyframe, Tracks } from './model'

const DEG = Math.PI / 180

export class BvhError extends Error {}
const bad = (msg: string): never => {
  throw new BvhError(msg)
}

export interface BvhJoint {
  name: string
  parent: number
  offset: Vector3
  channels: string[]
  /** Where its channels start in a frame. */
  at: number
  /** The end site's offset, for a joint with no children. */
  end?: Vector3
  children: number[]
}

export interface Bvh {
  joints: BvhJoint[]
  frames: Float32Array[]
  frameTime: number
}

export function parseBvh(text: string): Bvh {
  const tok = text.split(/\s+/).filter(Boolean)
  let i = 0
  const next = (): string => {
    if (i >= tok.length) bad('The BVH file ends too early.')
    return tok[i++]
  }
  const num = (): number => {
    const s = next()
    const v = Number(s)
    if (!Number.isFinite(v)) bad(`Expected a number in the BVH file, found "${s}".`)
    return v
  }
  if (next().toUpperCase() !== 'HIERARCHY') bad('This is not a BVH file: it should start with HIERARCHY.')
  const joints: BvhJoint[] = []
  let channelCount = 0
  const readJoint = (parent: number): void => {
    const name = next()
    if (next() !== '{') bad(`Expected { after joint ${name}.`)
    const j: BvhJoint = { name, parent, offset: new Vector3(), channels: [], at: channelCount, children: [] }
    const id = joints.length
    joints.push(j)
    if (parent >= 0) joints[parent].children.push(id)
    for (;;) {
      const t = next()
      const up = t.toUpperCase()
      if (up === 'OFFSET') j.offset.set(num(), num(), num())
      else if (up === 'CHANNELS') {
        const n = num()
        if (!Number.isInteger(n) || n < 0 || n > 6) bad(`Joint ${name} has ${n} channels; BVH joints have up to 6.`)
        for (let k = 0; k < n; k++) j.channels.push(next().toLowerCase())
        j.at = channelCount
        channelCount += n
      } else if (up === 'JOINT') readJoint(id)
      else if (up === 'END') {
        next() // Site
        if (next() !== '{') bad('Expected { after End Site.')
        if (next().toUpperCase() !== 'OFFSET') bad('Expected OFFSET in End Site.')
        j.end = new Vector3(num(), num(), num())
        if (next() !== '}') bad('Expected } after End Site.')
      } else if (t === '}') break
      else bad(`Unexpected "${t}" in joint ${name}.`)
      if (joints.length > 500) bad('That BVH file has more than 500 joints.')
    }
  }
  const root = next().toUpperCase()
  if (root !== 'ROOT') bad('Expected ROOT in the BVH hierarchy.')
  readJoint(-1)
  if (next().toUpperCase() !== 'MOTION') bad('Expected MOTION after the hierarchy.')
  next() // Frames:
  const count = num()
  next() // Frame
  next() // Time:
  const frameTime = num()
  if (!Number.isInteger(count) || count < 1) bad('The BVH file has no frames.')
  if (!(frameTime > 0 && frameTime < 10)) bad('The BVH frame time must be above 0.')
  if (count * channelCount > 2e7) bad('That BVH file is too long to import.')
  const frames: Float32Array[] = []
  for (let f = 0; f < count; f++) {
    const row = new Float32Array(channelCount)
    for (let c = 0; c < channelCount; c++) row[c] = num()
    frames.push(row)
  }
  return { joints, frames, frameTime }
}

/** A joint's local turn in one frame (channels in their written order). */
function jointRotation(j: BvhJoint, row: Float32Array, out: Quaternion): Quaternion {
  out.identity()
  const q = new Quaternion()
  j.channels.forEach((c, k) => {
    const v = row[j.at + k] * DEG
    if (c === 'xrotation') out.multiply(q.setFromAxisAngle(new Vector3(1, 0, 0), v))
    else if (c === 'yrotation') out.multiply(q.setFromAxisAngle(new Vector3(0, 1, 0), v))
    else if (c === 'zrotation') out.multiply(q.setFromAxisAngle(new Vector3(0, 0, 1), v))
  })
  return out
}

function jointPosition(j: BvhJoint, row: Float32Array): Vector3 {
  const p = j.offset.clone()
  j.channels.forEach((c, k) => {
    if (c === 'xposition') p.x = row[j.at + k]
    else if (c === 'yposition') p.y = row[j.at + k]
    else if (c === 'zposition') p.z = row[j.at + k]
  })
  return p
}

/** Common mocap joint names for each bone of an auto-rigged biped. */
const NAMES: Record<string, string[]> = {
  hips: ['hips', 'pelvis', 'hip', 'root'],
  head: ['head'],
  neck: ['neck', 'neck1'],
  'shoulder.L': ['leftshoulder', 'leftcollar', 'lcollar', 'l_clavicle', 'leftclavicle'],
  'upper_arm.L': ['leftarm', 'leftuparm', 'leftupperarm', 'lshldr', 'l_upperarm', 'lshoulder'],
  'forearm.L': ['leftforearm', 'leftlowerarm', 'lforearm', 'l_forearm', 'leftelbow'],
  'hand.L': ['lefthand', 'lhand', 'l_hand', 'leftwrist'],
  'thigh.L': ['leftupleg', 'leftthigh', 'lthigh', 'leftupperleg', 'l_thigh', 'lefthip'],
  'shin.L': ['leftleg', 'leftshin', 'lshin', 'leftlowerleg', 'l_calf', 'leftknee'],
  'foot.L': ['leftfoot', 'lfoot', 'l_foot', 'leftankle']
}
for (const [k, v] of Object.entries(NAMES)) {
  if (!k.endsWith('.L')) continue
  NAMES[k.replace('.L', '.R')] = v.map((n) => n.replace(/^left/, 'right').replace(/^l_/, 'r_').replace(/^l(?=[a-z])/, 'r'))
}

const plain = (n: string): string => n.toLowerCase().replace(/^.*[:|]/, '').replace(/[\s-]/g, '')

export interface RigBone {
  name: string
  parent?: string
  /** Rest joints in the rig's own axes (x right, y up, z toward the viewer). */
  head: Vector3
  tail: Vector3
  roll?: number
}

/**
 * Which mocap joint drives which bone: given names first, then common names,
 * and the spine and chest from the joints between the hips and the neck.
 */
export function mapJoints(bvh: Bvh, bones: RigBone[], given: Record<string, string> = {}): Map<string, number> {
  const out = new Map<string, number>()
  const byName = new Map(bvh.joints.map((j, i) => [plain(j.name), i]))
  const lower = new Map(bones.map((b) => [b.name.toLowerCase(), b.name]))
  for (const [bone, joint] of Object.entries(given)) {
    const b = lower.get(bone.toLowerCase())
    const j = byName.get(plain(joint))
    if (!b) bad(`map: "${bone}" is not a bone of the rig.`)
    if (j === undefined) bad(`map: "${joint}" is not a joint in the BVH file (${bvh.joints.slice(0, 30).map((x) => x.name).join(', ')}).`)
    out.set(b!, j!)
  }
  for (const b of bones) {
    if (out.has(b.name)) continue
    const names = NAMES[b.name] ?? [plain(b.name)]
    for (const n of names) {
      const j = byName.get(n)
      if (j !== undefined) {
        out.set(b.name, j)
        break
      }
    }
  }
  // Spine and chest: the joints between the hips and the neck.
  const hips = out.get(lower.get('hips') ?? '')
  const neck = out.get(lower.get('neck') ?? '')
  if (hips !== undefined && neck !== undefined) {
    const between: number[] = []
    for (let p = bvh.joints[neck].parent; p >= 0 && p !== hips; p = bvh.joints[p].parent) between.unshift(p)
    const spine = lower.get('spine'), chest = lower.get('chest')
    if (spine && !out.has(spine) && between.length) out.set(spine, between[0])
    if (chest && !out.has(chest) && between.length > 1) out.set(chest, between[between.length - 1])
  }
  return out
}

export interface RetargetOptions {
  /** Keys per second in the action (at most the capture's own rate). */
  fps?: number
  /** Move the hips with the capture (else it stays in place). */
  rootMotion?: boolean
  /** Rig pixels per mocap unit for root motion; worked out from the hips height when left out. */
  scale?: number
  /** Drop keys a straight line between their neighbours already gives within this many degrees. */
  tolerance?: number
  map?: Record<string, string>
  /** Only this span of the capture, seconds. */
  from?: number
  to?: number
}

/** Rest turn of a bone in rig axes: Y along the bone, then its roll. */
function restTurn(b: RigBone): Quaternion {
  const dir = b.tail.clone().sub(b.head)
  const q = dir.lengthSq() > 1e-12 ? new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), dir.normalize()) : new Quaternion()
  if (b.roll) q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), b.roll * DEG))
  return q
}

/** Keeps the keys a straight line can't stand in for. */
export function reduceKeys(keys: Keyframe[], tolerance: number): Keyframe[] {
  if (keys.length <= 2 || tolerance <= 0) return keys
  const keep = [keys[0]]
  let a = 0
  for (let i = 1; i < keys.length - 1; i++) {
    const b = keys[i + 1]
    let ok = true
    for (let k = a + 1; k <= i; k++) {
      const u = (keys[k].t - keys[a].t) / (b.t - keys[a].t)
      if (Math.abs(keys[a].v + (b.v - keys[a].v) * u - keys[k].v) > tolerance) {
        ok = false
        break
      }
    }
    if (!ok) {
      keep.push(keys[i])
      a = i
    }
  }
  keep.push(keys[keys.length - 1])
  return keep
}

/** The capture as action channels for the rig (bone names), times from 0. */
export function retarget(bvh: Bvh, bones: RigBone[], opts: RetargetOptions = {}): { channels: Tracks; length: number; mapped: Record<string, string>; frames: number } {
  const map = mapJoints(bvh, bones, opts.map)
  if (!map.size) bad(`None of the BVH joints match the rig's bones. Give map { bone: joint }. Its joints: ${bvh.joints.slice(0, 30).map((j) => j.name).join(', ')}.`)
  const J = bvh.joints
  const byName = new Map(bones.map((b) => [b.name, b]))
  const order: RigBone[] = []
  const visit = (b: RigBone, seen: Set<string>): void => {
    if (order.includes(b) || seen.has(b.name)) return
    seen.add(b.name)
    const p = b.parent ? byName.get(b.parent) : undefined
    if (p) visit(p, seen)
    order.push(b)
  }
  for (const b of bones) visit(b, new Set())
  // A mocap joint's rest direction: toward the joint that drives this bone's child, else its first child, else its end.
  const restDir = (b: RigBone, j: number): Vector3 => {
    const kids = bones.filter((c) => c.parent === b.name && map.has(c.name))
    for (const c of kids) {
      const cj = map.get(c.name)!
      // The child joint's offset from this one, through any joints between.
      const v = new Vector3()
      let cur = cj
      while (cur >= 0 && cur !== j) {
        v.add(J[cur].offset)
        cur = J[cur].parent
      }
      if (cur === j && v.lengthSq() > 1e-12) return v.normalize()
    }
    if (J[j].children.length) {
      const v = J[J[j].children[0]].offset.clone()
      if (v.lengthSq() > 1e-12) return v.normalize()
    }
    if (J[j].end && J[j].end!.lengthSq() > 1e-12) return J[j].end!.clone().normalize()
    return b.tail.clone().sub(b.head).normalize()
  }
  const rest = new Map(order.map((b) => [b.name, restTurn(b)]))
  const fix = new Map<string, Quaternion>()
  for (const b of order) {
    const j = map.get(b.name)
    if (j === undefined) continue
    const ours = b.tail.clone().sub(b.head).normalize()
    fix.set(b.name, new Quaternion().setFromUnitVectors(ours, restDir(b, j)))
  }
  const rate = 1 / bvh.frameTime
  const fps = Math.max(1, Math.min(rate, opts.fps ?? Math.min(rate, 30)))
  const total = Math.max(bvh.frameTime, (bvh.frames.length - 1) * bvh.frameTime)
  const from = Math.max(0, opts.from ?? 0)
  const to = Math.min(total, opts.to ?? total)
  if (!(to > from)) bad('to must come after from, within the capture.')
  // Root motion: rig pixels per mocap unit from the hips height over the feet.
  const hipsBone = bones.find((b) => b.name.toLowerCase() === 'hips')
  const hipsJoint = hipsBone ? map.get(hipsBone.name) : undefined
  let scale = opts.scale ?? 1
  if (opts.scale === undefined && hipsBone && hipsJoint !== undefined) {
    const feet = bones.filter((b) => /^foot\./i.test(b.name))
    const ourHeight = feet.length ? hipsBone.head.y - Math.min(...feet.map((f) => f.head.y)) : 0
    const footJ = feet.map((f) => map.get(f.name)).filter((x): x is number => x !== undefined)
    let mocapHeight = 0
    for (const fj of footJ) {
      let y = 0
      for (let c = fj; c >= 0 && c !== hipsJoint; c = J[c].parent) y += J[c].offset.y
      mocapHeight = Math.max(mocapHeight, -y)
    }
    if (ourHeight > 1 && mocapHeight > 1e-6) scale = ourHeight / mocapHeight
  }
  const channels: Tracks = {}
  const push = (key: string, t: number, v: number): void => {
    ;(channels[key] ??= []).push({ id: newId('k'), t: Math.round(t * 1000) / 1000, v: Math.round(v * 1000) / 1000, ease: 'linear' })
  }
  const world: Quaternion[] = J.map(() => new Quaternion())
  const local = new Quaternion()
  const steps = Math.max(1, Math.round((to - from) * fps))
  let rootStart: Vector3 | null = null
  const prevEuler = new Map<string, Vector3>()
  for (let s = 0; s <= steps; s++) {
    const t = from + ((to - from) * s) / steps
    const f = Math.min(bvh.frames.length - 1, Math.round(t / bvh.frameTime))
    const row = bvh.frames[f]
    J.forEach((j, i) => {
      jointRotation(j, row, local)
      world[i].copy(j.parent >= 0 ? world[j.parent] : new Quaternion()).multiply(local)
    })
    const D = new Map<string, Quaternion>()
    for (const b of order) {
      const j = map.get(b.name)
      const parentD = b.parent && D.has(b.parent) ? D.get(b.parent)! : new Quaternion()
      const d = j !== undefined ? world[j].clone().multiply(fix.get(b.name)!) : parentD.clone()
      D.set(b.name, d)
      if (j === undefined) continue
      // pose = rest⁻¹ · parentD⁻¹ · D · rest
      const q = rest.get(b.name)!.clone().invert().multiply(parentD.clone().invert()).multiply(d).multiply(rest.get(b.name)!)
      const e = new Euler().setFromQuaternion(q, 'XYZ')
      let v = new Vector3(e.x / DEG, e.y / DEG, -e.z / DEG)
      // Keep angles continuous from frame to frame (no jumps of 360°).
      const prev = prevEuler.get(b.name)
      if (prev) v = new Vector3(...([v.x, v.y, v.z].map((a, k) => a + 360 * Math.round(([prev.x, prev.y, prev.z][k] - a) / 360)) as [number, number, number]))
      prevEuler.set(b.name, v)
      push(`${b.name}:rotation_x`, t - from, v.x)
      push(`${b.name}:rotation_y`, t - from, v.y)
      push(`${b.name}:rotation_z`, t - from, v.z)
    }
    if (opts.rootMotion && hipsBone && hipsJoint !== undefined) {
      const p = jointPosition(J[hipsJoint], row)
      rootStart ??= p.clone()
      const dp = p.sub(rootStart).multiplyScalar(scale)
      push(`${hipsBone.name}:x`, t - from, dp.x)
      push(`${hipsBone.name}:y`, t - from, -dp.y)
      push(`${hipsBone.name}:z`, t - from, dp.z)
    }
  }
  const tol = opts.tolerance ?? 0.3
  for (const [k, keys] of Object.entries(channels)) {
    const reduced = reduceKeys(keys!, k.endsWith(':x') || k.endsWith(':y') || k.endsWith(':z') ? tol * 0.5 : tol)
    // A channel that never moves says nothing.
    if (reduced.length === 2 && Math.abs(reduced[0].v) < 1e-3 && Math.abs(reduced[1].v) < 1e-3) delete channels[k]
    else channels[k] = reduced
  }
  const mapped: Record<string, string> = {}
  for (const [b, j] of map) mapped[b] = J[j].name
  return { channels, length: Math.round((to - from) * 1000) / 1000, mapped, frames: steps + 1 }
}

export const _test = { jointRotation, restTurn }
