import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoxGeometry } from 'three'
import { checkSolid } from '../../src/renderer/src/three/print-check'

/** A box as loose triangles, mm, z up, standing on the bed unless lifted. */
function box(w: number, d: number, h: number, lift = 0, drop?: (tri: number) => boolean): Float32Array {
  const g = new BoxGeometry(w, d, h).toNonIndexed()
  g.translate(0, 0, h / 2 + lift)
  const p = g.getAttribute('position').array as Float32Array
  if (!drop) return new Float32Array(p)
  const out: number[] = []
  for (let t = 0; t < p.length / 9; t++) if (!drop(t)) out.push(...p.slice(t * 9, t * 9 + 9))
  return new Float32Array(out)
}

test('a closed cube is printable: closed, its volume, its thickness, no overhang', () => {
  const r = checkSolid(box(20, 20, 20))
  assert.equal(r.closed, true)
  assert.equal(r.openEdges, 0)
  assert.equal(r.parts, 1)
  assert.equal(r.insideOut, false)
  assert.ok(Math.abs(r.volume - 8) < 1e-6, `volume ${r.volume}`)
  assert.ok(r.thinnest !== null && r.thinnest > 19 && r.thinnest < 20.1, `thinnest ${r.thinnest}`)
  assert.equal(r.overhangShare, 0)
  assert.deepEqual(r.size, { x: 20, y: 20, z: 20 })
})

test('a box with a face missing has holes and no thickness to measure', () => {
  // BoxGeometry faces go +x, -x, +y, -y, +z, -z, two triangles each: drop +z.
  const r = checkSolid(box(20, 20, 20, 0, (t) => t === 8 || t === 9))
  assert.equal(r.closed, false)
  assert.equal(r.openEdges, 4)
  assert.equal(r.thinnest, null)
})

test('a thin plate is too thin, a lifted cube hangs over the air, a flipped one is inside out', () => {
  const plate = checkSolid(box(30, 30, 0.4), { minWall: 0.8 })
  assert.ok(plate.thinnest !== null && plate.thinnest < 0.45, `thinnest ${plate.thinnest}`)
  assert.ok(plate.thinShare > 0.9, `thin share ${plate.thinShare}`)
  // A lone raised cube just sits on the bed; a slab sticking out over a pillar hangs over the air.
  assert.equal(checkSolid(box(10, 10, 10, 5)).overhangShare, 0)
  const tee = checkSolid(new Float32Array([...box(10, 10, 10), ...box(30, 10, 2, 10)]))
  assert.ok(tee.overhangShare > 0.15 && tee.overhangShare < 0.3, `overhang ${tee.overhangShare}`)
  const p = box(10, 10, 10)
  for (let t = 0; t < p.length / 9; t++) for (let k = 0; k < 3; k++) [p[t * 9 + 3 + k], p[t * 9 + 6 + k]] = [p[t * 9 + 6 + k], p[t * 9 + 3 + k]]
  const flipped = checkSolid(p)
  assert.equal(flipped.insideOut, true)
  assert.ok(flipped.volume < 0)
  assert.ok(flipped.thinnest !== null && flipped.thinnest > 9.5, 'thickness still measures through the solid')
  const two = new Float32Array([...box(10, 10, 10), ...box(10, 10, 10, 20)])
  assert.equal(checkSolid(two).parts, 2)
})
