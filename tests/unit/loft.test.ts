import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loftMesh, loftSkin, mapSurface, splineRows } from '../../src/renderer/src/three/loft'
import { boxCage, catmullClark, creaseMap, faceCount, polyBounds, polyEdges, polyVolume, renderArrays, vertexCount, type PolyMesh } from '../../src/renderer/src/three/poly'
import { runEdits } from '../../src/renderer/src/three/edit-ops'
import { addMesh, getMesh, loadMeshes, saveMeshes } from '../../src/renderer/src/three/mesh-store'
import type { LoftData } from '../../src/renderer/src/three/types'

const near = (a: number, b: number, tol: number, what: string): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)
const at = (row: Float64Array, y: number[]): number => row.reduce((s, w, i) => s + w * y[i], 0)
const open = (m: PolyMesh): number => {
  const e = polyEdges(m)
  let n = 0
  for (let i = 0; i < e.count; i++) if (e.f1[i] < 0) n++
  return n
}
/** Points on a circle arc, as a curve. */
const arc = (r: number, z: number, from: number, to: number, n: number): LoftData['curves'][number] => ({
  points: Array.from({ length: n }, (_, i) => {
    const a = ((from + ((to - from) * i) / (n - 1)) * Math.PI) / 180
    return { x: r * Math.cos(a), y: -r * Math.sin(a), z }
  })
})

test('the spline goes through its points and carries a cubic exactly', () => {
  const k = [0, 1, 2.5, 4, 7]
  const f = (x: number): number => 2 - x + 0.5 * x * x - 0.1 * x ** 3
  const y = k.map(f)
  const xs = [0, 0.3, 1, 1.7, 3, 5.5, 7]
  splineRows(k, false, k.map(() => ({})), xs).forEach((r, i) => near(at(r, y), f(xs[i]), 1e-9, `at ${xs[i]}`))
})

test('a ring closes on itself without a kink', () => {
  const n = 8, k = Array.from({ length: n + 1 }, (_, i) => i)
  const y = Array.from({ length: n }, (_, i) => Math.sin((i / n) * 2 * Math.PI))
  const h = 1e-3
  const [a, b, c, d] = splineRows(k, true, y.map(() => ({})), [n - h, n - 1e-9, 0, h]).map((r) => at(r, y))
  near(b, c, 1e-6, 'value')
  near((b - a) / h, (d - c) / h, 1e-2, 'slope')
})

test('a sharp point bends, and rounding it brings back an even slope and bend', () => {
  const k = [0, 10, 20], y = [0, 10, 0]
  const slope = (at0: { sharp?: boolean; round?: number }, x: number): number => {
    const h = 1e-3
    const [a, b] = splineRows(k, false, [{}, at0, {}], [x - h, x + h]).map((r) => at(r, y))
    return (b - a) / (2 * h)
  }
  near(slope({ sharp: true }, 5), 1, 1e-6, 'straight up')
  near(slope({ sharp: true }, 15), -1, 1e-6, 'straight down')
  for (const x of [8, 12]) near(slope({ sharp: true, round: 2 }, x), x < 10 ? 1 : -1, 5e-3, `joins at ${x}`)
  near(slope({ sharp: true, round: 2 }, 10), 0, 1e-6, 'level on top')
})

test('arcs make a true cylinder, mirrored halves meet without a seam', () => {
  const half: LoftData = { curves: [0, 100, 220].map((z) => arc(100, z, 90, 0, 5)), mirror: 'x', detail: 6 }
  const { mesh } = loftSkin(half)
  let worst = 0
  for (let v = 0; v < vertexCount(mesh); v++) worst = Math.max(worst, Math.abs(Math.hypot(mesh.pos[v * 3], mesh.pos[v * 3 + 1]) - 100))
  assert.ok(worst < 0.08, `within 0.08 px of the cylinder: ${worst}`)
  const b = polyBounds(mesh)
  near(b.min.x, -100, 0.01, 'left')
  near(b.max.x, 100, 0.01, 'right')
  // Shaded normals across the seam point straight up.
  const r = renderArrays(mesh)
  let seen = 0
  for (let i = 0; i < r.positions.length; i += 3) if (Math.abs(r.positions[i]) < 1e-3 && r.positions[i + 1] > 99) {
    seen++
    near(r.normals[i + 1], 1, 1e-3, 'up at the seam')
  }
  assert.ok(seen > 3)
  // Its faces look out.
  let out = 0
  for (let i = 0; i < r.positions.length; i += 3) out += Math.sign(r.positions[i] * r.normals[i] + r.positions[i + 1] * r.normals[i + 1])
  assert.equal(out, r.positions.length / 3)
})

test('sharp points and sharp curves become creases, rounded ones do not', () => {
  const sec = (z: number, sharp: boolean, round?: number): LoftData['curves'][number] => ({ points: [{ x: 0, y: 0, z }, { x: 50, y: -60, z, sharp, round }, { x: 120, y: 0, z }] })
  const hard = loftSkin({ curves: [sec(0, true), sec(80, true), sec(160, true)], detail: 10 }).mesh
  const c = creaseMap(hard)
  assert.ok(c.size >= 16, `a line of creases: ${c.size}`)
  const nv = vertexCount(hard)
  for (const k of c.keys()) for (const v of [Math.floor(k / nv), k % nv]) near(hard.pos[v * 3], 50, 1e-3, 'on the line')
  assert.equal(creaseMap(loftSkin({ curves: [sec(0, true, 12), sec(160, true, 12)], detail: 10 }).mesh).size, 0)
  assert.equal(creaseMap(loftSkin({ curves: [sec(0, false), sec(160, false)], detail: 10 }).mesh).size, 0)
  const line = loftSkin({ curves: [sec(0, false), { ...sec(80, false), sharp: true }, sec(160, false)], detail: 10 }).mesh
  assert.ok(creaseMap(line).size > 5, 'a sharp curve')
})

test('a guide pulls the surface between the curves and leaves the curves alone', () => {
  const flat = (z: number): LoftData['curves'][number] => ({ points: [{ x: 0, y: 0, z }, { x: 100, y: 0, z }, { x: 200, y: 0, z }] })
  const guide = { points: [{ x: 100, y: 0, z: 0 }, { x: 100, y: -40, z: 100 }, { x: 100, y: 0, z: 200 }] }
  const m = loftSkin({ curves: [flat(0), flat(200)], guides: [guide], detail: 10 }).mesh
  let top = 0, ends = 0
  for (let v = 0; v < vertexCount(m); v++) {
    const y = m.pos[v * 3 + 1], z = m.pos[v * 3 + 2]
    if (Math.abs(z - 100) < 6) top = Math.max(top, y)
    if (z < 0.5 || z > 199.5) ends = Math.max(ends, Math.abs(y))
  }
  near(top, 40, 1, 'height at the guide')
  assert.ok(ends < 1e-3, `ends stay: ${ends}`)
  assert.throws(() => loftSkin({ curves: [flat(0), flat(200), flat(100)], guides: [guide] }), /one after another/)
})

test('curves with fewer points are matched up, corner to corner', () => {
  const m = loftSkin({
    curves: [
      { points: [{ x: 0, y: 0, z: 0 }, { x: 0, y: -100, z: 0, sharp: true }, { x: 100, y: -100, z: 0 }] },
      { points: [{ x: 0, y: 0, z: 100 }, { x: 0, y: -50, z: 100 }, { x: 0, y: -100, z: 100, sharp: true }, { x: 50, y: -100, z: 100 }, { x: 100, y: -100, z: 100 }] }
    ], detail: 10
  }).mesh
  for (let v = 0; v < vertexCount(m); v++) {
    const x = m.pos[v * 3], y = m.pos[v * 3 + 1]
    assert.ok(Math.abs(x) < 1e-3 || Math.abs(y - 100) < 1e-3, `stays an L: ${x}, ${y}`)
  }
})

test('thickness and caps close the shape', () => {
  const sheet: LoftData = { curves: [0, 100].map((z) => ({ points: [{ x: 0, y: 0, z }, { x: 100, y: 0, z }] })), thickness: 5 }
  const plate = loftMesh(sheet).mesh
  assert.equal(open(plate), 0)
  near(polyVolume(plate), 100 * 100 * 5, 1, 'volume')
  const tube = loftMesh({ curves: [0, 60, 120].map((z) => ({ points: arc(40, z, 0, 315, 8).points })), closed: true, caps: true, detail: 4 }).mesh
  assert.equal(open(tube), 0)
  near(polyVolume(tube) / (Math.PI * 1600 * 120), 1, 0.01, 'volume of the tube')
})

test('a scaled surface scales its curves', () => {
  const d: LoftData = { curves: [0, 100].map((z) => ({ points: [{ x: 0, y: 0, z }, { x: 100, y: 0, z }] })), mirror: 'x', mirrorAt: 0 }
  const m = mapSurface(d, { x: 2, y: 1, z: 0.5 }, { x: 10, y: 0, z: 0 })
  assert.deepEqual(m.curves[1].points[1], { x: 210, y: 0, z: 50 })
  assert.equal(m.mirrorAt, 10)
})

test('creased edges stay put under subdivision; lighter ones round off tighter', () => {
  const box = boxCage(2, 2, 2)
  const all = runEdits(box, [{ op: 'crease', angle: 30 }]).mesh
  assert.equal(creaseMap(all).size, 12)
  near(polyVolume(catmullClark(all, 3)), 8, 1e-3, 'a fully creased cube stays a cube')
  const v = [0, 0.5, 1].map((weight) => polyVolume(catmullClark(runEdits(box, [{ op: 'crease', angle: 30, weight }]).mesh, 3)))
  assert.ok(v[0] < v[1] && v[1] < v[2], `more crease, less rounding: ${v}`)
  // Only the top edges: the top keeps its outline, the bottom rounds.
  const lid = catmullClark(runEdits(box, [{ op: 'select', facing: 'up' }, { op: 'crease' }]).mesh, 3)
  const top = { x: 0, low: 0 }
  for (let i = 0; i < lid.pos.length; i += 3) {
    if (lid.pos[i + 1] > 0.999) top.x = Math.max(top.x, lid.pos[i])
    top.low = Math.min(top.low, lid.pos[i + 1])
  }
  // The rim is a loop, so it becomes a smooth curve, level with the flat top.
  assert.ok(top.x > 0.9 && top.x < 1, `rim at the top: ${top.x}`)
  assert.ok(top.low > -0.95, 'bottom rounds')
})

test('creases follow cuts, extrusions, mirrors and merges, and shade sharp at any angle', () => {
  const box = runEdits(boxCage(2, 2, 2), [{ op: 'select', facing: 'up' }, { op: 'crease' }]).mesh
  const live = (m: PolyMesh): number => {
    const e = polyEdges(m), c = creaseMap(m)
    let n = 0
    for (let i = 0; i < e.count; i++) if (c.has(Math.min(e.a[i], e.b[i]) * vertexCount(m) + Math.max(e.a[i], e.b[i]))) n++
    return n
  }
  assert.equal(live(box), 4)
  assert.equal(live(runEdits(box, [{ op: 'loop_cut', around: 'x' }]).mesh), 6, 'a cut edge is two creased ones')
  assert.equal(live(runEdits(box, [{ op: 'knife', axis: 'x', at: 0.25 }]).mesh), 6)
  assert.equal(live(runEdits(box, [{ op: 'symmetrize', axis: 'x' }]).mesh), 6)
  assert.equal(live(runEdits(box, [{ op: 'select', facing: 'up' }, { op: 'extrude', distance: 1 }]).mesh), 8, 'both rims')
  assert.equal(live(runEdits(box, [{ op: 'crease', angle: 10, weight: 0 }]).mesh), 0)
  // Smooth all over but for the crease: top corners split in two, the rest stay whole.
  assert.equal(renderArrays({ ...box, smooth: 180 }).positions.length / 3, 12)
  assert.throws(() => runEdits(boxCage(1, 1, 1), [{ op: 'crease' }]), /picked edges/)
})

test('creases and kept normals are saved with the mesh', () => {
  const m = runEdits(boxCage(1, 1, 1), [{ op: 'crease', angle: 30, weight: 0.5 }]).mesh
  m.nrm = new Float32Array(m.verts.length * 3).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0))
  const r = renderArrays(m)
  assert.equal(r.positions.length / 3, 8, 'kept normals decide the shading')
  const id = addMesh({ positions: r.positions, normals: r.normals, indices: r.indices, poly: m })
  const saved = JSON.parse(JSON.stringify(saveMeshes([id]))) as Record<string, object>
  loadMeshes({ copy: saved[id] })
  const back = getMesh('copy')!.poly!
  assert.deepEqual(back.crease, m.crease)
  assert.deepEqual(back.nrm, m.nrm)
  assert.equal(runEdits(m, [{ op: 'select', all: true }, { op: 'move', by: [0, 1, 0] }]).mesh.nrm, undefined, 'an edit drops them')
  assert.equal(faceCount(m), 6)
})
