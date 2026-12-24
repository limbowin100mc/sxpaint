import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PartSizer, StripSizer } from '../../src/renderer/src/three/slices'

/** Draws one picture with rows that cost `cost(row)` ms, `room` ms a slice. Returns the longest slice. */
function trace(s: StripSizer, room: number, cost: (row: number) => number): { longest: number; slices: number; rows: number } {
  let longest = 0, slices = 0, at = 0
  while (at < s.units) {
    let used = 0, guessed = 0
    const learned: [number, number, number][] = []
    for (;;) {
      const { count, guess } = s.fit(at, room - guessed, !learned.length)
      if (!count) break
      let ms = 0
      for (let i = at; i < at + count; i++) ms += cost(i)
      learned.push([at, count, ms])
      used += ms
      guessed += guess
      at += count
    }
    assert.ok(learned.length, 'every slice draws something')
    for (const l of learned) s.learn(...l)
    longest = Math.max(longest, used)
    slices++
  }
  return { longest, slices, rows: at }
}

test('strips start small and settle at the length of a slice', () => {
  const s = new StripSizer(1024, 16)
  const cost = (): number => 0.055
  const first = trace(s, 10, cost)
  assert.ok(first.longest <= 10.01, `first picture: ${first.longest}`)
  const second = trace(s, 10, cost)
  assert.ok(second.longest <= 10.01 && second.slices <= 7, `${second.longest} ms, ${second.slices} slices`)
})

test('a dear part of the picture does not make a long slice twice', () => {
  // Glass in the middle: twenty times the cost of the rest.
  const cost = (row: number): number => (row > 400 && row < 600 ? 0.4 : 0.02)
  const s = new StripSizer(1024, 16)
  trace(s, 10, cost)
  for (let i = 0; i < 4; i++) {
    const t = trace(s, 10, cost)
    // Where the cost changes inside a run its rows share the time, so a slice can run over a little.
    assert.ok(t.longest <= 12, `picture ${i + 2}: ${t.longest}`)
    assert.equal(t.rows, 1024)
  }
})

test('a unit longer than a slice is drawn alone', () => {
  const s = new StripSizer(8, 1)
  trace(s, 5, () => 30)
  assert.equal(trace(s, 5, () => 30).slices, 8)
  assert.equal(s.dearest, 30)
})

test('runs stop at the end of a row of tiles', () => {
  const s = new StripSizer(640, 1)
  s.learn(0, 1, 0.1)
  s.learn(1, 60, 6)
  assert.equal(s.fit(8, 100, true, 8).count, 8)
})

test('a scene is cut finer only while that makes its draws shorter', () => {
  const pixels = new PartSizer(1)
  for (let i = 0; i < 40; i++) pixels.learn(40 / pixels.parts, 10)
  assert.equal(pixels.parts, 4)
  // All geometry: every strip takes as long as the whole.
  const geometry = new PartSizer(1)
  for (let i = 0; i < 80; i++) geometry.learn(30, 10)
  assert.ok(geometry.parts <= 2, `${geometry.parts}`)
  // Light: the strips it carefully starts with are merged again.
  const light = new PartSizer(4)
  for (let i = 0; i < 12; i++) light.learn(0.5, 10)
  assert.equal(light.parts, 1)
})
