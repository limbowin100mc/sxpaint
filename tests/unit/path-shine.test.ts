import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Matrix4, MeshPhysicalMaterial } from 'three'
import { cleanCraft, craftNumbers, CRAFT_KINDS } from '../../src/renderer/src/three/craft'
import { cleanMaterial, rebaseGlass, resolveMaterial } from '../../src/renderer/src/three/materials'
import { CRAFT_AT, MATERIAL_FLOATS, needsTangents, packShine, patchShine, setCraft, setShine, SHINE_AT, shineUsed, writeCraft } from '../../src/renderer/src/three/path-shine'
import { patchReads } from '../../src/renderer/src/three/path-textures'
import { PhysicalPathTracingMaterial } from '../../node_modules/three-gpu-pathtracer/src/materials/pathtracing/PhysicalPathTracingMaterial.js'
import { MaterialsTexture } from '../../node_modules/three-gpu-pathtracer/src/uniforms/MaterialsTexture.js'

const same = (c: string): string => c

test("the tracer's shader takes stretched highlights, soft edges and worked surfaces", () => {
  const src = new PhysicalPathTracingMaterial().fragmentShader as string
  const out = patchShine(src)
  assert.ok(out, 'the text the patch looks for is there')
  assert.equal(out.split('#if').length + out.split('#ifdef').length + out.split('#ifndef').length - 3 - (out.match(/#ifn?def/g)!.length), out.match(/#endif/g)!.length, 'every #if is closed')
  assert.ok(!out.includes('undefined'))
  assert.ok(patchReads(out), 'and its pictures still go through the stack')
  assert.ok(null === patchShine(src.replace('scatterRec = bsdfSample(', 'scatterRec = other(')), null, 'another shader is refused')
})

test('settings land where the shader reads them', () => {
  const plain = new MeshPhysicalMaterial(), m = new MeshPhysicalMaterial({ anisotropy: 0.4, anisotropyRotation: Math.PI / 2 })
  setShine(plain, 0)
  setShine(m, 2.5)
  setCraft(m, craftNumbers({ kind: 'twill', size: 12, seed: 3 }, 400, 2), new Matrix4().makeTranslation(5, 6, 7).scale(new (class { x = 100; y = 50; z = 20 })() as never))
  assert.ok(needsTangents(m) && !needsTangents(plain))
  const table = new MaterialsTexture()
  table.updateFrom([plain, m], [])
  const d = table.image.data as Float32Array
  assert.deepEqual(shineUsed(d.slice(0, MATERIAL_FLOATS)), { shine: false, edge: false, craft: false })
  writeCraft(d, [plain, m])
  assert.deepEqual(shineUsed(d.slice(0, MATERIAL_FLOATS)), { shine: false, edge: false, craft: false })
  assert.deepEqual(shineUsed(d.slice(MATERIAL_FLOATS)), { shine: true, edge: true, craft: true })
  const [x, y] = packShine(0.4, Math.PI / 2, 2.5)
  assert.ok(Math.abs(d[MATERIAL_FLOATS + SHINE_AT] - x) < 1e-3 && d[MATERIAL_FLOATS + SHINE_AT + 1] === y)
  const at = MATERIAL_FLOATS + CRAFT_AT
  assert.deepEqual([...d.slice(at, at + 3)], [5, 6, 7], 'centre')
  assert.deepEqual([...d.slice(at + 4, at + 7)], [1, 0, 0], 'x axis')
  assert.deepEqual([...d.slice(at + 12, at + 15)], [6, 0, 24], 'kind, axis, size at twice the size')
})

test('craft settings are checked, and follow the size of the object', () => {
  assert.throws(() => cleanCraft({ kind: 'knitted' }, same), /kind must be one of/)
  assert.throws(() => cleanCraft({ kind: 'cast', dept: 1 }, same), /no setting "dept"/)
  assert.equal(cleanCraft({ kind: 'brushed', depth: 3 }, same).depth, 1)
  const m = cleanMaterial({ edge: 2, craft: { kind: 'hammered', size: 10 } }, same)!
  const set = { ...m, sizeRef: 100 }
  assert.equal(resolveMaterial({ finish: 'matte', material: set }, 200).edge, 4)
  const re = rebaseGlass(set, 200)
  assert.deepEqual([re.edge, re.craft!.size, re.sizeRef], [4, 20, 200])
  for (const { id } of CRAFT_KINDS) assert.ok(craftNumbers({ kind: id }, 300).every(Number.isFinite), id)
})

test('a material without a worked surface does not keep the one that stood in its row before', async () => {
  const { writeCraft, CRAFT_AT } = await import('../../src/renderer/src/three/path-shine')
  const data = new Float32Array(2000).fill(7), worked = { userData: { craftFloats: Array.from({ length: 24 }, (_, i) => i + 1) } }
  writeCraft(data, [worked, { userData: {} }])
  assert.equal(data[CRAFT_AT], 1)
  const flag = CRAFT_AT + 7 * 4 + 2
  assert.equal(data[flag], 24)
  writeCraft(data, [{ userData: {} }, worked])
  assert.equal(data[flag], 0)
})
