import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoxGeometry, Matrix4, PlaneGeometry, SphereGeometry } from 'three'
import { voxelize } from '../../src/renderer/src/three/smoke-voxel'
import { atlasLayout } from '../../src/renderer/src/three/smoke-sim'

test('smoke grid: fills a closed model inside and out', () => {
  const n: [number, number, number] = [20, 20, 20]
  const out = new Uint8Array(20 * 20 * 20)
  // A 10-cell cube in the middle of the grid.
  const toGrid = new Matrix4().makeTranslation(10, 10, 10).multiply(new Matrix4().makeScale(10, 10, 10))
  const count = voxelize(new BoxGeometry(1, 1, 1), toGrid, n, out)
  assert.ok(count >= 1000)
  assert.ok(count <= 12 * 12 * 12)
  assert.equal(out[(10 * 20 + 10) * 20 + 10], 1)
  assert.equal(out[(2 * 20 + 2) * 20 + 2], 0)
})

test('smoke grid: marks a sphere close to its volume', () => {
  const n: [number, number, number] = [32, 32, 32]
  const out = new Uint8Array(32 ** 3)
  const toGrid = new Matrix4().makeTranslation(16, 16, 16)
  const count = voxelize(new SphereGeometry(10, 48, 32), toGrid, n, out)
  const volume = (4 / 3) * Math.PI * 1000
  assert.ok(count > volume * 0.9)
  assert.ok(count < volume * 1.35)
})

test('smoke grid: marks an open sheet only where it lies, level at one height', () => {
  const n: [number, number, number] = [16, 16, 16]
  const out = new Uint8Array(16 ** 3)
  // A flat 8 x 8 sheet lying level at y = 8.
  const toGrid = new Matrix4().makeTranslation(8, 8.3, 8).multiply(new Matrix4().makeRotationX(-Math.PI / 2)).multiply(new Matrix4().makeScale(8, 8, 1))
  const count = voxelize(new PlaneGeometry(1, 1), toGrid, n, out)
  assert.ok(count >= 64)
  assert.ok(count <= 100)
  for (let i = 0; i < out.length; i++) if (out[i]) assert.equal(Math.floor(i / 16) % 16, 8)
})

test('smoke grid: tiles every slice into the atlas', () => {
  for (const n of [[34, 80, 34], [8, 8, 8], [120, 192, 120], [60, 20, 90]] as [number, number, number][]) {
    const { tx, ty, w, h } = atlasLayout(n)
    assert.ok(tx * ty >= n[2])
    assert.equal(w, n[0] * tx)
    assert.equal(h, n[1] * ty)
    assert.ok(Math.max(w, h) <= 8192)
  }
})
