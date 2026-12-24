import { test } from 'node:test'
import assert from 'node:assert/strict'
import { beatGrid, beatTime, detectBeats, peaksOf } from '../../src/renderer/src/motion/beats'

const RATE = 22050
/** A drum loop: a kick on every beat, a hi-hat between, under a steady hum and noise. */
function loop(bpm: number, first: number, seconds: number, jitter = 0): { samples: Float32Array; hits: number[] } {
  const samples = new Float32Array(Math.round(seconds * RATE))
  let seed = 7
  const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1
  for (let i = 0; i < samples.length; i++) samples[i] = 0.05 * Math.sin((2 * Math.PI * 220 * i) / RATE) + 0.01 * rnd()
  const hits: number[] = []
  const kick = (t: number, gain: number, freq: number, len: number): void => {
    const s0 = Math.round(t * RATE)
    for (let k = 0; k < len * RATE && s0 + k < samples.length; k++) {
      const env = Math.exp(-k / (0.04 * RATE))
      samples[s0 + k] += gain * env * Math.sin((2 * Math.PI * freq * k) / RATE)
    }
  }
  for (let t = first, i = 0; t < seconds - 0.2; t += 60 / bpm, i++) {
    const at = t + (jitter ? Math.sin(i * 1.7) * jitter : 0)
    hits.push(at)
    kick(at, 0.8, 60, 0.2)
    const half = at + 30 / bpm
    for (let k = 0; k < 0.03 * RATE; k++) {
      const s = Math.round(half * RATE) + k
      if (s < samples.length) samples[s] += 0.15 * Math.exp(-k / (0.005 * RATE)) * rnd()
    }
  }
  return { samples, hits }
}

function within(found: number[], hits: number[], tol: number): number {
  let ok = 0
  for (const h of hits) if (found.some((b) => Math.abs(b - h) <= tol)) ok++
  return ok / hits.length
}

test('the beat of a drum loop is found: tempo and where each beat lands', () => {
  for (const [bpm, first] of [[120, 0.25], [96, 0.6], [140, 0.1]] as const) {
    const { samples, hits } = loop(bpm, first, 10)
    const r = detectBeats(samples, RATE)
    assert.ok(Math.abs(r.bpm - bpm) < 1, `${bpm} BPM found as ${r.bpm}`)
    assert.ok(within(r.beats, hits, 0.03) > 0.9, `${bpm} BPM: beats should land on the kicks (${r.beats.slice(0, 4)} vs ${hits.slice(0, 4).map((h) => h.toFixed(3))})`)
    assert.ok(r.confidence > 0.1, `confidence ${r.confidence}`)
  }
})

test('beats follow a loose live drummer, and a given tempo only finds the phase', () => {
  const { samples, hits } = loop(110, 0.4, 12, 0.012)
  const r = detectBeats(samples, RATE)
  assert.ok(within(r.beats, hits, 0.025) > 0.85, `beats should follow the hits: ${within(r.beats, hits, 0.025)} at ${r.bpm}: ${hits.map((h) => Math.round(1000 * (r.beats.reduce((a, b) => (Math.abs(b - h) < Math.abs(a - h) ? b : a), 1e9) - h))).join(' ')}`)
  const g = detectBeats(samples, RATE, { bpm: 110, strict: true })
  assert.equal(g.bpm, 110)
  const steps = g.beats.slice(1).map((b, i) => b - g.beats[i])
  assert.ok(steps.every((s) => Math.abs(s - 60 / 110) < 0.011), 'a strict grid is even')
})

test('beat times carry on past either end; grids and peaks', () => {
  const beats = [1, 1.5, 2, 2.5]
  assert.equal(beatTime(beats, 0), 1)
  assert.equal(beatTime(beats, 1.5), 1.75)
  assert.equal(beatTime(beats, 5), 3.5)
  assert.equal(beatTime(beats, -1), 0.5)
  assert.deepEqual(beatGrid(120, 0.25, 2), [0.25, 0.75, 1.25, 1.75])
  const p = peaksOf(new Float32Array([0, 0.5, -1, 0.25]), 4, 2)
  assert.deepEqual(p, [0.5, 1])
})
