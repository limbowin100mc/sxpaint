import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Euler, Vector3 } from 'three'
import {
  aimView, axisDrag, groupPivotTo, groupPointOut, objectPivotTo, pivotShift, screenAngle, turnAbout, viewDistance, viewPlace, viewPose, wheelFactor, zoomAbout
} from '../../src/renderer/src/three/transform-math'
import { stepTrack, SCENE_PROPS, SCENE_DEFS } from '../../src/renderer/src/motion/model'
import type { Vec3 } from '../../src/renderer/src/three/types'

const near = (a: number, b: number, eps = 1e-6, what = ''): void => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} vs ${b}`)
const nearV = (a: Vec3, b: Vec3, eps = 1e-6, what = ''): void => {
  near(a.x, b.x, eps, `${what}.x`)
  near(a.y, b.y, eps, `${what}.y`)
  near(a.z, b.z, eps, `${what}.z`)
}

const W = 800, H = 600

test('the default view puts the camera straight in front, at the distance that frames the canvas', () => {
  const { position, target } = viewPose({ yaw: 0, pitch: 0 }, H)
  nearV(target, { x: 0, y: 0, z: 0 })
  nearV(position, { x: 0, y: 0, z: viewDistance(H, { yaw: 0, pitch: 0 }) })
  near(viewDistance(H, { yaw: 0, pitch: 0 }), H / 2 / Math.tan((14 * Math.PI) / 180))
})

test('aiming a camera and reading back where it is gives the same points', () => {
  const pos = { x: 900, y: 100, z: 1400 }, tgt = { x: 380, y: 320, z: 40 }
  for (const lens of [undefined, 24, 85]) {
    const v = aimView(pos, tgt, W, H, { yaw: 0, pitch: 0, ...(lens ? { lens } : {}) })
    assert.equal(v.lens, lens)
    const back = viewPlace(v, W, H)
    nearV(back.position, pos, 1e-3, 'position')
    nearV(back.target, tgt, 1e-3, 'target')
  }
})

test('a camera aimed from straight above is held at 85 degrees', () => {
  const v = aimView({ x: 400, y: 300, z: 2000 }, { x: 400, y: 300.0001, z: 0 }, W, H, { yaw: 0, pitch: 0 })
  near(v.pitch, 0, 0.01)
  const up = aimView({ x: 400, y: -5000, z: 1 }, { x: 400, y: 300, z: 0 }, W, H, { yaw: 0, pitch: 0 })
  assert.equal(up.pitch, 85)
  assert.throws(() => aimView({ x: 1, y: 2, z: 3 }, { x: 1, y: 2, z: 3 }, W, H, { yaw: 0, pitch: 0 }))
})

/** Where a point of an object (offset from its centre, doc axes) lands, doc pixels, with a pivot. */
function objectPoint(position: Vec3, rotation: Vec3, pivot: Vec3 | undefined, local: Vec3): Vec3 {
  const s = pivotShift(pivot, rotation)
  const p = new Vector3(local.x, -local.y, local.z).applyEuler(new Euler(rotation.x, rotation.y, rotation.z, 'XYZ'))
  return { x: position.x + s.x + p.x, y: position.y - s.y - p.y, z: position.z + s.z + p.z }
}

test('no pivot shift without a pivot or a turn', () => {
  nearV(pivotShift(undefined, { x: 1, y: 2, z: 3 }), { x: 0, y: 0, z: 0 })
  nearV(pivotShift({ x: 40, y: -20, z: 10 }, { x: 0, y: 0, z: 0 }), { x: 0, y: 0, z: 0 })
})

test('an object turns about its pivot: the pivot point stays put', () => {
  const pivot = { x: 50, y: 0, z: 0 }
  const at = objectPoint({ x: 100, y: 100, z: 0 }, { x: 0, y: 0, z: 0 }, pivot, pivot)
  const turned = objectPoint({ x: 100, y: 100, z: 0 }, { x: 0.3, y: -0.8, z: 1.2 }, pivot, pivot)
  nearV(turned, at, 1e-9)
  nearV(at, { x: 150, y: 100, z: 0 })
})

test('moving an object\'s pivot never moves the object', () => {
  const rot = { x: 0.4, y: -0.9, z: 2.1 }
  let position = { x: 210, y: 140, z: 30 }
  let pivot: Vec3 | undefined = { x: 12, y: -7, z: 3 }
  const corners = [{ x: 50, y: 40, z: 20 }, { x: -50, y: 40, z: -20 }, { x: 0, y: -40, z: 20 }]
  const before = corners.map((c) => objectPoint(position, rot, pivot, c))
  for (const at of [{ x: 400, y: 100, z: -60 }, null, { x: 200, y: 140, z: 30 }]) {
    const next = objectPivotTo(position, rot, pivot, at)
    position = next.position
    pivot = next.pivot
    corners.forEach((c, i) => nearV(objectPoint(position, rot, pivot, c), before[i], 1e-6, `corner ${i}`))
    if (at) {
      // The pivot is now at the point asked for.
      nearV({ x: position.x + pivot!.x, y: position.y + pivot!.y, z: position.z + pivot!.z }, at, 1e-6, 'pivot')
    } else assert.equal(pivot, undefined)
  }
})

test('moving a group\'s pivot never moves what it holds', () => {
  const rot = { x: -0.3, y: 0.7, z: 0.2 }, scale = 1.7
  const g0 = { position: { x: 300, y: 200, z: 10 }, pivot: { x: 280, y: 190, z: 0 } }
  const kids = [{ x: 250, y: 150, z: 20 }, { x: 320, y: 260, z: -40 }]
  const before = kids.map((k) => groupPointOut(g0.position, rot, scale, g0.pivot, k))
  const next = groupPivotTo(g0.position, rot, scale, g0.pivot, { x: 500, y: 90, z: 70 })
  nearV(next.position, { x: 500, y: 90, z: 70 })
  kids.forEach((k, i) => nearV(groupPointOut(next.position, rot, scale, next.pivot, k), before[i], 1e-6, `child ${i}`))
})

test('the camera channel switches at each key instead of blending', () => {
  assert.ok((SCENE_PROPS as readonly string[]).includes('camera'))
  assert.equal(SCENE_DEFS.camera.rest, 0)
  const keys = [
    { id: 'a', t: 0, v: 1, ease: 'linear' as const },
    { id: 'b', t: 2, v: 3, ease: 'linear' as const },
    { id: 'c', t: 4, v: 0, ease: 'linear' as const }
  ]
  assert.equal(stepTrack(keys, -1), 1)
  assert.equal(stepTrack(keys, 1.99), 1)
  assert.equal(stepTrack(keys, 2), 3)
  assert.equal(stepTrack(keys, 3.5), 3)
  assert.equal(stepTrack(keys, 9), 0)
})

test('axis drags follow the axis on screen and ignore axes seen end-on', () => {
  near(axisDrag({ x: 2, y: 0 }, { x: 10, y: 5 }), 5)
  near(axisDrag({ x: 0, y: -1 }, { x: 3, y: -4 }), 4)
  assert.equal(axisDrag({ x: 0.001, y: 0 }, { x: 10, y: 0 }), 0)
})

test('screen angles are signed and wrap', () => {
  near(screenAngle({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }), Math.PI / 2)
  near(screenAngle({ x: 0, y: 0 }, { x: -1, y: 0.01 }, { x: -1, y: -0.01 }), 0.02, 1e-3)
})

test('turning about an axis composes with the existing turn', () => {
  const r = turnAbout({ x: 0, y: 0, z: 0 }, new Vector3(0, 0, 1), 0.5)
  nearV(r, { x: 0, y: 0, z: 0.5 })
  const p = new Vector3(1, 0, 0).applyEuler(new Euler(r.x, r.y, r.z, 'XYZ'))
  nearV(p, { x: Math.cos(0.5), y: Math.sin(0.5), z: 0 })
})

test('wheel zoom: one notch each way cancels out, and the point under the pointer stays', () => {
  near(wheelFactor(100) * wheelFactor(-100), 1)
  assert.ok(wheelFactor(-100) > 1 && wheelFactor(100) < 1)
  near(wheelFactor(3, 1), wheelFactor(99))
  const target = new Vector3(0, 0, 0), at = new Vector3(120, -40, 0)
  const t2 = zoomAbout(target, at, 2)
  nearV(t2, { x: 60, y: -20, z: 0 })
  // Zooming by 2 about `at` halves its distance to the look-at point.
  near(t2.distanceTo(at), target.distanceTo(at) / 2)
})
