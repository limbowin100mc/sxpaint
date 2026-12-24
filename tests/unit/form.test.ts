import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formMesh, formReady, sd } from '../../src/renderer/src/three/workshop/form'

/** Every edge is shared by exactly two faces, run in opposite directions; and the volume. */
function solid(m: { pos: Float32Array; tri: Uint32Array }): { shut: boolean; volume: number } {
  const edges = new Map<string, number>()
  let volume = 0
  const p = (i: number): number[] => [...m.pos.subarray(i * 3, i * 3 + 3)]
  for (let t = 0; t < m.tri.length; t += 3) {
    const [a, b, c] = [m.tri[t], m.tri[t + 1], m.tri[t + 2]]
    for (const [x, y] of [[a, b], [b, c], [c, a]]) edges.set(`${x}|${y}`, (edges.get(`${x}|${y}`) ?? 0) + 1)
    const [A, B, C] = [p(a), p(b), p(c)]
    volume += (A[0] * (B[1] * C[2] - B[2] * C[1]) + A[1] * (B[2] * C[0] - B[0] * C[2]) + A[2] * (B[0] * C[1] - B[1] * C[0])) / 6
  }
  return { shut: [...edges].every(([k, n]) => n === edges.get(k.split('|').reverse().join('|'))), volume }
}

test('a form is a shut solid of the right size, its points on the surface and its shading exact', () => {
  const m = formMesh((x, y, z) => sd.ball(x, y, z, 10), { min: [-12, -12, -12], max: [12, 12, 12], cell: 1 })
  const s = solid(m)
  assert.ok(s.shut)
  assert.ok(Math.abs(s.volume / ((4 / 3) * Math.PI * 1000) - 1) < 0.01, `${s.volume}`)
  for (let i = 0; i < m.pos.length; i += 3) assert.ok(Math.abs(Math.hypot(m.pos[i], m.pos[i + 1], m.pos[i + 2]) - 10) < 0.01)
  for (let c = 0; c < m.tri.length; c += 7) {
    const i = m.tri[c] * 3
    assert.ok((m.nrm[c * 3] * m.pos[i] + m.nrm[c * 3 + 1] * m.pos[i + 1] + m.nrm[c * 3 + 2] * m.pos[i + 2]) / 10 > 0.999)
  }
})

test('one sector repeated round the axis joins up with no seam', () => {
  const bar = (x: number, y: number, z: number): number => sd.box(x - 30, y, z, 28, 4, 5, 1)
  const wheel = (x: number, y: number, z: number): number => {
    const r = Math.hypot(x, y)
    return sd.carve(sd.blend(sd.blend(bar(x, y, z), sd.both(sd.both(r - 14, 6 - r), Math.abs(z) - 6, 1), 4), sd.both(sd.both(r - 62, 54 - r), Math.abs(z) - 6, 1), 4), r - 6, 1)
  }
  const m = formMesh(wheel, { around: 5, r: [4, 64], z: [-8, 8], cell: 1.2 })
  assert.ok(solid(m).shut)
  assert.ok(solid(m).volume > 0)
  const low = Math.min(...Array.from({ length: m.pos.length / 3 }, (_, i) => Math.hypot(m.pos[i * 3], m.pos[i * 3 + 1])))
  assert.ok(Math.abs(low - 6) < 0.02)
})

test('blends are round: a fillet of 5 between two walls stands 5 from its middle', () => {
  // Walls x = 0 and y = 0, solid where either is negative: the fillet is round (5, 5).
  assert.ok(Math.abs(sd.blend(5 - 5 * Math.SQRT1_2, 5 - 5 * Math.SQRT1_2, 5)) < 1e-9)
  assert.ok(Math.abs(sd.both(-5 + 5 * Math.SQRT1_2, -5 + 5 * Math.SQRT1_2, 5)) < 1e-9)
  assert.equal(sd.blend(-3, 40, 5), -3)
})

test('a form says what is wrong with it', () => {
  assert.throws(() => formMesh(() => 1, { min: [0, 0, 0], max: [1, 1, 1], cell: 0.1 }), /nothing is inside/)
  assert.throws(() => formMesh(() => NaN, { min: [0, 0, 0], max: [1, 1, 1], cell: 0.1 }), /not a number/)
  assert.throws(() => formMesh(() => 1, { min: [0, 0, 0], max: [1000, 1000, 1000], cell: 0.1 }), /bigger cell/)
  assert.throws(() => formMesh(() => 1, { around: 5 }), /reach/)
})

test('flat faces lose their spare triangles; shape, shading and seams stay', async () => {
  const cog = (x: number, y: number, z: number): number => {
    const r = Math.hypot(x, y)
    return sd.blend(sd.box(x - 34, y, z, 8, 5, 6, 1.5), sd.both(sd.both(r - 30, 10 - r, 1), Math.abs(z) - 5, 1.5), 3)
  }
  const o = { around: 6, r: [8, 44] as [number, number], z: [-8, 8] as [number, number], cell: 0.7 }
  const fine = formMesh(cog, o)
  await formReady()
  const m = formMesh(cog, o)
  assert.ok(m.tri.length < fine.tri.length * 0.4, `${m.tri.length / 3} of ${fine.tri.length / 3}`)
  assert.ok(solid(m).shut)
  assert.ok(Math.abs(solid(m).volume / solid(fine).volume - 1) < 0.002)
  for (let i = 0; i < m.pos.length; i += 3) assert.ok(Math.abs(cog(m.pos[i], m.pos[i + 1], m.pos[i + 2])) < 0.1 || i >= m.pos.length / 6)
  assert.deepEqual(formMesh(cog, o), m, 'the same every time')
})
