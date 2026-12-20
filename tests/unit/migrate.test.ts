import { test } from 'node:test'
import assert from 'node:assert/strict'
import { migrateScene, SCENE_VERSION } from '../../src/renderer/src/three/migrate'
import { DEFAULT_LIGHTING, type ObjectData } from '../../src/renderer/src/three/types'

const cube: ObjectData = {
  id: 'obj1',
  name: 'Cube 1',
  shape: 'cube',
  position: { x: 100, y: 120, z: 0 },
  rotation: { x: 0.36, y: -0.62, z: 0 },
  size: { w: 200, h: 200, d: 200 },
  color: '#ff5a36',
  finish: 'gloss'
}

test('a version 1 scene migrates to the current version without changing its data', () => {
  const v1 = { version: 1, objects: [cube], lighting: { preset: 'Softbox', direction: 300, intensity: 1.2, shadows: false }, view: { yaw: 10, pitch: 5 } }
  const out = migrateScene(JSON.parse(JSON.stringify(v1)))
  assert.equal(out.version, SCENE_VERSION)
  assert.deepEqual(out.objects, [cube])
  assert.deepEqual(out.lighting, v1.lighting)
  assert.deepEqual(out.view, v1.view)
  // A file without render settings keeps the standard render (decided by the scene, not here).
  assert.equal(out.render, undefined)
})

test('render settings are kept as saved', () => {
  const render = { quality: 'high', samples: 64, contact: 0.5, softness: 3, shadow: 0.7, bloom: 0, bloomRadius: 0.2 }
  const out = migrateScene({ version: 1, objects: [], render })
  assert.deepEqual(out.render, render)
})

test('data without a version counts as version 1', () => {
  const out = migrateScene({ objects: [cube] })
  assert.equal(out.version, SCENE_VERSION)
  assert.equal(out.objects.length, 1)
})

test('damaged data gives an empty scene with default lighting', () => {
  for (const bad of [null, undefined, 42, 'x', { objects: 'nope' }, { objects: [null, 3, cube] }]) {
    const out = migrateScene(bad)
    assert.equal(out.version, SCENE_VERSION)
    assert.deepEqual(out.lighting, DEFAULT_LIGHTING)
    assert.deepEqual(out.view, { yaw: 0, pitch: 0 })
    assert.ok(Array.isArray(out.objects))
  }
  assert.deepEqual(migrateScene({ objects: [null, 3, cube] }).objects, [cube])
})

test('a scene from a newer sxpaint keeps its version and unknown fields', () => {
  const future = { version: SCENE_VERSION + 3, objects: [{ ...cube, sparkle: 7 }], lighting: DEFAULT_LIGHTING, view: { yaw: 0, pitch: 0 } }
  const out = migrateScene(future)
  assert.equal(out.version, SCENE_VERSION + 3)
  assert.equal((out.objects[0] as unknown as { sparkle: number }).sparkle, 7)
})

test('hidden objects survive migration', () => {
  const out = migrateScene({ version: 2, objects: [{ ...cube, visible: false }] })
  assert.equal(out.objects[0].visible, false)
})
