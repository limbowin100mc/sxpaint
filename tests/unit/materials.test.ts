import { test } from 'node:test'
import assert from 'node:assert/strict'
import { migrateScene, SCENE_VERSION } from '../../src/renderer/src/three/migrate'
import { cleanMaterial, displacementAt, glassSize, MATERIAL_LIBRARY, rebaseGlass, resolveMaterial } from '../../src/renderer/src/three/materials'
import { heightToNormals, rampAt, seeded, textureValues } from '../../src/renderer/src/three/procedural'
import { TEXTURE_KINDS, type ObjectData, type TextureLayer } from '../../src/renderer/src/three/types'

const color = (c: string): string => {
  if (!/^#[0-9a-f]{6}$/i.test(c)) throw new Error(`bad colour ${c}`)
  return c.toLowerCase()
}

test('every pattern repeats without a seam: its left and right, top and bottom edges meet', () => {
  const size = 64
  for (const { id } of TEXTURE_KINDS) {
    const v = textureValues({ kind: id, channel: 'color', scale: 4 }, size)
    // Across the wrap, neighbours differ no more than neighbours inside the square do.
    let inside = 0, wrap = 0
    for (let i = 0; i < size; i++) {
      inside = Math.max(inside, Math.abs(v[i * size + 1] - v[i * size + 2]), Math.abs(v[size + i] - v[2 * size + i]))
      wrap = Math.max(wrap, Math.abs(v[i * size + size - 1] - v[i * size]), Math.abs(v[(size - 1) * size + i] - v[i]))
    }
    assert.ok(wrap <= Math.max(inside * 2.5, 0.08) || id === 'checker' || id === 'brick', `${id}: seam ${wrap.toFixed(3)} vs ${inside.toFixed(3)} inside`)
  }
})

test('patterns are seeded: the same settings give the same values, another seed others', () => {
  for (const { id } of TEXTURE_KINDS) {
    const t: TextureLayer = { kind: id, channel: 'roughness', scale: 3, seed: 2 }
    const a = textureValues(t, 32).slice()
    const b = textureValues(t, 32).slice()
    assert.deepEqual(a, b, `${id} repeats`)
    for (const x of a) assert.ok(x >= 0 && x <= 1, `${id} stays in 0..1`)
  }
  const n1 = textureValues({ kind: 'noise', channel: 'bump', seed: 1 }, 32).slice()
  const n2 = textureValues({ kind: 'noise', channel: 'bump', seed: 9 }, 32).slice()
  assert.notDeepEqual(n1, n2)
  const r1 = seeded(5), r2 = seeded(5)
  for (let i = 0; i < 10; i++) assert.equal(r1(), r2())
})

test('relief turns into unit normals, flat ground pointing straight out', () => {
  const flat = heightToNormals(new Float32Array(16 * 16).fill(0.5), 16, 1)
  assert.equal(flat.length, 16 * 16 * 4)
  assert.deepEqual([flat[0], flat[1], flat[2]], [128, 128, 255])
  assert.deepEqual(rampAt([{ at: 0, rgb: [0, 0, 0] }, { at: 1, rgb: [200, 100, 0] }], 0.5), [100, 50, 0])
})

test('materials are checked: numbers clamp to their ranges, colours and textures are validated', () => {
  const m = cleanMaterial({ roughness: 3, metalness: -1, ior: 9, clearcoat: 0.5, attenuationColor: '#FFAA00', textures: [{ kind: 'noise', channel: 'bump' }] }, color)!
  assert.equal(m.roughness, 1)
  assert.equal(m.metalness, 0)
  assert.ok(m.ior! > 2.3 && m.ior! < 2.34)
  assert.equal(m.clearcoat, 0.5)
  assert.equal(m.attenuationColor, '#ffaa00')
  assert.equal(m.textures?.[0].kind, 'noise')
  assert.equal(cleanMaterial(undefined, color), undefined)
  assert.throws(() => cleanMaterial({ roughness: 'very' }, color), /roughness/)
  assert.throws(() => cleanMaterial({ textures: [{ kind: 'marble' }] }, color), /kind/)
  assert.throws(() => cleanMaterial({ sparkle: 1 }, color), /sparkle/)
})

test('an object\'s settings override its finish, and every library material resolves', () => {
  const plain = resolveMaterial({ finish: 'soft-plastic' })
  const tuned = resolveMaterial({ finish: 'soft-plastic', material: { roughness: 0.05, transmission: 1 } })
  assert.equal(tuned.roughness, 0.05)
  assert.equal(tuned.transmission, 1)
  assert.equal(tuned.metalness, plain.metalness)
  const ids = new Set<string>()
  for (const lib of MATERIAL_LIBRARY) {
    assert.ok(!ids.has(lib.id), `${lib.id} is unique`)
    ids.add(lib.id)
    const p = resolveMaterial({ finish: lib.finish, material: lib.material })
    // Infinity is a real setting (light never tints with depth); NaN never is.
    for (const [k, v] of Object.entries(p)) if (typeof v === 'number') assert.ok(!Number.isNaN(v), `${lib.id}.${k}`)
  }
  for (const need of ['gold', 'silver', 'bronze', 'clear-glass']) assert.ok(ids.has(need), `library has ${need}`)
})

test('a version 4 scene carries over to version 5, materials and path settings intact', () => {
  const obj: ObjectData = {
    id: 'o', name: 'Ball', shape: 'sphere', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, size: { w: 100, h: 100, d: 100 },
    color: '#ffffff', finish: 'glass', material: { roughness: 0.02, textures: [{ kind: 'scratches', channel: 'roughness' }] }
  }
  const render = { quality: 'path', samples: 512, bounces: 8, denoise: false, contact: 0.5, softness: 3, shadow: 0.7, bloom: 0, bloomRadius: 0.2 }
  const out = migrateScene({ version: 4, objects: [obj], render })
  assert.ok(SCENE_VERSION >= 6)
  assert.equal(out.version, SCENE_VERSION)
  assert.deepEqual(out.objects[0], obj)
  assert.deepEqual(out.render, render)
})

test('glass follows scale: thickness and attenuation grow with the object, stored values stay put', () => {
  const material = { transmission: 1, thickness: 40, attenuationColor: '#3d8fd8', attenuationDistance: 160, sizeRef: 200 }
  const o = { finish: 'glass' as const, material }
  // As stored without a size, and at the size they were set.
  assert.equal(resolveMaterial(o).attenuationDistance, 160)
  assert.equal(resolveMaterial(o, 200).thickness, 40)
  // Twice the size: twice as deep, so it tints the same.
  const big = resolveMaterial(o, 400)
  assert.equal(big.thickness, 80)
  assert.equal(big.attenuationDistance, 320)
  assert.equal(material.attenuationDistance, 160, 'the stored value is not rewritten')
  // The size: any uniform scale scales it exactly, groups multiply in.
  assert.ok(Math.abs(glassSize({ w: 100, h: 200, d: 400 }) - 200) < 1e-9)
  assert.ok(Math.abs(glassSize({ w: 200, h: 400, d: 800 }) / glassSize({ w: 100, h: 200, d: 400 }) - 2) < 1e-9)
  assert.equal(glassSize({ w: 50, h: 50, d: 50 }, 3), 150)
  // No reference: never scales. Endless attenuation stays endless.
  assert.equal(resolveMaterial({ finish: 'glass', material: { attenuationDistance: 160 } }, 900).attenuationDistance, 160)
  assert.equal(resolveMaterial({ finish: 'glass', material: { thickness: 10, sizeRef: 100 } }, 300).attenuationDistance, Infinity)
  // Restating at a new size: the values that show there, with the new reference; plain materials lose it.
  assert.deepEqual(rebaseGlass(material, 400), { ...material, thickness: 80, attenuationDistance: 320, sizeRef: 400 })
  assert.deepEqual(rebaseGlass({ roughness: 0.2, sizeRef: 120 }, 400), { roughness: 0.2 })
  assert.equal(rebaseGlass({ attenuationDistance: 50 }, 250).sizeRef, 250, 'a first reference is the size now')
  // Saved and read back through the checks.
  assert.equal(cleanMaterial({ ...material }, color)!.sizeRef, 200)
  assert.throws(() => cleanMaterial({ sizeRef: -1 }, color), /sizeRef/)
})

test('raised detail is checked, scales with the object, and null takes it off', () => {
  const clean = (displacement: unknown) => cleanMaterial({ displacement }, color)
  assert.deepEqual(clean({ amount: 12, mid: 3, detail: 2, weld: false }), { displacement: { amount: 12, mid: 1, detail: 2, weld: false } })
  assert.equal(clean(null), undefined)
  assert.throws(() => clean({ amount: 0 }), /above 0/)
  assert.throws(() => clean({ mid: 0.5 }), /amount/)
  assert.throws(() => clean({ amount: 5, depth: 2 }), /"depth"/)
  assert.throws(() => clean({ amount: 5, weld: 'yes' }), /weld/)
  assert.throws(() => clean(7), /object/)

  const m = rebaseGlass({ displacement: { amount: 10, detail: 3 } }, 200)
  assert.equal(m.sizeRef, 200, 'the size it was set at is kept')
  assert.deepEqual(displacementAt(m, 400), { amount: 20, detail: 3 }, 'twice the size stands out twice as far; the face size stays')
  assert.equal(m.displacement!.amount, 10, 'what is stored does not change')
  assert.equal(displacementAt({ displacement: { amount: 10 } }, 400)!.amount, 10, 'without a reference it is as stored')
  assert.deepEqual(rebaseGlass(m, 400).displacement, { amount: 20, detail: 3 })
  assert.equal(displacementAt({}, 100), undefined)
})
