// Moving, turning and sizing in the 3D space: what a pointer's path, a locked
// axis and typed numbers come to, as plain maths. The space's own axes are
// X to the right, Y away from the viewer and Z up from the floor.

import { Matrix4, Quaternion, Vector3 } from 'three'
import { flyAxes, flyProject, flyRay, flyScale, type Fly } from './fly'

export type MoveKind = 'move' | 'turn' | 'size'
export type SpaceAxis = 'x' | 'y' | 'z'

/** The space's axes in the world the scene is drawn in (y up, z toward the front). */
export const AXIS: Record<SpaceAxis, Vector3> = { x: new Vector3(1, 0, 0), y: new Vector3(0, 0, -1), z: new Vector3(0, 1, 0) }

/** From the world to the space's axes and back. */
export const toSpace = (v: Vector3): Vector3 => new Vector3(v.x, -v.z, v.y)
export const fromSpace = (v: Vector3): Vector3 => new Vector3(v.x, v.z, -v.y)

const TO = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2)
/** A turn in the world as the space's axes have it, and back. */
export const turnToSpace = (q: Quaternion): Quaternion => TO.clone().multiply(q).multiply(TO.clone().invert())
export const turnFromSpace = (q: Quaternion): Quaternion => TO.clone().invert().multiply(q).multiply(TO)

export interface Lock {
  axis: SpaceAxis
  /** Every axis but this one. */
  others: boolean
}

export interface MoveState {
  kind: MoveKind
  lock: Lock | null
  /** Typed so far, or empty. */
  typed: string
  /** Where the pointer began and is now, window pixels. */
  from: { x: number; y: number }
  to: { x: number; y: number }
  /** What it all turns and grows about. */
  pivot: Vector3
  /** Whole steps (Ctrl), and a tenth of the pointer's movement (Shift). */
  snap: boolean
}

export interface MoveResult {
  /** Goes in front of each thing's own frame. */
  matrix: Matrix4
  /** How far, how much or how many times, for the read-out: a distance on each axis, an angle in degrees, or a factor. */
  by: Vector3 | number
}

/** The number typed, if it is one yet. */
export function typedNumber(s: string): number | null {
  const n = Number(s)
  return s.trim() && s !== '-' && Number.isFinite(n) ? n : null
}

/** How far along a line from `origin` the point nearest a ray is. Null when they run side by side. */
function alongLine(origin: Vector3, dir: Vector3, ray: { from: Vector3; dir: Vector3 }): number | null {
  const w = origin.clone().sub(ray.from), b = dir.dot(ray.dir), d = dir.dot(w), e = ray.dir.dot(w), k = 1 - b * b
  return k < 1e-4 ? null : (b * e - d) / k
}

function onPlane(origin: Vector3, normal: Vector3, ray: { from: Vector3; dir: Vector3 }): Vector3 | null {
  const d = normal.dot(ray.dir)
  if (Math.abs(d) < 0.02) return null
  return ray.from.clone().addScaledVector(ray.dir, normal.dot(origin.clone().sub(ray.from)) / d)
}

/** How far the pointer went along a line through a point; up on the screen where the line runs at the viewer. */
export function wentAlong(f: Fly, origin: Vector3, dir: Vector3, from: { x: number; y: number }, to: { x: number; y: number }, w: number, h: number): number {
  const p = alongLine(origin, dir, flyRay(f, from.x, from.y, w, h)), q = alongLine(origin, dir, flyRay(f, to.x, to.y, w, h))
  if (Math.abs(dir.dot(flyAxes(f).ahead)) < 0.94 && p !== null && q !== null) return q - p
  return (from.y - to.y) * flyScale(f, h, Math.max(1e-6, f.ortho ? f.dist : flyProject(f, origin, w, h).depth))
}

const about = (pivot: Vector3, m: Matrix4): Matrix4 => new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z).multiply(m).multiply(new Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z))

/** Whole steps that suit how near the view is: a tenth of the grid's nearest lines. */
const stepFor = (f: Fly, h: number, depth: number): number => 10 ** Math.floor(Math.log10(flyScale(f, h, depth) * 100))

export function moveBy(m: MoveState, f: Fly, w: number, h: number): MoveResult {
  const at = flyProject(f, m.pivot, w, h), depth = Math.max(1e-6, f.ortho ? f.dist : at.depth), typed = typedNumber(m.typed)
  if (m.kind === 'move') {
    let d = new Vector3()
    if (typed !== null) {
      const l = m.lock ?? { axis: 'x', others: false }
      for (const a of ['x', 'y', 'z'] as const) if ((a === l.axis) !== l.others) d.addScaledVector(AXIS[a], typed)
    } else if (!m.lock) {
      const { right, up } = flyAxes(f), k = flyScale(f, h, depth)
      d.addScaledVector(right, (m.to.x - m.from.x) * k).addScaledVector(up, (m.from.y - m.to.y) * k)
    } else {
      // The pointer's place on the axis or plane, less where it began: what was grabbed stays under it.
      const a = flyRay(f, m.from.x, m.from.y, w, h), b = flyRay(f, m.to.x, m.to.y, w, h), dir = AXIS[m.lock.axis]
      if (m.lock.others) {
        const p = onPlane(m.pivot, dir, a), q = onPlane(m.pivot, dir, b)
        if (p && q) d = q.sub(p)
      } else {
        const p = alongLine(m.pivot, dir, a), q = alongLine(m.pivot, dir, b)
        if (p !== null && q !== null) d.addScaledVector(dir, q - p)
        // Looking along the axis: up on the screen is away.
        else d.addScaledVector(dir, (m.from.y - m.to.y) * flyScale(f, h, depth))
      }
    }
    if (m.snap && typed === null) {
      const s = stepFor(f, h, depth), v = toSpace(d)
      d = fromSpace(new Vector3(Math.round(v.x / s) * s, Math.round(v.y / s) * s, Math.round(v.z / s) * s))
    }
    return { matrix: new Matrix4().makeTranslation(d.x, d.y, d.z), by: toSpace(d) }
  }
  const from = { x: m.from.x - at.x, y: m.from.y - at.y }, to = { x: m.to.x - at.x, y: m.to.y - at.y }
  if (m.kind === 'turn') {
    const toward = flyAxes(f).ahead.negate(), axis = m.lock ? AXIS[m.lock.axis] : toward
    // Anticlockwise on the screen is a turn to the left about an axis that points at the viewer.
    let angle = Math.atan2(from.x * -to.y + from.y * to.x, from.x * to.x + from.y * to.y)
    if (m.lock && axis.dot(toward) < 0) angle = -angle
    let deg = (angle * 180) / Math.PI
    if (m.snap) deg = Math.round(deg / 5) * 5
    if (typed !== null) deg = typed
    return { matrix: about(m.pivot, new Matrix4().makeRotationAxis(axis, (deg * Math.PI) / 180)), by: deg }
  }
  let k = typed ?? Math.hypot(to.x, to.y) / Math.max(4, Math.hypot(from.x, from.y))
  if (m.snap && typed === null) k = Math.round(k * 10) / 10
  k = Math.max(0.001, Math.abs(k))
  const s = new Vector3(1, 1, 1).multiplyScalar(k)
  if (m.lock) {
    const v = new Vector3()
    for (const a of ['x', 'y', 'z'] as const) v[a] = (a === m.lock.axis) !== m.lock.others ? k : 1
    // Sizes have no direction, so only the places swap.
    s.set(v.x, v.z, v.y)
  }
  return { matrix: about(m.pivot, new Matrix4().makeScale(s.x, s.y, s.z)), by: k }
}

/** Which of a thing's own sides (0 width, 1 height, 2 depth) runs along an axis, for growing it one way. */
export function sideAlong(turn: Quaternion, axis: SpaceAxis): 0 | 1 | 2 {
  const v = AXIS[axis].clone().applyQuaternion(turn.clone().invert()), a = [Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)]
  return a.indexOf(Math.max(...a)) as 0 | 1 | 2
}
