import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runEdits, type EditOp } from '../../src/renderer/src/three/edit-ops'
import { boxCage, faceCount, polyBounds, polyEdges, polyVolume, vertexCount, type PolyMesh } from '../../src/renderer/src/three/poly'

const near = (a: number, b: number, what: string, tol = 1e-4): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)
const closed = (m: PolyMesh): void => {
  const e = polyEdges(m)
  for (let i = 0; i < e.count; i++) assert.ok(e.f1[i] >= 0, `edge ${e.a[i]}-${e.b[i]} is open`)
}
const run = (ops: EditOp[], m = boxCage(2, 2, 2)): PolyMesh => runEdits(m, ops).mesh

test('extruding the top face grows the cube by the face times the distance', () => {
  const m = run([{ op: 'select', facing: 'up' }, { op: 'extrude', distance: 1 }])
  assert.equal(faceCount(m), 10)
  assert.equal(vertexCount(m), 12)
  closed(m)
  near(polyVolume(m), 12, 'volume')
  near(polyBounds(m).max.y, 2, 'top')
})

test('extruding faces one by one makes a separate column on each', () => {
  const m = run([{ op: 'select', facing: 'up' }, { op: 'select', facing: 'front', extend: true }, { op: 'extrude', distance: 1, individual: true }])
  assert.equal(faceCount(m), 6 + 8)
  closed(m)
  near(polyVolume(m), 16, 'volume')
})

test('an inset keeps the volume and leaves a smaller face in the middle', () => {
  const r = runEdits(boxCage(2, 2, 2), [{ op: 'select', facing: 'up' }, { op: 'inset', thickness: 0.5 }])
  assert.equal(faceCount(r.mesh), 10)
  closed(r.mesh)
  near(polyVolume(r.mesh), 8, 'volume')
  const inner = [...r.sel.verts].map((v) => Math.abs(r.mesh.pos[v * 3]))
  for (const x of inner) near(x, 0.5, 'inner corner x')
  // Inset with depth sinks it.
  const sunk = run([{ op: 'select', facing: 'up' }, { op: 'inset', thickness: 0.5, depth: -0.5 }])
  near(polyVolume(sunk), 8 - 7 / 6, 'sunk volume: a frustum from the 2×2 rim to the 1×1 face')
})

test('a loop cut adds a ring of quads around the middle', () => {
  const r = runEdits(boxCage(2, 2, 2), [{ op: 'loop_cut', around: 'y' }])
  assert.equal(faceCount(r.mesh), 10)
  assert.equal(vertexCount(r.mesh), 12)
  assert.ok(Array.from(r.mesh.counts).every((c) => c === 4), 'all quads')
  closed(r.mesh)
  near(polyVolume(r.mesh), 8, 'volume')
  for (const v of r.sel.verts) near(r.mesh.pos[v * 3 + 1], 0, 'cut height')
  const three = run([{ op: 'loop_cut', around: 'x', cuts: 3 }])
  assert.equal(faceCount(three), 6 + 12)
  closed(three)
  const off = runEdits(boxCage(2, 2, 2), [{ op: 'loop_cut', around: 'y', at: 0.75 }])
  for (const v of off.sel.verts) near(off.mesh.pos[v * 3 + 1], 0.5, 'cut at 75%')
})

test('the knife cuts every face the plane crosses', () => {
  const m = run([{ op: 'knife', axis: 'x', at: 0.25 }])
  assert.equal(faceCount(m), 10)
  assert.equal(vertexCount(m), 12)
  closed(m)
  near(polyVolume(m), 8, 'volume')
})

test('bridging two inset faces bores a tunnel through the box', () => {
  const m = run([
    { op: 'select', facing: 'front' },
    { op: 'select', facing: 'back', extend: true },
    { op: 'inset', thickness: 0.5, individual: true },
    { op: 'bridge' }
  ])
  closed(m)
  near(polyVolume(m), 8 - 2, 'volume with a 1×1×2 tunnel')
})

test('merging the top corners makes a pyramid; deleting and filling closes the hole again', () => {
  const p = run([{ op: 'select', facing: 'up' }, { op: 'merge' }])
  assert.equal(vertexCount(p), 5)
  assert.equal(faceCount(p), 5)
  closed(p)
  near(polyVolume(p), 8 / 3, 'pyramid')
  const open = run([{ op: 'select', facing: 'up' }, { op: 'delete' }])
  assert.equal(faceCount(open), 5)
  const shut = run([{ op: 'select', all: true }, { op: 'fill' }], open)
  assert.equal(faceCount(shut), 6)
  closed(shut)
  near(polyVolume(shut), 8, 'filled')
  near(polyVolume(run([{ op: 'flip' }])), -8, 'flipped inside out')
})

test('moves follow the mirror, and symmetrize copies one side over the other', () => {
  const wide = run([{ op: 'select', region: { x: [0.9, 1] } }, { op: 'move', by: [1, 0, 0], symmetry: 'x' }])
  near(polyBounds(wide).min.x, -2, 'left follows')
  near(polyBounds(wide).max.x, 2, 'right moved')
  const lop = run([{ op: 'select', region: { x: [0.9, 1] } }, { op: 'move', by: [1, 0, 0] }])
  const sym = run([{ op: 'symmetrize', axis: 'x', keep: '+' }], lop)
  closed(sym)
  near(polyBounds(sym).min.x, -2, 'mirrored')
  near(polyVolume(sym), 16, 'volume')
  // Proportional: a vertex far from the selection stays.
  const soft = runEdits(boxCage(2, 2, 2, 4), [{ op: 'select', region: { y: [0.99, 1] } }, { op: 'move', by: [0, 1, 0], proportional: 1 }]).mesh
  near(polyBounds(soft).min.y, -1, 'bottom stays')
  near(polyBounds(soft).max.y, 2, 'top moves')
})

test('scale and rotate work about the selection, subdivide smooths, and mistakes say which step', () => {
  const s = run([{ op: 'select', facing: 'up' }, { op: 'scale', by: 0.5 }])
  near(polyVolume(s), (2 * (4 + 1 + 2)) / 3, 'frustum')
  const r = run([{ op: 'select', all: true }, { op: 'rotate', z: 45 }])
  near(polyBounds(r).max.x, Math.SQRT2, 'turned')
  assert.equal(faceCount(run([{ op: 'subdivide', levels: 2 }])), 96)
  assert.throws(() => runEdits(boxCage(2, 2, 2), [{ op: 'select', all: true }, { op: 'extrude' }, { op: 'bridge' }]), /Step 3 \(bridge\)/)
  assert.throws(() => runEdits(boxCage(2, 2, 2), [{ op: 'extrude' }]), /needs selected faces/)
})

test('loop selection follows a ring of quads, the edge loop runs straight on, and a loop cut can start at a face', () => {
  // A cube cut twice around y: 4 faces per side in the band, a ring of 4 around the middle.
  const cut = run([{ op: 'loop_cut', around: 'y', cuts: 3 }])
  assert.equal(faceCount(cut), 6 + 4 * 3)
  const facing = runEdits(cut, [{ op: 'select', facing: 'front' }])
  const front = [...facing.sel.faces]
  assert.equal(front.length, 4)
  // A front face in the band, and the point on its top edge: the loop crosses that edge, running up over the top.
  const starts = (() => { const s = [0]; for (const c of cut.counts) s.push(s[s.length - 1] + c); return s })()
  const centreY = (f: number): number => { let y = 0; for (let c = starts[f]; c < starts[f + 1]; c++) y += cut.pos[cut.verts[c] * 3 + 1]; return y / cut.counts[f] }
  const top = front.reduce((a, b) => (centreY(a) > centreY(b) ? a : b))
  const vertical = runEdits(cut, [{ op: 'select', loop: { face: top, point: [0, 2, 1] } }])
  // front band 4 faces, top, back band 4, bottom: 10 faces around x.
  assert.equal(vertical.sel.faces.size, 10)
  const around = runEdits(cut, [{ op: 'select', loop: { face: top, along: 'x' } }])
  assert.equal(around.sel.faces.size, 4, 'the ring around the middle band, crossing side edges')
  // The edge loop along a band face's edge at a cut height: 4 corners around the cube at that height.
  // (The cube's own rim stops there: its corners have three edges.)
  const band = [...front].sort((a, b) => centreY(b) - centreY(a))[1]
  const edges = runEdits(cut, [{ op: 'select', loop: { face: band, along: 'x', edges: true } }])
  const ys = new Set([...edges.sel.verts].map((v) => cut.pos[v * 3 + 1].toFixed(4)))
  assert.equal(ys.size, 1, 'one height')
  assert.equal(edges.sel.verts.size, 4)
  // Loop cut from that face across its side edge: a new ring of 4 around y... and one crossing the top: around x.
  const crossTop = run([{ op: 'loop_cut', face: top, point: [0, 2, 1] }], cut)
  assert.equal(faceCount(crossTop), faceCount(cut) + 10)
  closed(crossTop)
  near(polyVolume(crossTop), 8, 'volume')
})

test('bevel turns picked edges into flat or rounded strips and caps the corners', () => {
  // One edge: the top front edge of a 2×2×2 cube, cut back 0.2 on both faces.
  const one = run([{ op: 'select', region: { y: [1, 1], z: [1, 1] } }, { op: 'bevel', width: 0.2 }])
  assert.equal(faceCount(one), 7)
  closed(one)
  near(polyVolume(one), 8 - 0.02 * 2, 'a chamfer takes a 0.2 × 0.2 half-square prism off')
  const round = run([{ op: 'select', region: { y: [1, 1], z: [1, 1] } }, { op: 'bevel', width: 0.2, segments: 3 }])
  assert.equal(faceCount(round), 6 + 3, 'the flat sides take the ends of the curve')
  closed(round)
  const v = polyVolume(round)
  assert.ok(v > 8 - 0.04 && v < 8, `a rounded edge keeps more than the chamfer: ${v}`)
  // Every edge: strips and corner caps, still closed and facing out.
  const all = run([{ op: 'select', all: true }, { op: 'bevel', width: 0.2 }])
  assert.equal(faceCount(all), 6 + 12 + 8)
  closed(all)
  const va = polyVolume(all)
  // 12 prisms of 0.02 × 1.6 and 8 corners of 0.75·w³: 8 − 0.384 − 0.048.
  near(va, 7.568, `all edges chamfered`, 0.01)
  const soft = runEdits(boxCage(2, 2, 2), [{ op: 'select', all: true }, { op: 'bevel', width: 0.3, segments: 4 }])
  closed(soft.mesh)
  assert.ok(polyVolume(soft.mesh) > polyVolume(run([{ op: 'select', all: true }, { op: 'bevel', width: 0.3 }])), 'rounded keeps more than chamfered')
  assert.equal(soft.sel.faces.size, faceCount(soft.mesh) - 6, 'the new faces are picked')
  assert.throws(() => run([{ op: 'select', none: true }, { op: 'bevel' }]), /needs a selection/)
  assert.throws(() => run([{ op: 'select', verts: [0] }, { op: 'bevel' }]), /picked edges/)
})

test('a bevel too wide for a short edge narrows evenly instead of pinching', () => {
  // A 2 × 2 × 0.4 slab: its short edges are 0.4 long, so a 0.5 bevel can't fit.
  const r = runEdits(boxCage(2, 0.4, 2), [{ op: 'select', all: true }, { op: 'bevel', width: 0.5, segments: 2 }])
  closed(r.mesh)
  assert.match(r.notes.join(' '), /px wide so the cuts fit/)
  // Every strip has the same width: the top face shrinks evenly on all four sides.
  const b = polyBounds(r.mesh)
  near(b.max.x, 1, 'sides stay put')
  const fits = runEdits(boxCage(2, 2, 2), [{ op: 'select', all: true }, { op: 'bevel', width: 0.2 }])
  assert.doesNotMatch(fits.notes.join(' '), /so the cuts fit/)
})
