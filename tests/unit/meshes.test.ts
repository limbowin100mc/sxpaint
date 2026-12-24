import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addMesh, getMesh, meshGeometry, meshStats, loadMeshes, saveMeshes } from '../../src/renderer/src/three/mesh-store'
import { migrateScene, SCENE_VERSION } from '../../src/renderer/src/three/migrate'

const triangle = () => ({
  positions: new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0, 0.5, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]),
  colors: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
})

test('a mesh gets an id from its content, so the same model is stored once', () => {
  const a = addMesh(triangle())
  const b = addMesh(triangle())
  assert.equal(a, b)
  const other = triangle()
  other.positions[0] = -0.4
  assert.notEqual(addMesh(other), a)
  assert.deepEqual(meshStats(a), { vertices: 3, triangles: 1 })
})

test('saved meshes come back exactly, and damaged ones are skipped', () => {
  const id = addMesh({ ...triangle(), indices: new Uint32Array([0, 1, 2]) })
  const saved = saveMeshes([id, id, 'no-such-mesh'])
  assert.deepEqual(Object.keys(saved), [id])
  // Survives JSON, as it does inside a .sxp file.
  const copy = JSON.parse(JSON.stringify({ 'copy-of': saved[id], broken: { p: 'AAAA', n: 'AAAAAAAA' }, junk: 7 }))
  loadMeshes(copy)
  const back = getMesh('copy-of')!
  const first = getMesh(id)!
  assert.deepEqual([...back.positions], [...first.positions])
  assert.deepEqual([...back.normals], [...first.normals])
  assert.deepEqual([...back.uvs!], [...first.uvs!])
  assert.deepEqual([...back.colors!], [...first.colors!])
  assert.deepEqual([...back.indices!], [0, 1, 2])
  assert.equal(getMesh('broken'), undefined, 'positions and normals of different lengths are refused')
  assert.equal(getMesh('junk'), undefined)
})

test('a missing mesh draws as a unit box instead of failing', () => {
  const g = meshGeometry('gone')
  g.computeBoundingBox()
  const size = g.boundingBox!.max.clone().sub(g.boundingBox!.min)
  assert.deepEqual(size.toArray().map((v) => Math.round(v * 100) / 100), [1, 1, 1])
  const real = meshGeometry(addMesh(triangle()))
  assert.equal(real.getAttribute('position').count, 3)
  assert.ok(real.getAttribute('color'), 'vertex colours reach the geometry')
  assert.equal(meshGeometry(addMesh(triangle())), real, 'geometry is shared between objects')
})

test('a version 5 scene opens as the current version unchanged', () => {
  const v5 = { version: 5, objects: [{ id: 'a', shape: 'cube', x: 1, y: 2, z: 0, size: 100, color: '#ffffff', finish: 'matte' }], lighting: { preset: 'Studio' }, view: { yaw: 0, pitch: 0 } }
  const out = migrateScene(structuredClone(v5)) as typeof v5
  assert.ok(SCENE_VERSION >= 6)
  assert.equal(out.version, SCENE_VERSION)
  assert.deepEqual(out.objects[0], v5.objects[0])
})

test('a saved scene keeps its meshes, pictures and data through opening', () => {
  const saved = { version: 8, objects: [], lighting: {}, view: { yaw: 0, pitch: 0 }, meshes: { m1: { p: 'AAAA', n: 'AAAA' } }, pictures: { p1: 'data:image/png;base64,AA' }, data: { d1: 'AAAA' } }
  const out = migrateScene(structuredClone(saved))
  assert.equal(out.version, SCENE_VERSION)
  assert.deepEqual(out.meshes, saved.meshes)
  assert.deepEqual(out.pictures, saved.pictures)
  assert.deepEqual(out.data, saved.data)
})
