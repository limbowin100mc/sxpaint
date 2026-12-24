// The free camera of the 3D space: turning, sliding, zooming and walking
// without limits. World pixels, y up, z toward the viewer of the canvas.
// Everything here is plain maths, so it is tested without a window.

import { Box3, Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { viewFov, viewPose } from '../transform-math'
import type { ViewState } from '../types'

export interface Fly {
  /** The point the camera turns about. */
  focus: Vector3
  /** How far the camera is from it. */
  dist: number
  /** Turn about the vertical, radians. 0 looks at the canvas from the front. */
  yaw: number
  /** How far above the floor it looks from, radians. Free to go over the top. */
  pitch: number
  /** Turn of the picture itself, radians, for a camera that has one. */
  roll: number
  /** Vertical field of view, degrees. */
  fov: number
  /** Without perspective: front, side and top views. */
  ortho: boolean
  /** Looking through the scene's own camera. */
  camera: boolean
}

const DEG = Math.PI / 180
/** The field of view of the space itself, degrees. */
export const SPACE_FOV = 38
/** Below this the numbers run out, above it they stop meaning anything. */
const NEAREST = 1e-3
const FARTHEST = 1e8
const TAU = Math.PI * 2

export const startFly = (): Fly => ({ focus: new Vector3(), dist: 900, yaw: 40 * DEG, pitch: 24 * DEG, roll: 0, fov: SPACE_FOV, ortho: false, camera: false })

export const copyFly = (f: Fly): Fly => ({ ...f, focus: f.focus.clone() })

const clampDist = (d: number): number => Math.max(NEAREST, Math.min(FARTHEST, d))

/** The camera's turn. */
export function flyTurn(f: Fly): Quaternion {
  const q = new Quaternion().setFromEuler(new Euler(-f.pitch, f.yaw, 0, 'YXZ'))
  return f.roll ? q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), f.roll)) : q
}

export interface FlyAxes {
  right: Vector3
  up: Vector3
  /** Where it looks. */
  ahead: Vector3
}

export function flyAxes(f: Fly): FlyAxes {
  const q = flyTurn(f)
  return { right: new Vector3(1, 0, 0).applyQuaternion(q), up: new Vector3(0, 1, 0).applyQuaternion(q), ahead: new Vector3(0, 0, -1).applyQuaternion(q) }
}

export const flyEye = (f: Fly): Vector3 => f.focus.clone().addScaledVector(flyAxes(f).ahead, -f.dist)

/** World pixels one screen pixel covers at a distance from the camera, on a screen `h` pixels high. */
export function flyScale(f: Fly, h: number, depth = f.dist): number {
  return (2 * (f.ortho ? f.dist : depth) * Math.tan((f.fov * DEG) / 2)) / Math.max(1, h)
}

/** A screen point (pixels from the top left) as a ray in the world. */
export function flyRay(f: Fly, x: number, y: number, w: number, h: number): { from: Vector3; dir: Vector3 } {
  const { right, up, ahead } = flyAxes(f), eye = flyEye(f), k = flyScale(f, h)
  const dx = (x - w / 2) * k, dy = (h / 2 - y) * k
  if (f.ortho) return { from: eye.addScaledVector(right, dx).addScaledVector(up, dy), dir: ahead }
  return { from: eye, dir: ahead.multiplyScalar(f.dist).addScaledVector(right, dx).addScaledVector(up, dy).normalize() }
}

/** Where a world point is on the screen, and how far in front of the camera (negative: behind it). */
export function flyProject(f: Fly, p: Vector3, w: number, h: number): { x: number; y: number; depth: number } {
  const { right, up, ahead } = flyAxes(f), d = p.clone().sub(flyEye(f)), depth = d.dot(ahead)
  const k = flyScale(f, h, Math.max(1e-9, Math.abs(depth)))
  return { x: w / 2 + d.dot(right) / k, y: h / 2 - d.dot(up) / k, depth }
}

/** Back to the space's own lens after looking through a camera: what is at the focus keeps its size. */
export function leaveCamera(f: Fly): void {
  if (!f.camera) return
  f.camera = false
  f.roll = 0
  const eyeScale = Math.tan((f.fov * DEG) / 2) / Math.tan((SPACE_FOV * DEG) / 2)
  f.dist = clampDist(f.dist * eyeScale)
  f.fov = SPACE_FOV
}

/** Turns about the focus by a drag in screen pixels. `over`: the drag began upside down, where left and right swap. */
export function orbit(f: Fly, dx: number, dy: number, over = false): void {
  const k = 0.0075
  f.yaw = wrap(f.yaw - (over ? -dx : dx) * k)
  f.pitch = wrap(f.pitch + dy * k)
}

export const upsideDown = (f: Fly): boolean => Math.cos(f.pitch) < 0

const wrap = (a: number): number => a - TAU * Math.round(a / TAU)

/** Slides the view with the pointer: what is at `depth` stays under it. */
export function slide(f: Fly, dx: number, dy: number, h: number, depth = f.dist): void {
  const { right, up } = flyAxes(f), k = flyScale(f, h, depth)
  f.focus.addScaledVector(right, -dx * k).addScaledVector(up, dy * k)
}

/**
 * Zooms by `factor` (above 1: nearer) toward a point of the scene, which stays where it is on
 * the screen. The focus goes to that point's distance, so zooming never stops short of it or
 * runs past it, and turning afterwards turns about what was zoomed to.
 */
export function zoomTo(f: Fly, at: Vector3, factor: number): void {
  if (!(factor > 0) || !Number.isFinite(factor)) return
  const eye = flyEye(f), { ahead } = flyAxes(f)
  if (f.ortho) {
    // Without perspective only the size of the window on the scene changes.
    const next = clampDist(f.dist / factor), k = next / f.dist
    const off = f.focus.clone().sub(at), along = off.dot(ahead)
    off.addScaledVector(ahead, -along)
    f.focus.copy(at).addScaledVector(off, k)
    f.dist = next
    return
  }
  const depth = at.clone().sub(eye).dot(ahead)
  if (!(depth > 0)) return
  const next = clampDist(depth / factor)
  eye.sub(at).multiplyScalar(next / depth).add(at)
  f.focus.copy(eye).addScaledVector(ahead, next)
  f.dist = next
}

/** One wheel step as a zoom factor: about a sixth nearer a notch, the same both ways. */
export function wheelZoom(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 400 : deltaY
  return Math.exp(-Math.max(-600, Math.min(600, px)) * 0.0015)
}

/** Shows a box whole. */
export function frameBox(f: Fly, box: Box3, w: number, h: number): void {
  if (box.isEmpty()) return
  leaveCamera(f)
  const size = box.getSize(new Vector3()), r = Math.max(size.length() / 2, NEAREST)
  const t = Math.tan((f.fov * DEG) / 2) * Math.min(1, w / Math.max(1, h))
  f.focus.copy(box.getCenter(new Vector3()))
  f.dist = clampDist(f.ortho ? (r / t) * 1.08 : (r / Math.sin(Math.atan(t))) * 1.04)
}

export type SpaceView = 'front' | 'back' | 'right' | 'left' | 'top' | 'bottom'

const VIEWS: Record<SpaceView, [number, number]> = { front: [0, 0], back: [180, 0], right: [90, 0], left: [-90, 0], top: [0, 90], bottom: [0, -90] }

/** Looks straight at one side of things, without perspective. */
export function lookFrom(f: Fly, v: SpaceView): void {
  leaveCamera(f)
  f.yaw = VIEWS[v][0] * DEG
  f.pitch = VIEWS[v][1] * DEG
  f.roll = 0
  f.ortho = true
}

/** The side it looks at squarely, if it does. */
export function squareView(f: Fly): SpaceView | null {
  if (f.camera || f.roll) return null
  for (const [name, [y, p]] of Object.entries(VIEWS) as [SpaceView, [number, number]][]) {
    if (Math.abs(wrap(f.pitch - p * DEG)) < 1e-4 && Math.abs(wrap(f.yaw - y * DEG)) < 1e-4) return name
  }
  return null
}

/** How much of the window the camera's frame fills when looking through it. */
const FRAME_SHARE = 0.84

/** The camera's picture and the window: how much wider the space's lens is, so the frame fits in the window with room round it. */
export function cameraFov(v: ViewState, cw: number, ch: number, w: number, h: number): number {
  const t = Math.tan((viewFov(v) * DEG) / 2) * Math.max(1, cw / ch / (w / Math.max(1, h)))
  return (2 * Math.atan(t / FRAME_SHARE)) / DEG
}

/** Looks through the scene's camera. */
export function throughCamera(v: ViewState, cw: number, ch: number, w: number, h: number): Fly {
  const { target, radius } = viewPose(v, ch)
  return {
    focus: target, dist: radius, yaw: v.yaw * DEG, pitch: Math.max(-85, Math.min(85, v.pitch)) * DEG, roll: (v.roll ?? 0) * DEG,
    fov: cameraFov(v, cw, ch, w, h), ortho: false, camera: true
  }
}

/** Looking round from where the camera stands, by a drag in screen pixels. */
export function lookAround(f: Fly, dx: number, dy: number): void {
  const eye = flyEye(f)
  f.yaw = wrap(f.yaw - dx * 0.0022)
  f.pitch = Math.max(-89 * DEG, Math.min(89 * DEG, f.pitch + dy * 0.0022))
  f.focus.copy(eye).addScaledVector(flyAxes(f).ahead, f.dist)
}

/** Walking: moves the camera itself. `ahead`, `side` and `rise` are world pixels. */
export function step(f: Fly, ahead: number, side: number, rise: number): void {
  const a = flyAxes(f)
  f.focus.addScaledVector(a.ahead, ahead).addScaledVector(a.right, side)
  f.focus.y += rise
}

/** Part of the way from one view to another, for a move that can be followed. */
export function between(a: Fly, b: Fly, t: number): Fly {
  const k = t * t * (3 - 2 * t)
  return {
    ...copyFly(b),
    focus: a.focus.clone().lerp(b.focus, k),
    dist: a.dist * (b.dist / a.dist) ** k,
    yaw: a.yaw + wrap(b.yaw - a.yaw) * k,
    pitch: a.pitch + wrap(b.pitch - a.pitch) * k,
    roll: a.roll + wrap(b.roll - a.roll) * k,
    fov: a.fov + (b.fov - a.fov) * k,
    // The flat view is put on at the end, or everything would jump at the start.
    ortho: t >= 1 ? b.ortho : a.ortho && b.ortho
  }
}

/** How near and how far the picture reaches: right up to what is being looked at, and past the whole scene behind it. */
export function reach(f: Fly, scene: Box3 | null): { near: number; far: number } {
  const eye = flyEye(f)
  const far = Math.max(f.dist * 40, scene && !scene.isEmpty() ? eye.distanceTo(scene.getCenter(new Vector3())) + scene.getSize(new Vector3()).length() : 0)
  return f.ortho ? { near: -far, far } : { near: Math.max(f.dist * 0.01, far * 2e-7), far: far * 1.2 }
}

// ── The floor grid ──────────────────────────────────────────────────────

/** A position split in two, so lines near by are exact however far from the middle they are: `lo` within `step`, `hi` a multiple of it. */
export function split(v: number, stepSize: number): { hi: number; lo: number } {
  const hi = Math.round(v / stepSize) * stepSize
  return { hi, lo: v - hi }
}

/** The grid's working size for a view: ten times the power of ten above its distance. */
export const gridStep = (dist: number): number => 10 ** (Math.ceil(Math.log10(Math.max(NEAREST, dist))) + 1)

/** The spacing of the grid's lines nearest the focus, for the read-out. */
export function gridSpacing(f: Fly, h: number): number {
  return 10 ** Math.ceil(Math.log10(flyScale(f, h) * 12))
}

/** The camera's place as a matrix. */
export function flyMatrix(f: Fly): Matrix4 {
  return new Matrix4().compose(flyEye(f), flyTurn(f), new Vector3(1, 1, 1))
}
