// Geometry nodes in use: the ready-made graphs, changing graphs step by step,
// and keyframes on their inputs.
import test from 'node:test'
import assert from 'node:assert/strict'
import Module from 'manifold-3d'
import { Matrix4 } from 'three'
import { setFromTriangles } from '../../src/renderer/src/three/geo/given'
import { countSet, edgesOf, faceNormalsOf, realize, type GeoMesh } from '../../src/renderer/src/three/geo/data'
import { cleanGeoGraph, type GeoGraph } from '../../src/renderer/src/three/geo/graph'
import { Cache, evaluate, type Env, type GivenObject } from '../../src/renderer/src/three/geo/eval'
import { bevelMesh, boxMesh, cutToSize, discMesh, faceAreas, insetOffsets, liftFaces, simplifierReady, triangulated, tubeMesh, uvSphere } from '../../src/renderer/src/three/geo/mesh'
import { curveOf } from '../../src/renderer/src/three/geo/curve'
import { editGraph, graphOut } from '../../src/renderer/src/three/geo/edit'
import { LIBRARY, readyGraph } from '../../src/renderer/src/three/geo/library'
import { addGraph, getGraph, loadGraphs, saveGraphs } from '../../src/renderer/src/three/geo/store'
import { animatedInputs, asNumbers, withNumbers } from '../../src/renderer/src/three/geo/refs'
import { graphKey, parseChannel, renameTargets, sampleScene } from '../../src/renderer/src/motion/model'
import type { ModifierData } from '../../src/renderer/src/three/types'
import '../../src/renderer/src/three/geo/nodes'

const lib = await Module()
lib.setup()
await simplifierReady
const cube = { mesh: boxMesh(200, 200, 200) }
const other: GivenObject = { id: 'o', name: 'O', key: 'o', set: { mesh: boxMesh(20, 20, 20) }, curves: curveOf([0, 0, 0, 0, 10, 0]), matrix: new Matrix4(), size: [20, 20, 20] }
const env: Env = { time: 0, fps: 30, self: cube, selfKey: 'cube', object: () => other, members: () => [other], solids: lib, font: () => null }
const run = (g: GeoGraph, given: Record<string, unknown> = {}, over: Partial<Env> = {}, cache = new Cache()): ReturnType<typeof evaluate> => evaluate(g, given, { ...env, ...over }, cache)
const area = (m: GeoMesh): number => faceAreas(m).reduce((a, b) => a + b, 0)
const near = (a: number, b: number, off: number, what = ''): void => assert.ok(Math.abs(a - b) <= off, `${what} ${a} should be ${b}`)

test('every ready-made graph makes something, with nothing wrong, the same each time', () => {
  for (const { id } of LIBRARY) {
    const a = run(readyGraph(id), id === 'scatter-object' ? { Object: 'o' } : {})
    assert.deepEqual([...a.issues, ...Object.values(a.reports).flatMap((r) => [...(r.error ? [r.error] : []), ...(r.warnings ?? [])])], [], id)
    const c = countSet(realize(a.set)), again = countSet(realize(run(readyGraph(id), id === 'scatter-object' ? { Object: 'o' } : {}).set))
    assert.ok((c.faces ?? 0) > 20, `${id} made ${JSON.stringify(c)}`)
    assert.deepEqual(c, again, id)
  }
})

test('one graph fits things of any size and shape', () => {
  const g = readyGraph('panels')
  for (const mesh of [boxMesh(180, 260, 150), uvSphere(115, 48, 24), tubeMesh(70, 70, 330, 64, 1, 'fan').mesh]) {
    const a = run(g, {}, { self: { mesh }, selfKey: `s${mesh.pos.length}` }), m = a.set.mesh!
    assert.ok(m.counts.length > mesh.counts.length, 'panels were cut')
    // Nothing sticks out further than the panels are deep.
    const far = (pos: Float32Array): number => { let r = 0; for (let i = 0; i < pos.length; i += 3) r = Math.max(r, Math.abs(pos[i + 1])); return r }
    assert.ok(far(m.pos) < far(mesh.pos) + 9, `${far(m.pos)} against ${far(mesh.pos)}`)
  }
})

test('cut by size: even pieces, the same surface, joined up at the edges', () => {
  for (const [m, size] of [[boxMesh(100, 60, 20), 10], [tubeMesh(50, 50, 200, 32, 1, 'ngon').mesh, 15], [discMesh(50, 24, true), 12]] as [GeoMesh, number][]) {
    const c = cutToSize(m, size), rims = (x: GeoMesh): number => edgesOf(x).f1.reduce((n, f) => n + +(f < 0), 0)
    near(area(c), area(m), area(m) * 1e-3, 'area')
    assert.ok(c.counts.length > m.counts.length)
    if (!rims(m)) assert.equal(rims(c), 0, 'still closed')
  }
  assert.equal(cutToSize(boxMesh(100, 60, 20), 10).counts.length, 2 * (10 * 6 + 6 * 2 + 10 * 2))
})

test('the ends of a cylinder are one face each, a flat sheet keeps its triangles', () => {
  const t = triangulated(tubeMesh(50, 50, 100, 24, 1, 'fan').mesh), m = setFromTriangles({ pos: t.pos, tri: t.verts } as never, 30).mesh!
  assert.deepEqual([...new Set(m.counts)].sort((a, b) => a - b), [4, 24])
  assert.equal(m.counts.length, 26)
  assert.equal(m.pos.length / 3, 48)
  near(area(m), area(t), 1e-2)
  const at = [...m.counts].indexOf(24), up = faceNormalsOf(m).slice(at * 3, at * 3 + 3)
  assert.ok(Math.abs(up[1]) > 1000 && edgesOf(m).f1.every((f) => f >= 0), 'closed, and still facing out')
  // Six triangles round a point inside a bigger flat sheet are no fan of their own.
  const pos: number[] = [], tri: number[] = []
  for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) pos.push(x * 10, y * 10, 0)
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) { const i = y * 5 + x; tri.push(i, i + 1, i + 6, i, i + 6, i + 5) }
  assert.ok([...setFromTriangles({ pos: Float32Array.from(pos), tri: Uint32Array.from(tri) } as never, 30).mesh!.counts].every((n) => n <= 4))
})

test('a rim wider than its patch narrows instead of folding over', () => {
  const m = uvSphere(100, 40, 20), sel = new Uint8Array(m.counts.length).map((_, f) => +(f < 40))
  const r = liftFaces(m, sel, 'region', insetOffsets(m, sel, 'region', () => 60, () => 0), { flat: true }).mesh
  assert.ok(area(r) <= area(m) * 1.02, `${area(r)} grew from ${area(m)}`)
})

test('a bevelled box stays closed and has the size it should', () => {
  const b = bevelMesh(boxMesh(100, 100, 100), null, 10, 4)
  assert.equal(edgesOf(b.mesh).f1.filter((f) => f < 0).length, 0)
  assert.equal(b.narrowed, false)
  near(b.mesh.pos.reduce((a, x) => Math.max(a, x), 0), 50, 1e-3)
  assert.ok(area(b.mesh) < 60000 && area(b.mesh) > 50000)
})

const plain = (): GeoGraph => cleanGeoGraph({
  name: 'Plain', inputs: [{ name: 'Geometry', kind: 'geometry' }, { name: 'Count', kind: 'int', default: 5, min: 0, max: 50 }, { name: 'Tint', kind: 'color', default: '#ff0000' }, { name: 'Size', kind: 'vector', default: [1, 2, 3] }],
  nodes: [{ id: 'in', type: 'group_input' }, { id: 'line', type: 'array', values: { offset: [120, 0, 0] } }, { id: 'out', type: 'group_output' }], links: ['in.Geometry > line.geometry', 'in.Count > line.count', 'line.geometry > out.Geometry']
})
const copies = (g: GeoGraph, given = {}): number => countSet(run(g, given).set).copies ?? 0

test('small changes to a graph: all or none, groups and back again', () => {
  const g = plain()
  assert.equal(copies(g), 5)
  assert.equal(copies(editGraph(g, [{ op: 'set', node: 'line', values: { offset: [50, 0, 0] } }]), { Count: 9 }), 9)
  const inside = editGraph(g, [{ op: 'group', nodes: ['line'], name: 'Row' }])
  assert.equal(inside.groups!.length, 1)
  assert.equal(copies(inside, { Count: 7 }), 7)
  const at = inside.nodes.find((n) => n.type === 'group')!.id
  assert.equal(copies(editGraph(inside, [{ op: 'ungroup', node: at }]), { Count: 4 }), 4)
  // Reading out what was made gives the same graph.
  assert.equal(copies(cleanGeoGraph(graphOut(inside)), { Count: 3 }), 3)
  assert.equal(g.groups?.length ?? 0, 0, 'the old graph is as it was')
  assert.throws(() => editGraph(g, [{ op: 'remove', nodes: ['line'] }, { op: 'set', node: 'nobody', values: {} }]), /nobody/)
  // A setting that would do nothing is refused, with a word on why.
  assert.throws(() => editGraph(g, [{ op: 'add', id: 'cut', type: 'subdivide', values: { size: 4 } }]), /size/)
  assert.ok(editGraph(g, [{ op: 'add', id: 'cut', type: 'subdivide', values: { mode: 'size', size: 4 } }]))
})

test('graphs are kept once, and saved and read back as they were', () => {
  const g = plain(), id = addGraph(g)
  assert.equal(addGraph(structuredClone(g)), id, 'the same graph has one name')
  const file = JSON.parse(JSON.stringify(saveGraphs([id, 'geo-nothing'])))
  assert.deepEqual(Object.keys(file), [id])
  loadGraphs(file)
  assert.equal(copies(getGraph(id)!), 5)
  loadGraphs({ 'geo-bad': { nodes: 'nonsense' }, x: 4 })
  assert.equal(copies(getGraph(id)!), 5)
})

test('keyframes on inputs: numbers, whole numbers, colours and one part of a vector', () => {
  assert.deepEqual(asNumbers('color', '#ff0080').map((x) => Math.round(x * 255)), [255, 0, 128])
  assert.equal(withNumbers('color', '#ff0000', [undefined, 1, undefined]), '#ffff00')
  assert.deepEqual(withNumbers('vector', [1, 2, 3], [undefined, 9]), [1, 9, 3])
  assert.equal(withNumbers('int', 2, 6.7), 7)
  const m = { id: 'm1', kind: 'nodes', graph: addGraph(plain()), inputs: { Tint: '#00ff00' } } as unknown as ModifierData
  const count = graphKey('ball', 'm1', 'Count'), size = graphKey('ball', 'm1', 'Size', 1), ch = parseChannel(count)
  assert.equal(ch?.kind, 'geo')
  assert.equal(parseChannel('geo:ball'), null)
  const motion = { tracks: { [count]: [{ t: 0, v: 2, ease: 'linear' }, { t: 2, v: 12, ease: 'linear' }], [size]: [{ t: 0, v: 8, ease: 'linear' }] }, base: {}, loops: [] } as never
  const doc = { duration: 2, fps: 30 } as never, moved = sampleScene(motion, 1, doc)!.graphs!.m1
  assert.deepEqual(animatedInputs(m, moved), { Count: 7, Size: [1, 8, 3] })
  assert.equal(animatedInputs(m, undefined), undefined)
  // A copy of the object takes its keyframes along under its new name.
  const copy = structuredClone(motion) as { tracks: Record<string, unknown> }
  renameTargets(copy as never, new Map([['ball', 'ball2'], ['m1', 'm2']]))
  assert.deepEqual(Object.keys(copy.tracks), [graphKey('ball2', 'm2', 'Count'), graphKey('ball2', 'm2', 'Size', 1)])
})

test('names with colons, dots and spaces survive in a channel', () => {
  const ch = parseChannel(graphKey('a', 'b', 'Part 1: width / 2'))
  assert.ok(ch && ch.kind === 'geo' && ch.input === 'Part 1: width / 2')
})
