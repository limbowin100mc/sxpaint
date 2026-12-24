import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeMaterial, toHsl } from '../../src/renderer/src/three/describe'
import { cleanMaterial, resolveMaterial } from '../../src/renderer/src/three/materials'

const color = (c: string): string => {
  if (!/^#[0-9a-f]{6}$/i.test(c)) throw new Error(`bad colour ${c}`)
  return c.toLowerCase()
}
const params = (text: string) => {
  const d = describeMaterial(text)
  return { d, p: resolveMaterial({ finish: d.finish, material: d.material }) }
}

test('the head noun picks the material and colour words recolour it', () => {
  const { d, p } = params('dark brushed steel')
  assert.equal(d.base, 'brushed-steel')
  assert.ok(p.metalness > 0.9 && p.anisotropy > 0.5)
  assert.ok(toHsl(d.color).l < toHsl('#b9bec5').l - 0.15, 'dark makes it darker')
  assert.deepEqual(d.ignored, [])

  const plastic = describeMaterial('gold plastic')
  assert.equal(plastic.base, 'soft-plastic', 'the last noun is the material')
  assert.equal(resolveMaterial({ finish: plastic.finish, material: plastic.material }).metalness, 0)
  assert.equal(toHsl(plastic.color).h, toHsl('#d9aa3f').h, 'gold before it is its colour')

  const rust = describeMaterial('rust red car paint')
  assert.equal(rust.base, 'car-paint')
  assert.ok(!rust.ignored.includes('rust'))
})

test('describing words push the settings, and very, slightly and not change how far', () => {
  const r = (t: string): number => params(t).p.roughness
  assert.ok(r('glossy plastic') < r('plastic'))
  assert.ok(r('very glossy plastic') < r('glossy plastic'))
  assert.ok(r('slightly glossy clay') > r('glossy clay') && r('slightly glossy clay') < r('clay'))
  assert.ok(r('very glossy clay') < r('glossy clay'))
  assert.ok(r('matte gold') > r('gold') + 0.4)
  assert.ok(r('not glossy plastic') > r('plastic'), 'not glossy is matte')
  assert.ok(params('pearlescent white paint').p.iridescence > 0.5)
  assert.ok(params('translucent pink soap').p.subsurface > 0.9)
})

test('glass takes colours as a tint through it, and frosted roughens it', () => {
  const { d, p } = params('frosted blue glass')
  assert.equal(d.finish, 'glass')
  assert.ok(p.transmission > 0.9 && p.roughness > 0.2)
  assert.ok(d.material?.attenuationColor && toHsl(d.material.attenuationColor).h > 0.5 && toHsl(d.material.attenuationColor).h < 0.7)
  assert.ok(toHsl(d.color).l > 0.9, 'the surface itself stays clear')
})

test('worn picks the worn version of a material, and a colour recolours its pattern', () => {
  const paint = describeMaterial('worn blue paint')
  assert.equal(paint.base, 'worn-paint')
  const g = JSON.stringify(paint.material?.nodes)
  assert.ok(!g.includes('#b23a2e'), 'the red paint is gone')
  assert.ok(g.includes('#a3a8ae'), 'the metal under it stays')

  const marble = describeMaterial('green marble')
  assert.equal(marble.base, 'veined-marble')
  assert.ok(JSON.stringify(marble.material?.nodes).includes(marble.color))

  const wood = describeMaterial('dark walnut')
  const ramp = wood.material?.textures?.[0].colors ?? []
  assert.ok(ramp.length && ramp.every((s) => toHsl(s.color).l < 0.3), 'its grain is darker too')
})

test('a hex colour works, unknown words come back, and the result is a valid material', () => {
  const d = describeMaterial('shiny #3366ff zorbly ceramic')
  assert.equal(d.color, '#3366ff')
  assert.deepEqual(d.ignored, ['zorbly'])
  for (const t of ['dark brushed steel', 'worn blue paint', 'frosted blue glass', 'very bumpy matte clay', 'hammered copper', 'old leather', 'neon pink', 'metallic red', 'grey stone']) {
    const m = describeMaterial(t)
    assert.doesNotThrow(() => cleanMaterial(m.material ?? {}, color), t)
    assert.match(m.color, /^#[0-9a-f]{6}$/, t)
    assert.deepEqual(m.ignored, [], t)
  }
  assert.equal(describeMaterial('metallic red').finish, 'satin-metal')
  assert.equal(describeMaterial('neon pink').finish, 'glow')
  assert.equal(describeMaterial('describeMaterial("words")').ignored.length > 0, true)
})

test('the same words always give the same material', () => {
  assert.deepEqual(describeMaterial('very worn dark green leather'), describeMaterial('very worn dark green leather'))
})
