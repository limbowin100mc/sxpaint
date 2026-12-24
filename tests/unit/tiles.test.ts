import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import createXAtlas from 'xatlas-wasm'
import { BufferAttribute, BufferGeometry, SphereGeometry, TorusKnotGeometry } from 'three'
import { layoutOverlap, unwrapArrays, type UnwrapOutput } from '../../src/renderer/src/three/uv-unwrap'
import { closestTiles, groupTiles, joinPictures, splitTiles, tilePicture, triangleTiles } from '../../src/renderer/src/three/tiles'

const module = createXAtlas({ wasmBinary: readFileSync(join(process.cwd(), 'node_modules', 'xatlas-wasm', 'dist', 'xatlas.wasm')) })

const arrays = (g: BufferGeometry) => ({
  positions: g.getAttribute('position').array as Float32Array,
  normals: g.getAttribute('normal').array as Float32Array,
  indices: Uint32Array.from(g.index!.array as ArrayLike<number>)
})

const asGeometry = (o: UnwrapOutput): BufferGeometry => {
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(o.positions, 3))
  g.setAttribute('uv', new BufferAttribute(o.uvs, 2))
  g.setIndex(new BufferAttribute(o.indices, 1))
  return g
}

/** Texels per unit of surface, over all of it. */
function density(o: UnwrapOutput, S: number): number {
  let uv = 0, area = 0
  const p = o.positions, u = o.uvs
  for (let t = 0; t < o.indices.length; t += 3) {
    const [a, b, c] = [o.indices[t], o.indices[t + 1], o.indices[t + 2]]
    uv += Math.abs((u[b * 2] - u[a * 2]) * (u[c * 2 + 1] - u[a * 2 + 1]) - (u[c * 2] - u[a * 2]) * (u[b * 2 + 1] - u[a * 2 + 1])) / 2
    const d = (i: number, j: number) => [p[j * 3] - p[i * 3], p[j * 3 + 1] - p[i * 3 + 1], p[j * 3 + 2] - p[i * 3 + 2]]
    const x = d(a, b), y = d(a, c)
    area += Math.hypot(x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]) / 2
  }
  return Math.sqrt((uv * S * S) / area)
}

for (const [name, make] of [['a sphere', () => new SphereGeometry(100, 64, 32)], ['a knot', () => new TorusKnotGeometry(60, 20, 160, 16)]] as const) {
  for (const tiles of [4, 9, 16]) {
    test(`${name} spreads over ${tiles} tiles with no overlap, and nothing crosses a border`, async () => {
      const xa = await module
      const S = 512, grid = Math.sqrt(tiles)
      const out = unwrapArrays(xa, arrays(make()), { resolution: S, tiles })
      assert.equal(out.tiles, tiles)
      assert.equal(out.used, tiles, `${out.used} of ${tiles} tiles have islands`)
      assert.ok(layoutOverlap(out.uvs, out.indices, 512, grid) < 0.01, `overlap ${layoutOverlap(out.uvs, out.indices, 512, grid)}`)
      // Every corner lies in its triangle's tile, clear of the rim.
      const which = triangleTiles(new BufferAttribute(out.uvs, 2), new BufferAttribute(out.indices, 1), grid)
      let nearest = 1
      for (let t = 0; t < which.length; t++) {
        for (let k = 0; k < 3; k++) {
          const v = out.indices[t * 3 + k]
          const u = out.uvs[v * 2] - (which[t] % grid), w = out.uvs[v * 2 + 1] - Math.floor(which[t] / grid)
          nearest = Math.min(nearest, u, w, 1 - u, 1 - w)
        }
      }
      assert.ok(nearest * S >= 1.5, `${(nearest * S).toFixed(2)} texels from a tile's rim`)
      // More tiles, more texels on the same surface: close to twice as fine over four.
      const one = density(unwrapArrays(xa, arrays(make()), { resolution: S }), S), many = density(out, S)
      assert.ok(many / one > grid * 0.8, `${(many / one).toFixed(2)} times as fine over ${tiles}`)
    })
  }
}

test('a layout of one tile is what it always was', async () => {
  const xa = await module
  const hash = (a: Float32Array | Uint32Array) => createHash('sha1').update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)).digest('hex').slice(0, 12)
  const out = unwrapArrays(xa, arrays(new SphereGeometry(100, 32, 16)), { resolution: 1024 })
  const same = unwrapArrays(xa, arrays(new SphereGeometry(100, 32, 16)), { resolution: 1024, tiles: 1 })
  assert.equal(hash(out.uvs), hash(same.uvs))
  assert.equal(out.tiles, 1)
  // The triangles are from the code before tiles; the places changed once, on 2026-12-23, when islands began to keep their proportions.
  assert.deepEqual([hash(out.uvs), hash(out.indices)], ['fd43d4dedc41', 'f77423553bab'])
})

test('drawing by tiles keeps every triangle in its place, and splitting gives each tile its own square', async () => {
  const xa = await module
  const out = unwrapArrays(xa, arrays(new SphereGeometry(100, 32, 16)), { resolution: 512, tiles: 4 })
  const g = asGeometry(out)
  groupTiles(g, 2)
  assert.deepEqual([...(g.index!.array as Uint32Array)], [...out.indices], 'the triangles keep their order')
  assert.equal(g.groups.reduce((n, x) => n + x.count, 0), out.indices.length)
  assert.deepEqual([...new Set(g.groups.map((x) => x.materialIndex))].sort(), [0, 1, 2, 3])
  const parts = splitTiles(g, 2)
  assert.equal(parts.reduce((n, p) => n + p.geometry.index!.count, 0), out.indices.length)
  for (const p of parts) {
    for (const v of p.geometry.getAttribute('uv').array) assert.ok(v >= 0 && v <= 1)
    const pos = p.geometry.getAttribute('position')
    p.from.forEach((v, i) => assert.equal(pos.getX(i), out.positions[v * 3]))
  }
})

test('a layer names one picture, or one for each tile', () => {
  assert.equal(joinPictures(['p1']), 'p1')
  assert.equal(joinPictures([undefined, 'p2', undefined, 'p4']), ',p2,,p4')
  assert.equal(joinPictures([undefined, undefined]), undefined)
  assert.equal(tilePicture(',p2,,p4', 1), 'p2')
  assert.equal(tilePicture(',p2,,p4', 2), undefined)
  assert.equal(tilePicture('p1', 0), 'p1')
  assert.equal(tilePicture('p1', 1), undefined)
  assert.deepEqual([0, 1, 2, 3, 5, 8, 12, 13, 99].map(closestTiles), [1, 1, 1, 4, 4, 9, 9, 16, 16])
})
