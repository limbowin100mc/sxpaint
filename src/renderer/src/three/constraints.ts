// Object constraints, as in Blender: an object or group aims at, copies, or
// rides along with another, or is kept inside limits. They run after
// keyframes and drivers have placed everything, owners after their targets,
// and work on world transforms (world units are doc pixels, y up).

import { Euler, Matrix4, Quaternion, Vector3, type Object3D } from 'three'
import type { AimAxis, ConstraintData, ConstraintKind } from './types'

export const CONSTRAINT_KINDS: ConstraintKind[] = [
  'track_to', 'copy_location', 'copy_rotation', 'copy_scale', 'child_of', 'limit_location', 'limit_rotation'
]

export const CONSTRAINT_LABELS: Record<ConstraintKind, string> = {
  track_to: 'Aim at',
  copy_location: 'Copy position',
  copy_rotation: 'Copy turn',
  copy_scale: 'Copy scale',
  child_of: 'Ride along (child of)',
  limit_location: 'Limit position',
  limit_rotation: 'Limit turn'
}

export const needsTarget = (k: ConstraintKind): boolean => k !== 'limit_location' && k !== 'limit_rotation'

const DEG = Math.PI / 180
const AXES: Record<AimAxis, Vector3> = {
  '+x': new Vector3(1, 0, 0), '-x': new Vector3(-1, 0, 0),
  '+y': new Vector3(0, 1, 0), '-y': new Vector3(0, -1, 0),
  '+z': new Vector3(0, 0, 1), '-z': new Vector3(0, 0, -1)
}

interface Xf {
  p: Vector3
  q: Quaternion
  s: Vector3
}

function worldOf(n: Object3D): Xf {
  const p = new Vector3(), q = new Quaternion(), s = new Vector3()
  n.matrixWorld.decompose(p, q, s)
  return { p, q, s }
}

/** The target's world transform now, for `rest`. */
export function restOf(n: Object3D): NonNullable<ConstraintData['rest']> {
  n.updateWorldMatrix(true, false)
  const w = worldOf(n)
  return { p: w.p.toArray() as [number, number, number], q: w.q.toArray() as [number, number, number, number], s: w.s.toArray() as [number, number, number] }
}

const restXf = (r: NonNullable<ConstraintData['rest']>): Xf => ({
  p: new Vector3(...r.p), q: new Quaternion(...r.q), s: new Vector3(...r.s)
})

const on = (c: ConstraintData): boolean => c.on !== false && (c.influence ?? 1) > 0

/** Ids each owner waits for, so targets are solved first. */
export function constraintOrder(owners: Map<string, ConstraintData[]>): string[] {
  const out: string[] = []
  const state = new Map<string, 1 | 2>()
  const visit = (id: string): void => {
    const s = state.get(id)
    if (s === 2) return
    if (s === 1) return // a ring: solve it in list order
    state.set(id, 1)
    for (const c of owners.get(id) ?? []) if (c.target && owners.has(c.target)) visit(c.target)
    state.set(id, 2)
    out.push(id)
  }
  for (const id of owners.keys()) visit(id)
  return out
}

/**
 * Applies one owner's constraints to its node. `targetOf` finds a target's
 * node (already solved). Leaves the node's local transform set and its world
 * matrix (and its children's) up to date.
 */
export function solveConstraints(node: Object3D, list: ConstraintData[], targetOf: (id: string) => Object3D | null): void {
  if (!list.some(on)) return
  node.updateWorldMatrix(true, false)
  const cur = worldOf(node)
  for (const c of list) {
    if (!on(c)) continue
    const k = Math.min(1, Math.max(0, c.influence ?? 1))
    const ax = c.axes ?? { x: true, y: true, z: true }
    const tn = c.target ? targetOf(c.target) : null
    if (needsTarget(c.kind) && !tn) continue
    if (tn) tn.updateWorldMatrix(true, false)
    const t = tn ? worldOf(tn) : null
    const next: Xf = { p: cur.p.clone(), q: cur.q.clone(), s: cur.s.clone() }
    switch (c.kind) {
      case 'track_to': {
        const dir = t!.p.clone().sub(cur.p)
        if (dir.lengthSq() < 1e-9) break
        // Point +z at the target with y kept up (or z up when looking straight up or down).
        dir.normalize()
        const up = Math.abs(dir.y) > 0.999 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0)
        const m = new Matrix4().lookAt(dir, new Vector3(), up)
        const look = new Quaternion().setFromRotationMatrix(m)
        const aim = AXES[c.aim ?? '+z']
        next.q.copy(look.multiply(new Quaternion().setFromUnitVectors(aim, new Vector3(0, 0, 1))))
        break
      }
      case 'copy_location': {
        const want = c.offset && c.rest ? cur.p.clone().add(t!.p.clone().sub(new Vector3(...c.rest.p))) : t!.p
        if (ax.x) next.p.x = want.x
        if (ax.y) next.p.y = want.y
        if (ax.z) next.p.z = want.z
        break
      }
      case 'copy_rotation': {
        const want = c.offset && c.rest ? t!.q.clone().multiply(new Quaternion(...c.rest.q).invert()).multiply(cur.q) : t!.q.clone()
        if (ax.x && ax.y && ax.z) next.q.copy(want)
        else {
          const a = new Euler().setFromQuaternion(cur.q, 'XYZ'), b = new Euler().setFromQuaternion(want, 'XYZ')
          next.q.setFromEuler(new Euler(ax.x ? b.x : a.x, ax.y ? b.y : a.y, ax.z ? b.z : a.z, 'XYZ'))
        }
        break
      }
      case 'copy_scale': {
        // Scale is a ratio: how much the target has grown since the constraint was made.
        const base = c.rest ? new Vector3(...c.rest.s) : t!.s
        const r = new Vector3(t!.s.x / (base.x || 1), t!.s.y / (base.y || 1), t!.s.z / (base.z || 1))
        if (ax.x) next.s.x *= r.x
        if (ax.y) next.s.y *= r.y
        if (ax.z) next.s.z *= r.z
        break
      }
      case 'child_of': {
        // The owner moves as if parented to the target from the moment the constraint was made.
        const r = c.rest ? restXf(c.rest) : t!
        const delta = new Matrix4().compose(t!.p, t!.q, t!.s).multiply(new Matrix4().compose(r.p, r.q, r.s).invert())
        const m = delta.multiply(new Matrix4().compose(cur.p, cur.q, cur.s))
        m.decompose(next.p, next.q, next.s)
        break
      }
      case 'limit_location': {
        // Limits are in doc pixels from the canvas middle: x right, y down, z toward the viewer.
        const lim = (v: number, lo?: number, hi?: number): number => Math.min(hi ?? Infinity, Math.max(lo ?? -Infinity, v))
        if (ax.x) next.p.x = lim(next.p.x, c.min?.x, c.max?.x)
        if (ax.y) next.p.y = -lim(-next.p.y, c.min?.y, c.max?.y)
        if (ax.z) next.p.z = lim(next.p.z, c.min?.z, c.max?.z)
        break
      }
      case 'limit_rotation': {
        const e = new Euler().setFromQuaternion(cur.q, 'XYZ')
        const lim = (v: number, lo?: number, hi?: number): number => Math.min(hi ?? Infinity, Math.max(lo ?? -Infinity, v))
        const x = ax.x ? lim(e.x / DEG, c.min?.x, c.max?.x) * DEG : e.x
        const y = ax.y ? lim(e.y / DEG, c.min?.y, c.max?.y) * DEG : e.y
        // Degrees of z count clockwise, as everywhere in sxpaint.
        const z = ax.z ? -lim(-e.z / DEG, c.min?.z, c.max?.z) * DEG : e.z
        next.q.setFromEuler(new Euler(x, y, z, 'XYZ'))
        break
      }
    }
    cur.p.lerp(next.p, k)
    cur.q.slerp(next.q, k)
    cur.s.lerp(next.s, k)
  }
  // Back to the node's own space.
  const world = new Matrix4().compose(cur.p, cur.q, cur.s)
  const local = node.parent ? node.parent.matrixWorld.clone().invert().multiply(world) : world
  local.decompose(node.position, node.quaternion, node.scale)
  node.updateMatrixWorld(true)
}
