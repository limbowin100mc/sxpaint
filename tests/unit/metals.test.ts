import assert from 'node:assert/strict'
import test from 'node:test'
import { METAL_FINISHES_3D } from '../../src/shared/protocol'
import { cleanMaterial, MATERIAL_LIBRARY } from '../../src/renderer/src/three/materials'
import { CARBON_LIBRARY, findMetal, METAL_FINISHES, METAL_LIBRARY, METALS, metalFromWords, metalLook } from '../../src/renderer/src/three/metals'

const same = (c: string): string => c

test('every metal in every finish is a material the app accepts', () => {
  assert.deepEqual(METAL_FINISHES.map((f) => f.id), [...METAL_FINISHES_3D])
  for (const m of METALS) for (const f of METAL_FINISHES) {
    const look = metalLook(m, f.id)
    assert.match(look.color!, /^#[0-9a-f]{6}$/, look.id)
    assert.deepEqual(cleanMaterial(look.material, same), look.material, look.id)
  }
  for (const c of CARBON_LIBRARY) assert.deepEqual(cleanMaterial(c.material, same), c.material, c.id)
})

test('library names are all different', () => {
  const ids = [...MATERIAL_LIBRARY, ...CARBON_LIBRARY, ...METAL_LIBRARY].map((m) => m.id)
  assert.equal(new Set(ids).size, ids.length, ids.filter((x, i) => ids.indexOf(x) !== i).join())
})

test('a metal and its finish are found from their names', () => {
  const read = (s: string): string => { const r = metalFromWords(s); return r ? `${r.metal.id}/${r.finish ?? ''}` : '-' }
  assert.equal(read('brushed titanium'), 'titanium/brushed')
  assert.equal(read('titanium-anodised'), 'titanium/anodised')
  assert.equal(read('Antique brass'), 'brass/aged')
  assert.equal(read('heat tinted stainless steel'), 'stainless-304/heat-tinted')
  assert.equal(read('bead blasted aluminum'), 'aluminium/blasted')
  assert.equal(read('24 karat gold'), 'gold-24k/')
  assert.equal(read('cast iron'), 'cast-iron/')
  assert.equal(read('dark brushed steel'), '-')
  assert.equal(findMetal('Cor-Ten')?.id, 'weathering-steel')
  assert.equal(metalLook(findMetal('titanium')!, 'anodised', '#1144cc').color, '#1144cc')
})

test('colours and earlier work in the name of a metal', async () => {
  const { metalFromWords, namedLook } = await import('../../src/renderer/src/three/metals')
  const look = (w: string) => namedLook(metalFromWords(w)!)
  assert.equal(look('black anodised aluminium').color, '#33353a')
  assert.equal(look('turned black anodised aluminium').material?.craft?.kind, 'turned')
  assert.equal(look('red powder coated steel').material?.metalness, 0)
  assert.equal(metalFromWords('gold anodised')?.color, '#c08a2c')
  assert.equal(metalFromWords('brushed titanium')?.finish, 'brushed')
  assert.equal(metalFromWords('fluffy anodised aluminium'), null)
})
