import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Vector3 } from 'three'
import { BUILD_SLIDERS, CharacterShape, EYE, FACE_SLIDERS, mapPoints, type ShapeBone, type ShapeSetup } from '../../src/renderer/src/three/character-shape'

const V = (x: number, y: number, z = 0): Vector3 => new Vector3(x, y, z)
const bone = (id: string, parent: string | undefined, head: Vector3, tail: Vector3, more: Partial<ShapeBone> = {}): ShapeBone => ({ id, name: id, parent, head, tail, deform: true, ...more })
const sides = (['L', 'R'] as const).flatMap((s) => {
  const k = s === 'L' ? 1 : -1
  return [
    bone(`upper_arm.${s}`, 'chest', V(17 * k, 142), V(28 * k, 117)), bone(`forearm.${s}`, `upper_arm.${s}`, V(28 * k, 117), V(37 * k, 94)), bone(`hand.${s}`, `forearm.${s}`, V(37 * k, 94), V(41 * k, 85)),
    bone(`thigh.${s}`, 'hips', V(9 * k, 90), V(10 * k, 50)), bone(`shin.${s}`, `thigh.${s}`, V(10 * k, 50), V(11 * k, 9), { ikTarget: `foot_ik.${s}` }), bone(`foot.${s}`, `shin.${s}`, V(11 * k, 9), V(11 * k, 2, 14)),
    bone(`foot_ik.${s}`, undefined, V(11 * k, 9), V(11 * k, 9, -10), { deform: false })
  ]
})
const setup: ShapeSetup = {
  ground: 0,
  head: { x: 0, y: 171, z: 2.5, cm: 1, low: 1 },
  bones: [bone('hips', undefined, V(0, 92), V(0, 104)), bone('spine', 'hips', V(0, 104), V(0, 122)), bone('chest', 'spine', V(0, 122), V(0, 148)), bone('neck', 'chest', V(0, 148), V(0, 159)), bone('head', 'neck', V(0, 159), V(0, 184)), ...sides]
}
const random = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647)

test('every slider can be taken back point by point', () => {
  const rnd = random(7)
  for (const [build, face] of [
    ...Object.keys(BUILD_SLIDERS).flatMap((k) => [[{ [k]: 1 }, {}], [{ [k]: -1 }, {}]]),
    ...Object.keys(FACE_SLIDERS).flatMap((k) => [[{}, { [k]: 1 }], [{}, { [k]: -1 }]]),
    [{ weight: 1, muscle: 1, height: -1, belly: 1 }, { jaw_width: 1, eye_size: 1, eye_spacing: -1, nose_length: 1, cheeks: 1, lips: 1 }]
  ] as const) {
    const s = new CharacterShape(setup, build, face)
    for (let i = 0; i < 150; i++) {
      const head = i % 2 === 0
      const p = head ? V((rnd() - 0.5) * 18, 158 + rnd() * 26, 2.5 + (rnd() - 0.5) * 22) : V((rnd() - 0.5) * 36, 90 + rnd() * 60, (rnd() - 0.5) * 24)
      const ids = head ? ['head', 'neck'] : ['chest', 'spine', 'upper_arm.L'], w = head ? [0.8, 0.2] : [0.5, 0.3, 0.2]
      const back = s.back(s.forward(p.clone(), ids, w), ids, w)
      assert.ok(back.distanceTo(p) < 1e-3, `${JSON.stringify({ ...build, ...face })}: ${back.distanceTo(p)} off at ${p.toArray()}`)
    }
  }
})

test('longer legs lift the body, keep the soles on the floor and bring the foot controls along', () => {
  const s = new CharacterShape(setup, { leg_length: 1 }, {})
  assert.ok(s.joints.get('hips')!.head.y > 100)
  assert.ok(Math.abs(s.forward(V(11, 0, 4), ['foot.L'], [1]).y) < 1e-6)
  assert.ok(s.joints.get('shin.L')!.tail.distanceTo(s.joints.get('foot.L')!.head) < 1e-6)
  assert.ok(s.joints.get('foot_ik.L')!.head.distanceTo(s.joints.get('shin.L')!.tail) < 1e-6)
})

test('height scales it all evenly and shoulders take the arms with them', () => {
  const tall = new CharacterShape(setup, { height: 1 }, {})
  assert.ok(Math.abs(tall.forward(V(0, 184), ['head'], [1]).y - 184 * 1.15) < 1e-6)
  const wide = new CharacterShape(setup, { shoulders: 1 }, {})
  const a = wide.joints.get('upper_arm.L')!, b = wide.joints.get('upper_arm.R')!
  assert.ok(a.head.x > 18.5 && Math.abs(a.head.x + b.head.x) < 1e-6)
  assert.ok(Math.abs(a.head.distanceTo(a.tail) - V(17, 142).distanceTo(V(28, 117))) < 1e-6, 'the arm keeps its length')
})

test('an eyeball stays a ball whatever the eye sliders do', () => {
  const s = new CharacterShape(setup, {}, { eye_size: 1, eye_spacing: 0.8, eye_tilt: 1, eye_height: 0.5 })
  const c = V(EYE.x, 171 + EYE.y, 2.5 + EYE.z), now = s.forward(c.clone(), ['head'], [1])
  const r: number[] = []
  for (let i = 0; i < 200; i++) {
    const d = V(Math.sin(i * 2.4) * Math.sqrt(1 - (i / 100 - 1) ** 2), i / 100 - 1, Math.cos(i * 2.4) * Math.sqrt(1 - (i / 100 - 1) ** 2))
    r.push(s.forward(c.clone().addScaledVector(d, 1.25), ['head'], [1]).distanceTo(now))
  }
  assert.ok(Math.max(...r) - Math.min(...r) < 0.02, `${Math.min(...r)} to ${Math.max(...r)}`)
  assert.ok(Math.min(...r) > 1.5)
})

test('normals follow the surface', () => {
  const m = mapPoints(new Float32Array([1, 0, 0, 0, 1, 0]), new Float32Array([Math.SQRT1_2, Math.SQRT1_2, 0, 0, 0, 1]), 1e-3, (p) => p.set(p.x * 2, p.y, p.z))
  assert.ok(Math.abs(m.normals![0] - 1 / Math.sqrt(5)) < 1e-3 && Math.abs(m.normals![1] - 2 / Math.sqrt(5)) < 1e-3)
  assert.ok(m.normals![5] > 0.999)
})
