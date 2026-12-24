import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Vector3 } from 'three'
import { Sculptor, type BrushSettings, type SculptRay } from '../../src/renderer/src/three/sculpt'
import { voxelForFaces, voxelRemesh } from '../../src/renderer/src/three/remesh'
import { faceCount, polyEdges, polyVolume, quadSphere, vertexCount, type PolyMesh } from '../../src/renderer/src/three/poly'

const ball = (): PolyMesh => quadSphere(200, 200, 200, 16)
/** A ray from in front of the ball (z toward the viewer) through (x, y). */
const ray = (x: number, y: number, pressure = 1): SculptRay => ({ origin: new Vector3(x, y, 500), direction: new Vector3(0, 0, -1), pressure })
const zAt = (m: PolyMesh, x: number, y: number): number => {
  let best = -Infinity
  for (let i = 0; i < m.pos.length; i += 3) if (Math.hypot(m.pos[i] - x, m.pos[i + 1] - y) < 8) best = Math.max(best, m.pos[i + 2])
  return best
}
const closed = (m: PolyMesh): void => {
  const e = polyEdges(m)
  let open = 0
  for (let i = 0; i < e.count; i++) if (e.f1[i] < 0) open++
  assert.equal(open, 0, 'no open or doubled edges')
}
const brush = (b: Partial<BrushSettings>): BrushSettings => ({ brush: 'draw', radius: 40, strength: 0.6, ...b })

test('draw raises the surface under the stroke, keeps the faces, and invert digs in', () => {
  const m = ball()
  const before = zAt(m, 0, 0)
  const s = new Sculptor(m)
  assert.ok(s.strokeAlong(brush({}), [ray(-30, 0), ray(0, 0), ray(30, 0)]))
  const out = s.result()
  assert.equal(faceCount(out), faceCount(m), 'same faces')
  assert.ok(zAt(out, 0, 0) > before + 5, `raised: ${before} → ${zAt(out, 0, 0)}`)
  assert.ok(Math.abs(zAt(out, 0, 95) - zAt(m, 0, 95)) < 0.5, 'far away stays')
  const dug = new Sculptor(m)
  dug.strokeAlong(brush({ invert: true }), [ray(-30, 0), ray(30, 0)])
  assert.ok(zAt(dug.result(), 0, 0) < before - 5, 'dug in')
})

test('a stroke that misses does nothing; mask holds what it covers', () => {
  const m = ball()
  const s = new Sculptor(m)
  assert.equal(s.strokeAlong(brush({}), [ray(400, 400)]), false)
  // Mask builds up dab by dab.
  s.strokeAlong(brush({ brush: 'mask', strength: 1, radius: 60 }), [ray(-30, 0), ray(30, 0), ray(-30, 0), ray(30, 0)])
  s.strokeAlong(brush({}), [ray(-20, 0), ray(20, 0)])
  assert.ok(Math.abs(zAt(s.result(), 0, 0) - zAt(m, 0, 0)) < 1, 'masked centre stays')
})

test('inflate grows the volume, smooth evens out a bump, flatten flattens', () => {
  const m = ball()
  const v0 = polyVolume(m)
  const s = new Sculptor(m)
  s.strokeAlong(brush({ brush: 'inflate', radius: 80, strength: 1 }), [ray(-40, 0), ray(40, 0)])
  assert.ok(polyVolume(s.result()) > v0 * 1.01, 'bigger')
  const bump = new Sculptor(m)
  bump.strokeAlong(brush({ strength: 1, radius: 30 }), [ray(0, 0), ray(1, 0)])
  const peak = zAt(bump.result(), 0, 0)
  bump.strokeAlong(brush({ brush: 'smooth', radius: 50, strength: 1 }), [ray(-10, 0), ray(10, 0), ray(-10, 0), ray(10, 0)])
  assert.ok(zAt(bump.result(), 0, 0) < peak - 1, `smoothed: ${peak} → ${zAt(bump.result(), 0, 0)}`)
  const flat = new Sculptor(m)
  flat.strokeAlong(brush({ brush: 'flatten', radius: 60, strength: 1 }), [ray(-5, 0), ray(5, 0), ray(-5, 0), ray(5, 0)])
  assert.ok(zAt(flat.result(), 0, 0) < zAt(m, 0, 0) - 0.5, 'the dome top comes down')
})

test('grab drags vertices along with the pointer, mirrored with symmetry', () => {
  const m = ball()
  const s = new Sculptor(m)
  s.strokeAlong(brush({ brush: 'grab', radius: 50, strength: 1, symmetry: 'x' }), [ray(60, 0), ray(80, 0), ray(100, 0)])
  const out = s.result()
  // The vertex where the grab started went the whole way; its mirror went the other way.
  const nearest = (x: number): number => {
    let best = 0, bd = Infinity
    for (let i = 0; i < m.pos.length; i += 3) {
      const d = Math.hypot(m.pos[i] - x, m.pos[i + 1], m.pos[i + 2] - Math.sqrt(100 * 100 - x * x))
      if (d < bd) {
        bd = d
        best = i
      }
    }
    return best
  }
  const r = nearest(60), l = nearest(-60)
  assert.ok(out.pos[r] - m.pos[r] > 30, `pulled right: ${out.pos[r] - m.pos[r]}`)
  assert.ok(m.pos[l] - out.pos[l] > 30, `the left side follows: ${m.pos[l] - out.pos[l]}`)
  assert.ok(Math.abs(out.pos[r + 1] - m.pos[r + 1]) < 1, 'not up or down')
})

test('dynamic topology adds detail under the brush and keeps the surface closed', () => {
  const m = ball()
  const s = new Sculptor(m)
  s.strokeAlong(brush({ detail: 4, radius: 30 }), [ray(-40, 0), ray(0, 0), ray(40, 0)])
  const out = s.result()
  assert.ok(vertexCount(out) > vertexCount(m) * 1.2, `more vertices: ${vertexCount(m)} → ${vertexCount(out)}`)
  closed(out)
  assert.ok(polyVolume(out) > polyVolume(m), 'raised')
  // Coarser detail joins small triangles back up.
  const t = new Sculptor(out)
  t.strokeAlong(brush({ brush: 'smooth', detail: 20, radius: 60 }), [ray(-40, 0), ray(40, 0)])
  assert.ok(vertexCount(t.result()) < vertexCount(out), 'fewer after a coarse pass')
  closed(t.result())
})

test('voxel remesh and retopology give an even, closed, all-quad skin', () => {
  const m = ball()
  const r = voxelRemesh(m, 12)
  closed(r.mesh)
  assert.ok(Array.from(r.mesh.counts).every((c) => c === 4))
  const ratio = polyVolume(r.mesh) / polyVolume(m)
  assert.ok(Math.abs(ratio - 1) < 0.03, `volume kept: ${ratio}`)
  for (let i = 0; i < r.mesh.pos.length; i += 3) {
    const d = Math.hypot(r.mesh.pos[i], r.mesh.pos[i + 1], r.mesh.pos[i + 2])
    assert.ok(Math.abs(d - 100) < 2.5, `on the surface: ${d}`)
  }
  const t = voxelRemesh(m, voxelForFaces(m, 1500))
  assert.ok(faceCount(t.mesh) > 1000 && faceCount(t.mesh) < 2100, `about 1500 faces: ${faceCount(t.mesh)}`)
})
