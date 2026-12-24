import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeMp4, writeWebm, type AudioTrack, type Chunk, type VideoTrack } from '../../src/renderer/src/motion/container'
// @ts-expect-error plain JavaScript, shared with the app tests
import { readMp4, readWebm } from '../e2e/video-file.mjs'

const frames = (n: number, fps: number, size = 40): Chunk[] =>
  Array.from({ length: n }, (_, i) => ({ data: new Uint8Array(size + (i % 7) * 300).fill(i % 251), key: i % (fps * 2) === 0, at: i / fps, length: 1 / fps }))
const video = (n: number, fps: number, codec: VideoTrack['codec']): VideoTrack => ({
  codec, width: 320, height: 180, fps, chunks: frames(n, fps), description: Uint8Array.of(1, 100, 0, 51, 255, 225, 0, 0, 0), colour: { primaries: 1, transfer: 1, matrix: 1, full: false }
})
const OPUS = Uint8Array.of(...Buffer.from('OpusHead'), 1, 2, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0)
const sound = (seconds: number, codec: AudioTrack['codec']): AudioTrack => {
  const length = codec === 'opus' ? 0.02 : 1024 / 48000, n = Math.ceil(seconds / length) + 2
  return {
    codec, rate: 48000, channels: 2, description: codec === 'opus' ? OPUS : Uint8Array.of(0x11, 0x90), skip: codec === 'opus' ? 312 : 1024, samples: seconds * 48000,
    chunks: Array.from({ length: n }, (_, i) => ({ data: new Uint8Array(200).fill(i % 250), key: true, at: i * length, length }))
  }
}

for (const fps of [12, 24, 25, 30, 50, 60]) {
  test(`webm: every frame has its own time at ${fps} fps, never later than asked for`, () => {
    const n = fps * 70, w = readWebm(Buffer.from(writeWebm(video(n, fps, 'vp9'), sound(70, 'opus'))))
    const v = w.blocks.filter((b: { track: number }) => b.track === 1), a = w.blocks.filter((b: { track: number }) => b.track === 2)
    assert.equal(v.length, n)
    v.forEach((b: { time: number; key: boolean; data: Buffer }, i: number) => {
      assert.ok(b.time <= i / fps + 1e-9 && b.time > i / fps - 0.001001, `frame ${i} at ${b.time}`)
      assert.equal(b.key, i % (fps * 2) === 0)
      assert.equal(b.data[0], i % 251)
    })
    assert.equal(a.length, 3502)
    assert.ok(Math.abs(w.duration - 70) < 1e-9)
    assert.equal(w.cues, 35)
    assert.deepEqual([w.tracks[1].codec, w.tracks[2].codec], ['V_VP9', 'A_OPUS'])
  })
  test(`mp4: every frame has its own time at ${fps} fps, exactly`, () => {
    const n = fps * 5 + 1, m = readMp4(Buffer.from(writeMp4(video(n, fps, 'avc'), sound(5, 'aac'))))
    assert.deepEqual(m.order, ['ftyp', 'moov', 'mdat'])
    const [v, a] = m.tracks
    assert.deepEqual([v.codec, a.codec, v.samples.length], ['avc1', 'mp4a', n])
    v.samples.forEach((s: { time: number; key: boolean; data: Buffer }, i: number) => {
      assert.ok(Math.abs(s.time - i / fps) < 1e-4, `frame ${i} at ${s.time}`)
      assert.equal(s.key, i % (fps * 2) === 0)
      assert.equal(s.data[0], i % 251)
      assert.equal(s.data.length, 40 + (i % 7) * 300)
    })
    a.samples.forEach((s: { data: Buffer }, i: number) => assert.equal(s.data[0], i % 250))
    assert.ok(Math.abs(a.skip - 1024 / 48000) < 1e-9, 'the encoder\'s lead-in is skipped')
  })
}

test('without sound; the wrong codec for a file is refused', () => {
  assert.equal(readWebm(Buffer.from(writeWebm(video(3, 30, 'vp8'), null))).blocks.length, 3)
  assert.equal(readMp4(Buffer.from(writeMp4(video(3, 30, 'avc'), null))).tracks.length, 1)
  assert.throws(() => writeMp4(video(3, 30, 'vp9'), null))
  assert.throws(() => writeWebm(video(3, 30, 'vp9'), sound(1, 'aac')))
})
