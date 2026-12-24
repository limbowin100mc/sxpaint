import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SphereGeometry, Vector3 } from 'three'
import { BEARD_STYLES, BROW_STYLES, growHair, HAIR_STYLES, SkinField, type HairPart, type HairStyle, type BeardStyle, type BrowStyle } from '../../src/renderer/src/three/hair-grow'

/** An egg about a head's size, its eyes at y 0. */
function egg(): { positions: Float32Array; indices: ArrayLike<number> } {
  const g = new SphereGeometry(1, 72, 54)
  g.scale(7.4, 12, 9.4).translate(0, 0, -0.5)
  return { positions: g.getAttribute('position').array as Float32Array, indices: g.index!.array }
}

test('every style grows, stays out of the head and comes out the same again', () => {
  const head = egg(), field = new SkinField([head]), n = new Vector3()
  const parts: HairPart[] = [
    ...Object.keys(HAIR_STYLES).map((s) => ({ part: 'hair' as const, style: s as HairStyle })),
    ...Object.keys(BEARD_STYLES).map((s) => ({ part: 'beard' as const, style: s as BeardStyle })),
    ...Object.keys(BROW_STYLES).map((s) => ({ part: 'brows' as const, style: s as BrowStyle }))
  ]
  for (const p of parts) {
    const m = growHair(p, { strands: 300 }, head, field)
    const name = `${p.part} ${p.style}`
    assert.ok(m.strands > 200, `${name}: ${m.strands} strands`)
    assert.ok(m.positions.every(Number.isFinite) && m.normals.every(Number.isFinite), `${name} has holes in its numbers`)
    assert.ok(Math.max(...m.indices.slice(-3000)) < m.positions.length / 3)
    let deep = 0
    for (let i = 0; i < m.positions.length; i += 3) if ((field.near(new Vector3().fromArray(m.positions, i), n) ?? 0) < -0.35) deep++
    assert.ok(deep < (m.positions.length / 3) * 0.03, `${name}: ${deep} of ${m.positions.length / 3} points are inside the head`)
    assert.deepEqual(growHair(p, { strands: 300 }, head, field).positions, m.positions, `${name} differs from itself`)
  }
})

test('long hair hangs lower than a bob, and length stretches a cut', () => {
  const head = egg(), field = new SkinField([head])
  const low = (style: HairStyle, length = 1): number => growHair({ part: 'hair', style }, { strands: 300, length }, head, field).positions.reduce((m, v, i) => (i % 3 === 1 ? Math.min(m, v) : m), 0)
  assert.ok(low('long') < low('bob') - 12, `${low('long')} against ${low('bob')}`)
  assert.ok(low('bob', 1.5) < low('bob') - 3)
})
