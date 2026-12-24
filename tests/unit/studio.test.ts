import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Box3, DataUtils } from 'three'
import { cleanBoxes, isStudio, studioLight, studioPath, studioTexture, STUDIO_KINDS } from '../../src/renderer/src/three/studio-light'

test('a studio light is a text that makes its own surroundings', () => {
  for (const kind of STUDIO_KINDS) {
    const path = studioPath(studioLight(kind))
    assert.ok(isStudio(path) && !isStudio('C:/a.hdr'))
    const t = studioTexture(path), px = t.image.data as Uint16Array
    let most = 0
    for (let i = 0; i < px.length; i += 4) most = Math.max(most, DataUtils.fromHalfFloat(px[i]))
    assert.ok(most > 1 && Number.isFinite(most), `${kind}: ${most}`)
  }
  assert.throws(() => studioTexture('studio:{oops'), /can't be read/)
})

test('own soft boxes are filled in, kept in range and checked', () => {
  assert.deepEqual(cleanBoxes([{ az: 30 }]), [{ az: 30, el: 20, w: 40, h: 40, power: 4, fade: 0.6 }])
  assert.equal(cleanBoxes([{ el: 500, color: '#fff1e0' }])[0].el, 90)
  assert.throws(() => cleanBoxes([]), /1 to 32/)
  assert.throws(() => cleanBoxes([{ power: 'lots' }]), /power must be a number/)
  assert.throws(() => cleanBoxes([{ color: 'red' }]), /colour/)
})

test('seed 0 is the plain setup, others differ and repeat', () => {
  assert.deepEqual(studioLight('dark', 0), studioLight('dark'))
  assert.deepEqual(studioLight('dark', 7), studioLight('dark', 7))
  assert.notDeepEqual(studioLight('dark', 7), studioLight('dark', 8))
  assert.equal(studioLight('dark', 0, '#ff0000').boxes.filter((b) => b.color === '#ff0000').length, 1)
})

test('the dark studio has no light at the horizon behind the object for the floor to mirror', () => {
  const px = studioTexture(studioPath(studioLight('dark'))).image.data as Uint16Array
  // Columns by atan( z, x ): behind the object (z-) is a quarter of the way in. Rows from the bottom up.
  for (let x = 128; x < 384; x += 8) for (let y = 236; y < 262; y += 4) assert.ok(DataUtils.fromHalfFloat(px[(y * 1024 + x) * 4]) < 0.2, `${x}, ${y}`)
})

test('a soft box is brightest in its middle, dark outside, and faces where it says', () => {
  const t = studioTexture(studioPath({ sky: 0, ground: 0, boxes: [{ az: 90, el: 0, w: 40, h: 40, power: 4, fade: 0.8 }] })), px = t.image.data as Uint16Array
  // three.js looks an equirect picture up by atan( z, x ): x+ (right of the camera) is its middle column.
  const at = (x: number, y: number): number => DataUtils.fromHalfFloat(px[(y * 1024 + x) * 4])
  assert.ok(at(512, 256) > 3.9)
  assert.ok(at(512 + 40, 256) < 3 && at(512 + 40, 256) > 0)
  assert.equal(at(0, 256), 0)
})

test('the finish check reads colour, pictures and balance', async () => {
  const { accentOf, readPicture, standing } = await import('../../src/renderer/src/three/finish-rules')
  const part = (name: string, color: string, area: number) => ({ name, color, metal: false, look: name, area, size: 1, soft: true })
  assert.deepEqual(accentOf([part('body', '#202020', 95), part('ring', '#c01818', 5)]), { share: 0.05, names: ['ring'] })
  const flat = new Uint8ClampedArray(20 * 20 * 4).fill(120)
  flat.forEach((_, i) => { if (i % 4 === 3) flat[i] = 255 })
  const f = readPicture(flat, 20, 20)
  assert.equal(f.detail, 0)
  assert.equal(f.fill, 1)
  assert.ok(f.high - f.low < 0.01)
  const box = new Box3().setFromArray([-1, 0, -1, 1, 2, 1])
  assert.ok(standing(new Float32Array([-1, 0, -1, 1, 0, 1, 0, 2, 0]), box))
  // A ball touches at a point.
  assert.ok(!standing(new Float32Array([0, 0, 0, 1, 1, 0, 0, 2, 0]), box))
})
