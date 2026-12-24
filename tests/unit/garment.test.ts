import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SphereGeometry, Vector3 } from 'three'
import { GARMENTS, garmentPlace, Mannequin, type Frame, type GarmentKind, type GarmentMesh } from '../../src/renderer/src/three/garment'

const V = (x: number, y: number, z = 0): Vector3 => new Vector3(x, y, z)
const side = (k: number): { arm: [Vector3, Vector3, Vector3]; leg: [Vector3, Vector3, Vector3] } => ({ arm: [V(17 * k, 145), V(28 * k, 119), V(37 * k, 96)], leg: [V(9 * k, 90), V(10 * k, 50), V(11 * k, 9)] })
const frame: Frame = { arms: [side(1).arm, side(-1).arm], legs: [side(1).leg, side(-1).leg], neck: { head: V(0, 151, -3), tail: V(0, 161, -2) } }
const trunk = new SphereGeometry(1, 40, 40).scale(17, 42, 11).translate(0, 120, -1)
const body = new Mannequin([{ points: trunk.getAttribute('position').array as Float32Array, indices: trunk.index!.array }], frame)

const range = (m: GarmentMesh, axis: number): [number, number] => {
  let lo = Infinity, hi = -Infinity
  for (let i = axis; i < m.positions.length; i += 3) {
    lo = Math.min(lo, m.positions[i])
    hi = Math.max(hi, m.positions[i])
  }
  return [lo, hi]
}
const made = new Map<GarmentKind, GarmentMesh>()
const get = (k: GarmentKind): GarmentMesh => made.get(k) ?? made.set(k, body.make(k, {}, 0.4)).get(k)!

test('every garment is one closed surface facing out', () => {
  for (const k of Object.keys(GARMENTS) as GarmentKind[]) {
    const m = get(k)
    assert.ok(m.indices.length > 3000, `${k} has ${m.indices.length / 3} triangles`)
    const edges = new Map<string, number>()
    let volume = 0
    const p = (i: number): Vector3 => new Vector3().fromArray(m.positions, i * 3)
    for (let i = 0; i < m.indices.length; i += 3) {
      const [a, b, c] = [m.indices[i], m.indices[i + 1], m.indices[i + 2]]
      volume += p(a).dot(p(b).cross(p(c))) / 6
      for (const [x, y] of [[a, b], [b, c], [c, a]]) edges.set(`${x},${y}`, (edges.get(`${x},${y}`) ?? 0) + 1)
    }
    let loose = 0
    for (const [e] of edges) if (!edges.has(e.split(',').reverse().join())) loose++
    assert.ok(loose < edges.size * 0.002, `${k}: ${loose} open edges of ${edges.size}`)
    assert.ok(volume > 0, `${k} is inside out`)
  }
})

test('sleeves, legs and hems end where they should', () => {
  const wide = (k: GarmentKind): number => range(get(k), 0)[1]
  assert.ok(wide('tank') < 24 && wide('tshirt') > 24 && wide('tshirt') < 33 && wide('longsleeve') > 36, `${wide('tank')} ${wide('tshirt')} ${wide('longsleeve')}`)
  const low = (k: GarmentKind): number => range(get(k), 1)[0]
  assert.ok(low('trousers') < 14 && low('shorts') > 52 && low('shorts') < 66, `${low('trousers')} ${low('shorts')}`)
  assert.ok(low('tshirt') > 82 && low('dress') < 52 && low('skirt') < 60)
  for (const k of Object.keys(GARMENTS) as GarmentKind[]) assert.ok(range(get(k), 1)[1] < (garmentPlace(k) === 'lower' ? 104 : 163), `${k} reaches up to ${range(get(k), 1)[1]}`)
})

test('clothes are hollow and open: nothing closes over the neck, a cuff or a leg', () => {
  const hits = (m: GarmentMesh, from: Vector3, dir: Vector3, far: number): number => {
    let n = 0
    const a = new Vector3(), e1 = new Vector3(), e2 = new Vector3(), q = new Vector3(), s = new Vector3(), h = new Vector3()
    for (let i = 0; i < m.indices.length; i += 3) {
      a.fromArray(m.positions, m.indices[i] * 3)
      e1.fromArray(m.positions, m.indices[i + 1] * 3).sub(a)
      e2.fromArray(m.positions, m.indices[i + 2] * 3).sub(a)
      h.crossVectors(dir, e2)
      const det = e1.dot(h)
      if (Math.abs(det) < 1e-9) continue
      s.copy(from).sub(a)
      const u = s.dot(h) / det
      q.crossVectors(s, e1)
      const v = dir.dot(q) / det, t = e2.dot(q) / det
      if (u >= 0 && v >= 0 && u + v <= 1 && t > 0 && t < far) n++
    }
    return n
  }
  const shirt = get('longsleeve'), pants = get('trousers')
  assert.equal(hits(shirt, V(0.13, 175, -2.4), V(0, -1, 0), 70), 0, 'the neck is open down into the shirt')
  const [, elbow, wrist] = side(1).arm, d = wrist.clone().sub(elbow).normalize()
  assert.equal(hits(shirt, elbow.clone().add(V(0.1, 0, 0.1)), d, 45), 0, 'the cuff is open')
  assert.equal(hits(pants, V(10.6, 45, 0.1), V(0.02, -1, 0).normalize(), 60), 0, 'the leg is open')
  assert.equal(hits(pants, V(0.2, 125, 0.1), V(0, -1, 0), 25), 0, 'the waist is open')
})

test('bare arms and legs come out whole', () => {
  assert.ok(range(body.skin('arms'), 0)[1] > 37)
  assert.ok(range(body.skin('legs'), 1)[0] < 9)
})
