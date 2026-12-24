// Geometry nodes: every node is run at least once on something whose answer
// can be worked out by hand. The last test fails if a node was left out.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Module from 'manifold-3d'
import { createRequire } from 'node:module'
import { Matrix4 } from 'three'
import { bounds, countSet, edgesOf, realize, type GeoMesh, type GeoSet, type NumKind } from '../../src/renderer/src/three/geo/data'
import { allShapes, cleanGeoGraph } from '../../src/renderer/src/three/geo/graph'
import { Cache, evaluate, type Env, type GeoAnswer, type GivenObject } from '../../src/renderer/src/three/geo/eval'
import { boxMesh, faceAreas, simplifierReady } from '../../src/renderer/src/three/geo/mesh'
import { curveOf, lengthsOf, lineOf } from '../../src/renderer/src/three/geo/curve'
import { lookOf } from '../../src/renderer/src/three/geo/looks'
import '../../src/renderer/src/three/geo/nodes'

const { parse } = createRequire(import.meta.url)('opentype.js') as { parse: (b: ArrayBuffer) => unknown }
const lib = await Module()
lib.setup()
await simplifierReady
const file = readFileSync('C:/Windows/Fonts/arial.ttf')
const font = parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer)

type N = Record<string, [string, Record<string, unknown>?]>
interface Opt { inputs?: unknown[]; given?: Record<string, unknown>; groups?: unknown[]; env?: Partial<Env>; cache?: Cache; issues?: boolean }
const tested = new Set<string>()
const other: GivenObject = { id: 'ball', name: 'Ball', key: 'k1', set: { mesh: boxMesh(20, 20, 20) }, curves: curveOf([0, 0, 0, 0, 10, 0]), matrix: new Matrix4().makeTranslation(100, 0, 0), size: [20, 20, 20] }
const env: Env = { time: 0, fps: 30, self: { mesh: boxMesh(100, 100, 100) }, selfKey: 'box', object: (id) => (id === 'ball' ? other : null), members: (id) => (id === 'pair' ? [other, { ...other, id: 'b2', set: { mesh: boxMesh(10, 10, 10) }, key: 'k2' }] : []), solids: lib, font: () => font as never }
const level = (nodes: N, links: string): { nodes: unknown[]; links: string[] } => ({ nodes: [{ id: 'in', type: 'group_input' }, { id: 'out', type: 'group_output' }, ...Object.entries(nodes).map(([id, [type, values]]) => ({ id, type, values }))], links: links.split(',').map((s) => s.trim()).filter(Boolean) })
const group = (id: string, inputs: unknown[], outputs: unknown[], nodes: N, links: string): unknown => ({ id, name: id, inputs, outputs, ...level(nodes, links) })
function ask(nodes: N, links: string, o: Opt = {}): GeoAnswer {
  const g = cleanGeoGraph({ name: 'test', inputs: o.inputs ?? [{ name: 'geometry', kind: 'geometry' }], outputs: [{ name: 'geometry', kind: 'geometry' }], ...level(nodes, links), groups: o.groups ?? [] })
  const a = evaluate(g, o.given ?? {}, { ...env, ...o.env }, o.cache ?? new Cache())
  if (!o.issues) assert.deepEqual(a.issues, [])
  for (const [, [type]] of Object.entries(nodes)) tested.add(type)
  for (const x of (o.groups ?? []) as { nodes: { type: string }[] }[]) for (const n of x.nodes) tested.add(n.type)
  return a
}
const go = (nodes: N, links: string, o?: Opt): GeoSet => ask(nodes, links, o).set
/** A number worked out by nodes, read off one lone point. */
function val(nodes: N, links: string, from: string, data: NumKind = 'float', o?: Opt): number[] {
  const s = go({ ...nodes, p_: ['points', { count: 1 }], s_: ['store', { name: 'v', data }] }, `${links}, p_ > s_.geometry, ${from} > s_.value, s_ > out.geometry`, o)
  return [...s.points!.attrs.get('v')!.data]
}
const close = (a: ArrayLike<number>, b: ArrayLike<number>, e = 1e-3): void => {
  assert.equal(a.length, b.length, `${Array.from(a)} should be ${Array.from(b)}`)
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= e, `${Array.from(a).slice(0, 24)} should be ${Array.from(b).slice(0, 24)}`)
}
const one = (a: number[], b: number, e?: number): void => close(a, [b], e)
const size = (s: GeoSet): number[] => { const b = bounds(s)!; return b.max.clone().sub(b.min).toArray() }
const at = (s: GeoSet): number[] => { const b = bounds(s)!; return b.max.clone().add(b.min).multiplyScalar(0.5).toArray() }
const area = (m: GeoMesh): number => faceAreas(m).reduce((a, b) => a + b, 0)
const closed = (m: GeoMesh): boolean => { const e = edgesOf(m); for (let i = 0; i < e.count; i++) if (e.f1[i] < 0) return false; return true }
function volume(m: GeoMesh): number {
  let v = 0, c = 0
  const p = (i: number): number[] => [...m.pos.subarray(i * 3, i * 3 + 3)]
  for (const n of m.counts) {
    for (let k = 1; k + 1 < n; k++) { const [a, b, d] = [p(m.verts[c]), p(m.verts[c + k]), p(m.verts[c + k + 1])]; v += (a[0] * (b[1] * d[2] - b[2] * d[1]) - a[1] * (b[0] * d[2] - b[2] * d[0]) + a[2] * (b[0] * d[1] - b[1] * d[0])) / 6 }
    c += n
  }
  return v
}
const attr = (s: GeoSet, k: 'mesh' | 'curves' | 'points' | 'instances', n: string): number[] => [...s[k]!.attrs.get(n)!.data]
const total = (s: GeoSet): number => lengthsOf(lineOf(s.curves!)).total.reduce((a, b) => a + b, 0)

test('shapes have the size, area and volume they should, closed and facing outward', () => {
  const box = go({ a: ['cube', { size: [10, 20, 30], cuts_x: 2 }] }, 'a > out.geometry').mesh!
  assert.ok(closed(box)); close([volume(box), area(box), box.pos.length / 3], [6000, 2200, 12], 0.5)
  for (const ends of ['ngon', 'fan']) {
    const c = go({ a: ['cylinder', { radius: 10, height: 20, sides: 200, ends }] }, 'a > out.geometry').mesh!
    assert.ok(closed(c)); close([volume(c)], [Math.PI * 2000], 5)
  }
  const cone = go({ a: ['cone', { bottom: 10, top: 0, height: 30, sides: 200 }] }, 'a > out.geometry').mesh!
  assert.ok(closed(cone)); close([volume(cone)], [Math.PI * 1000], 5)
  for (const [type, v, e] of [['sphere', { radius: 10, segments: 100, rings: 60 }, 15], ['ico_sphere', { radius: 10, detail: 5 }, 15]] as const) {
    const b = go({ a: [type, v] }, 'a > out.geometry').mesh!
    assert.ok(closed(b)); close([volume(b)], [(4 / 3) * Math.PI * 1000], e)
  }
  const t = go({ a: ['torus', { radius: 30, thickness: 5, segments: 200, sides: 60 }] }, 'a > out.geometry').mesh!
  assert.ok(closed(t)); close([volume(t)], [2 * Math.PI * Math.PI * 30 * 25], 40)
  const g = go({ a: ['grid', { width: 40, depth: 20, cuts_x: 4, cuts_z: 2 }] }, 'a > out.geometry').mesh!
  close([area(g), g.counts.length], [800, 8])
  close([area(go({ a: ['disc', { radius: 10, sides: 6, fill: 'fan' }] }, 'a > out.geometry').mesh!)], [(3 * Math.sqrt(3) / 2) * 100], 0.01)
  // Marks pick the parts of a cylinder.
  const caps = go({ a: ['cylinder', { sides: 8 }], d: ['delete', { domain: 'face' }] }, 'a > d.geometry, a.side > d.selection, d > out.geometry')
  assert.equal(caps.mesh!.counts.length, 2)
})

test('sums on numbers', () => {
  const m = (op: string, a: number, b = 0, c = 0): number[] => val({ m: ['math', { op, a, ...(b || c ? { b } : {}), ...(c ? { c } : {}) }] }, '', 'm.value')
  one(m('add', 2, 3), 5); one(m('divide', 1, 4), 0.25); one(m('modulo', -1, 5), 4); one(m('multiply_add', 2, 3, 4), 10); one(m('sin', 90), 1); one(m('pingpong', 7, 5), 3); one(m('pingpong', 3, 5), 3); one(m('wrap', 12, 10, 5), 7); one(m('snap', 17, 5), 15); one(m('atan2', 1, 1), 45); one(m('smooth_min', 1, 1, 0.6), 0.9)
  one(val({ m: ['integer_math', { op: 'divide_floor', a: -7, b: 2 }] }, '', 'm.value'), -4); one(val({ m: ['integer_math', { op: 'gcd', a: 12, b: 18 }] }, '', 'm.value'), 6)
  one(val({ m: ['boolean_math', { op: 'and_not', a: true, b: false }] }, '', 'm.value'), 1); one(val({ m: ['boolean_math', { op: 'xor', a: true, b: true }] }, '', 'm.value'), 0)
  one(val({ m: ['compare', { op: 'less', a: 1, b: 2 }] }, '', 'm.value'), 1); one(val({ m: ['compare', { op: 'equal', data: 'vector', a: [1, 2, 3], b: [1, 2, 3.5] }] }, '', 'm.value'), 0); one(val({ m: ['compare', { op: 'equal', data: 'string', a: 'x', b: 'x' }] }, '', 'm.value'), 1)
  one(val({ m: ['clamp', { value: 7, min: 0, max: 5 }] }, '', 'm.value'), 5)
  one(val({ m: ['map_range', { value: 25, from_max: 100, to_min: 10, to_max: 20 }] }, '', 'm.value'), 12.5); one(val({ m: ['map_range', { value: 200, from_max: 100, to_max: 2, clamp: false }] }, '', 'm.value'), 4); one(val({ m: ['map_range', { value: 0.5, ease: 'smooth' }] }, '', 'm.value'), 0.5)
  close(val({ m: ['mix', { data: 'vector', factor: 0.25, a: [0, 0, 0], b: [4, 8, 12] }] }, '', 'm.value', 'vector'), [1, 2, 3])
  close(val({ m: ['mix', { data: 'rotation', factor: 0.5, a: [0, 0, 0], b: [0, 90, 0] }] }, '', 'm.value', 'vector'), [0, 45, 0], 0.01)
  close(val({ m: ['mix', { data: 'color', blend: 'multiply', factor: 1, a: '#808080', b: '#ff0000' }] }, '', 'm.value', 'color'), [128 / 255, 0, 0])
  one(val({ m: ['float_curve', { curve: [[0, 0], [0.5, 1], [1, 0]], value: 0.5 }] }, '', 'm.value'), 1); one(val({ m: ['float_curve', { curve: [[0, 2], [1, 4]], value: 0.25 }] }, '', 'm.value'), 2.5)
})

test('vectors, turns and colours', () => {
  const v = (op: string, a: number[], b: number[]): number[] => val({ m: ['vector_math', { op, a, b }] }, '', 'm.vector', 'vector')
  close(v('cross', [1, 0, 0], [0, 1, 0]), [0, 0, 1]); close(v('project', [3, 4, 0], [1, 0, 0]), [3, 0, 0]); close(v('reflect', [1, -1, 0], [0, 1, 0]), [1, 1, 0])
  one(val({ m: ['vector_math', { op: 'distance', a: [0, 3, 0], b: [4, 0, 0] }] }, '', 'm.value'), 5)
  close(val({ m: ['combine_xyz', { x: 1, y: 2, z: 3 }] }, '', 'm.vector', 'vector'), [1, 2, 3]); one(val({ m: ['separate_xyz', { vector: [4, 5, 6] }] }, '', 'm.y'), 5)
  close(val({ m: ['rotate_vector', { vector: [1, 0, 0], rotation: [0, 0, 90] }] }, '', 'm.vector', 'vector'), [0, 1, 0]); close(val({ m: ['axis_angle', { axis: [0, 0, 2], angle: 30 }] }, '', 'm.rotation', 'vector'), [0, 0, 30], 0.01)
  close(val({ a: ['rotation', { value: [0, 40, 0] }], m: ['rotate_rotation', { by: [0, 20, 0] }] }, 'a > m.rotation', 'm.rotation', 'vector'), [0, 60, 0], 0.01)
  close(val({ m: ['align_to_vector', { vector: [5, 0, 0] }], r: ['rotate_vector', { vector: [0, 1, 0] }] }, 'm > r.rotation', 'r.vector', 'vector'), [1, 0, 0])
  close(val({ m: ['axes_to_rotation', { up: [0, 0, 1], side: [0, 1, 0] }], r: ['rotate_vector', { vector: [1, 0, 0] }] }, 'm > r.rotation', 'r.vector', 'vector'), [0, 1, 0])
  close(val({ m: ['combine_color', { model: 'hsv', x: 1 / 3, y: 1, z: 1 }] }, '', 'm.color', 'color'), [0, 1, 0]); one(val({ m: ['separate_color', { model: 'hsv', color: '#0000ff' }] }, '', 'm.x'), 2 / 3)
  close(val({ m: ['color_ramp', { value: 0.5, stops: [{ at: 0, color: '#000000' }, { at: 1, color: '#ff0000' }] }] }, '', 'm.color', 'color'), [0.5, 0, 0])
  one(val({ m: ['value', { value: 4 }], r: ['reroute'] }, 'm > r.in', 'r.out'), 4); one(val({ m: ['integer', { value: 4 }] }, '', 'm.value'), 4); one(val({ m: ['boolean', { value: true }] }, '', 'm.value'), 1); close(val({ m: ['vector', { value: [1, 2, 3] }] }, '', 'm.value', 'vector'), [1, 2, 3]); close(val({ m: ['color', { value: '#ff0000' }] }, '', 'm.value', 'color'), [1, 0, 0])
})

test('patterns stay in range, repeat for the same seed and change with another', () => {
  const field = (type: string, values: Record<string, unknown>, out: string): number[] => attr(go({ g: ['point_grid', { x: 20, y: 1, z: 20, spacing: [13, 13, 13] }], n: [type, values], s: ['store', { name: 'v' }] }, `g > s.geometry, n.${out} > s.value, s > out.geometry`), 'points', 'v')
  for (const [type, out] of [['noise', 'value'], ['voronoi', 'cell'], ['white_noise', 'value'], ['random_value', 'value'], ['wave', 'value'], ['gradient', 'value'], ['checker', 'value']]) {
    const a = field(type, {}, out), b = field(type, {}, out)
    assert.deepEqual(a, b); assert.ok(a.every((x) => x >= 0 && x <= 1), type); assert.ok(new Set(a).size > 1 || type === 'gradient', type)
  }
  assert.notDeepEqual(field('noise', { seed: 1 }, 'value'), field('noise', { seed: 2 }, 'value'))
  const r = field('random_value', { min: 10, max: 20 }, 'value'), mean = r.reduce((a, b) => a + b, 0) / r.length
  assert.ok(Math.abs(mean - 15) < 0.6 && Math.min(...r) >= 10 && Math.max(...r) <= 20)
  const ints = field('random_value', { data: 'int', min: 1, max: 3 }, 'value')
  assert.deepEqual([...new Set(ints)].sort(), [1, 2, 3])
  one(val({ n: ['wave', { shape: 'triangle', vector: [25, 0, 0] }] }, '', 'n.value'), 0.5); one(val({ n: ['gradient', { vector: [0, 30, 0] }] }, '', 'n.value'), 0.3); one(val({ n: ['checker', { vector: [150, 50, 50] }] }, '', 'n.value'), 1)
  one(val({ n: ['voronoi', { vector: [50, 50, 50], jitter: 0 }] }, '', 'n.distance'), 0)
})

test('switches work out only the side in use', () => {
  const s = ask({ a: ['cube'], b: ['sphere'], w: ['switch', { switch: true }] }, 'a > w.no, b > w.yes, w > out.geometry')
  assert.ok(!s.reports.a && s.reports.b)
  const f = go({ g: ['point_grid', { x: 4, z: 1 }], i: ['index'], c: ['compare', { op: 'greater', b: 1 }], w: ['switch', { data: 'float', no: 5, yes: 9 }], s: ['store', { name: 'v' }] }, 'g > s.geometry, i > c.a, c > w.switch, w > s.value, s > out.geometry')
  assert.deepEqual(attr(f, 'points', 'v'), [5, 5, 9, 9])
  one(val({ w: ['index_switch', { data: 'float', items: 3, item0: 1, item1: 2, item2: 3, index: 4 }] }, '', 'w.value'), 2)
  assert.equal(go({ o: ['object', { value: 'ball' }], i: ['object_info'] }, 'o > i.object, i > out.geometry').mesh!.counts.length, 6)
})

test('inputs: other objects, this one, and the time', () => {
  const o = go({ i: ['object_info', { object: 'ball' }] }, 'i > out.geometry'); close(at(o), [100, 0, 0])
  close(val({ i: ['object_info', { object: 'ball' }] }, '', 'i.location', 'vector'), [100, 0, 0])
  one(val({ i: ['object_info', { object: 'ball', place: 'here' }], l: ['curve_length'] }, 'i.curves > l.geometry', 'l.length'), 10)
  assert.equal(go({ i: ['group_objects', { object: 'pair' }] }, 'i > out.geometry').instances!.ref.length, 2)
  close(val({ i: ['self'] }, '', 'i.size', 'vector'), [100, 100, 100])
  assert.deepEqual([val({ t: ['scene_time'] }, '', 't.seconds', 'float', { env: { time: 2 } }), val({ t: ['scene_time'] }, '', 't.frame', 'float', { env: { time: 2 } })], [[2], [60]])
  assert.match(ask({ i: ['object_info', { object: 'gone' }] }, 'i > out.geometry', { issues: true }).issues[0], /no object "gone"/)
})

test('fields know each point, edge, face and copy', () => {
  const on = (type: string, out: string, domain: string, src: [string, Record<string, unknown>?], data = 'float', v: Record<string, unknown> = {}): number[] => {
    const s = go({ g: src, f: [type, v], s: ['store', { name: 'v', domain, data }] }, `g > s.geometry, f.${out} > s.value, s > out.geometry`)
    return attr(s, domain === 'instance' ? 'instances' : s.mesh ? 'mesh' : s.curves ? 'curves' : 'points', 'v')
  }
  const box: [string, Record<string, unknown>] = ['cube', { size: [10, 10, 10] }]
  close(on('position', 'position', 'point', ['points', { count: 1, position: [1, 2, 3] }], 'vector'), [1, 2, 3])
  close(on('normal', 'normal', 'face', ['grid', { cuts_x: 1, cuts_z: 1 }], 'vector'), [0, 1, 0])
  assert.deepEqual(on('index', 'index', 'point', ['points', { count: 3 }]), [0, 1, 2]); assert.deepEqual(on('id', 'id', 'point', ['points', { count: 3 }]), [0, 1, 2]); assert.deepEqual(on('radius', 'radius', 'point', ['points', { count: 2, radius: 4 }]), [4, 4])
  assert.deepEqual(on('uv', 'uv', 'corner', ['grid', { cuts_x: 1, cuts_z: 1 }], 'vector').filter((_, i) => i % 3 < 2), [0, 1, 0, 0, 1, 0, 1, 1])
  assert.ok(on('edge_info', 'angle', 'edge', box).every((x) => Math.abs(x - 90) < 0.01)); close(on('edge_info', 'length', 'edge', box).slice(0, 1), [10]); assert.deepEqual(on('edge_info', 'boundary', 'edge', ['grid', { cuts_x: 1, cuts_z: 1 }]), [1, 1, 1, 1])
  close(on('face_info', 'area', 'face', box).slice(0, 2), [100, 100]); assert.deepEqual(new Set(on('point_info', 'faces', 'point', box)), new Set([3])); assert.deepEqual(new Set(on('point_info', 'edges', 'point', box)), new Set([3]))
  assert.equal(on('facing', 'selection', 'face', box).reduce((a, b) => a + b, 0), 1)
  const line: [string, Record<string, unknown>] = ['curve_line', { end: [0, 100, 0], points: 5 }]
  close(on('curve_parameter', 'factor', 'point', line), [0, 0.25, 0.5, 0.75, 1]); close(on('curve_parameter', 'length', 'point', line), [0, 25, 50, 75, 100]); close(on('curve_tangent', 'tangent', 'point', line, 'vector').slice(0, 3), [0, 1, 0])
  close(on('curve_info', 'length', 'curve', line), [100]); assert.deepEqual(on('endpoints', 'selection', 'point', line, 'float', { start: 1, end: 2 }), [1, 0, 0, 1, 1])
  const two = go({ a: ['cube'], b: ['transform', { translation: [300, 0, 0] }], j: ['join'], f: ['island'], s: ['store', { name: 'v', domain: 'face' }] }, 'a > b.geometry, a > j.geometry, b > j.geometry, j > s.geometry, f.index > s.value, s > out.geometry')
  assert.deepEqual(attr(two, 'mesh', 'v'), [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1])
  const c = go({ p: ['points', { count: 2 }], a: ['cube'], i: ['instance_on_points', { scale: [2, 3, 4], rotation: [0, 30, 0] }], f: ['instance_info'], s: ['store', { name: 'v', data: 'vector', domain: 'instance' }], r: ['store', { name: 'r', data: 'vector', domain: 'instance' }] }, 'p > i.points, a > i.instance, i > s.geometry, f.scale > s.value, s > r.geometry, f.rotation > r.value, r > out.geometry')
  close(attr(c, 'instances', 'v').slice(0, 3), [2, 3, 4]); close(attr(c, 'instances', 'r').slice(0, 3), [0, 30, 0], 0.01)
})

test('moving, joining, picking apart', () => {
  close(size(go({ a: ['cube', { size: [10, 20, 30] }], t: ['transform', { rotation: [0, 0, 90], scale: [1, 2, 1] }] }, 'a > t.geometry, t > out.geometry')), [40, 10, 30], 0.01)
  const mirrored = go({ a: ['cube'], t: ['transform', { scale: [-1, 1, 1] }] }, 'a > t.geometry, t > out.geometry').mesh!; assert.ok(volume(mirrored) > 0)
  close(at(go({ a: ['points', { count: 3 }], s: ['set_position', { offset: [5, 0, 0] }] }, 'a > s.geometry, s > out.geometry')), [5, 0, 0])
  close(size(go({ a: ['ico_sphere', { radius: 50, detail: 4 }], d: ['displace', { distance: 10 }] }, 'a > d.geometry, d > out.geometry')), [120, 120, 120], 0.4)
  const top = { a: ['cube'], f: ['facing'] } satisfies N
  assert.equal(go({ ...top, d: ['delete', { domain: 'face' }] }, 'a > d.geometry, f > d.selection, d > out.geometry').mesh!.counts.length, 5)
  assert.equal(go({ ...top, d: ['separate', { domain: 'face' }] }, 'a > d.geometry, f > d.selection, d.selected > out.geometry').mesh!.counts.length, 1)
  assert.equal(go({ ...top, d: ['separate', { domain: 'face' }] }, 'a > d.geometry, f > d.selection, d.rest > out.geometry').mesh!.counts.length, 5)
  const both = go({ a: ['cube'], p: ['points', { count: 2 }], j: ['join'], c: ['components'] }, 'a > j.geometry, p > j.geometry, j > c.geometry, c.points > out.geometry'); assert.ok(!both.mesh && both.points)
  const dup = go({ a: ['points', { count: 3 }], d: ['duplicate', { amount: 2 }], s: ['store', { name: 'v' }] }, 'a > d.geometry, d > s.geometry, d.index > s.value, s > out.geometry'); assert.deepEqual(attr(dup, 'points', 'v'), [0, 1, 0, 1, 0, 1])
  assert.equal(go({ a: ['cube'], d: ['duplicate', { domain: 'face', amount: 1 }], m: ['merge_by_distance', { distance: 1 }] }, 'a > d.geometry, d > m.geometry, m > out.geometry').mesh!.pos.length / 3, 8)
  const b = { a: ['cube', { size: [10, 20, 30] }], t: ['transform', { translation: [7, 0, 0] }], b: ['bounding_box'] } satisfies N
  close(val(b, 'a > t.geometry, t > b.geometry', 'b.size', 'vector'), [10, 20, 30]); close(val(b, 'a > t.geometry, t > b.geometry', 'b.center', 'vector'), [7, 0, 0])
  const hull = go({ a: ['cube', { size: [10, 10, 10], cuts_x: 3, cuts_y: 3 }], h: ['convex_hull'] }, 'a > h.geometry, h > out.geometry').mesh!; close([volume(hull), hull.counts.length], [1000, 6], 0.01)
  assert.equal(go({ a: ['cube'], b: ['sphere'], i: ['to_instance'] }, 'a > i.geometry, b > i.geometry, i > out.geometry').instances!.refs.length, 2)
  const pieces = go({ a: ['cube', { size: [10, 10, 10] }], b: ['transform', { translation: [300, 0, 0] }], j: ['join'], s: ['split_to_instances'] }, 'a > b.geometry, a > j.geometry, b > j.geometry, j > s.geometry, s > out.geometry').instances!; close([pieces.mat[12], pieces.mat[28]], [0, 300])
  const order = go({ g: ['point_grid', { x: 4, z: 1 }], p: ['position'], x: ['separate_xyz'], n: ['math', { op: 'multiply', b: -1 }], s: ['sort'] }, 'g > s.geometry, p > x.vector, x.x > n.a, n > s.by, s > out.geometry').points!; close([order.pos[0], order.pos[9]], [75, -75])
})

test('stored values, counts and statistics', () => {
  const base = { g: ['point_grid', { x: 5, z: 1 }], i: ['index'], s: ['store', { name: 'n' }] } satisfies N, wires = 'g > s.geometry, i > s.value'
  assert.deepEqual(attr(go({ ...base, r: ['named_value', { name: 'n' }], m: ['math', { op: 'multiply', b: 10 }], t: ['store', { name: 'm' }] }, `${wires}, r > m.a, m > t.value, s > t.geometry, t > out.geometry`), 'points', 'm'), [0, 10, 20, 30, 40])
  assert.ok(!go({ ...base, r: ['remove_value', { name: 'n' }] }, `${wires}, s > r.geometry, r > out.geometry`).points!.attrs.has('n'))
  // What was remembered stays as it was after the points moved.
  const kept = go({ g: ['point_grid', { x: 2, z: 1, spacing: [10, 10, 10] }], p: ['position'], c: ['capture', { data: 'vector' }], m: ['set_position', { offset: [100, 0, 0] }], s: ['store', { name: 'v', data: 'vector' }] }, 'g > c.geometry, p > c.value, c > m.geometry, m > s.geometry, c.value > s.value, s > out.geometry'); close(attr(kept, 'points', 'v'), [-5, 0, 0, 5, 0, 0])
  one(val({ a: ['cube'], n: ['domain_size'] }, 'a > n.geometry', 'n.edges'), 12)
  const stat = (out: string): number[] => val({ ...base, r: ['named_value', { name: 'n' }], t: ['statistic'] }, `${wires}, s > t.geometry, r > t.value`, `t.${out}`)
  one(stat('mean'), 2); one(stat('sum'), 10); one(stat('median'), 2); one(stat('max'), 4); one(stat('deviation'), Math.SQRT2)
  const each = (type: string, v: Record<string, unknown>, out: string, wire = 'i > f.value'): number[] => attr(go({ ...base, f: [type, v], t: ['store', { name: 'v' }] }, `${wires}, ${wire}, f.${out} > t.value, s > t.geometry, t > out.geometry`), 'points', 'v')
  assert.deepEqual(each('accumulate', {}, 'leading'), [0, 1, 3, 6, 10]); assert.deepEqual(each('accumulate', {}, 'trailing'), [0, 0, 1, 3, 6]); assert.deepEqual(each('accumulate', {}, 'total'), [10, 10, 10, 10, 10])
  assert.deepEqual(each('group_average', {}, 'mean'), [2, 2, 2, 2, 2]); assert.deepEqual(each('value_at', { index: 3 }, 'value'), [3, 3, 3, 3, 3])
  // One number a face, shared by all its corners.
  const per = attr(go({ a: ['cube'], r: ['random_value'], e: ['evaluate_on', { domain: 'face' }], s: ['store', { name: 'v', domain: 'corner' }] }, 'a > s.geometry, r > e.value, e > s.value, s > out.geometry'), 'mesh', 'v'); assert.equal(new Set(per).size, 6)
  const soft = attr(go({ l: ['curve_line', { points: 3 }], i: ['index'], q: ['compare', { op: 'equal', data: 'int', b: 1 }], b: ['blur', { steps: 1 }], s: ['store', { name: 'v' }] }, 'l > s.geometry, i > q.a, q > b.value, b > s.value, s > out.geometry'), 'curves', 'v'); close(soft, [0.5, 1 / 3, 0.5])
})

test('looking other geometry up', () => {
  const P = (v: Record<string, unknown>, type: string, out: string, data: NumKind = 'float'): number[] => val({ a: ['cube', { size: [20, 20, 20] }], f: [type, v] }, 'a > f.target', `f.${out}`, data)
  close(P({ position: [50, 0, 0] }, 'proximity', 'position', 'vector'), [10, 0, 0]); one(P({ position: [50, 0, 0] }, 'proximity', 'distance'), 40); one(P({ position: [13, 14, 10], to: 'points' }, 'proximity', 'distance'), 5)
  close(P({ position: [3, 100, 2] }, 'raycast', 'position', 'vector'), [3, 10, 2]); one(P({ position: [3, 100, 2] }, 'raycast', 'distance'), 90); close(P({ position: [3, 100, 2] }, 'raycast', 'normal', 'vector'), [0, 1, 0]); one(P({ position: [30, 100, 0] }, 'raycast', 'hit'), 0)
  one(P({ position: [5, 5, 5] }, 'inside', 'inside'), 1); one(P({ position: [15, 5, 5] }, 'inside', 'inside'), 0); close(P({ position: [0, 0, 40] }, 'sample_surface', 'normal', 'vector'), [0, 0, 1])
  one(val({ a: ['grid', { width: 100, depth: 100, cuts_x: 1, cuts_z: 1 }], p: ['position'], x: ['separate_xyz'], f: ['sample_surface', { position: [30, 9, 0] }] }, 'a > f.target, p > x.vector, x.x > f.value', 'f.value'), 30)
  one(val({ g: ['point_grid', { x: 5, z: 1, spacing: [10, 0, 0] }], p: ['position'], x: ['separate_xyz'], f: ['sample_index', { index: 4 }] }, 'g > f.target, p > x.vector, x.x > f.value', 'f.value'), 20)
  one(val({ g: ['point_grid', { x: 5, z: 1, spacing: [10, 0, 0] }], f: ['sample_nearest', { position: [11, 0, 0] }] }, 'g > f.target', 'f.index'), 3)
  // Nearest neighbours the quick way against the slow way.
  const s = go({ p: ['points', { count: 300 }], r: ['random_value', { data: 'vector', min: [0, 0, 0], max: [100, 40, 9] }], m: ['neighbours'], t: ['store', { name: 'v' }] }, 'r > p.position, p > t.geometry, m.distance > t.value, t > out.geometry').points!, d = s.attrs.get('v')!.data
  for (let i = 0; i < 300; i++) { let b = Infinity; for (let j = 0; j < 300; j++) if (j !== i) b = Math.min(b, Math.hypot(s.pos[i * 3] - s.pos[j * 3], s.pos[i * 3 + 1] - s.pos[j * 3 + 1], s.pos[i * 3 + 2] - s.pos[j * 3 + 2])); assert.ok(Math.abs(b - d[i]) < 1e-3) }
})

test('curves are as long as they should be', () => {
  const l = (type: string, v: Record<string, unknown> = {}): number => total(go({ a: [type, v] }, 'a > out.geometry'))
  close([l('curve_line', { end: [30, 40, 0] }), l('curve_circle', { radius: 10, points: 400 }), l('curve_arc', { radius: 10, sweep: 180, points: 300 }), l('curve_rectangle', { width: 30, height: 20 })], [50, 20 * Math.PI, 10 * Math.PI, 100], 0.01)
  close([l('curve_rectangle', { width: 30, height: 20, round: 5, steps: 40 })], [60 + 10 * Math.PI], 0.01); close([l('curve_spiral', { turns: 2, start_radius: 10, end_radius: 10, height: 30, points: 300 })], [Math.hypot(40 * Math.PI, 30)], 0.02)
  close([l('curve_star', { points: 4, inner: 10, outer: 10 })], [8 * 20 * Math.sin(Math.PI / 8)], 0.01); close([l('curve_bezier', { start: [0, 0, 0], pull_start: [1, 0, 0], pull_end: [2, 0, 0], end: [3, 0, 0] }), l('curve_drawn', { points: '0 0, 30 40', smooth: false })], [3, 50])
  const from = (type: string, v: Record<string, unknown>, src: [string, Record<string, unknown>?] = ['curve_line', { end: [0, 100, 0] }]): GeoSet => go({ a: src, b: [type, v] }, 'a > b.geometry, b > out.geometry')
  assert.equal(from('resample', { count: 11 }).curves!.pos.length / 3, 11); assert.equal(from('resample', { mode: 'length', length: 25 }).curves!.pos.length / 3, 5); close([total(from('trim', { start: 0.25, end: 0.75 }))], [50]); close([from('reverse_curve', {}).curves!.pos[1]], [100]); assert.equal(from('subdivide_curve', { cuts: 3 }).curves!.pos.length / 3, 5)
  close([total(from('fillet', { radius: 5, steps: 40 }, ['curve_rectangle', { width: 30, height: 20 }]))], [60 + 10 * Math.PI], 0.01); assert.ok(total(from('smooth_curve', {}, ['curve_circle', { radius: 10, points: 6 }])) > 61); close([total(from('set_curve_closed', {}, ['curve_drawn', { points: '0 0, 30 0, 30 40', smooth: false }]))], [120])
  assert.deepEqual(attr(from('set_curve_radius', { radius: 3 }), 'curves', 'radius'), [3, 3]); assert.deepEqual(attr(from('set_curve_tilt', { tilt: 9 }), 'curves', 'tilt'), [9, 9]); assert.equal(attr(from('curve_up', {}), 'curves', 'upright')[0], 1)
})

test('curves into meshes and points', () => {
  const tube = go({ a: ['curve_line', { end: [0, 100, 0] }], m: ['curve_to_mesh', { radius: 10, sides: 200 }] }, 'a > m.geometry, m > out.geometry').mesh!
  assert.ok(closed(tube)); close([volume(tube)], [Math.PI * 1e4], 20)
  // A square frame, mitred: as thick at its corners as along its sides.
  const frame = go({ a: ['curve_rectangle', { width: 100, height: 100, plane: 'front' }], p: ['curve_rectangle', { width: 10, height: 10 }], m: ['curve_to_mesh'] }, 'a > m.geometry, p > m.profile, m > out.geometry').mesh!; assert.ok(closed(frame)); close([volume(frame)], [40000], 20); close(size({ mesh: frame }), [110, 110, 10], 0.01)
  const ends = go({ a: ['curve_line'], m: ['curve_to_mesh', { sides: 6 }], d: ['delete', { domain: 'face' }] }, 'a > m.geometry, m > d.geometry, m.ends > d.selection, d > out.geometry').mesh!; assert.equal(ends.counts.length, 6)
  const hole = go({ a: ['curve_circle', { radius: 20, points: 300 }], b: ['curve_circle', { radius: 10, points: 300 }], j: ['join'], f: ['fill_curve'] }, 'a > j.geometry, b > j.geometry, j > f.geometry, f > out.geometry').mesh!; close([area(hole)], [300 * Math.PI], 0.5)
  const pts = go({ a: ['curve_circle', { radius: 10, points: 100 }], p: ['curve_to_points', { count: 4 }], s: ['store', { name: 'v', data: 'vector' }] }, 'a > p.geometry, p > s.geometry, p.tangent > s.value, s > out.geometry'); assert.equal(pts.points!.pos.length, 12); close(attr(pts, 'points', 'v').slice(0, 3), [0, 0, -1], 0.01)
  close(val({ a: ['curve_line', { end: [0, 100, 0] }], s: ['sample_curve', { at: 0.3 }] }, 'a > s.curve', 's.position', 'vector'), [0, 30, 0]); one(val({ a: ['curve_line', { end: [0, 100, 0] }], l: ['curve_length'] }, 'a > l.geometry', 'l.length'), 100)
  const c = go({ g: ['point_grid', { x: 3, z: 2, spacing: [10, 0, 50] }], i: ['index'], m: ['integer_math', { op: 'divide_floor', b: 3 }], p: ['points_to_curves'] }, 'g > p.geometry, i > m.a, m > p.group, p > out.geometry').curves!; assert.deepEqual([...c.counts], [3, 3])
  close([total(go({ a: ['cube', { size: [10, 10, 10] }], e: ['edges_to_curves'] }, 'a > e.geometry, e > out.geometry'))], [120])
})

test('text: letters, lines and pieces of text', () => {
  const t = go({ a: ['text_curves', { text: 'O', size: 100, detail: 20 }], f: ['fill_curve', { mode: 'triangles' }] }, 'a > f.geometry, f > out.geometry').mesh!; assert.ok(area(t) > 1500 && area(t) < 3500); assert.ok(Math.abs(at({ mesh: t })[0]) < 1)
  const l = go({ a: ['text_curves', { text: 'AAB', as: 'letters' }] }, 'a > out.geometry').instances!; assert.deepEqual([l.ref.length, l.refs.length], [3, 2])
  one(val({ a: ['string', { value: 'ab' }], v: ['value_to_text', { value: 7, digits: 3, decimals: 1 }], j: ['join_text', { between: '-' }], r: ['replace_text', { find: 'b', replace: 'xyz' }], s: ['slice_text', { start: 1, length: 5 }], q: ['compare', { data: 'string', op: 'equal', b: 'xyz-0' }] }, 'a > j.a, v > j.b, j > r.text, r > s.text, s > q.a', 'q.value'), 1)
  one(val({ a: ['string', { value: 'hello' }], n: ['text_length'] }, 'a > n.text', 'n.length'), 5)
})

test('modelling keeps solids closed and the right size', () => {
  const top = 'a > e.geometry, f > e.selection, e > out.geometry', cube: [string, Record<string, unknown>] = ['cube', { size: [10, 10, 10] }]
  const up = go({ a: cube, f: ['facing'], e: ['extrude', { distance: 5 }] }, top).mesh!; assert.ok(closed(up)); close([volume(up)], [1500])
  const all = go({ a: cube, e: ['extrude', { distance: 1 }] }, 'a > e.geometry, e > out.geometry').mesh!; close([volume(all)], [1728], 0.1)
  const each = go({ a: cube, e: ['extrude', { mode: 'faces', distance: 2 }] }, 'a > e.geometry, e > out.geometry').mesh!; assert.equal(each.counts.length, 30); close([volume(each)], [2200])
  const slab = go({ a: ['grid', { width: 10, depth: 10, cuts_x: 2, cuts_z: 2 }], e: ['extrude', { distance: 3, back: true }] }, 'a > e.geometry, e > out.geometry').mesh!; assert.ok(closed(slab)); close([volume(slab)], [300])
  const rim = go({ a: ['grid', { width: 10, depth: 10, cuts_x: 1, cuts_z: 1 }], e: ['extrude', { mode: 'edges', distance: 4, direction: [0, 1, 0] }] }, 'a > e.geometry, e > out.geometry').mesh!; close([area(rim), rim.counts.length], [100 + 160, 5])
  const inset = go({ a: cube, e: ['inset', { amount: 2 }] }, 'a > e.geometry, e > out.geometry').mesh!; assert.ok(closed(inset)); close([volume(inset), area(inset)], [1000, 600], 0.01)
  const hollow = go({ a: cube, e: ['inset', { amount: 2, depth: -1 }], d: ['delete', { domain: 'face' }] }, 'a > e.geometry, e > d.geometry, e.side > d.selection, d > out.geometry').mesh!; close([area(hollow)], [6 * 36], 0.01)
  const bev = go({ a: cube, e: ['bevel', { width: 1, segments: 1 }] }, 'a > e.geometry, e > out.geometry').mesh!; assert.ok(closed(bev)); assert.equal(bev.counts.length, 6 + 12 + 8); assert.ok(volume(bev) < 1000 && volume(bev) > 930); close(size({ mesh: bev }), [10, 10, 10])
  const once = (type: string, v: Record<string, unknown> = {}, src = cube): GeoMesh => go({ a: src, e: [type, v] }, 'a > e.geometry, e > out.geometry').mesh!
  assert.deepEqual([once('subdivide', { levels: 2 }).counts.length, once('triangulate').counts.length, once('dual').counts.length], [96, 12, 8]); close([volume(once('subdivide')), volume(once('flip_faces'))], [1000, -1000], 0.01); assert.equal(once('split_edges').pos.length / 3, 24); close([area(once('scale_faces', { scale: 0.5 }, ['grid', { width: 10, depth: 10, cuts_x: 1, cuts_z: 1 }]))], [25])
  const smooth = once('subdivision_surface', { levels: 3 }); assert.ok(closed(smooth) && volume(smooth) < 800); close([volume(go({ a: cube, c: ['crease'], e: ['subdivision_surface', { levels: 2 }] }, 'a > c.geometry, c > e.geometry, e > out.geometry').mesh!)], [1000], 0.01)
  assert.equal(once('smooth_shade', { angle: 70 }).attrs.get('smooth')!.data[0], 70); assert.ok(volume(once('relax', {}, ['cube', { size: [10, 10, 10], cuts_x: 4, cuts_y: 4, cuts_z: 4 }])) < 1000)
  const skin = once('remesh', { size: 1 }); assert.ok(closed(skin)); close([volume(skin)], [1000], 25); const few = once('decimate', { share: 0.2 }, ['sphere', { radius: 50, segments: 60, rings: 40 }]); assert.ok(few.counts.length < 1100); close(size({ mesh: few }), [100, 100, 100], 3)
  const shell = go({ a: ['grid', { width: 10, depth: 10, cuts_x: 2, cuts_z: 1 }], e: ['solidify', { thickness: 2 }] }, 'a > e.geometry, e > out.geometry').mesh!; assert.ok(closed(shell)); close([volume(shell)], [200])
  close([volume(once('deform', { mode: 'twist' }, ['cube', { size: [10, 40, 10], cuts_y: 60 }]))], [4000], 40); const bent = go({ a: ['cube', { size: [10, 100, 10], cuts_y: 40 }], e: ['deform', { mode: 'bend', angle: 180 }] }, 'a > e.geometry, e > out.geometry'); assert.ok(closed(bent.mesh!) && volume(bent.mesh!) > 0); close([size(bent)[1]], [2 * (100 / Math.PI + 5)], 0.2)
  const half = go({ a: cube, t: ['transform', { translation: [5, 0, 0] }], d: ['delete', { domain: 'face' }], f: ['facing', { direction: [-1, 0, 0] }], m: ['mirror'] }, 'a > t.geometry, t > d.geometry, f > d.selection, d > m.geometry, m > out.geometry').mesh!; assert.ok(closed(half)); close([volume(half)], [2000], 0.01)
  const drop = go({ p: ['points', { count: 1 }], b: ['blobs', { radius: 20, melt: 0, detail: 2 }] }, 'p > b.geometry, b > out.geometry').mesh!; assert.ok(closed(drop)); close([volume(drop)], [(4 / 3) * Math.PI * 8000], 900)
})

test('cutting solids: the right volume, and cut faces keep their own material', () => {
  const s = go({ a: ['cube', { size: [10, 10, 10] }], b: ['cube', { size: [4, 4, 20] }], m: ['set_material', { color: '#ff0000', finish: 'chrome' }], c: ['mesh_boolean'] }, 'a > c.geometry, b > m.geometry, m > c.with, c > out.geometry').mesh!
  assert.ok(closed(s)); close([volume(s)], [1000 - 160], 0.01)
  const mat = [...s.attrs.get('material')!.data], fa = faceAreas(s); close([mat.reduce((n, id, f) => n + (id ? fa[f] : 0), 0)], [160], 0.01); assert.deepEqual(lookOf(mat.find((x) => x)!).color, '#ff0000')
  close([volume(go({ a: ['cube', { size: [10, 10, 10] }], b: ['transform', { translation: [5, 0, 0] }], c: ['mesh_boolean', { op: 'union' }] }, 'a > c.geometry, a > b.geometry, b > c.with, c > out.geometry').mesh!)], [1500], 0.01)
  const picked = go({ a: ['cube', { size: [10, 10, 10] }], b: ['cube', { size: [4, 4, 20] }], c: ['mesh_boolean'], d: ['delete', { domain: 'face' }] }, 'a > c.geometry, b > c.with, c > d.geometry, c.cut > d.selection, d > out.geometry').mesh!; close([area(picked)], [600 - 32], 0.01)
})

test('scattering: right number, on the surface, apart, thinned by density', () => {
  const on = (v: Record<string, unknown>, more: N = {}, wire = ''): GeoSet => go({ g: ['grid', { width: 200, depth: 100, cuts_x: 4, cuts_z: 4 }], s: ['scatter', v], ...more }, `g > s.geometry${wire}, s > out.geometry`)
  const a = on({ count: 500 }).points!; assert.equal(a.pos.length / 3, 500); assert.ok(a.pos.every((v, i) => (i % 3 === 1 ? v === 0 : Math.abs(v) <= (i % 3 ? 50.01 : 100.01)))); assert.deepEqual([...a.attrs.get('normal')!.data.slice(0, 3)], [0, 1, 0])
  assert.equal(on({ mode: 'density', density: 10 }).points!.pos.length / 3, 20)
  const e = on({ mode: 'even', distance: 10 }).points!.pos, n = e.length / 3; assert.ok(n > 120 && n < 260, String(n)); for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) assert.ok(Math.hypot(e[i * 3] - e[j * 3], e[i * 3 + 2] - e[j * 3 + 2]) >= 9.999)
  const thin = on({ count: 1000, weight: 0.3 }).points!, k = thin.pos.length / 3; assert.ok(k > 250 && k < 350); const full = new Set(on({ count: 1000 }).points!.pos.filter((_, i) => i % 3 === 0)); assert.ok(thin.pos.filter((_, i) => i % 3 === 0).every((x) => full.has(x)))
  assert.equal(go({ g: ['cube', { size: [10, 10, 10] }], s: ['scatter_inside', { mode: 'grid', spacing: 5 }] }, 'g > s.geometry, s > out.geometry').points!.pos.length / 3, 8); const r = go({ g: ['cube', { size: [10, 10, 10] }], s: ['scatter_inside', { count: 40 }] }, 'g > s.geometry, s > out.geometry').points!.pos; assert.ok(r.length === 120 && r.every((v) => Math.abs(v) <= 5))
  assert.equal(go({ g: ['cube'], s: ['mesh_to_points', { domain: 'face' }] }, 'g > s.geometry, s > out.geometry').points!.pos.length / 3, 6); assert.equal(go({ p: ['points', { count: 4 }], s: ['points_to_mesh'] }, 'p > s.geometry, s > out.geometry').mesh!.pos.length / 3, 4)
})

test('copies: placed, chosen, turned, coloured, made real', () => {
  const s = go({ p: ['point_grid', { x: 3, z: 1, spacing: [100, 0, 0] }], a: ['cube', { size: [10, 10, 10] }], b: ['cube', { size: [20, 20, 20] }], t: ['to_instance'], i: ['instance_on_points', { pick: true }] }, 'p > i.points, a > t.geometry, b > t.geometry, t > i.instance, i > out.geometry').instances!; assert.deepEqual([...s.ref], [0, 1, 0]); close([s.mat[12], s.mat[44]], [-100, 100])
  const two = { p: ['points', { count: 2, position: [50, 0, 0] }], a: ['cube', { size: [10, 20, 10] }], i: ['instance_on_points'] } satisfies N, w = 'p > i.points, a > i.instance'
  close(size(go({ ...two, r: ['rotate_instances', { rotation: [0, 0, 90] }] }, `${w}, i > r.geometry, r > out.geometry`)), [20, 10, 10], 0.01); close(size(go({ ...two, r: ['scale_instances', { scale: [2, 1, 1] }] }, `${w}, i > r.geometry, r > out.geometry`)), [20, 20, 10], 0.01); close(at(go({ ...two, r: ['translate_instances', { offset: [0, 7, 0] }] }, `${w}, i > r.geometry, r > out.geometry`)), [50, 7, 0], 0.01)
  const real = go({ ...two, r: ['realize'] }, `${w}, i > r.geometry, r > out.geometry`); assert.deepEqual([real.mesh!.counts.length, real.instances], [12, undefined]); assert.equal(go({ ...two, r: ['instances_to_points'] }, `${w}, i > r.geometry, r > out.geometry`).points!.pos.length, 6)
  const tint = go({ ...two, r: ['set_color', { color: '#ff0000' }] }, `${w}, i > r.geometry, r > out.geometry`); assert.deepEqual(attr(tint, 'instances', 'color'), [1, 0, 0, 1, 0, 0]); assert.deepEqual([...realize(tint).mesh!.attrs.get('color')!.data.slice(0, 3)], [1, 0, 0])
  const arr = (v: Record<string, unknown>, more: N = {}, wire = ''): GeoSet => go({ a: ['cube', { size: [10, 10, 10] }], r: ['array', v], ...more }, `a > r.geometry${wire}, r > out.geometry`)
  close(size(arr({ count: 3, offset: [20, 0, 0] })), [50, 10, 10]); const ring = arr({ mode: 'circle', count: 4, radius: 50 }).instances!; close([ring.mat[12], ring.mat[16 + 14], ring.mat[32 + 12]], [50, -50, -50]); close(size(arr({ mode: 'curve', count: 5 }, { c: ['curve_line', { end: [0, 100, 0] }] }, ', c > r.curve')), [10, 110, 10], 0.01)
  assert.equal(countSet(arr({ count: 100000 })).copies, 100000)
})

test('materials and texture positions', () => {
  const s = go({ a: ['cube'], f: ['facing'], m: ['set_material', { color: '#112233' }], p: ['material_picked'], d: ['delete', { domain: 'face' }] }, 'a > m.geometry, f > m.selection, m > d.geometry, p > d.selection, d > out.geometry').mesh!; assert.equal(s.counts.length, 5)
  close(go({ a: ['grid', { cuts_x: 1, cuts_z: 1 }], u: ['set_uv', { uv: [0.5, 0.25, 0] }] }, 'a > u.geometry, u > out.geometry').mesh!.attrs.get('uv')!.data.slice(0, 2), [0.5, 0.25]); const uv = go({ a: ['cube', { size: [100, 100, 100] }], u: ['box_uv', { size: 50 }] }, 'a > u.geometry, u > out.geometry').mesh!.attrs.get('uv')!.data; close([Math.max(...uv) - Math.min(...uv)], [2])
})

test('groups, repeat, for each and simulation', () => {
  const G = [{ name: 'Geometry', kind: 'geometry' }], bump = group('up', [...G, { name: 'By', kind: 'float', default: 1 }], G, { m: ['transform'], v: ['combine_xyz'] }, 'in.Geometry > m.geometry, in.By > v.y, v > m.translation, m > out.Geometry')
  close(at(go({ a: ['cube'], g: ['group', { group: 'up', By: 7 }] }, 'a > g.Geometry, g.Geometry > out.geometry', { groups: [bump] })), [0, 7, 0]); close(at(go({ a: ['cube'], g: ['repeat', { group: 'up', times: 5, By: 2 }] }, 'a > g.Geometry, g.Geometry > out.geometry', { groups: [bump] })), [0, 10, 0])
  const cache = new Cache(), sim = (time: number): GeoSet => go({ a: ['cube'], g: ['simulate', { group: 'up' }] }, 'a > g.Geometry, g.Geometry > out.geometry', { groups: [bump], cache, env: { time } }); close(at(sim(1)), [0, 30, 0]); close(at(sim(0.5)), [0, 15, 0]); close(at(sim(2)), [0, 60, 0])
  const each = group('lift', [{ name: 'Element', kind: 'geometry' }, { name: 'Index', kind: 'int' }], G, { m: ['transform'], v: ['combine_xyz'] }, 'in.Element > m.geometry, in.Index > v.y, v > m.translation, m > out.Geometry'); const s = go({ g: ['point_grid', { x: 3, z: 1 }], e: ['for_each', { group: 'lift', over: 'point' }] }, 'g > e.geometry, e.Geometry > out.geometry', { groups: [each] }).points!; close([s.pos[1], s.pos[4], s.pos[7]], [0, 1, 2])
  // A group inside a group, with its own slider.
  const twice = group('twice', [...G, { name: 'By', kind: 'float', default: 1 }], G, { a: ['group', { group: 'up' }], b: ['group', { group: 'up' }] }, 'in.Geometry > a.Geometry, in.By > a.By, a.Geometry > b.Geometry, in.By > b.By, b.Geometry > out.Geometry'); close(at(go({ a: ['cube'], g: ['group', { group: 'twice', By: 4 }] }, 'a > g.Geometry, g.Geometry > out.geometry', { groups: [bump, twice] })), [0, 8, 0])
})

test('sliders reach the nodes, and only what hangs on one is worked out again', () => {
  const nodes: N = { b: ['cube'], s: ['subdivision_surface', { levels: 4 }], t: ['transform'] }, o: Opt = { inputs: [{ name: 'geometry', kind: 'geometry' }, { name: 'Lift', kind: 'vector' }], cache: new Cache() }, links = 'b > s.geometry, s > t.geometry, in.Lift > t.translation, t > out.geometry'
  const a = ask(nodes, links, { ...o, given: { Lift: [0, 1, 0] } }), b = ask(nodes, links, { ...o, given: { Lift: [0, 2, 0] } }); assert.ok(a.reports.s.fresh && !b.reports.s.fresh && b.reports.t.fresh); assert.equal(ask(nodes, links, { ...o, given: { Lift: [0, 2, 0] } }).key, b.key)
  // Thirty nodes in a row answer a slider quickly.
  const chain: N = { g: ['grid', { cuts_x: 60, cuts_z: 60 }], n: ['noise'] }, wires = ['g > d0.geometry', 'd29 > out.geometry']
  for (let i = 0; i < 30; i++) { chain[`d${i}`] = ['displace', { distance: 1 }]; if (i) wires.push(`d${i - 1} > d${i}.geometry`) }
  wires.push('in.Up > d15.distance')
  const cache = new Cache(), slide = (v: number): number => ask(chain, wires.join(), { cache, inputs: [{ name: 'Up', kind: 'float' }], given: { Up: v } }).ms
  slide(1); slide(2); const ms = Math.min(slide(3), slide(4), slide(5)); assert.ok(ms < 50, `${ms} ms`)
})

test('bad graphs say what is wrong', () => {
  const bad = (nodes: N, links: string, re: RegExp): void => assert.throws(() => ask(nodes, links), re)
  bad({ a: ['cubes'] }, '', /isn't a node/); bad({ a: ['cube', { wide: 3 }] }, '', /has no input or setting "wide"/); bad({ a: ['cube'], v: ['value'] }, 'v > out.geometry', /geometry/i); bad({ a: ['transform'], b: ['transform'] }, 'a > b.geometry, b > a.geometry', /circle|loop/i)
  const a = ask({ a: ['cube'], b: ['mesh_boolean'], c: ['grid', { cuts_x: 1, cuts_z: 1 }] }, 'a > b.geometry, c > b.with, b > out.geometry', { issues: true }); assert.match(a.issues[0], /closed solid/); assert.equal(a.set.mesh!.counts.length, 6)
})

after(() => {
  const left = allShapes().map((s) => s.type).filter((t) => !tested.has(t) && t !== 'group_input' && t !== 'group_output')
  assert.deepEqual(left, [], 'nodes without a test')
})
