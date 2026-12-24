// Rigs: bones on a group, forward and inverse kinematics, and skinning.
//
// A bone's rest frame lives in the rig group's own space (its inner node):
// it sits at the head with its Y axis along the bone (head to tail) and its
// roll about that axis, as in Blender. Posing turns, shifts and scales the
// bone in that frame, and children follow. Skinned objects are deformed on
// the CPU with linear blend skinning: each drawn point moves with up to four
// bones by weight, using the bone's change from rest (pose · rest⁻¹).

import { BufferAttribute, BufferGeometry, Euler, Matrix3, Matrix4, Object3D, Quaternion, Vector3 } from 'three'
import type { BoneData, BonePose, Vec3 } from './types'

const DEG = Math.PI / 180
const Y = new Vector3(0, 1, 0)

export type ToSpace = (x: number, y: number, z: number) => Vector3

/** Bones with their parents first; a missing parent or a loop makes a root. */
export function boneOrder(bones: BoneData[]): BoneData[] {
  const byId = new Map(bones.map((b) => [b.id, b]))
  const out: BoneData[] = []
  const state = new Map<string, 1 | 2>()
  const visit = (b: BoneData, trail: Set<string>): void => {
    if (state.get(b.id) === 2) return
    trail.add(b.id)
    const p = b.parent ? byId.get(b.parent) : undefined
    if (p && !trail.has(p.id)) visit(p, trail)
    state.set(b.id, 2)
    out.push(b)
  }
  for (const b of bones) visit(b, new Set())
  return out
}

/** The parent a bone really hangs from (none when missing or in a loop). */
export function boneParents(bones: BoneData[]): Map<string, string | undefined> {
  const byId = new Map(bones.map((b) => [b.id, b]))
  const out = new Map<string, string | undefined>()
  for (const b of bones) {
    let ok = !!b.parent && byId.has(b.parent)
    if (ok) {
      const seen = new Set([b.id])
      let cur = b.parent
      while (cur) {
        if (seen.has(cur)) {
          ok = false
          break
        }
        seen.add(cur)
        cur = byId.get(cur)?.parent
        if (cur && !byId.has(cur)) break
      }
    }
    out.set(b.id, ok ? b.parent : undefined)
  }
  return out
}

/** The rest frame of a bone in its rig's space. */
export function restMatrix(b: BoneData, to: ToSpace): Matrix4 {
  const head = to(b.head.x, b.head.y, b.head.z)
  const tail = to(b.tail.x, b.tail.y, b.tail.z)
  const dir = tail.sub(head)
  const q = dir.lengthSq() > 1e-12 ? new Quaternion().setFromUnitVectors(Y, dir.normalize()) : new Quaternion()
  if (b.roll) q.multiply(new Quaternion().setFromAxisAngle(Y, b.roll * DEG))
  return new Matrix4().compose(head, q, new Vector3(1, 1, 1))
}

export function boneLength(b: BoneData): number {
  return Math.hypot(b.tail.x - b.head.x, b.tail.y - b.head.y, b.tail.z - b.head.z)
}

export interface PoseValues {
  x: number
  y: number
  z: number
  rotation_x: number
  rotation_y: number
  rotation_z: number
  scale: number
}

export function poseValues(p: BonePose | undefined): PoseValues {
  return {
    x: p?.position?.x ?? 0,
    y: p?.position?.y ?? 0,
    z: p?.position?.z ?? 0,
    rotation_x: p?.rotation?.x ?? 0,
    rotation_y: p?.rotation?.y ?? 0,
    rotation_z: p?.rotation?.z ?? 0,
    scale: p?.scale ?? 1
  }
}

/** The pose's turn and scale as a matrix in the bone's rest frame. */
export function poseMatrix(v: PoseValues): Matrix4 {
  const q = new Quaternion().setFromEuler(new Euler(v.rotation_x * DEG, v.rotation_y * DEG, -v.rotation_z * DEG, 'XYZ'))
  const s = Math.max(0.0001, v.scale)
  return new Matrix4().compose(new Vector3(), q, new Vector3(s, s, s))
}

/** Puts a matrix into a node's position, turn and scale. */
export function setLocal(node: Object3D, m: Matrix4): void {
  m.decompose(node.position, node.quaternion, node.scale)
}

/**
 * A bone node's local matrix (under its parent bone's node, or the rig's
 * space for a root): parentRest⁻¹ · shift · rest · turn. The shift is in
 * canvas axes (x right, y down, z toward the viewer) as the rig sits at rest.
 */
export function boneLocal(rest: Matrix4, parentRest: Matrix4 | undefined, pose: PoseValues): Matrix4 {
  const m = new Matrix4().makeTranslation(pose.x, -pose.y, pose.z).multiply(rest).multiply(poseMatrix(pose))
  return parentRest ? parentRest.clone().invert().multiply(m) : m
}

/** A pose value back from a turn: the Euler angles (degrees, z clockwise) of a local quaternion relative to rest. */
export function poseFromLocal(local: Matrix4, rest: Matrix4, parentRest: Matrix4 | undefined): PoseValues {
  // local = parentRest⁻¹ · T(d) · rest · turn  →  d from the places, turn = rest⁻¹ · T(-d) · parentRest · local
  const m = parentRest ? parentRest.clone().multiply(local) : local.clone()
  const p = new Vector3().setFromMatrixPosition(m).sub(new Vector3().setFromMatrixPosition(rest))
  const turn = rest.clone().invert().multiply(new Matrix4().makeTranslation(-p.x, -p.y, -p.z)).multiply(m)
  const q = new Quaternion(), s = new Vector3()
  turn.decompose(new Vector3(), q, s)
  const e = new Euler().setFromQuaternion(q, 'XYZ')
  const r = (n: number): number => Math.round(n * 1000) / 1000
  return {
    x: r(p.x), y: r(-p.y), z: r(p.z),
    rotation_x: r(e.x / DEG), rotation_y: r(e.y / DEG), rotation_z: r(-e.z / DEG),
    scale: r((s.x + s.y + s.z) / 3)
  }
}

// ── Inverse kinematics ─────────────────────────────────────────────────────

const tmpQ = new Quaternion()
const tmpQ2 = new Quaternion()

/** Turns a node by a world-space rotation, keeping its place. */
function turnWorld(node: Object3D, q: Quaternion): void {
  const parentQ = node.parent ? node.parent.getWorldQuaternion(tmpQ2) : new Quaternion()
  const worldQ = node.getWorldQuaternion(tmpQ)
  const next = parentQ.clone().invert().multiply(q.clone().multiply(worldQ))
  node.quaternion.copy(next)
  node.updateMatrixWorld(true)
}

/**
 * Cyclic coordinate descent: `chain` runs from the tip bone up to the chain's
 * root; the tip's tail (its local (0, length, 0)) reaches toward `target`.
 * A pole turns the chain about its root-to-tip line so the middle joints
 * bend toward it. `influence` blends with the pose the bones had.
 */
export function solveIk(chain: Object3D[], tipLength: number, target: Vector3, pole?: Vector3 | null, influence = 1, iterations = 24): void {
  if (!chain.length) return
  const before = chain.map((n) => n.quaternion.clone())
  const tip = chain[0]
  const eff = new Vector3()
  const joint = new Vector3()
  const a = new Vector3(), b = new Vector3()
  const tipPoint = (): Vector3 => tip.localToWorld(eff.set(0, tipLength, 0))
  // Two bones and a pole have one answer: work it out. (Stepping toward it can fold a knee
  // backward, and turning that round to the pole would spin the whole leg.)
  const bent = !!pole && chain.length === 2 && bendTwo(chain[1], tip, tipPoint, target, pole)
  if (bent) iterations = 0
  // Within reach: how far the chain could stretch.
  for (let it = 0; it < iterations; it++) {
    for (const node of chain) {
      node.getWorldPosition(joint)
      a.copy(tipPoint()).sub(joint)
      b.copy(target).sub(joint)
      if (a.lengthSq() < 1e-10 || b.lengthSq() < 1e-10) continue
      const q = new Quaternion().setFromUnitVectors(a.normalize(), b.normalize())
      turnWorld(node, q)
    }
    if (tipPoint().distanceTo(target) < 0.05) break
  }
  if (pole && !bent && chain.length >= 2) {
    const root = chain[chain.length - 1]
    const r = root.getWorldPosition(new Vector3())
    const axis = tipPoint().clone().sub(r)
    if (axis.lengthSq() > 1e-8) {
      axis.normalize()
      const mid = chain[chain.length - 2].getWorldPosition(new Vector3()).sub(r)
      const toPole = pole.clone().sub(r)
      mid.sub(axis.clone().multiplyScalar(mid.dot(axis)))
      toPole.sub(axis.clone().multiplyScalar(toPole.dot(axis)))
      if (mid.lengthSq() > 1e-8 && toPole.lengthSq() > 1e-8) {
        mid.normalize()
        toPole.normalize()
        let ang = Math.acos(Math.max(-1, Math.min(1, mid.dot(toPole))))
        if (new Vector3().crossVectors(mid, toPole).dot(axis) < 0) ang = -ang
        turnWorld(root, new Quaternion().setFromAxisAngle(axis, ang))
      }
    }
  }
  if (influence < 0.999) {
    chain.forEach((n, i) => n.quaternion.copy(before[i]).slerp(n.quaternion.clone(), Math.max(0, influence)))
    chain[chain.length - 1].updateMatrixWorld(true)
  }
}

/** Bends two bones so the tip reaches `target` with the joint between them toward `pole`, each by the shortest turn. */
function bendTwo(root: Object3D, mid: Object3D, tip: () => Vector3, target: Vector3, pole: Vector3): boolean {
  const r = root.getWorldPosition(new Vector3()), m = mid.getWorldPosition(new Vector3()), e = tip().clone()
  const l1 = r.distanceTo(m), l2 = m.distanceTo(e), axis = target.clone().sub(r), far = axis.length()
  if (!(l1 > 1e-6 && l2 > 1e-6 && far > 1e-6)) return false
  axis.multiplyScalar(1 / far)
  const side = pole.clone().sub(r)
  side.addScaledVector(axis, -side.dot(axis))
  if (side.lengthSq() < 1e-8) return false
  side.normalize()
  const d = Math.max(Math.abs(l1 - l2) + 1e-6, Math.min(l1 + l2, far))
  const along = (l1 * l1 + d * d - l2 * l2) / (2 * d), out = Math.sqrt(Math.max(0, l1 * l1 - along * along))
  const knee = r.clone().addScaledVector(axis, along).addScaledVector(side, out)
  turnWorld(root, new Quaternion().setFromUnitVectors(m.sub(r).normalize(), knee.clone().sub(r).normalize()))
  const now = mid.getWorldPosition(new Vector3())
  turnWorld(mid, new Quaternion().setFromUnitVectors(tip().clone().sub(now).normalize(), target.clone().sub(now).normalize()))
  return true
}

// ── Skinning ───────────────────────────────────────────────────────────────

/** Per drawn point: four bone indices, then four weights. */
export const WEIGHT_STRIDE = 8

/**
 * Moves a geometry's points (and normals) by weighted bone matrices into
 * `out` (made or reused). The matrices are in the object's own unit frame.
 */
export function skinGeometry(base: BufferGeometry, weights: Float32Array, mats: Matrix4[], out?: BufferGeometry | null): BufferGeometry {
  const pos = base.getAttribute('position') as BufferAttribute
  const nor = base.getAttribute('normal') as BufferAttribute | undefined
  const n = pos.count
  let g = out
  if (!g || (g.getAttribute('position') as BufferAttribute | undefined)?.count !== n) {
    g?.dispose()
    g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(new Float32Array(n * 3), 3))
    if (nor) g.setAttribute('normal', new BufferAttribute(new Float32Array(n * 3), 3))
    g.userData.skinned = true
  }
  // The other attributes (uvs, colours, the index) are the base's.
  for (const [name, attr] of Object.entries(base.attributes)) if (name !== 'position' && name !== 'normal' && g.getAttribute(name) !== attr) g.setAttribute(name, attr)
  if (g.index !== base.index) g.setIndex(base.index)
  g.groups = base.groups
  for (const k of ['source', 'triFace']) if (base.userData[k]) g.userData[k] = base.userData[k]
  const nm = mats.map((m) => new Matrix3().getNormalMatrix(m))
  const e = mats.map((m) => m.elements)
  const ne = nm.map((m) => m.elements)
  const P = (g.getAttribute('position') as BufferAttribute).array as Float32Array
  const N = nor ? ((g.getAttribute('normal') as BufferAttribute).array as Float32Array) : null
  const src = pos.array as Float32Array
  const nsrc = nor ? (nor.array as Float32Array) : null
  for (let i = 0; i < n; i++) {
    const x = src[i * 3], y = src[i * 3 + 1], z = src[i * 3 + 2]
    let px = 0, py = 0, pz = 0, nx = 0, ny = 0, nz = 0, total = 0
    const o = i * WEIGHT_STRIDE
    for (let k = 0; k < 4; k++) {
      const w = weights[o + 4 + k]
      if (!(w > 0)) continue
      const j = weights[o + k] | 0
      const m = e[j]
      if (!m) continue
      total += w
      px += w * (m[0] * x + m[4] * y + m[8] * z + m[12])
      py += w * (m[1] * x + m[5] * y + m[9] * z + m[13])
      pz += w * (m[2] * x + m[6] * y + m[10] * z + m[14])
      if (nsrc) {
        const a = ne[j]
        const qx = nsrc[i * 3], qy = nsrc[i * 3 + 1], qz = nsrc[i * 3 + 2]
        nx += w * (a[0] * qx + a[3] * qy + a[6] * qz)
        ny += w * (a[1] * qx + a[4] * qy + a[7] * qz)
        nz += w * (a[2] * qx + a[5] * qy + a[8] * qz)
      }
    }
    if (total < 1e-6) {
      P[i * 3] = x
      P[i * 3 + 1] = y
      P[i * 3 + 2] = z
      if (N && nsrc) N.set(nsrc.subarray(i * 3, i * 3 + 3), i * 3)
      continue
    }
    P[i * 3] = px / total
    P[i * 3 + 1] = py / total
    P[i * 3 + 2] = pz / total
    if (N) {
      const l = Math.hypot(nx, ny, nz) || 1
      N[i * 3] = nx / l
      N[i * 3 + 1] = ny / l
      N[i * 3 + 2] = nz / l
    }
  }
  g.getAttribute('position').needsUpdate = true
  if (N) g.getAttribute('normal').needsUpdate = true
  g.computeBoundingBox()
  g.computeBoundingSphere()
  return g
}

export interface BoneSegment {
  head: Vector3
  tail: Vector3
}

/** How thick the body is around a bone: beside it, and past either end. */
export interface Girth {
  side: number
  head: number
  tail: number
}

/** The distance to a bone in girths of the body around it. */
function girthDistance(p: Vector3, s: BoneSegment, g: Girth, ab: Vector3, ap: Vector3): number {
  ab.copy(s.tail).sub(s.head)
  ap.copy(p).sub(s.head)
  const l = ab.length()
  const along = l > 1e-6 ? ap.dot(ab) / l : 0
  const over = along < 0 ? -along / g.head : along > l ? (along - l) / g.tail : 0
  const side = Math.sqrt(Math.max(0, ap.lengthSq() - along * along)) / g.side
  return Math.hypot(side, over)
}

export function segmentDistance(p: Vector3, s: BoneSegment, ab: Vector3, ap: Vector3): number {
  ab.copy(s.tail).sub(s.head)
  ap.copy(p).sub(s.head)
  const l2 = ab.lengthSq()
  const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ap.dot(ab) / l2)) : 0
  return ap.sub(ab.multiplyScalar(t)).length()
}

/**
 * Automatic weights: each point leans on the bones nearest it (distance to the
 * bone's segment), falling off with the fourth power, at most four bones.
 * `allowed` limits which segment indices a point may use. Points are in the
 * same space as the segments. `extra` adds to the distances, per point and
 * allowed bone (see BodyGrid.detours), and `girths` is how thick the body is
 * around each allowed bone: distances count in those.
 */
export function autoWeights(points: Float32Array, segments: BoneSegment[], allowed?: number[] | null, falloff = 4, extra?: Float32Array, girths?: Girth[]): Float32Array {
  const n = points.length / 3
  const out = new Float32Array(n * WEIGHT_STRIDE)
  const use = allowed?.length ? allowed : segments.map((_, i) => i)
  const p = new Vector3(), ab = new Vector3(), ap = new Vector3()
  const ds = new Float64Array(use.length)
  const usual = girths?.length ? girths.reduce((s, g) => s + g.side, 0) / girths.length : 1
  for (let i = 0; i < n; i++) {
    p.set(points[i * 3], points[i * 3 + 1], points[i * 3 + 2])
    let nearest = Infinity
    for (let k = 0; k < use.length; k++) {
      const s = segments[use[k]], more = extra ? extra[i * use.length + k] * 2 : 0
      ds[k] = girths ? (girthDistance(p, s, girths[k], ab, ap) + more / girths[k].side) * usual : segmentDistance(p, s, ab, ap) + more
      nearest = Math.min(nearest, ds[k])
    }
    // Distances measured against the nearest, so a point on a bone is all that bone's.
    const soft = Math.max(nearest, 1) * 0.15 + 0.5
    const best: [number, number][] = []
    for (let k = 0; k < use.length; k++) {
      const w = 1 / Math.pow(ds[k] + soft, falloff)
      best.push([use[k], w])
    }
    best.sort((a, b) => b[1] - a[1])
    const top = best.slice(0, 4)
    let total = top.reduce((s, [, w]) => s + w, 0)
    // Tiny shares only blur the shape: drop them.
    const kept = top.filter(([, w]) => w / total >= 0.02)
    total = kept.reduce((s, [, w]) => s + w, 0)
    kept.forEach(([j, w], k) => {
      out[i * WEIGHT_STRIDE + k] = j
      out[i * WEIGHT_STRIDE + 4 + k] = w / total
    })
  }
  return out
}

/** Every point fully on one bone. */
export function rigidWeights(count: number, bone: number): Float32Array {
  const out = new Float32Array(count * WEIGHT_STRIDE)
  for (let i = 0; i < count; i++) {
    out[i * WEIGHT_STRIDE] = bone
    out[i * WEIGHT_STRIDE + 4] = 1
  }
  return out
}

export const vec = (v: Vec3): Vec3 => ({ x: v.x, y: v.y, z: v.z })
