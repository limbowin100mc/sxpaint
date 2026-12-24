import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deriveLimits, strainOf, type Hardware } from '../../src/shared/power'

// The computer this was written on: an 8 GB card with 3.3 GB in use by other programs.
const PC: Hardware = {
  gpu: 'NVIDIA GeForce RTX 5060', videoTotalMB: 8151, videoFreeMB: 4851, videoOthersMB: 3300, cpu: 'AMD Ryzen 7 5700X', threads: 16, memoryMB: 32691, freeMemoryMB: 17000
}

test('each mode asks for more than the one before it', () => {
  const [g, b, f] = (['gentle', 'balanced', 'full'] as const).map((m) => deriveLimits(m, PC))
  assert.ok(g.gpuSliceMs < b.gpuSliceMs && b.gpuSliceMs < f.gpuSliceMs)
  assert.ok(g.gpuRest > b.gpuRest && b.gpuRest > f.gpuRest && f.gpuRest === 0)
  assert.ok(g.cpuThreads < b.cpuThreads && b.cpuThreads < f.cpuThreads)
  assert.ok(g.videoMB < b.videoMB && b.videoMB < f.videoMB)
  assert.equal(b.cpuThreads, 8)
  assert.equal(f.cpuThreads, 15)
})

test('the desktop and other programs keep their video memory', () => {
  for (const [mode, headroom] of [['gentle', 2048], ['balanced', 1536], ['full', 768]] as const) {
    const l = deriveLimits(mode, PC)
    assert.ok(l.videoMB + 3300 + headroom <= 8151, `${mode} leaves ${8151 - 3300 - l.videoMB} MB`)
  }
  // A game holds most of the card: little is left, but something to work with.
  assert.equal(deriveLimits('balanced', { ...PC, videoOthersMB: 7000 }).videoMB, 256)
})

test('a computer that does not say what it has gets careful limits', () => {
  const l = deriveLimits('balanced', { ...PC, gpu: null, videoTotalMB: null, videoFreeMB: null, videoOthersMB: null, threads: 2 })
  assert.ok(l.videoMB >= 256 && l.videoMB <= 1024)
  assert.ok(l.maxTexture <= 4096)
  assert.equal(l.cpuThreads, 1)
})

test('limits go down while memory is short', () => {
  const [fine, low, out] = ([0, 1, 2] as const).map((s) => deriveLimits('balanced', PC, s))
  assert.ok(low.videoMB < fine.videoMB && out.videoMB < low.videoMB)
  assert.ok(low.maxTriangles < fine.maxTriangles)
  assert.equal(strainOf(32691, 17000, 4851), 0)
  assert.equal(strainOf(32691, 1500, null), 1)
  assert.equal(strainOf(32691, 500, null), 2)
  assert.equal(strainOf(32691, 17000, 100), 2)
})
