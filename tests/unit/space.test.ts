import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Box3, Quaternion, Vector3 } from 'three'
import {
  between, copyFly, flyAxes, flyEye, flyProject, flyRay, frameBox, gridStep, leaveCamera, lookAround, lookFrom, orbit, reach, slide, split, squareView,
  startFly, step, throughCamera, upsideDown, wheelZoom, zoomTo
} from '@/three/space/fly'
import { AXIS, fromSpace, moveBy, sideAlong, toSpace, turnFromSpace, turnToSpace, wentAlong, type MoveKind, type MoveState } from '@/three/space/move'
import { corners, island, moveUv, spots, type UvMove } from '@/three/space/uv-math'
import { polyFromFaces } from '@/three/poly'
import { viewPose } from '@/three/transform-math'

const W = 1600, H = 900
const near = (a: number, b: number, by = 1e-6): void => assert.ok(Math.abs(a - b) <= by, `${a} should be ${b}`)
const same = (a: Vector3, b: Vector3, by = 1e-6): void => assert.ok(a.distanceTo(b) <= by, `${a.toArray()} should be ${b.toArray()}`)

test('a point and its ray agree, with and without perspective', () => {
  for (const ortho of [false, true]) {
    const f = { ...startFly(), ortho }
    const p = new Vector3(120, -40, 77), at = flyProject(f, p, W, H), ray = flyRay(f, at.x, at.y, W, H)
    const t = p.clone().sub(ray.from).dot(ray.dir)
    same(ray.from.clone().addScaledVector(ray.dir, t), p, 1e-6)
    assert.ok(at.depth > 0)
  }
})

test('zooming keeps what is under the pointer there, from a valley to a hair', () => {
  const f = startFly()
  f.dist = 200000
  const hair = new Vector3(31.4, 212.5, -18.2)
  f.focus.set(100, 0, 0)
  const before = flyProject(f, hair, W, H)
  for (let i = 0; i < 90; i++) zoomTo(f, hair, wheelZoom(-100))
  const after = flyProject(f, hair, W, H)
  near(after.x, before.x, 0.01)
  near(after.y, before.y, 0.01)
  assert.ok(f.dist < 1, `still ${f.dist} away`)
  // And all the way back out.
  for (let i = 0; i < 90; i++) zoomTo(f, hair, wheelZoom(100))
  near(flyProject(f, hair, W, H).x, before.x, 0.01)
  assert.ok(Math.abs(f.dist / 200000 - 1) < 0.2, `${f.dist}`)
})

test('zooming never goes through what it zooms to', () => {
  const f = startFly(), at = new Vector3(10, 0, 0)
  for (let i = 0; i < 1000; i++) zoomTo(f, at, wheelZoom(-100))
  assert.ok(at.clone().sub(flyEye(f)).dot(flyAxes(f).ahead) > 0)
  assert.ok(Number.isFinite(f.dist) && f.dist > 0)
})

test('zooming without perspective keeps the pointer still, too', () => {
  const f = startFly()
  lookFrom(f, 'right')
  const p = new Vector3(5, 90, -140), before = flyProject(f, p, W, H)
  zoomTo(f, p, 5)
  const after = flyProject(f, p, W, H)
  near(after.x, before.x, 1e-6)
  near(after.y, before.y, 1e-6)
})

test('turning goes round the focus at the same distance, over the top as well', () => {
  const f = startFly()
  f.focus.set(20, 30, 40)
  for (let i = 0; i < 200; i++) {
    orbit(f, 7, 11)
    near(flyEye(f).distanceTo(f.focus), f.dist, 1e-6)
  }
  f.pitch = 2
  assert.ok(upsideDown(f))
})

test('sliding moves what is at the focus with the pointer', () => {
  const f = startFly(), p = f.focus.clone(), before = flyProject(f, p, W, H)
  slide(f, 40, -25, H)
  const after = flyProject(f, p, W, H)
  near(after.x - before.x, 40, 1e-6)
  near(after.y - before.y, -25, 1e-6)
})

test('framing shows the whole box', () => {
  for (const [w, h] of [[W, H], [500, 900]]) for (const ortho of [false, true]) {
    const f = { ...startFly(), ortho }, box = new Box3(new Vector3(-10, 0, -300), new Vector3(90, 700, 50))
    frameBox(f, box, w, h)
    for (const x of [-10, 90]) for (const y of [0, 700]) for (const z of [-300, 50]) {
      const p = flyProject(f, new Vector3(x, y, z), w, h)
      assert.ok(p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h, `${p.x},${p.y} in ${w}x${h}`)
    }
  }
})

test('the square views look along the axes', () => {
  const f = startFly()
  lookFrom(f, 'front')
  same(flyAxes(f).ahead, new Vector3(0, 0, -1))
  lookFrom(f, 'right')
  same(flyAxes(f).ahead, new Vector3(-1, 0, 0))
  lookFrom(f, 'top')
  same(flyAxes(f).ahead, new Vector3(0, -1, 0))
  assert.equal(squareView(f), 'top')
  orbit(f, 3, 0)
  assert.equal(squareView(f), null)
})

test('looking through the camera is the camera\'s own view, and leaving it does not jump', () => {
  const v = { yaw: 32, pitch: 18, zoom: 0.6, panX: 40, panY: -25 }, f = throughCamera(v, 1280, 800, W, H), pose = viewPose(v, 800)
  same(flyEye(f), pose.position, 1e-6)
  // The canvas's corners sit inside the window.
  const { right, up } = flyAxes(f), half = Math.tan((14 * Math.PI) / 180) * pose.radius
  const corner = flyProject(f, pose.target.clone().addScaledVector(right, half * 1.6).addScaledVector(up, half), W, H)
  assert.ok(corner.x < W && corner.x > W / 2 && corner.y > 0 && corner.y < H / 2)
  const p = pose.target.clone().addScaledVector(right, 50), was = flyProject(f, p, W, H)
  leaveCamera(f)
  near(flyProject(f, p, W, H).x, was.x, 1e-6)
})

test('walking moves the camera, looking round does not', () => {
  const f = startFly(), eye = flyEye(f)
  lookAround(f, 200, -90)
  same(flyEye(f), eye, 1e-9 * 1000)
  const { ahead } = flyAxes(f)
  step(f, 25, 0, 0)
  same(flyEye(f), eye.addScaledVector(ahead, 25), 1e-6)
})

test('a move between views starts and ends exactly', () => {
  const a = startFly(), b = copyFly(a)
  b.yaw = -Math.PI + 0.1
  b.dist = 3
  a.yaw = Math.PI - 0.1
  same(flyEye(between(a, b, 0)), flyEye(a))
  same(flyEye(between(a, b, 1)), flyEye(b))
  // The short way round.
  near(Math.cos(between(a, b, 0.5).yaw), -1, 1e-6)
})

test('the picture reaches past the scene and up to what is looked at', () => {
  const f = startFly(), box = new Box3(new Vector3(-5000, 0, -5000), new Vector3(5000, 900, 5000))
  f.dist = 0.5
  const r = reach(f, box)
  assert.ok(r.near < 0.5 && r.near > 0 && r.far > 10000)
})

test('grid numbers split without losing anything', () => {
  const s = gridStep(0.8), { hi, lo } = split(512.3456, s)
  near(hi + lo, 512.3456, 1e-9)
  assert.ok(Math.abs(lo) <= s / 2)
  near(Math.round(hi / s), hi / s, 1e-6)
})

// ── Moving things ───────────────────────────────────────────────────────

const job = (kind: MoveKind, over: Partial<MoveState> = {}): MoveState => ({ kind, lock: null, typed: '', from: { x: W / 2 + 100, y: H / 2 }, to: { x: W / 2 + 100, y: H / 2 }, pivot: new Vector3(), snap: false, ...over })

test('moving freely keeps the thing under the pointer', () => {
  const f = startFly(), m = job('move', { pivot: new Vector3(60, 20, -30), to: { x: W / 2 - 40, y: H / 2 - 77 } })
  const was = flyProject(f, m.pivot, W, H), now = flyProject(f, m.pivot.clone().applyMatrix4(moveBy(m, f, W, H).matrix), W, H)
  near(now.x - was.x, -140, 1e-6)
  near(now.y - was.y, -77, 1e-6)
})

test('a locked axis moves along it only, and follows the pointer', () => {
  const f = startFly()
  for (const axis of ['x', 'y', 'z'] as const) {
    const at = flyProject(f, new Vector3(), W, H), end = flyProject(f, AXIS[axis].clone().multiplyScalar(130), W, H)
    const by = moveBy(job('move', { lock: { axis, others: false }, from: at, to: end }), f, W, H).by as Vector3
    near(by[axis], 130, 1e-6)
    near(by.length(), 130, 1e-6)
  }
})

test('typed numbers are exact', () => {
  const f = startFly()
  const by = moveBy(job('move', { lock: { axis: 'z', others: false }, typed: '-12.5' }), f, W, H)
  same(by.by as Vector3, new Vector3(0, 0, -12.5))
  same(new Vector3().applyMatrix4(by.matrix), new Vector3(0, -12.5, 0))
  const turn = moveBy(job('turn', { lock: { axis: 'z', others: false }, typed: '90', pivot: new Vector3(10, 0, 0) }), f, W, H)
  // A quarter turn to the left seen from above: right goes away from the viewer.
  same(new Vector3(11, 5, 0).applyMatrix4(turn.matrix), new Vector3(10, 5, -1), 1e-9)
  const size = moveBy(job('size', { lock: { axis: 'z', others: true }, typed: '2' }), f, W, H)
  same(new Vector3(1, 1, 1).applyMatrix4(size.matrix), new Vector3(2, 1, 2), 1e-9)
})

test('turning follows the pointer round, whichever side the axis is seen from', () => {
  for (const view of ['top', 'bottom'] as const) {
    const f = startFly()
    lookFrom(f, view)
    const c = flyProject(f, new Vector3(), W, H), p = new Vector3(50, 0, 0), a = flyProject(f, p, W, H), b = { x: c.x + (a.y - c.y), y: c.y - (a.x - c.x) }
    const r = moveBy(job('turn', { lock: { axis: 'z', others: false }, from: a, to: b }), f, W, H), now = flyProject(f, p.applyMatrix4(r.matrix), W, H)
    near(now.x, b.x, 1e-6)
    near(now.y, b.y, 1e-6)
  }
})

test('the space\'s own axes go there and back', () => {
  same(toSpace(new Vector3(1, 2, 3)), new Vector3(1, -3, 2))
  same(fromSpace(toSpace(new Vector3(1, 2, 3))), new Vector3(1, 2, 3))
  const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.7), s = turnToSpace(q)
  // A turn about the vertical is one about Z there.
  near(Math.abs(s.z), Math.sin(0.35), 1e-9)
  near(Math.abs(turnFromSpace(s).dot(q)), 1, 1e-9)
  assert.equal(sideAlong(new Quaternion(), 'y'), 2)
  assert.equal(sideAlong(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2), 'y'), 0)
})

test('what is pulled along a line keeps up with the pointer', () => {
  const f = startFly(), from = new Vector3(20, 40, -10), dir = new Vector3(0, 1, 0)
  const a = flyProject(f, from, W, H), b = flyProject(f, from.clone().addScaledVector(dir, 75), W, H)
  near(wentAlong(f, from, dir, a, b, W, H), 75, 1e-3)
  // A line that runs at the viewer has no way on the screen: up is out.
  const ahead = flyAxes(f).ahead.clone().negate()
  assert.ok(wentAlong(f, from, ahead, { x: 500, y: 500 }, { x: 500, y: 400 }, W, H) > 0)
})

/** Two squares that share an edge on the layout, and a third apart from them that shares a point of the model. */
const flat = polyFromFaces(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 2, 0, 0, 2, 1, 0, 1, 2, 0, 0, 2, 0]), [[0, 1, 2, 3], [1, 4, 5, 2], [3, 2, 6, 7]], {
  uv: new Float32Array([0, 0, 0.2, 0, 0.2, 0.2, 0, 0.2, 0.2, 0, 0.4, 0, 0.4, 0.2, 0.2, 0.2, 0.6, 0.6, 0.8, 0.6, 0.8, 0.8, 0.6, 0.8])
})

test('on the flat picture islands hold together, and only the place pointed at moves', () => {
  assert.deepEqual(island(flat, 0).sort(), [0, 1])
  assert.deepEqual(island(flat, 2), [2])
  const at = spots(flat)
  assert.equal(at[2], at[7], 'one place for the shared corner')
  assert.notEqual(at[2], at[9], 'another island has a place of its own for the same point')
  assert.deepEqual([...corners(flat, { verts: new Set(), faces: new Set([1]) }, true)], [1, 2, 4, 5, 6, 7], 'a neighbour is not torn off')
  assert.deepEqual([...corners(flat, { verts: new Set([2]), faces: new Set() }, false)], [2, 7, 9])
  assert.deepEqual([...corners(flat, { verts: new Set([2]), faces: new Set() }, false, new Set([at[2]]))], [2, 7])
})

test('moving, turning and sizing the layout', () => {
  const list = corners(flat, { verts: new Set(), faces: new Set([2]) }, true), m = (over: Partial<UvMove>): UvMove => ({ kind: 'move', from: { u: 0.9, v: 0.7 }, to: { u: 0.9, v: 0.7 }, mid: { u: 0.7, v: 0.7 }, lock: null, typed: '', snap: false, say: '', ...over })
  const moved = moveUv(flat.uv!, list, m({ to: { u: 1, v: 0.9 }, lock: 'x' }))
  near(moved[16], 0.7, 1e-6)
  near(moved[17], 0.6, 1e-6)
  near(moved[0], 0, 0)
  const turned = moveUv(flat.uv!, list, m({ kind: 'turn', typed: '90' }))
  // A quarter turn to the left, as it looks: the top left corner goes to the bottom left.
  near(turned[16], 0.6, 1e-6)
  near(turned[17], 0.8, 1e-6)
  const half = moveUv(flat.uv!, list, m({ kind: 'size', to: { u: 0.8, v: 0.7 } }))
  near(half[16], 0.65, 1e-6)
  near(half[17], 0.65, 1e-6)
})
