import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultDocMotion, emptyMotion, newKeyframe, sampleScene, setDriverHost, stripLength, type ActionData, type DocMotion } from '../../src/renderer/src/motion/model'
import { readDocMotion, readLayerMotion } from '../../src/renderer/src/motion/codec'

const near = (a: number | undefined, b: number, what: string, tol = 1e-6): void => assert.ok(a !== undefined && Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)

const wave: ActionData = {
  id: 'act1', name: 'Wave', kind: 'action', length: 1,
  channels: { 'upper_arm.L:rotation_z': [newKeyframe('a', 0, 0), newKeyframe('b', 0.5, -100), newKeyframe('c', 1, 0)] }
}
const pose: ActionData = { id: 'p1', name: 'Shrug', kind: 'pose', length: 0, channels: { 'head:rotation_z': [newKeyframe('d', 0, 20)] } }

function setup(): { doc: DocMotion; m: ReturnType<typeof emptyMotion> } {
  const doc: DocMotion = { ...defaultDocMotion(), duration: 10, actions: [wave, pose] }
  const m = emptyMotion()
  setDriverHost({ doc: () => doc, rest: () => undefined, bones: (_m, rig) => (rig === 'rig1' ? { 'upper_arm.l': 'b1', head: 'b2' } : null) })
  return { doc, m }
}

test('a strip plays its clip on the rig by bone name, repeating', () => {
  const { doc, m } = setup()
  m.strips = [{ id: 's1', action: 'act1', rig: 'rig1', start: 2, repeat: 3 }]
  assert.equal(stripLength(m.strips[0], wave), 3)
  assert.equal(sampleScene(m, 1.5, doc), null, 'nothing before the strip')
  near(sampleScene(m, 2.5, doc)!.objects.b1.rotation_z, -100, 'the middle of the first repeat')
  near(sampleScene(m, 3.5, doc)!.objects.b1.rotation_z, -100, 'the middle of the second repeat')
  near(sampleScene(m, 5, doc)!.objects.b1.rotation_z, 0, 'the very end')
  assert.equal(sampleScene(m, 5.5, doc), null, 'nothing after it')
})

test('speed, influence, fades and add mode mix as they should', () => {
  const { doc, m } = setup()
  m.strips = [{ id: 's1', action: 'act1', rig: 'rig1', start: 0, speed: 2, influence: 0.5 }]
  assert.equal(stripLength(m.strips[0], wave), 0.5)
  near(sampleScene(m, 0.25, doc)!.objects.b1.rotation_z, -50, 'twice as fast, half as strong')
  m.strips = [{ id: 's1', action: 'act1', rig: 'rig1', start: 0, blendIn: 1 }]
  near(sampleScene(m, 0.5, doc)!.objects.b1.rotation_z, -50, 'half faded in at its middle')
  // A pose holds, and add puts a clip on top of it.
  m.strips = [
    { id: 's2', action: 'p1', rig: 'rig1', start: 0, hold: 4 },
    { id: 's3', action: 'p1', rig: 'rig1', start: 1, hold: 1, mode: 'add', influence: 0.5 }
  ]
  near(sampleScene(m, 0.5, doc)!.objects.b2.rotation_z, 20, 'the pose')
  near(sampleScene(m, 1.5, doc)!.objects.b2.rotation_z, 30, 'the pose plus half of it again')
})

test('keyframes on the layer go on top of strips, and a missing rig plays nothing', () => {
  const { doc, m } = setup()
  m.strips = [{ id: 's1', action: 'act1', rig: 'rig1', start: 0 }]
  m.tracks['obj:b1:rotation_z'] = [newKeyframe('k', 0, 45)]
  near(sampleScene(m, 0.5, doc)!.objects.b1.rotation_z, 45, 'the keyframe wins')
  m.tracks = {}
  m.strips = [{ id: 's1', action: 'act1', rig: 'gone', start: 0 }]
  assert.equal(sampleScene(m, 0.5, doc), null)
})

test('actions, poses, strips and the soundtrack survive saving', () => {
  const { doc } = setup()
  doc.audio = { asset: 'snd1', name: 'beat.mp3', offset: 0.5, gain: 1, length: 12, beats: [1, 0.5, 1.5], bpm: 120 }
  const back = readDocMotion(JSON.parse(JSON.stringify(doc)))
  assert.equal(back.actions!.length, 2)
  assert.equal(back.actions![0].channels['upper_arm.L:rotation_z'].length, 3)
  assert.deepEqual(back.audio!.beats, [0.5, 1, 1.5])
  const layer = readLayerMotion({ tracks: {}, base: {}, effects: [], tile: false, strips: [{ id: 's', action: 'act1', rig: 'rig1', start: 1, repeat: 2, mode: 'add' }] }, true)
  assert.equal(layer!.strips![0].repeat, 2)
  assert.equal(layer!.strips![0].mode, 'add')
  assert.equal(readLayerMotion({ tracks: {}, base: {}, effects: [], tile: false, strips: [{ id: 's', action: 'a', rig: 'r', start: 0 }] }, false), null, 'no strips on 2D layers')
})
