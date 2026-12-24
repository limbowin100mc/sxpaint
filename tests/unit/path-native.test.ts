import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Color, MeshPhysicalMaterial, PointLight, RectAreaLight, Texture } from 'three'
import { MATERIAL_FLOATS, packLights, packMaterial } from '../../src/renderer/src/three/path-native'
import { scatterColor, underSkin } from '../../src/renderer/src/three/sss'
// @ts-expect-error plain script, no types
import { craftToHlsl } from '../../scripts/build-shaders.mjs'

const pack = (m: MeshPhysicalMaterial, opts = {}, picture: (t: Texture) => number = () => 7): { f: Float32Array; i: Int32Array; look: ReturnType<typeof packMaterial> } => {
  const f = new Float32Array(MATERIAL_FLOATS * 2)
  const look = packMaterial(f, MATERIAL_FLOATS, m, picture, opts)
  assert.ok(f.subarray(0, MATERIAL_FLOATS).every((v) => v === 0), 'a material writes only its own row')
  const own = f.slice(MATERIAL_FLOATS)
  return { f: own, i: new Int32Array(own.buffer), look }
}

test('own engine: a material goes over with its numbers, and every missing picture as -1', () => {
  const { f, i, look } = pack(new MeshPhysicalMaterial({ color: new Color(0.2, 0.4, 0.6), roughness: 0.3, metalness: 1 }))
  assert.deepEqual([...f.slice(0, 3)].map((v) => +v.toFixed(3)), [0.2, 0.4, 0.6])
  assert.deepEqual([3, 11, 24, 25, 26, 27, 40].map((k) => i[k]), [-1, -1, -1, -1, -1, -1, -1])
  assert.equal(+f[16].toFixed(3), 0.3)
  assert.equal(f[17], 1)
  assert.equal(look.shader, 0)
  assert.equal(look.glass, false)
})

test('own engine: glass, holes and pictures are marked, so rays know what to do there', () => {
  const glass = pack(new MeshPhysicalMaterial({ transmission: 1, thickness: 10 }))
  assert.equal(glass.look.glass, true)
  assert.equal(glass.look.bothSides, true, 'light has to find its way out again')
  const t = new Texture()
  const cut = pack(new MeshPhysicalMaterial({ alphaMap: t, alphaTest: 0.5 }), {}, (x) => (x === t ? 42 : 0))
  assert.equal(cut.look.holes, true)
  assert.equal(cut.i[27], 42)
})

test('own engine: skin-like materials take the deep shader only where a mesh has an inside', () => {
  const m = new MeshPhysicalMaterial({ transmission: 1 })
  m.userData.sss = { look: new Color(0.8, 0.5, 0.4), density: 0.2 }
  const deep = pack(m, { fog: m.userData.sss })
  assert.equal(deep.look.shader & 4, 4)
  assert.ok(Math.abs(deep.f[43] - 0.2) < 1e-6)
  const solid = pack(m, { fog: null })
  assert.equal(solid.look.shader & 4, 0)
  assert.equal(solid.look.glass, false, 'without an inside it is a solid of its colour, not glass')
})

test('own engine: lights go over in their five kinds', () => {
  const panel = new RectAreaLight(0xffffff, 2, 40, 20), bulb = new PointLight(0xff0000, 3)
  bulb.position.set(1, 2, 3)
  for (const l of [panel, bulb]) l.updateMatrixWorld(true)
  const f = packLights([panel, bulb], [{ kind: 'point', light: bulb, spread: 4 } as never]), kinds = new Uint32Array(f.buffer)
  assert.equal(kinds[3], 0)
  assert.ok(Math.abs(f[7] - 800) < 1e-3, `a panel's area: ${f[7]}`)
  assert.equal(kinds[23], 4)
  assert.deepEqual([...f.slice(20, 23)], [1, 2, 3])
  assert.equal(f[31], 4, 'the size of the bulb')
  assert.deepEqual([...f.slice(32, 35)], [3, 0, 0])
})

test('own engine: the colour under a skin is brighter than the one seen, and the lightest stays below 1', () => {
  let last = -1
  for (const v of [0, 0.1, 0.3, 0.5, 0.7, 0.9, 1]) {
    const u = underSkin(new Color(v, v, v), 1.4).r
    assert.ok(u >= v - 1e-9 && u <= 1 + 1e-9 && u > last, `${v} -> ${u}`)
    last = u
  }
  assert.ok(scatterColor(underSkin(new Color(1, 1, 1), 1.4)).r < 1)
})

test("own engine: the metal finishes' shader text turns into the card's language", () => {
  const out = craftToHlsl('vec3 f(vec2 p) { return mix(vec3(1.0), vec3(p, 0.0), fract(p.x)); }') as string
  assert.ok(!/\bvec[234]\b|\bmix\b|\bfract\b/.test(out), out)
  assert.match(out, /float3 f\(float2 p\)/)
  assert.match(out, /lerp\(/)
  assert.match(out, /frac\(/)
})
