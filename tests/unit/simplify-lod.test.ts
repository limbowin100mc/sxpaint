import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CylinderGeometry, SphereGeometry, TorusKnotGeometry } from 'three'
import { compactPoints, cutTo, lodChain, piecesOf, shareBudget, simplifierReady, weldSurface, type Surface } from '../../src/renderer/src/three/simplify-lod'

function surfaceOf(g: SphereGeometry | TorusKnotGeometry, scale = 1): Surface {
  const flat = g.toNonIndexed()
  return weldSurface({ positions: Float32Array.from(flat.getAttribute('position').array, (v) => v * scale), normals: Float32Array.from(flat.getAttribute('normal').array) }).surface
}

test('welding joins the corners that draw alike', () => {
  const g = new SphereGeometry(50, 64, 48)
  const s = surfaceOf(g)
  // One point per grid crossing: no seam (no texture coordinates asked for), one at each pole.
  const points = s.positions.length / 3
  assert.ok(Math.abs(points - (64 * 47 + 2)) <= 4, `${points}`)
  assert.equal(s.indices.length / 3, 64 * 46 * 2 + 64 * 2)
})

test('a chain halves the triangles and says how far it is off', async () => {
  await simplifierReady()
  const s = surfaceOf(new SphereGeometry(50, 128, 96))
  const chain = lodChain(s)
  assert.ok(chain.length > 5)
  chain.forEach((c, i) => {
    if (!i) return
    assert.ok(c.triangles <= chain[i - 1].triangles * 0.85)
    assert.ok(c.error > chain[i - 1].error)
  })
  // Points are only dropped, so all of them are still on the ball.
  const thin = compactPoints(chain[4].indices, s.positions.length / 3)
  for (const v of thin.from) assert.ok(Math.abs(Math.hypot(s.positions[v * 3], s.positions[v * 3 + 1], s.positions[v * 3 + 2]) - 50) < 1e-3)
  const cut = cutTo(s, chain, 1000)
  assert.ok(Math.abs(cut.triangles - 1000) < 30, `${cut.triangles}`)
})

test('a budget goes where the shape needs it', async () => {
  await simplifierReady()
  const small = lodChain(surfaceOf(new SphereGeometry(5, 128, 96)))
  const large = lodChain(surfaceOf(new SphereGeometry(100, 128, 96)))
  const [a, b] = shareBudget([small, large], 4000)
  assert.ok(Math.abs(a + b - 4000) < 80, `${a} + ${b}`)
  assert.ok(b > a * 4, 'the large ball should get most of it')
  const [c] = shareBudget([small, large], 4000, [4, 1])
  assert.ok(c > a * 1.5, 'care should buy triangles')
  // More than there is: everything stays as it was.
  assert.deepEqual(shareBudget([small, large], 1e9), [small[0].triangles, large[0].triangles])
})

test('hair gets fewer, thicker strands instead of crushed ones', async () => {
  await simplifierReady()
  const pos: number[] = [], nor: number[] = []
  for (let i = 0; i < 400; i++) {
    const g = new CylinderGeometry(0.4, 0.4, 30, 8, 8).toNonIndexed()
    g.translate((i % 20) * 3, 0, Math.floor(i / 20) * 3)
    pos.push(...g.getAttribute('position').array)
    nor.push(...g.getAttribute('normal').array)
  }
  const s = weldSurface({ positions: Float32Array.from(pos), normals: Float32Array.from(nor) }).surface
  const pieces = piecesOf(s)
  assert.equal(pieces.count, 400)
  assert.ok(pieces.many)
  assert.ok(Math.abs(pieces.size - 30) < 1, `${pieces.size}`)
  const chain = lodChain(s, {}, pieces)
  const cut = cutTo(s, chain, 1500, {}, pieces)
  assert.ok(cut.triangles > 900 && cut.triangles < 2100, `${cut.triangles}`)
  assert.ok(cut.positions, 'strands should have been dropped')
  // The ones left are whole and thicker.
  const left = new Set(Array.from(cut.indices, (v) => pieces.of[v]))
  assert.ok(left.size < 200 && left.size > 20, `${left.size} strands`)
  let r = 0
  for (const v of cut.indices) {
    const x = s.positions[v * 3], z = s.positions[v * 3 + 2]
    r = Math.max(r, Math.hypot(cut.positions![v * 3] - Math.round(x / 3) * 3, cut.positions![v * 3 + 2] - Math.round(z / 3) * 3))
  }
  assert.ok(r > 0.55 && r < 1.4, `radius ${r}`)
  assert.equal(piecesOf(surfaceOf(new SphereGeometry(50, 64, 48))).many, false)
  // It can't take the whole budget from the others.
  const ball = lodChain(surfaceOf(new SphereGeometry(100, 128, 96)))
  const [h, b] = shareBudget([chain, ball], 3000, [50, 1], [0.28, undefined])
  assert.ok(h <= 840 && b > 2000, `${h}, ${b}`)
})
