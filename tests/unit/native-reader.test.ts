import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AnswerReader } from '../../src/main/native-reader'

const frame = (header: string, payload: Uint8Array): Buffer => {
  const head = Buffer.from(header), lens = Buffer.alloc(8)
  lens.writeUInt32LE(head.length, 0)
  lens.writeUInt32LE(payload.length, 4)
  return Buffer.concat([lens, head, payload])
}

test('answers come out whole however the pipe cuts them', () => {
  const big = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) & 255)
  const all = Buffer.concat([frame('{"id":1}', big), frame('{"id":2}', new Uint8Array(0)), frame('{"id":3,"n":"é"}', big.subarray(7, 90)), frame('oops', new Uint8Array(3)), frame('{"id":5}', new Uint8Array([9]))])
  for (const size of [1, 3, 7, 8, 64, 1000, 5015, all.length]) {
    const got: [Record<string, unknown>, Uint8Array][] = []
    const reader = new AnswerReader((h, p) => got.push([h, p]))
    for (let i = 0; i < all.length; i += size) reader.push(all.subarray(i, i + size))
    assert.deepEqual(got.map(([h]) => h['id']), [1, 2, 3, undefined, 5], `pieces of ${size}`)
    assert.deepEqual(got[0][1], big)
    assert.equal(got[1][1].length, 0)
    assert.equal(got[2][0]['n'], 'é')
    assert.deepEqual(got[2][1], big.slice(7, 90))
    assert.equal(got[3][0]['ok'], false)
    assert.deepEqual([...got[4][1]], [9])
  }
})

test('a large picture is read in little time', () => {
  const picture = frame('{"id":1}', new Uint8Array(64 << 20)), from = performance.now()
  let size = 0
  const reader = new AnswerReader((_, p) => (size = p.length))
  for (let i = 0; i < picture.length; i += 65536) reader.push(picture.subarray(i, i + 65536))
  assert.equal(size, 64 << 20)
  // Joining piece by piece took several seconds.
  assert.ok(performance.now() - from < 500)
})
