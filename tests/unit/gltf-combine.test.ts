import { test } from 'node:test'
import assert from 'node:assert/strict'
import { combineSkinned, type GltfJson } from '../../src/renderer/src/three/gltf-combine'

/** Two skinned parts with a shape key each (one shared), a loose prop, and a clip that moves both faces. */
function file(): { json: GltfJson; made: Float32Array[] } {
  return {
    made: [],
    json: {
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: 'Layer', children: [1, 5] },
        { name: 'Hero', children: [2, 3, 4] },
        { name: 'Head', mesh: 0, skin: 0, extras: { sxId: 'a' } },
        { name: 'Brows', mesh: 1, skin: 0 },
        { name: 'root' },
        { name: 'Prop', mesh: 2 }
      ],
      meshes: [
        { name: 'Head', primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, targets: [{ POSITION: 2, NORMAL: 3 }, { POSITION: 4, NORMAL: 5 }] }], weights: [0, 0.25], extras: { targetNames: ['smile', 'blink'] } },
        { name: 'Brows', primitives: [{ attributes: { POSITION: 6, NORMAL: 7 }, targets: [{ POSITION: 8, NORMAL: 9 }] }], weights: [0], extras: { targetNames: ['frown'] } },
        { name: 'Prop', primitives: [{ attributes: { POSITION: 10 } }] }
      ],
      skins: [{ joints: [4], skeleton: 4 }],
      accessors: [100, 100, 100, 100, 100, 100, 40, 40, 40, 40, 8].map((count) => ({ count })),
      animations: [{ name: 'Talk', channels: [{ sampler: 0, target: { node: 2, path: 'weights' } }, { sampler: 1, target: { node: 3, path: 'weights' } }, { sampler: 2, target: { node: 4, path: 'translation' } }], samplers: [{ output: 90 }, { output: 91 }, { output: 92 }] }]
    }
  }
}

test('parts of one skeleton become one mesh, their shape keys side by side', () => {
  const { json, made } = file()
  combineSkinned({
    json,
    nameOf: () => 'Hero',
    accessor: (v, size) => {
      made.push(v)
      json.accessors!.push({ count: v.length / size })
      return json.accessors!.length - 1
    },
    weightsOf: (_, node) => (node === 2 ? new Float32Array([0, 0.25, 1, 0.5]) : new Float32Array([0.1, 0.9]))
  })
  assert.deepEqual(json.nodes!.map((n) => n.name), ['Layer', 'Hero', 'Hero', 'root', 'Prop'])
  assert.deepEqual(json.nodes![0].children, [1, 4])
  assert.deepEqual(json.nodes![1].children, [2, 3])
  assert.deepEqual(json.skins![0], { joints: [3], skeleton: 3 })
  assert.deepEqual(json.meshes!.map((m) => m.name), ['Hero', 'Prop'])
  assert.equal(json.nodes![4].mesh, 1)
  const hero = json.meshes![0]
  assert.deepEqual(hero.primitives.map((p) => p.extras!.part), ['Head', 'Brows'])
  assert.deepEqual(hero.extras!.targetNames, ['smile', 'blink', 'frown'])
  assert.deepEqual(hero.weights, [0, 0.25, 0])
  // Every primitive has every key; the ones it lacks don't move it.
  const [head, brows] = hero.primitives
  assert.deepEqual(head.targets!.slice(0, 2), [{ POSITION: 2, NORMAL: 3 }, { POSITION: 4, NORMAL: 5 }])
  assert.equal(json.accessors![head.targets![2].POSITION].count, 100)
  assert.deepEqual(brows.targets![2], { POSITION: 8, NORMAL: 9 })
  assert.equal(json.accessors![brows.targets![0].POSITION].count, 40)
  // One track drives the whole face.
  const a = json.animations![0]
  assert.deepEqual(a.channels.map((c) => [c.target.node, c.target.path]), [[2, 'weights'], [3, 'translation']])
  const values = Array.from(made[made.length - 1], (v) => Math.round(v * 100) / 100)
  assert.equal(a.samplers[0].output, json.accessors!.length - 1)
  assert.deepEqual(values, [0, 0.25, 0.1, 1, 0.5, 0.9])
})

test('a file without a skeleton is left alone', () => {
  const json: GltfJson = { nodes: [{ name: 'Prop', mesh: 0 }], meshes: [{ name: 'Prop', primitives: [{ attributes: { POSITION: 0 } }] }] }
  const before = structuredClone(json)
  combineSkinned({ json, nameOf: () => 'x', accessor: () => 0, weightsOf: () => undefined })
  assert.deepEqual(json, before)
})
