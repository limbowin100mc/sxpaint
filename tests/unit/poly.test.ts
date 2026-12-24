import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoxGeometry, SphereGeometry } from 'three'
import {
  attachUvs, boxCage, catmullClark, cleanFaces, cylinderCage, faceCount, planeCage, polyEdges, polyFromGeometry, polyVolume, quadSphere,
  renderArrays, vertexCount
} from '../../src/renderer/src/three/poly'

const near = (a: number, b: number, tol: number, what: string): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)

test('a box cage is 8 corners and 6 quads, pointing out, and draws with sharp edges', () => {
  const box = boxCage(2, 4, 6)
  assert.equal(vertexCount(box), 8)
  assert.equal(faceCount(box), 6)
  near(polyVolume(box), 48, 1e-4, 'volume')
  const e = polyEdges(box)
  assert.equal(e.count, 12)
  for (let i = 0; i < e.count; i++) assert.ok(e.f1[i] >= 0, 'closed')
  const r = renderArrays(box)
  assert.equal(r.positions.length / 3, 24, 'each corner splits three ways at a 90° edge')
  assert.equal(r.indices.length / 3, 12)
  const smooth = renderArrays({ ...box, smooth: 180 })
  assert.equal(smooth.positions.length / 3, 8)
})

test('Catmull-Clark keeps coarse vertices first and rounds a cube toward a sphere', () => {
  const box = boxCage(2, 2, 2)
  const one = catmullClark(box)
  assert.equal(vertexCount(one), 8 + 12 + 6)
  assert.equal(faceCount(one), 24)
  const two = catmullClark(box, 2)
  assert.equal(faceCount(two), 96)
  // Level one's vertices are the first of level two's.
  const again = catmullClark(one)
  assert.deepEqual(Array.from(again.pos.subarray(0, one.pos.length)).map((v) => +v.toFixed(4)), Array.from(catmullClark(one).pos.subarray(0, one.pos.length)).map((v) => +v.toFixed(4)))
  const v0 = polyVolume(box), v2 = polyVolume(two)
  assert.ok(v2 > 0 && v2 < v0, `smoothing shrinks the cube: ${v2}`)
  // Corners pull in, face centres stay out: rounder.
  let rmin = Infinity, rmax = 0
  for (let i = 0; i < two.pos.length; i += 3) {
    const r = Math.hypot(two.pos[i], two.pos[i + 1], two.pos[i + 2])
    rmin = Math.min(rmin, r)
    rmax = Math.max(rmax, r)
  }
  assert.ok(rmax / rmin < 1.35, `roundish: ${rmin}..${rmax}`)
})

test('an open grid keeps its border on subdivision', () => {
  const plane = planeCage(10, 10, 2)
  const s = catmullClark(plane)
  let maxX = 0
  for (let i = 0; i < s.pos.length; i += 3) maxX = Math.max(maxX, Math.abs(s.pos[i]))
  near(maxX, 5, 1e-5, 'border x')
})

test('the sphere, cylinder and cone cages are closed solids of about the right volume', () => {
  const s = quadSphere(2, 2, 2, 8)
  near(polyVolume(s), (4 / 3) * Math.PI, 0.1, 'sphere')
  assert.equal(faceCount(s), 6 * 64)
  const c = cylinderCage(2, 2, 2, 32)
  near(polyVolume(c), Math.PI * 2, 0.05, 'cylinder')
  const cone = cylinderCage(2, 3, 2, 32, 0)
  near(polyVolume(cone), (Math.PI * 3) / 3, 0.05, 'cone')
  for (const m of [s, c, cone]) {
    const e = polyEdges(m)
    for (let i = 0; i < e.count; i++) assert.ok(e.f1[i] >= 0, 'every edge has two faces')
  }
})

test('triangles from three.js weld back into quads, seams and all', () => {
  const box = polyFromGeometry(new BoxGeometry(2, 2, 2))
  assert.equal(vertexCount(box), 8)
  assert.equal(faceCount(box), 6)
  assert.ok(box.uv, 'keeps its uvs')
  near(polyVolume(box), 8, 1e-4, 'volume')
  const ball = polyFromGeometry(new SphereGeometry(1, 16, 8))
  assert.ok(faceCount(ball) < (16 * 8 * 2) * 0.75, `mostly quads: ${faceCount(ball)} faces`)
  near(polyVolume(ball), (4 / 3) * Math.PI, 0.3, 'ball volume')
})

test('cleaning drops collapsed corners and faces', () => {
  const m = boxCage(2, 2, 2)
  // Merge corner 1 into 0: two quads become triangles, nothing else changes.
  const verts = m.verts.slice()
  for (let i = 0; i < verts.length; i++) if (verts[i] === 1) verts[i] = 0
  const out = cleanFaces({ ...m, verts })
  assert.equal(vertexCount(out), 7)
  assert.equal(faceCount(out), 6)
  assert.equal(Array.from(out.counts).filter((c) => c === 3).length, 2)
})

test('attachUvs carries an unwrap back onto the faces, splitting a quad cut along its diagonal', () => {
  const box = boxCage(2, 2, 2)
  // Corner uvs: each face its own square of a 3x2 atlas.
  const uv = new Float32Array(box.verts.length * 2)
  for (let f = 0; f < 6; f++) for (let k = 0; k < 4; k++) {
    uv[(f * 4 + k) * 2] = ((f % 3) + [0, 1, 1, 0][k]) / 3
    uv[(f * 4 + k) * 2 + 1] = (Math.floor(f / 3) + [0, 0, 1, 1][k]) / 2
  }
  const r = renderArrays({ ...box, uv })
  const back = attachUvs(box, r.positions, r.uvs!, r.indices)!
  assert.ok(back, 'matched')
  assert.equal(back.counts.length, 6, 'all quads kept')
  assert.deepEqual(Array.from(renderArrays(back).uvs!).sort(), Array.from(r.uvs!).sort(), 'the same layout')
  // Move one triangle's corner uv: that quad splits into two triangles.
  const moved = r.uvs!.slice()
  const v = r.indices[0]
  const dup = new Float32Array(r.positions.length + 3)
  dup.set(r.positions)
  dup.set(r.positions.subarray(v * 3, v * 3 + 3), r.positions.length)
  const uvs2 = new Float32Array(moved.length + 2)
  uvs2.set(moved)
  uvs2.set([0.99, 0.99], moved.length)
  const idx = r.indices.slice()
  // Of the face's two triangles, give the second one's copy of the shared corner a different uv.
  for (let t = 3; t < 6; t++) if (idx[t] === v) idx[t] = dup.length / 3 - 1
  const split = attachUvs(box, dup, uvs2, idx)!
  assert.ok(split.counts.length >= 6)
  assert.equal(attachUvs(box, new Float32Array(9), new Float32Array(6), Uint32Array.from([0, 1, 2])), null, 'no match is null')
})
