// Pure maths for camera objects, movable pivots and the move/turn gizmos.
// Scene coordinates: doc pixels with y down and z toward the viewer; the
// world (three.js) frame has its origin at the canvas centre and y up.

import { Euler, Quaternion, Vector3 } from 'three'
import type { CameraData, Vec3, ViewState } from './types'

const DEG = Math.PI / 180
/** The original fixed field of view, degrees. */
export const BASE_FOV = 28

/** Vertical field of view of a view, degrees: the lens on 24 mm tall film, or the original 28 degrees. */
export function viewFov(v: ViewState): number {
  return v.lens ? (2 * Math.atan(12 / v.lens)) / DEG : BASE_FOV
}

/** Camera distance at which the z = 0 plane fills a canvas `height` tall. */
export function viewDistance(height: number, v: ViewState): number {
  return height / 2 / Math.tan((viewFov(v) * DEG) / 2)
}

/**
 * Where a view's camera sits and what it looks at, world pixels.
 * `dolly` is an extra zoom factor (the posed animation's camera_zoom).
 */
export function viewPose(v: ViewState, height: number, dolly = 1): { position: Vector3; target: Vector3; radius: number } {
  const d = viewDistance(height, v)
  const yaw = v.yaw * DEG, pitch = Math.max(-85, Math.min(85, v.pitch)) * DEG
  const radius = d / Math.max(0.05, dolly * (v.zoom ?? 1))
  const target = new Vector3(v.panX ?? 0, -(v.panY ?? 0), v.panZ ?? 0)
  const position = new Vector3(radius * Math.sin(yaw) * Math.cos(pitch), radius * Math.sin(pitch), radius * Math.cos(yaw) * Math.cos(pitch)).add(target)
  return { position, target, radius }
}

/**
 * The orbit view that puts the camera at `position` looking at `target`, both doc pixels,
 * on a `width` x `height` canvas. Lens and roll come from `base`. Straight up or down
 * views are held to 85 degrees, as orbiting is.
 */
export function aimView(position: Vec3, target: Vec3, width: number, height: number, base: ViewState): ViewState {
  const dx = position.x - target.x, dy = -(position.y - target.y), dz = position.z - target.z
  const r = Math.hypot(dx, dy, dz)
  if (!(r > 1e-6)) throw new Error('The camera position and the point it looks at must differ.')
  const out: ViewState = {
    ...base,
    yaw: round(Math.atan2(dx, dz) / DEG),
    pitch: round(Math.max(-85, Math.min(85, Math.asin(dy / r) / DEG))),
    zoom: viewDistance(height, base) / r,
    panX: target.x - width / 2,
    panY: target.y - height / 2,
    panZ: target.z
  }
  return out
}

/** Where a view's camera is and what it looks at, doc pixels (the inverse of aimView). */
export function viewPlace(v: ViewState, width: number, height: number): { position: Vec3; target: Vec3 } {
  const { position, target } = viewPose(v, height)
  const doc = (p: Vector3): Vec3 => ({ x: p.x + width / 2, y: height / 2 - p.y, z: p.z })
  return { position: doc(position), target: doc(target) }
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6

/** The plain view part of a camera, without its id, name and number. */
export function cameraView(c: CameraData): ViewState {
  const { id: _id, name: _name, number: _n, ...v } = c
  return v
}

// ── Pivots ──────────────────────────────────────────────────────────────

/** A doc-axis vector (y down) in world axes (y up). */
const w = (p: Vec3): Vector3 => new Vector3(p.x, -p.y, p.z)

/**
 * How far an object's mesh origin sits from its centre when it turns (Euler XYZ, radians,
 * world axes) and scales by `k` about `pivot` (doc pixels from the centre): pv - k R pv,
 * world pixels. Zero for no pivot.
 */
export function pivotShift(pivot: Vec3 | undefined, rotation: Vec3, k = 1): Vector3 {
  if (!pivot || (!pivot.x && !pivot.y && !pivot.z)) return new Vector3()
  const pv = w(pivot)
  const turned = pv.clone().applyEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ')).multiplyScalar(k)
  return pv.sub(turned)
}

/** A world-axis vector back in doc axes. */
const doc = (v: Vector3): Vec3 => ({ x: v.x, y: -v.y, z: v.z })

/**
 * Moves an object's pivot to the point `at` (doc pixels, the frame its position is in),
 * or back to its centre for null, without moving the object. Returns its new stored
 * centre and pivot offset.
 */
export function objectPivotTo(position: Vec3, rotation: Vec3, pivot: Vec3 | undefined, at: Vec3 | null): { position: Vec3; pivot: Vec3 | undefined } {
  const s = doc(pivotShift(pivot, rotation))
  // Where the object's middle really is now.
  const mid = { x: position.x + s.x, y: position.y + s.y, z: position.z + s.z }
  if (!at) return { position: mid, pivot: undefined }
  const q = new Quaternion().setFromEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ')).invert()
  const pv = doc(w({ x: at.x - mid.x, y: at.y - mid.y, z: at.z - mid.z }).applyQuaternion(q))
  const tiny = Math.hypot(pv.x, pv.y, pv.z) < 1e-6
  return { position: { x: at.x - pv.x, y: at.y - pv.y, z: at.z - pv.z }, pivot: tiny ? undefined : pv }
}

/**
 * Moves a group's pivot to the point `at` (doc pixels, its parent's frame) without moving
 * the group: its position becomes `at`, its pivot that point in its children's coordinates.
 */
export function groupPivotTo(position: Vec3, rotation: Vec3, scale: number, pivot: Vec3, at: Vec3): { position: Vec3; pivot: Vec3 } {
  const q = new Quaternion().setFromEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ')).invert()
  const d = doc(w({ x: at.x - position.x, y: at.y - position.y, z: at.z - position.z }).applyQuaternion(q).divideScalar(Math.max(1e-6, scale)))
  return { position: { ...at }, pivot: { x: pivot.x + d.x, y: pivot.y + d.y, z: pivot.z + d.z } }
}

/** Where a group's children-frame point shows in its parent's frame, doc pixels. */
export function groupPointOut(position: Vec3, rotation: Vec3, scale: number, pivot: Vec3, p: Vec3): Vec3 {
  const d = w({ x: p.x - pivot.x, y: p.y - pivot.y, z: p.z - pivot.z }).applyEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ')).multiplyScalar(scale)
  const v = doc(d)
  return { x: position.x + v.x, y: position.y + v.y, z: position.z + v.z }
}

// ── Gizmos ──────────────────────────────────────────────────────────────

/**
 * How far a drag moves along an axis, given the axis' screen direction (doc pixels per
 * world pixel along it) and the pointer's move on screen: the projection of the move
 * onto the axis, divided by how long the axis looks. Axes seen end-on give 0.
 */
export function axisDrag(axisScreen: { x: number; y: number }, move: { x: number; y: number }): number {
  const len2 = axisScreen.x * axisScreen.x + axisScreen.y * axisScreen.y
  if (len2 < 1e-4) return 0
  return (move.x * axisScreen.x + move.y * axisScreen.y) / len2
}

/** The signed angle, radians, from `a` to `b` about `centre`, on screen (y down: clockwise positive). */
export function screenAngle(centre: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const a0 = Math.atan2(a.y - centre.y, a.x - centre.x)
  const a1 = Math.atan2(b.y - centre.y, b.x - centre.x)
  let d = a1 - a0
  while (d > Math.PI) d -= 2 * Math.PI
  while (d < -Math.PI) d += 2 * Math.PI
  return d
}

/** Distance from a point to the segment a-b. */
export function segmentDistance(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

/** Distance from a point to a closed polyline. */
export function polylineDistance(p: { x: number; y: number }, pts: { x: number; y: number }[]): number {
  let best = Infinity
  for (let i = 0; i < pts.length; i++) best = Math.min(best, segmentDistance(p, pts[i], pts[(i + 1) % pts.length]))
  return best
}

/** Turns a rotation (Euler XYZ, radians) by `angle` about a world axis. */
export function turnAbout(rotation: Vec3, axis: Vector3, angle: number): Vec3 {
  const q = new Quaternion().setFromEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ'))
  q.premultiply(new Quaternion().setFromAxisAngle(axis.clone().normalize(), angle))
  const e = new Euler().setFromQuaternion(q, 'XYZ')
  return { x: e.x, y: e.y, z: e.z }
}

// ── Wheel zoom ──────────────────────────────────────────────────────────

/**
 * Zooming by `factor` about a point on the look-at plane: the camera moves toward the
 * point, so it stays under the pointer. `at` and the look-at point are world pixels;
 * returns the new look-at point.
 */
export function zoomAbout(target: Vector3, at: Vector3, factor: number): Vector3 {
  return at.clone().add(target.clone().sub(at).multiplyScalar(1 / factor))
}

/** One wheel event's zoom factor: about 10 % a notch, the same both ways. */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 400 : deltaY
  return Math.exp(-Math.max(-600, Math.min(600, px)) * 0.001)
}
